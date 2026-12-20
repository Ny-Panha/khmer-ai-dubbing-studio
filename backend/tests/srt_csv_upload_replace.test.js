'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const { uploadsDir } = require('../utils/pathUtils');
const scriptRoutes = require('../routes/scriptRoutes');
const {
  saveSeriesMetadata,
  getSeriesMetadata,
} = require('../services/episodeService');
const {
  parseGenderCsvContent,
  splitCsvCuesAcrossEpisodes,
} = require('../utils/csvSubtitleParser');
const { computeSegmentTextSha256Candidates } = require('../services/episode/episodeAudioPreserve');

// Guard: never run against real backend/uploads/projects
assert.ok(
  path.resolve(uploadsDir).startsWith(path.resolve(os.tmpdir())),
  `Test uploadsDir must be inside os.tmpdir(), got: ${uploadsDir}`
);

function startTestServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api', scriptRoutes);
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function postJson(baseUrl, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, data };
}

function makeEp58SeedSeries(seriesId) {
  const epAudioDir = path.join(uploadsDir, 'projects', seriesId, 'episodes', 'ep_58', 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });
  const seg1File = 'ep_ep_58_seg_1_km-KH-PisethNeural_voice_seg1.mp3';
  const seg32File = 'ep_ep_58_seg_32_km-KH-PisethNeural_voice_seg32.mp3';
  const seg1Path = path.join(epAudioDir, seg1File);
  const seg32Path = path.join(epAudioDir, seg32File);
  fs.writeFileSync(seg1Path, Buffer.from('ID3_FAKE_MP3_SEG1'));
  fs.writeFileSync(seg32Path, Buffer.from('ID3_FAKE_MP3_SEG32'));

  const seg1Url = `/uploads/projects/${seriesId}/episodes/ep_58/audio/${seg1File}`;
  const seg32Url = `/uploads/projects/${seriesId}/episodes/ep_58/audio/${seg32File}`;

  return {
    seg1Url,
    series: {
      id: seriesId,
      title: 'EP58 Replace Regression Series',
      createdAt: Date.now() - 10000,
      episodes: [
        {
          id: 'ep_58',
          episodeNumber: 58,
          title: 'EP58',
          duration: 60,
          status: 'voicing',
          audioGenerated: true,
          hasAudio: true,
          audioOutdated: false,
          fullAudioUrl: `/uploads/projects/${seriesId}/episodes/ep_58/audio/ep_58_narration_khmer.mp3`,
          fullAudioPath: path.join(epAudioDir, 'ep_58_narration_khmer.mp3'),
          scriptData: {
            mode: 'fast_ocr',
            generationMode: 'fast_ocr',
            source: 'ai_translated',
            hasScript: true,
            totalSegments: 2,
            updatedAt: Date.now() - 5000,
            segments: [
              {
                id: 1,
                segmentId: 1,
                startSec: 0.0,
                endSec: 1.5,
                chineseText: '今年我爸妈还没空来拜访',
                originalChineseText: '今年我爸妈还没空来拜访',
                textZh: '今年我爸妈还没空来拜访',
                khmerText: 'ឆ្នាំនេះប៉ាម៉ាក់ខ្ញុំមិនទាន់ទំនេរមកលេងទេ។',
                khmerTranslatedText: 'ឆ្នាំនេះប៉ាម៉ាក់ខ្ញុំមិនទាន់ទំនេរមកលេងទេ។',
                khmer: 'ឆ្នាំនេះប៉ាម៉ាក់ខ្ញុំមិនទាន់ទំនេរមកលេងទេ។',
                textKh: 'ឆ្នាំនេះប៉ាម៉ាក់ខ្ញុំមិនទាន់ទំនេរមកលេងទេ។',
                khmer_dialogue: 'ឆ្នាំនេះប៉ាម៉ាក់ខ្ញុំមិនទាន់ទំនេរមកលេងទេ។',
                voiceGender: 'male',
                gender: 'male',
                voiceId: 'km-KH-PisethNeural',
                khmerVoiceId: 'km-KH-PisethNeural',
                voice: 'km-KH-PisethNeural',
                audioGenerated: true,
                audioOutdated: false,
                ttsStatus: 'ready',
                status: 'audio_ready',
                audioUrl: seg1Url,
                audioPath: seg1Path,
                audioFile: seg1File,
                textHash: computeSegmentTextSha256Candidates('ឆ្នាំនេះប៉ាម៉ាក់ខ្ញុំមិនទាន់ទំនេរមកលេងទេ។')[0],
                voiceAudioVariants: { 'km-KH-PisethNeural': { audioUrl: seg1Url } },
              },
              {
                id: 32,
                segmentId: 32,
                startSec: 50.67,
                endSec: 52.04,
                chineseText: '没事啊都是学长的心意',
                originalChineseText: '没事啊都是学长的心意',
                textZh: '没事啊都是学长的心意',
                khmerText: 'មិនអីទេ ភាពទឹកចិត្តរបស់សិស្សច្បង',
                khmerTranslatedText: 'មិនអីទេ ភាពទឹកចិត្តរបស់សិស្សច្បង',
                khmer: 'មិនអីទេ ភាពទឹកចិត្តរបស់សិស្សច្បង',
                textKh: 'មិនអីទេ ភាពទឹកចិត្តរបស់សិស្សច្បង',
                khmer_dialogue: 'មិនអីទេ ភាពទឹកចិត្តរបស់សិស្សច្បង',
                compactReviewedText: 'មិនអីទេ ភាពទឹកចិត្តរបស់សិស្សច្បង',
                voiceGender: 'male',
                gender: 'male',
                voiceId: 'km-KH-PisethNeural',
                khmerVoiceId: 'km-KH-PisethNeural',
                voice: 'km-KH-PisethNeural',
                audioGenerated: true,
                audioOutdated: false,
                ttsStatus: 'ready',
                status: 'audio_ready',
                audioUrl: seg32Url,
                audioPath: seg32Path,
                audioFile: seg32File,
                textHash: 'hash_seg32_old',
                voiceAudioVariants: { 'km-KH-PisethNeural': { audioUrl: seg32Url } },
              },
            ],
          },
        },
      ],
    },
  };
}

