const express = require("express");
const fs = require("fs");
const path = require("path");
function extractStreamRequestScope(reqRelPath) {
  const norm = String(reqRelPath || "").replace(/\\/g, "/");
  const projMatch = norm.match(/(?:^|\/)projects\/([^/]+)(?:\/|$)/i);
  const epMatch = norm.match(/(?:^|\/)episodes\/([^/]+)(?:\/|$)/i);
  return {
    seriesId: projMatch?.[1] || null,
    episodeId: epMatch?.[1] || null,
  };
}

function isResolvedMediaMatchingRequestScope(reqRelPath, resolvedPath) {
  const reqScope = extractStreamRequestScope(reqRelPath);
  if (!reqScope.seriesId && !reqScope.episodeId) return true;
  const resScope = extractStreamRequestScope(safeDecodeURI(String(resolvedPath || "")));
  if (reqScope.seriesId && (!resScope.seriesId || sanitizeProjectName(resScope.seriesId) !== sanitizeProjectName(reqScope.seriesId))) {
    return false;
  }
  if (reqScope.episodeId && (!resScope.episodeId || sanitizeEpisodeId(resScope.episodeId) !== sanitizeEpisodeId(reqScope.episodeId))) {
    return false;
  }
  return true;
}

const { uploadsDir, safeDecodeURI, isSafeUploadPath, resolveMediaFileAsync, sanitizeProjectName, sanitizeEpisodeId } = require("../utils/pathUtils");

const router = express.Router();
const VIDEO_CHUNK_SIZE = 4 * 1024 * 1024;
const WAV_CHUNK_SIZE = 1 * 1024 * 1024;

function isImmutableSegmentAudio(filePath) {
  const fileName = path.basename(filePath);
  return /\.mp3$/i.test(fileName) && (
    /^(?:ep_[a-z0-9_-]+_)?seg_[a-z0-9_-]+_[a-z0-9_-]+_(?:voice|thought|raw)_[a-f0-9]{8}\.mp3$/i.test(fileName) ||
    /^segment_[a-z0-9_-]+_speed_[0-9]+(?:\.[0-9]+)?_[0-9]+\.mp3$/i.test(fileName)
  );
}

function getMediaCacheControl(filePath, isStreamedMedia) {
  if (isStreamedMedia) return "no-store";
  if (path.extname(filePath).toLowerCase() === ".mp3" && isImmutableSegmentAudio(filePath)) {
    return "public, max-age=31536000, immutable";
  }
  return "public, max-age=3600";
}

router.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Range, If-None-Match, If-Modified-Since, Cache-Control, Pragma");
  res.setHeader("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length");
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Max-Age", "86400");
    return res.sendStatus(204);
  }
  next();
});

