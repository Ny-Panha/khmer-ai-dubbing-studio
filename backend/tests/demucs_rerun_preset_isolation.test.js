const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;

const audioSeparationService = require('../services/audioSeparationService');

test('Demucs Re-run & Preset Isolation: progress isolation, batch force=true, and wiring checks', async (t) => {
  await t.test('1. getSeparationProgress rejects mismatched separationPreset and jobId', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_sep_iso_'));
    const wavPath = path.join(tmpDir, 'ep_iso_test.wav');
    spawnSync(ffmpegPath, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-ac', '2', '-ar', '44100', wavPath,
    ], { stdio: 'ignore', windowsHide: true });

    try {
      const res1 = await audioSeparationService.separateAudio({
        audioPath: wavPath,
        seriesId: 'series_iso',
        episodeId: 'ep_1',
        separationPreset: 'ffmpeg_fast',
        jobId: 'job_fast_1',
        force: true,
      });
      assert.equal(res1.status, 'success');
      assert.equal(res1.separationPreset, 'ffmpeg_fast');

      const matchProg = audioSeparationService.getSeparationProgress(wavPath, {
        seriesId: 'series_iso',
        episodeId: 'ep_1',
        separationPreset: 'ffmpeg_fast',
        jobId: 'job_fast_1',
      });
      assert.ok(matchProg, 'Matching preset & jobId should return progress');
      assert.equal(matchProg.status, 'completed');

      const wrongPresetProg = audioSeparationService.getSeparationProgress(wavPath, {
        seriesId: 'series_iso',
        episodeId: 'ep_1',
        separationPreset: 'fight_sfx',
      });
      assert.equal(wrongPresetProg, null, 'Mismatched separationPreset must NOT return stale completed progress');

      const wrongJobProg = audioSeparationService.getSeparationProgress(wavPath, {
        seriesId: 'series_iso',
        episodeId: 'ep_1',
        separationPreset: 'ffmpeg_fast',
        jobId: 'job_other_999',
      });
      assert.equal(wrongJobProg, null, 'Mismatched jobId must NOT return stale completed progress');
      assert.equal(res1.cacheModelKey, 'ffmpeg_fast', 'Result must return actual cacheModelKey provenance');
      assert.equal(res1.jobId, 'job_fast_1', 'Result must return actual jobId provenance');

      // Strict disk recovery must NEVER fall back to another preset when explicit preset is missing
      const strictMissing = audioSeparationService.findAnyCachedSeparationDir(wavPath, 'fight_sfx', { strict: true });
      assert.equal(strictMissing.modelKey, 'htdemucs_fight_sfx');
      assert.equal(strictMissing.separationPreset, 'fight_sfx');
      assert.equal(fs.existsSync(path.join(strictMissing.cacheDir, 'no_vocals.wav')), false, 'Strict fight_sfx lookup must not fall back to cached ffmpeg_fast/turbo');
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await t.test('2. Batch Re-run with force=true processes multiple completed episodes without skipping', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_batch_rerun_'));
    const epPaths = ['ep_1', 'ep_2'].map((id) => {
      const p = path.join(tmpDir, `${id}.wav`);
      spawnSync(ffmpegPath, [
        '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2.5',
        '-ac', '2', '-ar', '44100', p,
      ], { stdio: 'ignore', windowsHide: true });
      return { id, p };
    });

    try {
      // Initial run (creates cache)
      for (const ep of epPaths) {
        const r = await audioSeparationService.separateAudio({
          audioPath: ep.p,
          seriesId: 'series_batch_rerun',
          episodeId: ep.id,
          separationPreset: 'ffmpeg_fast',
          force: false,
        });
        assert.equal(r.status, 'success');
      }
      // Re-run with force=true must NOT return isCached: true
      for (const ep of epPaths) {
        const r = await audioSeparationService.separateAudio({
          audioPath: ep.p,
          seriesId: 'series_batch_rerun',
          episodeId: ep.id,
          separationPreset: 'ffmpeg_fast',
          force: true,
        });
        assert.equal(r.status, 'success');
        assert.equal(r.isCached, false, `${ep.id} with force=true must re-run instead of returning cache`);
      }
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await t.test('3. Frontend & Backend wiring preserves preset isolation, Re-run all selected, and metadata refresh', () => {
    const focusBar = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/BatchStageFocusBar.jsx'), 'utf8');
    const runner = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js'), 'utf8');
    const audioApi = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/services/api/audioApi.js'), 'utf8');
    const videoRoutes = fs.readFileSync(path.resolve(__dirname, '../routes/videoRoutes.js'), 'utf8');
    const batchExport = fs.readFileSync(path.resolve(__dirname, '../services/batchExportService.js'), 'utf8');

    assert.match(focusBar, /data-testid="top-btn-reclean-bgm"[\s\S]*?runSequentialStep\('clean_bgm', effectiveTargetEpisodes, \{ \.\.\.effectiveSetupOptions, force: true \}\)/);
    assert.match(runner, /getSeparationProgressApi\(videoRef,[\s\S]*?separationPreset,[\s\S]*?jobId: sepJobId/);
    assert.match(runner, /getSeparationStatusApi\(videoRef,[\s\S]*?separationPreset/);
    assert.match(runner, /await refreshSeries\(\)/);
    assert.match(audioApi, /if \(separationPreset\) params\.set\('separationPreset', separationPreset\)/);
    assert.match(videoRoutes, /epBgmMatchesPreset/);
    assert.match(batchExport, /presetMatchesBatch/);

    // P0: Authoritative queue state shrinks queuedEpIds and tracks completedEpIds
    const runnerCtx = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx'), 'utf8');
    const epCard = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/BatchEpisodeCard.jsx'), 'utf8');
    const ffmpegSvc = fs.readFileSync(path.resolve(__dirname, '../services/ffmpegService.js'), 'utf8');
    const routeHelpers = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/geminiRouteHelpers.js'), 'utf8');

    assert.match(runnerCtx, /const remainingEpIds = queue\.slice\(idx \+ 1\)\.map/);
    assert.match(runnerCtx, /completedEpIds:\s*\[\.\.\.completedEpIds\]/);
    assert.match(epCard, /isCompletedVoiceRunnerEp/);
    assert.match(routeHelpers, /export function resolveEpisodeBgmForPreset/);
    assert.match(ffmpegSvc, /Rendering cancelled to prevent original Chinese dialogue leak/);

    const selectors = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/gemini-route/utils/geminiRouteSelectors.js'), 'utf8');
    const modal =
      fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/GeminiRouteModal.jsx'), 'utf8') +
      '\n' +
      fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/gemini-route/useEpisodeQueueView.js'), 'utf8');
    assert.match(selectors, /selectCompletedDemucsCount\(episodes = \[\], completedDemucsEpIds = null, demucsLiveStats = null, separationPreset = null\)/);
    assert.match(modal, /selectCompletedDemucsCount\(episodes, completedDemucsEpIds, demucsLiveStats, separationPreset\)/);
  });

  await t.test('5. analyzeBatchExportPlan executes without ReferenceError and resolves distinct preset stems', () => {
    const { analyzeBatchExportPlan } = require('../services/batchExportService');
    const uploadsDir = path.resolve(__dirname, '../uploads');
    const tmpDir = fs.mkdtempSync(path.join(uploadsDir, '_tmp_batch_plan_test_'));
    const vid = path.join(tmpDir, 'ep1.mp4');
    const master = path.join(tmpDir, 'master.mp3');
    const turboStem = path.join(tmpDir, 'turbo_no_vocals.wav');
    const fightStem = path.join(tmpDir, 'fight_no_vocals.wav');
    fs.writeFileSync(vid, 'v');
    fs.writeFileSync(master, 'm');
    fs.writeFileSync(turboStem, 't');
    fs.writeFileSync(fightStem, 'f');

    try {
      const relUrl = (p) => '/uploads/' + path.relative(uploadsDir, p).replace(/\\/g, '/');
      const series = {
        id: 'test_batch_plan_iso',
        episodes: [
          {
            id: 'ep_1',
            episodeNumber: 1,
            videoFile: relUrl(vid),
            fullAudioUrl: relUrl(master),
            separationPreset: 'turbo',
            cleanBgmPath: turboStem,
            separationArtifacts: {
              turbo: { cleanBgmPath: turboStem },
              fight_sfx: { cleanBgmPath: fightStem },
            },
          },
        ],
      };
      const planTurbo = analyzeBatchExportPlan({ series, episodeIds: ['ep_1'], allowOriginalAudio: true, exportOptions: { fightSfxOnly: false, separationPreset: 'turbo' } });
      const planFight = analyzeBatchExportPlan({ series, episodeIds: ['ep_1'], allowOriginalAudio: true, exportOptions: { fightSfxOnly: true, separationPreset: 'fight_sfx' } });
      assert.equal(planTurbo.eligible.length, 1);
      assert.equal(planFight.eligible.length, 1);
      assert.equal(planTurbo.eligible[0].separatedBgPreset, 'turbo');
      assert.equal(planFight.eligible[0].separatedBgPreset, 'fight_sfx');
      assert.notEqual(planTurbo.eligible[0].separatedBgAudioPath, planFight.eligible[0].separatedBgAudioPath);
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await t.test('4. ffmpegService rejects when enableDemucs=true and separated stem is missing (never falls back to [0:a])', async () => {
    const { renderDubbedVideoWithDucking } = require('../services/ffmpegService');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_no_fallback_'));
    const vid = path.join(tmpDir, 'src.mp4');
    const segAudio = path.join(tmpDir, 'seg.wav');
    const outVid = path.join(tmpDir, 'out.mp4');
    spawnSync(ffmpegPath, [
      '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-c:a', 'aac', '-shortest', vid,
    ], { stdio: 'ignore', windowsHide: true });
    spawnSync(ffmpegPath, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=1', '-ac', '2', '-ar', '44100', segAudio,
    ], { stdio: 'ignore', windowsHide: true });

    try {
      await assert.rejects(
        () => renderDubbedVideoWithDucking({
          inputVideoPath: vid,
          segments: [{ id: 1, audioPath: segAudio, startSec: 0, endSec: 1 }],
          outputVideoPath: outVid,
          soundMode: 'ducking',
          enableDemucs: false,
          fightSfxOnly: false,
          separatedBgAudioPath: path.join(tmpDir, 'missing_no_vocals.wav'),
          bgVolume: 0.25,
        }).then(() => { throw new Error('expected_test_marker'); }),
        /expected_test_marker/
      );
      await assert.rejects(
        () => renderDubbedVideoWithDucking({
          inputVideoPath: vid,
          segments: [{ id: 1, audioPath: segAudio, startSec: 0, endSec: 1 }],
          outputVideoPath: outVid,
          soundMode: 'ducking',
          enableDemucs: true,
          fightSfxOnly: true,
          enableCustomBgm: true,
          customBgmPath: segAudio,
          separatedBgAudioPath: path.join(tmpDir, 'missing_fight_sfx.wav'),
          bgVolume: 0.25,
        }),
        /Fight SFX.*stem is missing|AI Vocal Separation/i
      );
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });
});
