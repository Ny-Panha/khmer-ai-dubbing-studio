const assert = require('node:assert/strict');
const test = require('node:test');
const { getMediaCacheControl } = require('../middleware/mediaStream');

test('caches generated segment MP3s immutably without changing mutable media caching', () => {
  assert.equal(
    getMediaCacheControl('/uploads/ep_1_seg_48_km-KH-PisethNeural_voice_ab12cd34.mp3', false),
    'public, max-age=31536000, immutable'
  );
  assert.equal(
    getMediaCacheControl('/uploads/projects/series/episodes/ep_1/audio/segment_48_speed_1.2000_1700000000000.mp3', false),
    'public, max-age=31536000, immutable'
  );
  assert.equal(getMediaCacheControl('/uploads/full_audio.mp3', false), 'public, max-age=3600');
  assert.equal(getMediaCacheControl('/uploads/video.mp4', true), 'no-store');
});