// Resilient Media Streamer for /uploads (Prevents HTTP 416 Range Not Satisfiable crashes during live playback & regeneration)
router.get(/^\/(.+\.(?:mp3|wav|ogg|m4a|aac|mp4|webm|mov))$/i, async (req, res, next) => {
  try {
  const rawParam = req.params[0] || "";
  const reqRelPath = safeDecodeURI(rawParam);
  if (!reqRelPath || reqRelPath.includes("\0")) {
    return res.status(400).send("Invalid path");
  }

  // Pre-containment validation: resolve against uploads root
  const directPath = path.resolve(uploadsDir, reqRelPath);
  if (!isSafeUploadPath(directPath, uploadsDir)) {
    return res.status(403).send("Forbidden: Access denied");
  }

  let filePath = directPath;
  let stat;
  try { stat = await fs.promises.stat(filePath); } catch (err) {
    if (err.code !== "ENOENT") return next(err);
  }
  if (!stat || !stat.isFile()) {
    let resolved;
    const reqScope = extractStreamRequestScope(reqRelPath);
    try { resolved = await resolveMediaFileAsync(reqRelPath, reqScope); } catch (err) { return next(err); }
    let resolvedStat = null;
    if (resolved) {
      try { resolvedStat = await fs.promises.stat(resolved); } catch (err) {
        if (err.code !== "ENOENT") return next(err);
      }
    }
    if (resolved && resolvedStat?.isFile() && isResolvedMediaMatchingRequestScope(reqRelPath, resolved)) {
      if (!isSafeUploadPath(resolved, uploadsDir)) {
        return res.status(403).send("Forbidden: Access denied");
      }
      filePath = resolved;
      stat = resolvedStat;
    } else {
      return next();
    }
  }

  // Canonical containment check on final file
  if (!isSafeUploadPath(filePath, uploadsDir)) {
    return res.status(403).send("Forbidden: Access denied");
  }

  const fileSize = stat.size;
  const ext = path.extname(filePath).toLowerCase();
  const mimeTypes = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
  };
  const contentType = mimeTypes[ext] || "application/octet-stream";
  const isVideo = ext === ".mp4" || ext === ".webm" || ext === ".mov";
  const isSelectiveWav = path.basename(filePath).toLowerCase() === "selective_clean_bgm.wav";
  const isLargeWav = ext === ".wav" && (fileSize > 4 * 1024 * 1024 || isSelectiveWav);
  const isStreamedMedia = isVideo || isLargeWav;
  const etag = `"${fileSize.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const lastModified = stat.mtime.toUTCString();
  // Disable HTTP caching for streamed ranges: Chromium can stall range reads while
  // multiple requests contend for the same cached media entry.
  const baseHeaders = isStreamedMedia
    ? {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
      }
    : (path.extname(filePath).toLowerCase() === ".mp3" && isImmutableSegmentAudio(filePath)
      ? {
          "Content-Type": contentType,
          "Accept-Ranges": "bytes",
          "ETag": etag,
          "Last-Modified": lastModified,
          "Cache-Control": "public, max-age=31536000, immutable",
        }
      : {
          "Content-Type": contentType,
          "Accept-Ranges": "bytes",
          "ETag": etag,
          "Last-Modified": lastModified,
          "Cache-Control": "public, max-age=3600",
        });

  res.setHeader("Accept-Ranges", "bytes");

  // If file is 0 bytes (e.g. freshly created)
  if (fileSize === 0) {
    res.writeHead(200, {
      ...baseHeaders,
      "Content-Length": 0,
    });
    return res.end();
  }

  // Helper: always destroy file read streams immediately when client disconnects or response closes
  const pipeFileStream = (fileStream) => {
    const destroyStream = () => {
      if (!fileStream.destroyed) {
        fileStream.destroy();
      }
    };
    req.on('aborted', destroyStream);
    req.on('close', () => {
      if (req.aborted || res.destroyed || !req.complete) {
        destroyStream();
      }
    });
    res.on('close', () => {
      if (!fileStream.destroyed) fileStream.destroy();
    });
    res.on('error', destroyStream);
    fileStream.on('error', () => {
      destroyStream();
      if (!res.headersSent) {
        res.status(500).end();
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    return fileStream.pipe(res);
  };

  const range = req.headers.range;
  if (!range) {
    if (!isStreamedMedia && req.headers["if-none-match"] === etag) {
      res.writeHead(304, baseHeaders);
      return res.end();
    }
    res.writeHead(200, {
      ...baseHeaders,
      "Content-Length": fileSize,
    });
    if (req.method === "HEAD") return res.end();
    const fileStream = fs.createReadStream(filePath);
    return pipeFileStream(fileStream);
  }

  const parts = range.replace(/bytes=/, "").split("-");
  let start;
  let end;
  const isSuffixRange = parts[0] === "" && Boolean(parts[1]);
  if (isSuffixRange) {
    const suffixLength = parseInt(parts[1], 10);
    if (!isNaN(suffixLength) && suffixLength > 0) {
      start = Math.max(0, fileSize - suffixLength);
      end = fileSize - 1;
    } else {
      start = NaN;
      end = fileSize - 1;
    }
  } else {
    start = parseInt(parts[0], 10);
    end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
  }

  if (isNaN(start) || start >= fileSize || start < 0) {
    // Video range requests past EOF (e.g. Chromium seeking near file tail) MUST receive 416
    // rather than a full 200 restart from byte 0, which resets Chromium's video decoder to 0s.
    if (isVideo && !isNaN(start) && (start >= fileSize || start < 0)) {
      res.setHeader("Content-Range", `bytes */${fileSize}`);
      return res.status(416).end();
    }
    res.writeHead(200, {
      ...baseHeaders,
      "Content-Length": fileSize,
    });
    if (req.method === "HEAD") return res.end();
    const fileStream = fs.createReadStream(filePath);
    return pipeFileStream(fileStream);
  }

  // Keep open-ended media ranges small so concurrent narration requests can use available sockets.
  let effectiveEnd = isNaN(end) ? fileSize - 1 : end;
  if (!parts[1] && isVideo) {
    effectiveEnd = Math.min(start + VIDEO_CHUNK_SIZE - 1, fileSize - 1);
  } else if (!parts[1] && isLargeWav) {
    effectiveEnd = Math.min(start + WAV_CHUNK_SIZE - 1, fileSize - 1);
  }
  const clampedEnd = Math.min(effectiveEnd, fileSize - 1);
  if (clampedEnd < start) {
    res.setHeader("Content-Range", `bytes */${fileSize}`);
    return res.status(416).end();
  }
  const chunksize = (clampedEnd - start) + 1;

  res.writeHead(206, {
    ...baseHeaders,
    "Content-Range": `bytes ${start}-${clampedEnd}/${fileSize}`,
    "Content-Length": chunksize,
  });

  if (req.method === "HEAD") return res.end();

  const fileStream = fs.createReadStream(filePath, { start, end: clampedEnd });
  pipeFileStream(fileStream);
  } catch (err) {
    return next(err);
  }
});

const IMAGE_EXT_REGEX = /\.(?:jpe?g|png|webp|gif|svg|avif)$/i;
const IMAGE_CACHE_CONTROL = "public, max-age=86400";
const ALLOWED_UPLOAD_SERVE_EXT_REGEX = /\.(?:mp4|mov|mkv|webm|mp3|wav|ogg|m4a|aac|jpe?g|png|webp|gif|svg|avif|srt|vtt|ass)$/i;
const BLOCKED_INTERNAL_UPLOAD_PATH_REGEX = /(?:^|\/)(?:_cookies|cache|srt_jobs)(?:\/|$)/i;

function isAllowedPublicUploadAsset(reqRelPath) {
  const norm = String(reqRelPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm || norm.includes("\0")) return false;
  if (BLOCKED_INTERNAL_UPLOAD_PATH_REGEX.test(norm)) return false;
  return ALLOWED_UPLOAD_SERVE_EXT_REGEX.test(norm);
}

// Guard static & fallback routes: only serve allowlisted media/image/subtitle assets, never cookies or internal JSONs
router.use((req, res, next) => {
  const decoded = safeDecodeURI(req.path || "").replace(/^\/+/, "");
  if (!decoded || !isAllowedPublicUploadAsset(decoded)) {
    return res.status(403).send("Forbidden: Access denied");
  }
  const directPath = path.resolve(uploadsDir, decoded);
  if (!isSafeUploadPath(directPath, uploadsDir)) {
    return res.status(403).send("Forbidden: Access denied");
  }
  return next();
});

// Standard static files middleware (cache posters/thumbnails/images for 24h so UI never floods revalidation requests)
router.use(express.static(uploadsDir, {
  dotfiles: "deny",
  setHeaders: (res, servedPath) => {
    if (IMAGE_EXT_REGEX.test(servedPath)) {
      res.setHeader("Cache-Control", IMAGE_CACHE_CONTROL);
    }
  },
}));

// Fallback resolver: if direct path is not found by express.static, search with resolveMediaFile
router.get("/*", async (req, res, next) => {
  try {
  const rawParam = req.params[0] || "";
  const reqRelPath = safeDecodeURI(rawParam);
  if (!reqRelPath || reqRelPath.includes("\0")) return next();

  const directPath = path.resolve(uploadsDir, reqRelPath);
  if (!isSafeUploadPath(directPath, uploadsDir)) {
    return res.status(403).send("Forbidden: Access denied");
  }

  let directStat = null;
  try { directStat = await fs.promises.stat(directPath); } catch (err) {
    if (err.code !== "ENOENT") return next(err);
  }
  if (directStat?.isFile()) {
    if (IMAGE_EXT_REGEX.test(directPath)) {
      res.setHeader("Cache-Control", IMAGE_CACHE_CONTROL);
    }
    return res.sendFile(directPath);
  }

  let resolved;
  try { resolved = await resolveMediaFileAsync(reqRelPath, extractStreamRequestScope(reqRelPath)); } catch (err) { return next(err); }
  if (resolved && isResolvedMediaMatchingRequestScope(reqRelPath, resolved)) {
    if (!isSafeUploadPath(resolved, uploadsDir)) {
      return res.status(403).send("Forbidden: Access denied");
    }
    let resolvedStat = null;
    try { resolvedStat = await fs.promises.stat(resolved); } catch (err) {
      if (err.code !== "ENOENT") return next(err);
    }
    if (resolvedStat?.isFile()) {
      if (IMAGE_EXT_REGEX.test(resolved)) {
        res.setHeader("Cache-Control", IMAGE_CACHE_CONTROL);
      }
      return res.sendFile(resolved);
    }
  }
  next();
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
module.exports.getMediaCacheControl = getMediaCacheControl;
module.exports.VIDEO_CHUNK_SIZE = VIDEO_CHUNK_SIZE;
module.exports.WAV_CHUNK_SIZE = WAV_CHUNK_SIZE;

