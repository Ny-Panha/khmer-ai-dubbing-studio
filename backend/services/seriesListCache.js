const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');
const { createHash } = require('node:crypto');
const {
  getProjectsDir,
  sanitizeProjectName,
} = require('./episode/episodeLocking');
const {
  getSeriesCacheStampAsync,
  readSeriesManifestAsync,
} = require('./episode/episodeStorageAsync');
const { buildSeriesSummary } = require('./episode/episodeSummary');

const gzipAsync = promisify(zlib.gzip);

// Per-projectsDir in-memory cache state so isolated test projectsDirs never collide
const dirCacheStates = new Map();

function normalizeProjectsDir(projectsDir) {
  return path.resolve(projectsDir || getProjectsDir());
}

function getOrCreateDirState(projectsDir) {
  const key = normalizeProjectsDir(projectsDir);
  let state = dirCacheStates.get(key);
  if (!state) {
    state = {
      projectsDir: key,
      dirty: true,
      generation: 0,
      summaryEntry: null, // { etag, series, rawBuf, gzBuf, builtAt }
      perSeriesSummaryCache: new Map(), // seriesId -> { stamp, summary }
      inFlightBuild: null,
      watcher: null,
      watchInitialized: false,
    };
    dirCacheStates.set(key, state);
  }
  return state;
}

function ensureProjectsWatcher(state) {
  if (state.watchInitialized) return;
  state.watchInitialized = true;
  try {
    if (!fs.existsSync(state.projectsDir)) return;
    const watcher = fs.watch(state.projectsDir, { persistent: false }, (_eventType, filename) => {
      state.dirty = true;
      state.generation += 1;
      if (filename) {
        const cleanId = sanitizeProjectName(String(filename));
        state.perSeriesSummaryCache.delete(cleanId);
        state.perSeriesSummaryCache.delete(String(filename));
      }
    });
    if (typeof watcher.unref === 'function') {
      watcher.unref();
    }
    watcher.on('error', () => {
      try { watcher.close(); } catch (_) {}
      state.watcher = null;
      state.watchInitialized = false;
    });
    state.watcher = watcher;
  } catch (_) {
    // Non-fatal on restricted/missing directories; mutation hooks & ?refresh=1 still invalidate
  }
}

/**
 * Invalidate the in-memory series list cache.
 * Called on mutations (create/rename/delete/sync/save) or externally by tests.
 */
function invalidateSeriesListCache(seriesId = null, projectsDir = null) {
  const targets = projectsDir
    ? [dirCacheStates.get(normalizeProjectsDir(projectsDir))].filter(Boolean)
    : Array.from(dirCacheStates.values());

  for (const state of targets) {
    state.dirty = true;
    state.generation += 1;
    if (seriesId) {
      const raw = String(seriesId);
      const clean = sanitizeProjectName(raw);
      state.perSeriesSummaryCache.delete(raw);
      state.perSeriesSummaryCache.delete(clean);
    } else {
      state.perSeriesSummaryCache.clear();
    }
  }
}

/**
 * Build or return the cached summary list for GET /api/series?summary=1.
 * Cache hit: 0 disk syscalls (<1ms RAM response).
 * Cache miss / dirty: incremental per-series stamp check so unchanged series skip readFile + JSON.parse.
 */
async function getSeriesListSummaryCached({ projectsDir = null, forceRefresh = false } = {}) {
  const resolvedDir = normalizeProjectsDir(projectsDir);
  const state = getOrCreateDirState(resolvedDir);
  ensureProjectsWatcher(state);

  if (!forceRefresh && !state.dirty && state.summaryEntry) {
    return { ...state.summaryEntry, cacheHit: true };
  }

  if (forceRefresh) {
    state.dirty = true;
    state.generation += 1;
    state.perSeriesSummaryCache.clear();
  }

  if (state.inFlightBuild && !forceRefresh) {
    const built = await state.inFlightBuild;
    return { ...built, cacheHit: false };
  }

  const buildGen = state.generation;
  const buildPromise = (async () => {
    let entries;
    try {
      entries = await fs.promises.readdir(resolvedDir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') {
        const emptyPayload = { success: true, series: [] };
        const rawBuf = Buffer.from(JSON.stringify(emptyPayload), 'utf8');
        const etag = 'W/"' + createHash('sha1').update('summary:empty').digest('base64url') + '"';
        const entry = { etag, series: [], rawBuf, gzBuf: null, builtAt: Date.now() };
        if (state.generation === buildGen) {
          state.summaryEntry = entry;
          state.perSeriesSummaryCache.clear();
          state.dirty = false;
        }
        return entry;
      }
      throw err;
    }

    ensureProjectsWatcher(state);

    const dirNames = entries
      .filter((ent) => ent.isDirectory() && !/^_?tmp_/i.test(ent.name))
      .map((ent) => ent.name)
      .sort((a, b) => a.localeCompare(b));

    const activeSet = new Set(dirNames);
    for (const cachedKey of Array.from(state.perSeriesSummaryCache.keys())) {
      if (!activeSet.has(cachedKey)) {
        state.perSeriesSummaryCache.delete(cachedKey);
      }
    }

    const stamps = await Promise.all(
      dirNames.map((name) => getSeriesCacheStampAsync(name, { projectsDir: resolvedDir }))
    );

    const compositeEtag =
      'W/"' +
      createHash('sha1')
        .update('summary:' + stamps.join('|'))
        .digest('base64url') +
      '"';

    if (!forceRefresh && state.summaryEntry && state.summaryEntry.etag === compositeEtag) {
      if (state.generation === buildGen) {
        state.dirty = false;
      }
      return state.summaryEntry;
    }

    const seriesList = await Promise.all(
      dirNames.map(async (name, idx) => {
        const stamp = stamps[idx];
        const prevCached = !forceRefresh ? state.perSeriesSummaryCache.get(name) : null;
        if (prevCached && prevCached.stamp === stamp) {
          return prevCached.summary;
        }
        const meta = await readSeriesManifestAsync(name, { projectsDir: resolvedDir });
        if (!meta || !meta.id) {
          state.perSeriesSummaryCache.set(name, { stamp, summary: null });
          return null;
        }
        const summary = buildSeriesSummary(meta, { includeGlossary: false });
        state.perSeriesSummaryCache.set(name, { stamp, summary });
        return summary;
      })
    );

    const filtered = seriesList.filter(Boolean);
    const payload = { success: true, series: filtered };
    const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    const gzBuf = rawBuf.length >= 16384 ? await gzipAsync(rawBuf, { level: 1 }) : null;

    const entry = {
      etag: compositeEtag,
      series: filtered,
      rawBuf,
      gzBuf,
      builtAt: Date.now(),
    };
    if (state.generation === buildGen) {
      state.summaryEntry = entry;
      state.dirty = false;
    }
    return entry;
  })();

  state.inFlightBuild = buildPromise;
  try {
    const built = await buildPromise;
    return { ...built, cacheHit: false };
  } finally {
    if (state.inFlightBuild === buildPromise) {
      state.inFlightBuild = null;
    }
  }
}

function closeAllSeriesListWatchers() {
  for (const state of dirCacheStates.values()) {
    if (state.watcher) {
      try { state.watcher.close(); } catch (_) {}
      state.watcher = null;
      state.watchInitialized = false;
    }
  }
}

module.exports = {
  getSeriesListSummaryCached,
  invalidateSeriesListCache,
  closeAllSeriesListWatchers,
};
