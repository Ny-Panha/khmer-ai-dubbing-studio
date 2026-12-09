const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");

const {
  UNIFIED_VIDEO_FORMAT,
  validateDownloadUrl,
  resolveSubLangsArg,
  resolveSafeTargetFolder,
  listDownloadSeriesFolders,
  findDefaultCookiesFile,
  buildYtDlpArgs,
  autoRenameSubtitlesForVideo,
  finalizeStagedDownloadsToFolder,
  checkYtDlpStatus,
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

test("buildYtDlpArgs builds unified 1080p H.264 + SRT command and auto-handles cookies per platform", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ytdlp-args-"));
  const existingCookies = path.join(tmpDir, "cookies.txt");
  await fsp.writeFile(existingCookies, "# Netscape HTTP Cookie File\n", "utf8");
  const missingCookies = path.join(tmpDir, "missing.txt");

  try {
    // 1. Default (YouTube / no cookies)
    const argsDefault = buildYtDlpArgs({
      url: "https://www.youtube.com/watch?v=test123",
      outputTemplate: "out.%(ext)s",
      subLangMode: "auto",
      cookieMode: "none",
    });
    assert.ok(argsDefault.includes(UNIFIED_VIDEO_FORMAT));
    assert.ok(argsDefault.includes("--merge-output-format"));
    assert.ok(argsDefault.includes("mp4"));
    assert.ok(argsDefault.includes("--write-subs"));
    assert.ok(argsDefault.includes("--write-auto-subs"));
    assert.ok(argsDefault.includes("--convert-subs"));
    assert.ok(argsDefault.includes("srt"));
    assert.equal(argsDefault[argsDefault.indexOf("--sub-langs") + 1], "ai-zh,zh-Hans,zh-Hant,zh-CN,zh-TW,zh,en");
    assert.equal(argsDefault.includes("--cookies"), false);

    // 2. BiliBili with browser cookies + zh*
    const argsBrowser = buildYtDlpArgs({
      url: "https://www.bilibili.com/video/BV1test",
      outputTemplate: "out.%(ext)s",
      subLangMode: "zh",
      cookieMode: "browser",
      cookieBrowser: "edge",
    });
    assert.equal(argsBrowser[argsBrowser.indexOf("--cookies-from-browser") + 1], "edge");
    assert.equal(argsBrowser[argsBrowser.indexOf("--sub-langs") + 1], "ai-zh,zh-Hans,zh-Hant,zh-CN,zh-TW,zh");

    // 3. BiliBili with existing cookies.txt
    const argsFileOk = buildYtDlpArgs({
      url: "https://www.bilibili.com/video/BV1test",
      outputTemplate: "out.%(ext)s",
      subLangMode: "en",
      cookieMode: "file",
      cookieFilePath: existingCookies,
    });
    assert.equal(argsFileOk[argsFileOk.indexOf("--cookies") + 1], existingCookies);
    assert.equal(argsFileOk[argsFileOk.indexOf("--sub-langs") + 1], "en,en-US,en-GB");

    // 4. Auto cookieMode: skips cookies for YouTube, auto-attaches cookies.txt for BiliBili
    const argsAutoYoutube = buildYtDlpArgs({
      url: "https://youtu.be/Fqf9iL2Vwf8",
      outputTemplate: "out.%(ext)s",
      subLangMode: "auto",
      cookieMode: "auto",
      cookieFilePath: existingCookies,
    });
    assert.equal(argsAutoYoutube.includes("--cookies"), false);

    const argsAutoBilibili = buildYtDlpArgs({
      url: "https://www.bilibili.com/video/BV1efsD6wEiF",
      outputTemplate: "out.%(ext)s",
      subLangMode: "auto",
      cookieMode: "auto",
      cookieFilePath: existingCookies,
    });
    assert.equal(argsAutoBilibili[argsAutoBilibili.indexOf("--cookies") + 1], existingCookies);
    assert.equal(resolveSubLangsArg("auto"), "ai-zh,zh-Hans,zh-Hant,zh-CN,zh-TW,zh,en");

    // 5. findDefaultCookiesFile picks baseDir/cookies.txt first
    const foundCookie = findDefaultCookiesFile({ baseDir: tmpDir });
    assert.equal(foundCookie.cookieFilePath, existingCookies);
    assert.equal(fs.existsSync(missingCookies), false);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("autoRenameSubtitlesForVideo renames language-tagged .srt to video basename with language priority", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ytdlp-srt-"));
  try {
    await fsp.writeFile(path.join(tmpDir, "ep1.zh-Hans.srt"), "1\n00:00:00,000 --> 00:00:02,000\n你好\n", "utf8");
    await fsp.writeFile(path.join(tmpDir, "ep1.en.srt"), "1\n00:00:00,000 --> 00:00:02,000\nHello\n", "utf8");

    const res = await autoRenameSubtitlesForVideo(tmpDir, "ep1", "auto");
    assert.equal(res.found, true);
    assert.equal(res.originalName, "ep1.zh-Hans.srt");
    assert.equal(path.basename(res.srtPath), "ep1.srt");
    assert.equal(fs.existsSync(path.join(tmpDir, "ep1.srt")), true);
    assert.equal(fs.existsSync(path.join(tmpDir, "ep1.zh-Hans.srt")), false);
    assert.equal(fs.existsSync(path.join(tmpDir, "ep1.en.srt")), false);

    const content = await fsp.readFile(path.join(tmpDir, "ep1.srt"), "utf8");
    assert.match(content, /你好/);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("finalizeStagedDownloadsToFolder moves mp4 + auto-renamed srt into E:\\BiliBili-style folder and listDownloadSeriesFolders counts them", async () => {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), "ytdlp-bili-"));
  const targetDir = path.join(tmpBase, "Taboo Hundred SS3-SS4");
  const stagingDir = path.join(targetDir, "_ytdlp_tmp_test1");
  await fsp.mkdir(stagingDir, { recursive: true });

  try {
    await fsp.writeFile(path.join(stagingDir, "EP01.mp4"), Buffer.from("fake-mp4-ep1"));
    await fsp.writeFile(
      path.join(stagingDir, "EP01.ai-zh.srt"),
      "1\n00:00:01,000 --> 00:00:03,000\n测试字幕\n",
      "utf8"
    );
    await fsp.writeFile(path.join(stagingDir, "EP02.mp4"), Buffer.from("fake-mp4-ep2"));

    const saved = await finalizeStagedDownloadsToFolder({
      stagingDir,
      targetDir,
      subLangMode: "auto",
    });

    assert.equal(saved.length, 2);
    assert.equal(saved[0].videoFile, "EP01.mp4");
    assert.equal(saved[0].hasSrt, true);
    assert.equal(saved[0].srtFile, "EP01.srt");
    assert.equal(fs.existsSync(path.join(targetDir, "EP01.mp4")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "EP01.srt")), true);

    assert.equal(saved[1].videoFile, "EP02.mp4");
    assert.equal(saved[1].hasSrt, false);
    assert.equal(fs.existsSync(path.join(targetDir, "EP02.mp4")), true);

    await fsp.rm(stagingDir, { recursive: true, force: true });
    const folders = await listDownloadSeriesFolders(tmpBase);
    assert.equal(folders.length, 1);
    assert.equal(folders[0].name, "Taboo Hundred SS3-SS4");
    assert.equal(folders[0].mp4Count, 2);
    assert.equal(folders[0].srtCount, 1);
  } finally {
    await fsp.rm(tmpBase, { recursive: true, force: true });
  }
});

test("checkYtDlpStatus returns helpful installHints when custom binary does not exist", async () => {
  const status = await checkYtDlpStatus({ customBinaryPath: "nonexistent_yt_dlp_binary_12345" });
  assert.equal(status.installed, false);
  assert.ok(Array.isArray(status.installHints) && status.installHints.length > 0);
});
