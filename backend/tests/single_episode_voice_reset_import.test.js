const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('runSingleVoice imports and calls resetEpisodeStateApi for forced voice regeneration', () => {
  const runnerSource = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js'),
    'utf8'
  );
  const apiImports = runnerSource.match(
    /import\s*\{([\s\S]*?)\}\s*from\s*['"]\.\.\/\.\.\/services\/api['"]/
  );
  assert.ok(apiImports, 'singleEpisodeRunners must import frontend API helpers');
  assert.match(apiImports[1], /\bresetEpisodeStateApi\b/);

  const voiceRunnerStart = runnerSource.indexOf('export async function runSingleVoice');
  const nextRunnerStart = runnerSource.indexOf('export async function runSingleCleanBgm', voiceRunnerStart);
  const voiceRunner = runnerSource.slice(voiceRunnerStart, nextRunnerStart);
  assert.match(voiceRunner, /await resetEpisodeStateApi\(\{\s*seriesId,\s*episodeId:\s*ep\.id,\s*resetType:\s*'voice'\s*\}\)/);
});
