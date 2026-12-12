const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");

const {
  UNIFIED_VIDEO_FORMAT,
  CHINESE_SUB_LANGS,
  validateDownloadUrl,
  resolveSafeTargetFolder,
  listDownloadSeriesFolders,
  findDefaultCookiesFile,
  isSafeCookiesFilePath,
  buildYtDlpArgs,
  appendJobLog,
  parseYtDlpProgressLine,
  createLineBufferHandler,
  finalizeStagedDownloadsToFolder,
} = require("../services/ytDlpDownloadService");

test("validateDownloadUrl accepts YouTube & BiliBili single/playlist URLs and rejects invalid/flag URLs", () => {
  assert.equal(validateDownloadUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ").valid, true);
  assert.equal(validateDownloadUrl("https://www.youtube.com/playlist?list=PL12345").platform, "youtube");
  assert.equal(validateDownloadUrl("https://youtu.be/abc123").platform, "youtube");
  assert.equal(validateDownloadUrl("https://www.bilibili.com/video/BV1xx411c7mD/").platform, "bilibili");
  assert.equal(validateDownloadUrl("https://b23.tv/abc123").platform, "bilibili");

  assert.equal(validateDownloadUrl("").valid, false);
  assert.equal(validateDownloadUrl("--exec calc.exe").valid, false);
  assert.equal(validateDownloadUrl("https://example.com/video.mp4").valid, false);
  assert.equal(validateDownloadUrl("javascript:alert(1)").valid, false);
});

test("resolveSafeTargetFolder contains target inside baseDir and blocks traversal", () => {
  const baseDir = path.join(os.tmpdir(), "bilibili_base_test");
  const ok = resolveSafeTargetFolder("煉虛問道篇 EP24", baseDir);
  assert.equal(ok.folderName, "煉虛問道篇 EP24");
  assert.equal(ok.targetDir, path.resolve(baseDir, "煉虛問道篇 EP24"));

  assert.throws(() => resolveSafeTargetFolder("", baseDir));
  assert.throws(() => resolveSafeTargetFolder("..", baseDir));
});

test("buildYtDlpArgs builds 1080p MP4 + Chinese SRT args and enforces safe cookies for BiliBili only", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ytdlp-args-"));
  const existingCookies = path.join(tmpDir, "cookies.txt");
  const unsafeCookies = path.join(tmpDir, "other.txt");
  await fsp.writeFile(existingCookies, "# Netscape HTTP Cookie File\n", "utf8");
  await fsp.writeFile(unsafeCookies, "# Untrusted\n", "utf8");

  try {
    // 1. YouTube: never attaches cookies, uses exact 1080p MP4 + Chinese sub langs + remux + windows-filenames
    const argsYoutube = buildYtDlpArgs({
      url: "https://www.youtube.com/watch?v=ZQGHVz6c0EE",
      outputTemplate: "%(title)s [%(id)s].%(ext)s",
      cookieFilePath: existingCookies,
      baseDir: tmpDir,
    });
    assert.equal(argsYoutube[argsYoutube.indexOf("-f") + 1], UNIFIED_VIDEO_FORMAT);
    assert.equal(argsYoutube[argsYoutube.indexOf("--merge-output-format") + 1], "mp4");
    assert.equal(argsYoutube[argsYoutube.indexOf("--remux-video") + 1], "mp4");
    assert.ok(argsYoutube.includes("--write-subs"));
    assert.ok(argsYoutube.includes("--write-auto-subs"));
    assert.equal(argsYoutube[argsYoutube.indexOf("--sub-langs") + 1], CHINESE_SUB_LANGS);
    assert.equal(argsYoutube[argsYoutube.indexOf("--convert-subs") + 1], "srt");
    assert.ok(argsYoutube.includes("--windows-filenames"));
    assert.equal(argsYoutube[argsYoutube.indexOf("--trim-filenames") + 1], "120");
    assert.equal(argsYoutube.includes("--cookies"), false);

    // 2. BiliBili with trusted baseDir/cookies.txt attaches --cookies
    const argsBilibili = buildYtDlpArgs({
      url: "https://www.bilibili.com/video/BV1efsD6wEiF",
      outputTemplate: "%(title)s [%(id)s].%(ext)s",
      cookieFilePath: existingCookies,
      baseDir: tmpDir,
    });
    assert.equal(argsBilibili[argsBilibili.indexOf("--cookies") + 1], existingCookies);

    // 3. isSafeCookiesFilePath accepts baseDir/cookies.txt and rejects arbitrary paths
    assert.equal(isSafeCookiesFilePath(existingCookies, tmpDir), true);
    assert.equal(isSafeCookiesFilePath(unsafeCookies, tmpDir), false);
    assert.equal(isSafeCookiesFilePath("C:\\Windows\\win.ini", tmpDir), false);

    // 4. findDefaultCookiesFile picks baseDir/cookies.txt first
    const foundCookie = findDefaultCookiesFile({ baseDir: tmpDir });
    assert.equal(foundCookie.cookieFilePath, existingCookies);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("parseYtDlpProgressLine tracks subtitle/video/audio separately so subtitle 100% never locks progress at 90%", () => {
  const job = {
    progress: 1,
    stage: "",
    currentItem: 1,
    totalItems: 1,
    currentStreamType: "unknown",
    transferStats: null,
  };

  // Subtitle finishes at 100% -> progress stays <= 5%
  parseYtDlpProgressLine("[download] Destination: movie [abc].zh-Hans.vtt", job);
  parseYtDlpProgressLine("[download] 100% of 145.2KiB in 00:00:00 at 2.10MiB/s", job);
  assert.ok(job.progress <= 5, `Subtitle 100% must not jump to 90%, got ${job.progress}`);

  // Video at 49.6% -> progress around ~41% + transferStats populated
  parseYtDlpProgressLine("[download] Destination: movie [abc].f137.mp4", job);
  parseYtDlpProgressLine("[download]  49.6% of    2.12GiB at    5.28MiB/s ETA 03:26", job);
  assert.ok(job.progress >= 38 && job.progress <= 45, `Expected video 49.6% -> ~41%, got ${job.progress}`);
  assert.equal(job.transferStats.totalSize, "2.12GiB");
  assert.equal(job.transferStats.speed, "5.28MiB/s");
  assert.equal(job.transferStats.eta, "03:26");
  assert.equal(job.transferStats.streamType, "video");

  // Audio stream -> 78%..88%
  parseYtDlpProgressLine("[download] Destination: movie [abc].f140.m4a", job);
  parseYtDlpProgressLine("[download] 100% of 180.0MiB at 10.0MiB/s ETA 00:00", job);
  assert.ok(job.progress >= 85 && job.progress <= 89, `Expected audio 100% -> ~88%, got ${job.progress}`);

  // Merger -> 90%
  parseYtDlpProgressLine('[Merger] Merging formats into "movie [abc].mp4"', job);
  assert.equal(job.progress, 90);
});

test("appendJobLog replaces consecutive [download] progress lines in place to preserve startup logs", () => {
  const job = { logs: [] };
  appendJobLog(job, "🚀 Start download");
  appendJobLog(job, "[download]  10.0% of 2.12GiB at 4.00MiB/s ETA 05:00");
  appendJobLog(job, "[download]  49.6% of 2.12GiB at 5.28MiB/s ETA 03:26");
  appendJobLog(job, "[download]  50.1% of 2.12GiB at 6.10MiB/s ETA 03:10");

  assert.equal(job.logs.length, 2);
  assert.equal(job.logs[0].text, "🚀 Start download");
  assert.match(job.logs[1].text, /50\.1%/);
});

test("createLineBufferHandler reassembles split UTF-8 Chinese characters and lines across chunks", () => {
  const lines = [];
  const handler = createLineBufferHandler((line) => lines.push(line));
  const fullBuf = Buffer.from("[download] Destination: 救命将军府全是活宝 [id1].mp4\n[Merger] done", "utf8");
  // Split right inside a multibyte Chinese UTF-8 character
  handler.push(fullBuf.subarray(0, 26));
  handler.push(fullBuf.subarray(26));
  handler.flush();

  assert.deepEqual(lines, [
    "[download] Destination: 救命将军府全是活宝 [id1].mp4",
    "[Merger] done",
  ]);
});

test("finalizeStagedDownloadsToFolder moves mp4 + ALL Chinese srt files intact (zh-Hans + zh-Hant)", async () => {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), "ytdlp-bili-"));
  const targetDir = path.join(tmpBase, "Taboo Hundred SS3-SS4");
  const stagingDir = path.join(targetDir, "_ytdlp_tmp_test1");
  await fsp.mkdir(stagingDir, { recursive: true });

  try {
    await fsp.writeFile(path.join(stagingDir, "EP01 [abc].mp4"), Buffer.from("fake-mp4-ep1"));
    await fsp.writeFile(
      path.join(stagingDir, "EP01 [abc].zh-Hans.srt"),
      "1\n00:00:01,000 --> 00:00:03,000\n简体字幕\n",
      "utf8"
    );
    await fsp.writeFile(
      path.join(stagingDir, "EP01 [abc].zh-Hant.srt"),
      "1\n00:00:01,000 --> 00:00:03,000\n繁體字幕\n",
      "utf8"
    );
    await fsp.writeFile(path.join(stagingDir, "EP02 [def].mp4"), Buffer.from("fake-mp4-ep2"));

    const saved = await finalizeStagedDownloadsToFolder({
      stagingDir,
      targetDir,
    });

    assert.equal(saved.length, 2);
    assert.equal(saved[0].videoFile, "EP01 [abc].mp4");
    assert.equal(saved[0].hasSrt, true);
    assert.deepEqual(saved[0].srtFiles, ["EP01 [abc].zh-Hans.srt", "EP01 [abc].zh-Hant.srt"]);
    assert.equal(fs.existsSync(path.join(targetDir, "EP01 [abc].mp4")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "EP01 [abc].zh-Hans.srt")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "EP01 [abc].zh-Hant.srt")), true);

    assert.equal(saved[1].videoFile, "EP02 [def].mp4");
    assert.equal(saved[1].hasSrt, false);
    assert.deepEqual(saved[1].srtFiles, []);

    await fsp.rm(stagingDir, { recursive: true, force: true });
    const folders = await listDownloadSeriesFolders(tmpBase);
    assert.equal(folders.length, 1);
    assert.equal(folders[0].mp4Count, 2);
    assert.equal(folders[0].srtCount, 2);
  } finally {
    await fsp.rm(tmpBase, { recursive: true, force: true });
  }
});