test('EP58 SRT + CSV upload replaces old Khmer text, applies CSV voice, invalidates only changed clip voice, and persists on reload', async () => {
  const { server, baseUrl } = await startTestServer();
  const seriesId = `test_ep58_srt_csv_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);

  try {
    const { series, seg1Url } = makeEp58SeedSeries(seriesId);
    saveSeriesMetadata(series);

    const ep58Srt = [
      '1',
      '00:00:00,000 --> 00:00:01,500',
      'ឆ្នាំនេះប៉ាម៉ាក់ខ្ញុំមិនទាន់ទំនេរមកលេងទេ។',
      '',
      '2',
      '00:00:50,670 --> 00:00:52,040',
      'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង',
    ].join('\n');

    const ep58Csv = [
      'cue,part,start,end,gender,voice,confidence',
      '1,EP58,"00:00:00,000","00:00:01,500",male,Piseth,high',
      '2,EP58,"00:00:50,670","00:00:52,040",female,Sreymom,high',
    ].join('\n');

    const { status, data } = await postJson(baseUrl, '/api/dubbing/import-subtitles', {
      seriesId,
      episodeId: 'ep_58',
      fileContent: ep58Srt,
      fileType: 'srt',
      importMode: 'khmer_direct',
      force: true,
      confirmed: true,
      genderCsvContent: ep58Csv,
    });

    assert.equal(status, 200);
    assert.equal(data.success, true);
    assert.equal(data.replacedCount, 1);
    assert.equal(data.totalReplacedClips, 1);
    assert.equal(data.audioInvalidatedCount, 1);
    assert.equal(data.updatedCount, 1);
    assert.equal(data.unmatchedCount, 0);
    assert.deepEqual(data.unmatchedEpisodes, []);

    // Reload from disk (forceDisk: true) to verify persistence across reloads
    const reloaded = getSeriesMetadata(seriesId, { forceDisk: true });
    const ep58 = reloaded.episodes.find((e) => e.id === 'ep_58');
    assert.ok(ep58);

    const seg1 = ep58.scriptData.segments.find((s) => Number(s.id) === 1);
    const seg32 = ep58.scriptData.segments.find((s) => Number(s.id) === 32);

    // Clip 1: unchanged text + unchanged male voice -> voice KEPT
    assert.equal(seg1.khmerText, 'ឆ្នាំនេះប៉ាម៉ាក់ខ្ញុំមិនទាន់ទំនេរមកលេងទេ។');
    assert.equal(seg1.voiceId, 'km-KH-PisethNeural');
    assert.equal(seg1.audioUrl, seg1Url);
    assert.equal(seg1.audioOutdated, false);
    assert.equal(seg1.audioGenerated, true);

    // Clip 32: replaced Khmer text across ALL aliases, Chinese preserved, CSV female voice applied, old voice INVALIDATED
    assert.equal(seg32.textZh, '没事啊都是学长的心意');
    assert.equal(seg32.khmerText, 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង');
    assert.equal(seg32.khmerTranslatedText, 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង');
    assert.equal(seg32.khmer, 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង');
    assert.equal(seg32.textKh, 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង');
    assert.equal(seg32.khmer_dialogue, 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង');
    assert.equal(seg32.voiceGender, 'female');
    assert.equal(seg32.voiceId, 'km-KH-SreymomNeural');
    assert.equal(seg32.audioOutdated, true);
    assert.equal(seg32.audioGenerated, false);
    assert.equal(seg32.audioUrl, null);
    assert.equal(seg32.audioPath, null);
    assert.equal(seg32.textHash, null);
    assert.equal(seg32.voiceAudioVariants, null);

    // Verify raw episode-data.json on disk contains zero occurrences of old Khmer text
    const epDataRaw = fs.readFileSync(
      path.join(seriesDir, 'episodes', 'ep_58', 'episode-data.json'),
      'utf8'
    );
    assert.ok(!epDataRaw.includes('ភាពទឹកចិត្តរបស់សិស្សច្បង'), 'Old Khmer text must not survive in episode-data.json');
    assert.ok(epDataRaw.includes('មិនអីទេ ជាទឹកចិត្តសិស្សច្បង'), 'New Khmer text must be persisted in episode-data.json');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test('CSV import with khmer_text replaces old Khmer text in-place, keeps unchanged voice, and supports manual edit then re-upload replace', async () => {
  const { server, baseUrl } = await startTestServer();
  const seriesId = `test_ep58_csv_replace_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);

  try {
    const { series, seg1Url } = makeEp58SeedSeries(seriesId);
    saveSeriesMetadata(series);

    const csv1 = [
      'cue,part,start,end,gender,voice,confidence,khmer_text',
      '1,EP58,"00:00:00,000","00:00:01,500",male,Piseth,high,"ឆ្នាំនេះប៉ាម៉ាក់ខ្ញុំមិនទាន់ទំនេរមកលេងទេ។"',
      '2,EP58,"00:00:50,670","00:00:52,040",female,Sreymom,high,"មិនអីទេ ជាទឹកចិត្តសិស្សច្បង"',
    ].join('\n');

    const r1 = await postJson(baseUrl, '/api/dubbing/import-gender-csv', {
      seriesId,
      episodeIds: ['ep_58'],
      fileContent: csv1,
    });

    assert.equal(r1.status, 200);
    assert.equal(r1.data.success, true);
    assert.equal(r1.data.updatedCount, 1);
    assert.equal(r1.data.replacedCount, 1);
    assert.equal(r1.data.audioInvalidatedCount, 1);

    // Reload and verify clip 32 replaced & clip 1 kept voice
    let reloaded = getSeriesMetadata(seriesId, { forceDisk: true });
    let ep58 = reloaded.episodes.find((e) => e.id === 'ep_58');
    let seg1 = ep58.scriptData.segments.find((s) => Number(s.id) === 1);
    let seg32 = ep58.scriptData.segments.find((s) => Number(s.id) === 32);

    assert.equal(seg1.audioUrl, seg1Url);
    assert.equal(seg1.audioOutdated, false);
    assert.equal(seg32.khmerText, 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង');
    assert.equal(seg32.textKh, 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង');
    assert.equal(seg32.voiceId, 'km-KH-SreymomNeural');
    assert.equal(seg32.audioUrl, null);
    assert.equal(seg32.audioOutdated, true);

    // Simulate manual edit after import -> persists across reload
    seg32.khmerText = 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង (កែដៃ)';
    seg32.khmerTranslatedText = seg32.khmerText;
    seg32.khmer = seg32.khmerText;
    seg32.textKh = seg32.khmerText;
    seg32.manualTextOverride = true;
    saveSeriesMetadata(reloaded);

    reloaded = getSeriesMetadata(seriesId, { forceDisk: true });
    seg32 = reloaded.episodes[0].scriptData.segments.find((s) => Number(s.id) === 32);
    assert.equal(seg32.khmerText, 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង (កែដៃ)');

    // Subsequent explicit upload replaces the manual edit and reports replacedCount = 1
    const csv2 = [
      'cue,part,start,end,gender,voice,confidence,khmer_text',
      '1,EP58,"00:00:00,000","00:00:01,500",male,Piseth,high,"ឆ្នាំនេះប៉ាម៉ាក់ខ្ញុំមិនទាន់ទំនេរមកលេងទេ។"',
      '2,EP58,"00:00:50,670","00:00:52,040",female,Sreymom,high,"មិនអីទេ ជាទឹកចិត្តសិស្សច្បង (Upload ថ្មី)"',
    ].join('\n');

    const r2 = await postJson(baseUrl, '/api/dubbing/import-gender-csv', {
      seriesId,
      episodeIds: ['ep_58'],
      fileContent: csv2,
    });

    assert.equal(r2.status, 200);
    assert.equal(r2.data.replacedCount, 1);
    assert.equal(r2.data.totalReplacedClips, 1);
    assert.equal(r2.data.audioInvalidatedCount, 1);

    reloaded = getSeriesMetadata(seriesId, { forceDisk: true });
    seg32 = reloaded.episodes[0].scriptData.segments.find((s) => Number(s.id) === 32);
    assert.equal(seg32.khmerText, 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង (Upload ថ្មី)');
    assert.equal(seg32.textKh, 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង (Upload ថ្មី)');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test('Batch CSV matches all 150/150 episodes with per-episode part column and reports exact unmatched episodes with reasons on partial match', async () => {
  const { server, baseUrl } = await startTestServer();
  const seriesId = `test_150_batch_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);

  try {
    // Build 150 episodes (60s each)
    const episodes = [];
    const perEpCsvRows = ['cue,part,start,end,gender,voice,confidence,khmer_text'];
    for (let i = 1; i <= 150; i++) {
      episodes.push({
        id: `ep_${i}`,
        episodeNumber: i,
        title: `EP${i}`,
        duration: 60,
        status: 'translated',
        scriptData: {
          mode: 'fast_ocr',
          generationMode: 'fast_ocr',
          hasScript: true,
          totalSegments: 1,
          updatedAt: Date.now() - 2000,
          segments: [
            {
              id: 1,
              segmentId: 1,
              startSec: 1.0,
              endSec: 3.0,
              chineseText: `第${i}集台词`,
              textZh: `第${i}集台词`,
              khmerText: `អត្ថបទចាស់ ភាគ ${i}`,
              textKh: `អត្ថបទចាស់ ភាគ ${i}`,
              voiceGender: 'male',
              voiceId: 'km-KH-PisethNeural',
            },
          ],
        },
      });
      const epTag = `EP${String(i).padStart(2, '0')}`;
      perEpCsvRows.push(`${i},${epTag},"00:00:01,000","00:00:03,000",female,Sreymom,high,"អត្ថបទថ្មី ភាគ ${i}"`);
    }

    // 1. Unit check: per-episode local timestamps with part=EP01..EP150 match all 150/150
    const parsed150 = parseGenderCsvContent(perEpCsvRows.join('\n'));
    assert.equal(parsed150.success, true);
    const ranges150 = episodes.map((ep, idx) => ({
      episodeId: ep.id,
      episodeNumber: ep.episodeNumber,
      startSec: idx * 60,
      endSec: (idx + 1) * 60,
      durationSec: 60,
    }));
    const slices150 = splitCsvCuesAcrossEpisodes(parsed150.cues, ranges150);
    assert.equal(slices150.filter((s) => s.cueCount === 1).length, 150);

    // 2. HTTP check: partial continuous CSV covering only 24/150 episodes reports 24 matched + 126 unmatched with exact reasons
    saveSeriesMetadata({
      id: seriesId,
      title: '150 Episode Partial Match Test',
      createdAt: Date.now() - 10000,
      episodes,
    });

    const partialCsvRows = ['cue,part,start,end,gender,voice,confidence,khmer_text'];
    for (let i = 1; i <= 24; i++) {
      const startSec = (i - 1) * 60 + 1;
      const endSec = startSec + 2;
      const fmt = (sec) => {
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = sec % 60;
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},000`;
      };
      partialCsvRows.push(`${i},part${String(i - 1).padStart(2, '0')},"${fmt(startSec)}","${fmt(endSec)}",female,Sreymom,high,"អត្ថបទថ្មី ភាគ ${i}"`);
    }

    const { status, data } = await postJson(baseUrl, '/api/dubbing/import-gender-csv', {
      seriesId,
      fileContent: partialCsvRows.join('\n'),
      autoExpandFullCsv: true,
    });

    assert.equal(status, 200);
    assert.equal(data.success, true);
    assert.equal(data.totalEpisodes, 150);
    assert.equal(data.updatedCount, 24);
    assert.equal(data.matchedEpisodesCount, 24);
    assert.equal(data.replacedCount, 24);
    assert.equal(data.unmatchedCount, 126);
    assert.equal(data.unmatchedEpisodes.length, 126);
    assert.equal(data.unmatchedEpisodes[0].episodeId, 'ep_25');
    assert.equal(data.unmatchedEpisodes[0].reasonCode, 'csv_ended_before_episode');
    assert.ok(data.unmatchedEpisodes[0].reason.includes('CSV timeline ends'), `Expected clear reason, got: ${data.unmatchedEpisodes[0].reason}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test('Subset episodeIds (ep_58, ep_59) with autoExpandFullCsv=false and multi-episode CSV without part column starts at ep_58 and leaves ep_1..ep_57 untouched', async () => {
  const { server, baseUrl } = await startTestServer();
  const seriesId = `test_subset_ep58_59_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);

  try {
    const episodes = [];
    for (let i = 1; i <= 59; i++) {
      episodes.push({
        id: `ep_${i}`,
        episodeNumber: i,
        title: `EP${i}`,
        duration: 60,
        status: 'translated',
        scriptData: {
          mode: 'fast_ocr',
          generationMode: 'fast_ocr',
          hasScript: true,
          totalSegments: 1,
          updatedAt: 1000,
          segments: [
            {
              id: 1,
              segmentId: 1,
              startSec: 1.0,
              endSec: 3.0,
              sourceStartSec: 1.0,
              sourceEndSec: 3.0,
              chineseText: `第${i}集台词`,
              textZh: `第${i}集台词`,
              khmerText: `អត្ថបទដើម ភាគ ${i}`,
              textKh: `អត្ថបទដើម ភាគ ${i}`,
              voiceGender: 'male',
              voiceId: 'km-KH-PisethNeural',
            },
          ],
        },
      });
    }

    saveSeriesMetadata({
      id: seriesId,
      title: 'Subset Selection Test',
      createdAt: Date.now() - 10000,
      episodes,
    });

    // Multi-episode CSV WITHOUT part/episode column, starting at 00:00:00 for ep_58 and 00:01:01 for ep_59
    const subsetCsv = [
      'cue,start,end,gender,voice,confidence,khmer_text',
      '1,"00:00:01,000","00:00:03,000",female,Sreymom,high,"អត្ថបទថ្មី EP58"',
      '2,"00:01:01,000","00:01:03,000",female,Sreymom,high,"អត្ថបទថ្មី EP59"',
    ].join('\n');

    const { status, data } = await postJson(baseUrl, '/api/dubbing/import-gender-csv', {
      seriesId,
      episodeIds: ['ep_58', 'ep_59'],
      autoExpandFullCsv: false,
      fileContent: subsetCsv,
    });

    assert.equal(status, 200);
    assert.equal(data.success, true);
    assert.equal(data.totalEpisodes, 2);
    assert.equal(data.updatedCount, 2);
    assert.equal(data.matchedEpisodesCount, 2);
    assert.equal(data.replacedCount, 2);
    assert.equal(data.unmatchedCount, 0);
    assert.deepEqual(data.unmatchedEpisodes, []);

    const reloaded = getSeriesMetadata(seriesId, { forceDisk: true });
    // ep_1..ep_57 completely untouched
    for (let i = 1; i <= 57; i++) {
      const ep = reloaded.episodes.find((e) => e.id === `ep_${i}`);
      assert.equal(ep.scriptData.segments[0].khmerText, `អត្ថបទដើម ភាគ ${i}`, `ep_${i} must remain untouched`);
      assert.equal(ep.scriptData.segments[0].voiceId, 'km-KH-PisethNeural', `ep_${i} voice must remain untouched`);
      assert.equal(ep.scriptData.genderCsvAppliedAt, undefined, `ep_${i} must not have genderCsvAppliedAt`);
    }

    // ep_58 & ep_59 updated from 00:00:00 -> ep_58, 00:01:01 -> ep_59
    const ep58 = reloaded.episodes.find((e) => e.id === 'ep_58');
    const ep59 = reloaded.episodes.find((e) => e.id === 'ep_59');
    assert.equal(ep58.scriptData.segments[0].khmerText, 'អត្ថបទថ្មី EP58');
    assert.equal(ep58.scriptData.segments[0].voiceId, 'km-KH-SreymomNeural');
    assert.equal(ep59.scriptData.segments[0].khmerText, 'អត្ថបទថ្មី EP59');
    assert.equal(ep59.scriptData.segments[0].voiceId, 'km-KH-SreymomNeural');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test('CSV boy_girl header parses gender without voice column and matched_existing backfills CN only when chinese_text is non-empty', async () => {
  const { server, baseUrl } = await startTestServer();
  const seriesId = `test_boy_girl_cn_backfill_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);

  try {
    // 1. Unit check: boy_girl header without voice column succeeds and resolves male/female
    const csvNoVoice = [
      'cue,episode,start,end,boy_girl,khmer_text,chinese_text',
      '1,1,"00:00:00,400","00:00:02,200",girl,"សូមអរគុណ","感谢各位世家的慷慨赞助"',
      '2,1,"00:00:02,500","00:00:04,000",boy,"បាទ អរគុណ",""',
    ].join('\n');
    const parsed = parseGenderCsvContent(csvNoVoice);
    assert.equal(parsed.success, true);
    assert.equal(parsed.cues.length, 2);
    assert.equal(parsed.cues[0].gender, 'female');
    assert.equal(parsed.cues[0].chineseText, '感谢各位世家的慷慨赞助');
    assert.equal(parsed.cues[1].gender, 'male');
    assert.equal(parsed.cues[1].chineseText, '');

    // 2. HTTP check: matched_existing backfills blank/stale CN and preserves existing CN when CSV chinese_text is empty
    saveSeriesMetadata({
      id: seriesId,
      title: 'Boy Girl & CN Backfill Test',
      createdAt: Date.now() - 10000,
      episodes: [
        {
          id: 'ep_1',
          episodeNumber: 1,
          title: 'EP1',
          duration: 10,
          status: 'translated',
          scriptData: {
            mode: 'fast_ocr',
            hasScript: true,
            totalSegments: 2,
            updatedAt: 1000,
            segments: [
              {
                id: 1,
                segmentId: 1,
                startSec: 0.4,
                endSec: 2.2,
                chineseText: '',
                originalChineseText: '',
                originalText: '',
                original: '',
                textZh: '',
                khmerText: 'អត្ថបទចាស់ 1',
                textKh: 'អត្ថបទចាស់ 1',
                voiceGender: 'male',
                voiceId: 'km-KH-PisethNeural',
              },
              {
                id: 2,
                segmentId: 2,
                startSec: 2.5,
                endSec: 4.0,
                chineseText: '保留原有中文',
                originalChineseText: '保留原有中文',
                originalText: '保留原有中文',
                original: '保留原有中文',
                textZh: '保留原有中文',
                khmerText: 'អត្ថបទចាស់ 2',
                textKh: 'អត្ថបទចាស់ 2',
                voiceGender: 'female',
                voiceId: 'km-KH-SreymomNeural',
              },
            ],
          },
        },
      ],
    });

    const { status, data } = await postJson(baseUrl, '/api/dubbing/import-gender-csv', {
      seriesId,
      episodeIds: ['ep_1'],
      fileContent: csvNoVoice,
    });
    assert.equal(status, 200);
    assert.equal(data.success, true);

    const reloaded = getSeriesMetadata(seriesId, { forceDisk: true });
    const [seg1, seg2] = reloaded.episodes[0].scriptData.segments;

    // Seg 1: girl -> Sreymom, CN backfilled across all 5 aliases
    assert.equal(seg1.voiceGender, 'female');
    assert.equal(seg1.voiceId, 'km-KH-SreymomNeural');
    assert.equal(seg1.originalChineseText, '感谢各位世家的慷慨赞助');
    assert.equal(seg1.chineseText, '感谢各位世家的慷慨赞助');
    assert.equal(seg1.originalText, '感谢各位世家的慷慨赞助');
    assert.equal(seg1.original, '感谢各位世家的慷慨赞助');
    assert.equal(seg1.textZh, '感谢各位世家的慷慨赞助');

    // Seg 2: boy -> Piseth, existing CN preserved because CSV chinese_text is empty
    assert.equal(seg2.voiceGender, 'male');
    assert.equal(seg2.voiceId, 'km-KH-PisethNeural');
    assert.equal(seg2.originalChineseText, '保留原有中文');
    assert.equal(seg2.chineseText, '保留原有中文');
    assert.equal(seg2.textZh, '保留原有中文');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});
