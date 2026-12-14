/**
 * Thin backward-compatible router facade for Audio, TTS, Speed, Auto-Fit, and Clean BGM endpoints.
 * All route handlers live in focused single-responsibility modules under `./audio/`.
 */
const express = require("express");
const { doesSegmentNeedTts } = require("./audio/audioHelpers");
const { registerAudioWaveformAndSyncRoutes } = require("./audio/audioWaveformAndSyncRoutes");
const { registerAudioSpeedAndAutoFitRoutes } = require("./audio/audioSpeedAndAutoFitRoutes");
const { registerTtsGenerateRoutes } = require("./audio/ttsGenerateRoutes");
const { registerAudioSeparationRoutes } = require("./audio/audioSeparationRoutes");
const { registerSpeakerGenderScanRoutes } = require("./audio/speakerGenderScanRoutes");

const router = express.Router();

// Register all sub-routes directly onto `router` to preserve exact route paths, middleware order,
// and direct `router.stack` inspection compatibility for existing tests.
registerAudioWaveformAndSyncRoutes(router);
registerAudioSpeedAndAutoFitRoutes(router);
registerTtsGenerateRoutes(router);
registerAudioSeparationRoutes(router);
registerSpeakerGenderScanRoutes(router);

router.doesSegmentNeedTts = doesSegmentNeedTts;

module.exports = router;
