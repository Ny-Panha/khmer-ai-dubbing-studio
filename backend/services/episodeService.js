/**
 * Thin backward-compatible facade for Episode & Series metadata services.
 * All implementation lives in focused single-responsibility modules under `./episode/`.
 */
const {
  getNextAvailableEpisodeNumber,
  generateUniqueEpisodeId,
  createEpisode,
  sanitizeSeriesEpisodes,
} = require('../models/episodeModel');

const {
  ensureEpisodeDirectories,
  withSeriesMetadataLock,
  resetHydrationLogForTesting,
} = require('./episode/episodeLocking');

const {
  buildEpisodeSummary,
  buildSeriesSummary,
} = require('./episode/episodeSummary');

const {
  sanitizeRenderedVideoRef,
} = require('./episode/episodeHydration');

const {
  getSeriesMetadata,
  readSeriesMetadataAsync,
  readSeriesManifestAsync,
  readEpisodeMetadataAsync,
  saveSeriesMetadataAsync,
  getSeriesCacheStampAsync,
  getSeriesCacheStamp,
  saveSeriesMetadata,
  updateSeriesMetadata,
  updateSeriesMetadataAsync,
  updateEpisodeMetadataAsync,
} = require('./episode/episodeStorage');

const {
  persistEpisodeScriptData,
} = require('./episode/episodeScriptPersist');

const {
  persistEpisodeTimelineOperation,
} = require('./episode/episodeTimelineOps');

const {
  syncSeriesMetadataSafely,
} = require('./episode/episodeSync');

const {
  getInheritedVideoEditSettings,
  applyScopedVideoEditSettings,
} = require('./episode/episodeVideoSettings');

const {
  renameSeries,
  resolveUniqueSeriesFolderId,
  sanitizeSeriesFolderBaseName,
  rewriteSeriesIdReferences,
} = require('./episode/episodeSeriesRename');

const {
  createNewEpisode,
  deleteEpisode,
  deleteSeries,
  resetEpisodeState,
} = require('./episode/episodeCrud');

module.exports = {
  getNextAvailableEpisodeNumber,
  generateUniqueEpisodeId,
  createEpisode,
  sanitizeSeriesEpisodes,
  sanitizeRenderedVideoRef,
  ensureEpisodeDirectories,
  getSeriesMetadata,
  readSeriesMetadataAsync,
  readSeriesManifestAsync,
  readEpisodeMetadataAsync,
  saveSeriesMetadataAsync,
  getSeriesCacheStampAsync,
  getSeriesCacheStamp,
  buildEpisodeSummary,
  buildSeriesSummary,
  saveSeriesMetadata,
  updateSeriesMetadata,
  updateSeriesMetadataAsync,
  updateEpisodeMetadataAsync,
  withSeriesMetadataLock,
  persistEpisodeScriptData,
  persistEpisodeTimelineOperation,
  syncSeriesMetadataSafely,
  resetHydrationLogForTesting,
  createNewEpisode,
  deleteEpisode,
  deleteSeries,
  renameSeries,
  resolveUniqueSeriesFolderId,
  sanitizeSeriesFolderBaseName,
  rewriteSeriesIdReferences,
  resetEpisodeState,
  getInheritedVideoEditSettings,
  applyScopedVideoEditSettings,
};
