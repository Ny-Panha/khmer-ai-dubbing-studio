const express = require("express");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { promisify } = require("util");
const gzipAsync = promisify(zlib.gzip);
const { uploadsDir, sanitizeProjectName, sanitizeEpisodeId, isSafeUploadPathAsync } = require("../utils/pathUtils");
const { prioritizeEpisodeVoiceBankMirrors } = require("../services/ttsService");
const {
  getSeriesCacheStampAsync,
  readSeriesMetadataAsync,
  readSeriesManifestAsync,
  readEpisodeMetadataAsync,
  buildSeriesSummary,
  updateSeriesMetadataAsync,
  withSeriesMetadataLock,
  syncSeriesMetadataSafely,
  persistEpisodeTimelineOperation,
  createNewEpisode,
  deleteEpisode,
  deleteSeries,
  renameSeries,
  resolveUniqueSeriesFolderId,
  resetEpisodeState,
  applyScopedVideoEditSettings,
} = require("../services/episodeService");
const { normalizeCustomOcrRegion } = require("../services/ocr/ocrRoiResolver");
const { registerSeriesSrtExportRoutes } = require("./seriesSrtExportRoutes");

const router = express.Router();
const waveformPeaksLocks = new Map();
const { createHash, randomBytes } = require("node:crypto");
const proxyPreview = require("../services/proxyPreviewService");
const sourceProxy = require("../services/sourceProxyService");
const { getSeriesListSummaryCached, invalidateSeriesListCache } = require("../services/seriesListCache");
const seriesScanSrtRoutes = require("./seriesScanSrtRoutes");

registerSeriesSrtExportRoutes(router);

async function pathExistsAsync(targetPath) {
  try {
    await fs.promises.access(targetPath);
    return true;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

// Small bounded response cache (keyed by ETag derived from disk mtime+size)
// Prevents re-running JSON.stringify + gzip on 40MB+ series payloads across repeat reads.
const MAX_SERIALIZED_CACHE_ENTRIES = 3;
const serializedResponseCache = new Map();

function putSerializedResponseCache(key, entry) {
  if (serializedResponseCache.has(key)) {
    serializedResponseCache.delete(key);
  }
  serializedResponseCache.set(key, entry);
  while (serializedResponseCache.size > MAX_SERIALIZED_CACHE_ENTRIES) {
    const oldestKey = serializedResponseCache.keys().next().value;
    serializedResponseCache.delete(oldestKey);
  }
}

function acceptsGzip(req) {
  const enc = String(req.headers["accept-encoding"] || "").toLowerCase();
  return enc.includes("gzip");
}

async function sendOptimizedJson(req, res, payloadOrBuilder, { etag = null, cacheKey = null } = {}) {
  if (etag) {
    res.set("ETag", etag);
    res.set("Cache-Control", "no-cache");
    if (req.get("If-None-Match") === etag) {
      return res.status(304).end();
    }
  }

  const wantsGzip = acceptsGzip(req);
  if (cacheKey && etag) {
    const cached = serializedResponseCache.get(cacheKey);
    if (cached && cached.etag === etag) {
      if (wantsGzip && cached.gzBuf) {
        res.set("Content-Type", "application/json; charset=utf-8");
        res.set("Content-Encoding", "gzip");
        res.set("Vary", "Accept-Encoding");
        return res.send(cached.gzBuf);
      }
      if (!wantsGzip && cached.rawBuf) {
        res.set("Content-Type", "application/json; charset=utf-8");
        res.set("Vary", "Accept-Encoding");
        return res.send(cached.rawBuf);
      }
    }
  }

  const payload = typeof payloadOrBuilder === "function" ? await payloadOrBuilder() : payloadOrBuilder;
  const rawBuf = Buffer.from(JSON.stringify(payload), "utf8");

  if (wantsGzip && rawBuf.length >= 16384) {
    const gzBuf = await gzipAsync(rawBuf, { level: 1 });
    if (cacheKey && etag) {
      putSerializedResponseCache(cacheKey, { etag, rawBuf, gzBuf });
    }
    res.set("Content-Type", "application/json; charset=utf-8");
    res.set("Content-Encoding", "gzip");
    res.set("Vary", "Accept-Encoding");
    return res.send(gzBuf);
  }

  if (cacheKey && etag) {
    putSerializedResponseCache(cacheKey, { etag, rawBuf, gzBuf: null });
  }
  res.set("Content-Type", "application/json; charset=utf-8");
  res.set("Vary", "Accept-Encoding");
  return res.send(rawBuf);
}

router.route("/:seriesId/episodes/:episodeId/source-proxy")
  .get(async (req, res) => {
    try {
      const immediate = req.query.immediate === "true" || req.query.immediate === "1";
      const status = await sourceProxy.getStatus(req.params.seriesId, req.params.episodeId, {
        immediate,
        videoUrl: req.query.videoUrl,
      });
      res.set("Cache-Control", "no-store").json(status);
    } catch (err) {
      res.status(400).json({ status: "error", error: err.message });
    }
  })
  .post(async (req, res) => {
    try {
      const status = await sourceProxy.getStatus(req.params.seriesId, req.params.episodeId, {
        immediate: true,
        videoUrl: req.body?.videoUrl || req.query.videoUrl,
      });
      res.json(status);
    } catch (err) {
      res.status(400).json({ status: "error", error: err.message });
    }
  });

router.route("/:seriesId/episodes/:episodeId/proxy-preview")
  .post((req, res) => {
    try {
      res.json(proxyPreview.request(req.params.seriesId, req.params.episodeId, req.body));
    } catch (err) { res.status(400).json({ error: err.message }); }
  })
  .get((req, res) => {
    try {
      res.set("Cache-Control", "no-store").json(proxyPreview.status(req.params.seriesId, req.params.episodeId, req.query.revision));
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

router.get("/", async (req, res) => {
  try {
    const projectsDir = path.join(uploadsDir, "projects");
    const summaryOnly = req.query.summary === "1" || req.query.summary === "true";
    const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true" || req.query.force === "1";

    if (summaryOnly) {
      const cached = await getSeriesListSummaryCached({ projectsDir, forceRefresh });
      res.set("ETag", cached.etag);
      res.set("Cache-Control", "no-cache");
      res.set("X-Series-Cache", cached.cacheHit ? "HIT" : "MISS");
      if (req.get("If-None-Match") === cached.etag) {
        return res.status(304).end();
      }
      const wantsGzip = acceptsGzip(req);
      res.set("Content-Type", "application/json; charset=utf-8");
      res.set("Vary", "Accept-Encoding");
      if (wantsGzip && cached.gzBuf) {
        res.set("Content-Encoding", "gzip");
        return res.send(cached.gzBuf);
      }
      return res.send(cached.rawBuf);
    }

    let entries;
    try {
      entries = await fs.promises.readdir(projectsDir, { withFileTypes: true });
    } catch (err) {
      if (err.code === "ENOENT") return res.json({ success: true, series: [] });
      throw err;
    }
    entries = entries
      .filter((ent) => ent.isDirectory() && !/^_?tmp_/i.test(ent.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    const stamps = await Promise.all(entries.map((ent) => getSeriesCacheStampAsync(ent.name, { projectsDir })));
    const compositeEtag = 'W/"' + createHash("sha1").update("full:" + stamps.join("|")).digest("base64url") + '"';

    await sendOptimizedJson(
      req,
      res,
      async () => {
        const seriesList = await Promise.all(entries.map(async (ent) => {
          const meta = await readSeriesMetadataAsync(ent.name, { projectsDir });
          if (!meta || !meta.id) return null;
          return meta;
        }));
        return { success: true, series: seriesList.filter(Boolean) };
      },
      { etag: compositeEtag, cacheKey: `list::${projectsDir}` }
    );
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post("/", async (req, res) => {
  try {
    const { series } = req.body;
    if (!series || (!series.id && !series.title)) {
      return res.status(400).json({ error: "series with id or title is required" });
    }
    const projectsDir = path.join(uploadsDir, "projects");
    const rawId = typeof series.id === "string" ? series.id.trim() : "";
    const rawTitle = typeof series.title === "string" ? series.title.trim() : "";
    const existingDirForRawId = rawId
      ? await pathExistsAsync(path.join(projectsDir, sanitizeProjectName(rawId)))
      : false;

    let targetId = rawId;
    if (
      rawTitle &&
      (!rawId || (/^series_\d+$/i.test(rawId) && !existingDirForRawId))
    ) {
      targetId = resolveUniqueSeriesFolderId(rawTitle, { projectsDir });
    }
    if (!targetId) {
      targetId = `series_${Date.now()}`;
    }

    const saved = await syncSeriesMetadataSafely(targetId, {
      ...series,
      id: targetId,
      title: rawTitle || targetId,
    });
    invalidateSeriesListCache(targetId, projectsDir);
    await sendOptimizedJson(req, res, { success: true, series: saved });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.patch("/:seriesId/speaker-identity", async (req, res) => {
  try {
    const { seriesId } = req.params;
    const {
      episodeId,
      targetKey,
      targetCharacterId,
      newName,
      newVoiceId,
      newGender,
      applyAcrossSeries = true,
    } = req.body || {};

    const cleanSeries = sanitizeProjectName(seriesId);
    const cleanNewName = typeof newName === "string" ? newName.trim() : "";
    if (!targetKey && !targetCharacterId) {
      return res.status(400).json({ success: false, error: "targetKey or targetCharacterId is required" });
    }
    if (!cleanNewName && !newVoiceId) {
      return res.status(400).json({ success: false, error: "newName or newVoiceId is required" });
    }

    const {
      getSpeakerId,
      buildCharacterId,
      normalizeSpeakerName,
      detectSpeakerGender,
      isPlaceholderSpeakerName,
      isGenericSpeakerName,
      isEpisodicRoleSpeakerName,
      buildSpeakerRegistry,
    } = require("../models/speakerRegistry");
    const { hasChineseCharacters } = require("../utils/pinyinSpeakerUtils");
    const { buildVerifiedSeriesSpeakerMapPatch } = require("../services/pipeline/speakerIdentificationService");

    let updatedSegments = null;
    let updatedRegistry = null;
    let updatedSeriesMap = null;
    let updatedCount = 0;
    let finalResolvedSpeakerId = String(targetKey || "");
    let finalResolvedCharacterId = targetCharacterId || null;
    let finalResolvedName = cleanNewName;

    await withSeriesMetadataLock(cleanSeries, () =>
      updateSeriesMetadataAsync(cleanSeries, (freshSeries) => {
        if (!freshSeries) return false;
        const targetEp = episodeId
          ? (freshSeries.episodes || []).find((e) => String(e.id) === String(episodeId))
          : null;
        if (episodeId && !targetEp) return false;

        const targetEpisodes = targetEp ? [targetEp] : (freshSeries.episodes || []);
        const rawNameGender = cleanNewName ? detectSpeakerGender(cleanNewName, "", "") : "UNKNOWN";
        const inferredVoiceGender = newVoiceId
          ? (String(newVoiceId).toLowerCase().includes("sreymom") ? "female" : "male")
          : (String(newGender || "").toLowerCase() === "female"
              ? "female"
              : (String(newGender || "").toLowerCase() === "male"
                  ? "male"
                  : (rawNameGender === "FEMALE" ? "female" : (rawNameGender === "MALE" ? "male" : null))));

        const normalizedNewName = cleanNewName && hasChineseCharacters(cleanNewName)
          ? normalizeSpeakerName(cleanNewName, inferredVoiceGender || "male")
          : cleanNewName;

        const nextSpeakerId = normalizedNewName && !isPlaceholderSpeakerName(normalizedNewName)
          ? getSpeakerId(normalizedNewName, inferredVoiceGender || "unknown")
          : String(targetKey);
        const nextCharacterId = normalizedNewName && !isPlaceholderSpeakerName(normalizedNewName)
          ? buildCharacterId(normalizedNewName, nextSpeakerId, {
              isGeneric: isGenericSpeakerName(normalizedNewName),
              isEpisodic: isEpisodicRoleSpeakerName(normalizedNewName),
            })
          : (targetCharacterId || `char_${nextSpeakerId.replace(/^spk_/, "")}`);

        finalResolvedSpeakerId = nextSpeakerId;
        finalResolvedCharacterId = nextCharacterId;
        finalResolvedName = normalizedNewName;

        const matchesCue = (seg) => {
          if (!seg) return false;
          if (targetKey && String(seg.speakerId || "") === String(targetKey)) return true;
          if (targetCharacterId && String(seg.characterId || "") === String(targetCharacterId)) return true;
          if (targetKey && !String(targetKey).startsWith("spk_") && !String(targetKey).startsWith("char_")) {
            const segNm = String(seg.speaker || seg.speakerName || "").trim();
            if (segNm && segNm === String(targetKey)) return true;
          }
          return false;
        };

        for (const ep of targetEpisodes) {
          if (!ep?.scriptData?.segments || !Array.isArray(ep.scriptData.segments)) continue;
          let epChanged = false;
          const supersededNames = new Set();
          const nextSegs = ep.scriptData.segments.map((seg) => {
            if (!matchesCue(seg)) return seg;
            epChanged = true;
            if (targetEp && String(ep.id) === String(targetEp.id)) updatedCount++;

            const oldSegName = String(seg.speaker || seg.speakerName || "").trim();
            if (oldSegName) supersededNames.add(oldSegName);

            const resolvedVoice = newVoiceId || seg.khmerVoiceId || seg.voiceId || seg.voice || "km-KH-PisethNeural";
            const isFemVoice = String(resolvedVoice).toLowerCase().includes("sreymom");
            const effectiveGender = inferredVoiceGender || (seg.voiceGender === "female" || seg.voiceGender === "male" ? seg.voiceGender : (isFemVoice ? "female" : "male"));
            const effectiveSpkGender = effectiveGender === "female" ? "FEMALE" : "MALE";
            const finalName = normalizedNewName || seg.speakerName || seg.speaker || "តួអង្គ";
            const finalSpkId = normalizedNewName ? nextSpeakerId : (seg.speakerId || nextSpeakerId);
            const finalCharId = normalizedNewName ? nextCharacterId : (seg.characterId || nextCharacterId);

            return {
              ...seg,
              speaker: finalName,
              speakerName: finalName,
              speakerId: finalSpkId,
              characterId: finalCharId,
              aliases: Array.from(new Set([
                ...(Array.isArray(seg.aliases) ? seg.aliases : []),
                ...(cleanNewName && cleanNewName !== finalName ? [cleanNewName] : []),
                finalName,
              ].filter((a) => a && !isPlaceholderSpeakerName(a)))),
              voiceId: resolvedVoice,
              khmerVoiceId: resolvedVoice,
              voice: resolvedVoice,
              voiceOverride: resolvedVoice,
              voiceGender: effectiveGender,
              gender: effectiveGender,
              speakerGender: effectiveSpkGender,
              voiceLabel: isFemVoice ? "ស្រីមុំ (Sreymom)" : "ពិសិដ្ឋ (Piseth)",
              avatar: isFemVoice ? "👩" : "👨",
              badgeColor: isFemVoice ? "#ec4899" : "#38bdf8",
              speakerStatus: "verified",
              speakerVerified: true,
              speakerReviewNeeded: false,
              reviewNeeded: false,
              unverifiedSpeaker: false,
              userOverridden: true,
              manualCharacterOverridden: true,
              voiceAssignmentSource: "manual",
              audioOutdated: newVoiceId && seg.voiceId !== resolvedVoice ? true : Boolean(seg.audioOutdated),
            };
          });

          if (epChanged) {
            ep.scriptData.segments = nextSegs;
            ep.scriptData.updatedAt = Date.now();
            const baseRegistry = { ...(ep.speakerRegistry || {}) };
            if (normalizedNewName) {
              const anyStillUsingOldKey = targetKey && nextSegs.some((s) => String(s.speakerId || "") === String(targetKey));
              if (targetKey && String(targetKey) !== nextSpeakerId && !anyStillUsingOldKey) {
                delete baseRegistry[targetKey];
              }
              for (const oldNm of supersededNames) {
                if (oldNm !== normalizedNewName && baseRegistry[oldNm] && !nextSegs.some((s) => String(s.speaker || s.speakerName || "").trim() === oldNm)) {
                  delete baseRegistry[oldNm];
                }
              }
            }
            const rebuilt = buildSpeakerRegistry(nextSegs, baseRegistry);
            // Clean superseded positional key when renamed cleanly
            if (normalizedNewName && targetKey && String(targetKey) !== nextSpeakerId && rebuilt[targetKey]) {
              const anyStillUsingOld = nextSegs.some((s) => String(s.speakerId || "") === String(targetKey));
              if (!anyStillUsingOld) delete rebuilt[targetKey];
            }
            ep.speakerRegistry = rebuilt;
            ep.lastModified = Date.now();
            if (targetEp && String(ep.id) === String(targetEp.id)) {
              updatedSegments = nextSegs;
              updatedRegistry = rebuilt;
            }
          }
        }

        if (applyAcrossSeries && normalizedNewName && !isPlaceholderSpeakerName(normalizedNewName)) {
          const patchSourceSegs = updatedSegments || [];
          const patchReg = updatedRegistry || {};
          updatedSeriesMap = buildVerifiedSeriesSpeakerMapPatch(
            patchSourceSegs,
            patchReg,
            freshSeries.seriesSpeakerMap || {},
            { seriesId: cleanSeries }
          );
          freshSeries.seriesSpeakerMap = updatedSeriesMap;
        }
        return true;
      })
    );

    res.json({
      success: true,
      updatedCount,
      speakerId: finalResolvedSpeakerId,
      characterId: finalResolvedCharacterId,
      speakerName: finalResolvedName,
      segments: updatedSegments,
      speakerRegistry: updatedRegistry,
      seriesSpeakerMap: updatedSeriesMap,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.patch("/:seriesId/rename", async (req, res) => {
  try {
    const { seriesId } = req.params;
    const { title } = req.body || {};
    if (!title || typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ success: false, error: "សូមបញ្ចូលឈ្មោះ Folder រឿងថ្មី!" });
    }
    const result = await renameSeries(seriesId, title.trim());
    if (!result.success) {
      return res.status(result.statusCode || 400).json(result);
    }
    invalidateSeriesListCache(null);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post("/:seriesId/video-edit-settings", async (req, res) => {
  try {
    const { seriesId } = req.params;
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const scope = body.scope || "folder";
    const episodeId = body.episodeId || null;
    const settings = body.settings || body.videoEditSettings || body;
    const updatedAt = Number(body.updatedAt) || Date.now();
    const result = await applyScopedVideoEditSettings(seriesId, episodeId, settings, {
      scope,
      updatedAt,
    });
    invalidateSeriesListCache(scope === "global" ? null : seriesId);
    res.json(result);
  } catch (err) {
    const status = /not found|required/i.test(err.message) ? 400 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

router.put("/:seriesId/ocr-region", async (req, res) => {
  try {
    const { seriesId } = req.params;
    const raw = req.body && typeof req.body === "object"
      ? (Object.prototype.hasOwnProperty.call(req.body, "ocrRegion") ? req.body.ocrRegion : req.body)
      : null;

    let nextOcrRegion = null;
    if (raw && typeof raw === "object" && raw.enabled === true) {
      const normalized = normalizeCustomOcrRegion(raw);
      if (!normalized) {
        return res.status(400).json({ success: false, error: "Invalid ocrRegion coordinates" });
      }
      nextOcrRegion = {
        enabled: true,
        ymin: normalized.roiYMin,
        ymax: normalized.roiYMax,
        xmin: normalized.roiXMin,
        xmax: normalized.roiXMax,
        updatedAt: Date.now(),
      };
    }

    const saved = await withSeriesMetadataLock(seriesId, async () => {
      return updateSeriesMetadataAsync(seriesId, (freshSeries) => {
        if (nextOcrRegion) {
          freshSeries.ocrRegion = nextOcrRegion;
        } else {
          delete freshSeries.ocrRegion;
        }
        return freshSeries;
      });
    });

    if (!saved) {
      return res.status(404).json({ success: false, error: `Series "${seriesId}" not found` });
    }
    res.json({
      success: true,
      seriesId: saved.id || seriesId,
      ocrRegion: saved.ocrRegion || null,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

const ALLOWED_SERIES_TRANSLATION_PROVIDERS = new Set(["gemini", "muse4ai", "openai", "auto"]);

router.put("/:seriesId/translation-provider", async (req, res) => {
  try {
    const { seriesId } = req.params;
    const rawProvider = String(req.body?.translationProvider || "").trim().toLowerCase();
    if (!ALLOWED_SERIES_TRANSLATION_PROVIDERS.has(rawProvider)) {
      return res.status(400).json({
        success: false,
        error: "Invalid translationProvider. Allowed: gemini, muse4ai, openai, auto",
      });
    }

    const saved = await withSeriesMetadataLock(seriesId, async () => {
      return updateSeriesMetadataAsync(seriesId, (freshSeries) => {
        freshSeries.translationProvider = rawProvider;
        return freshSeries;
      });
    });

    if (!saved) {
      return res.status(404).json({ success: false, error: `Series "${seriesId}" not found` });
    }
    res.json({
      success: true,
      seriesId: saved.id || seriesId,
      translationProvider: saved.translationProvider || "gemini",
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get("/:seriesId", async (req, res) => {
  try {
    const { seriesId } = req.params;
    const cleanId = sanitizeProjectName(seriesId);
    const summaryOnly = req.query.summary === "1" || req.query.summary === "true";
    const includeGlossary = req.query.includeGlossary === "1" || req.query.includeGlossary === "true";
    const stamp = await getSeriesCacheStampAsync(cleanId);
    const responseVariant = summaryOnly
      ? `summary:${includeGlossary ? "glossary:" : ""}`
      : "full:";
    const etag = 'W/"' + createHash("sha1").update(responseVariant + stamp).digest("base64url") + '"';
    await sendOptimizedJson(
      req,
      res,
      async () => {
        const meta = summaryOnly
          ? await readSeriesManifestAsync(seriesId)
          : await readSeriesMetadataAsync(seriesId);
        return {
          success: true,
          series: summaryOnly ? buildSeriesSummary(meta, { includeGlossary }) : meta,
        };
      },
      {
        etag,
        cacheKey: `${summaryOnly ? `series_summary${includeGlossary ? "_glossary" : ""}` : "series"}::${cleanId}`,
      }
    );
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get("/:seriesId/episodes/:episodeId", async (req, res) => {
  try {
    const cleanSeries = sanitizeProjectName(req.params.seriesId);
    const cleanEp = sanitizeEpisodeId(req.params.episodeId);
    const seriesDir = path.join(uploadsDir, "projects", cleanSeries);
    const epDir = path.join(seriesDir, "episodes", cleanEp);

    const safeStatStamp = async (targetPath) => {
      try {
        const st = await fs.promises.stat(targetPath);
        return `${st.mtimeMs}:${st.size}`;
      } catch (_err) {
        return "0:0";
      }
    };

    const [seriesStamp, epDataStamp, audioDirStamp] = await Promise.all([
      safeStatStamp(path.join(seriesDir, "series.json")),
      safeStatStamp(path.join(epDir, "episode-data.json")),
      safeStatStamp(path.join(epDir, "audio")),
    ]);

    const statEtag = 'W/"' + createHash("sha1")
      .update(`ep:${cleanSeries}:${cleanEp}:${seriesStamp}:${epDataStamp}:${audioDirStamp}`)
      .digest("base64url") + '"';

    if (seriesStamp !== "0:0" && req.get("If-None-Match") === statEtag) {
      res.set("ETag", statEtag);
      res.set("Cache-Control", "no-cache");
      return res.status(304).end();
    }

    const episode = await readEpisodeMetadataAsync(req.params.seriesId, req.params.episodeId);
    if (!episode) return res.status(404).json({ success: false, error: "Episode not found" });

    // Prioritize this open episode's opposite-voice cues to the front of the Voice Bank Mirror queue
    // so switching Male <-> Female in Studio becomes instant instead of waiting behind batch backlog.
    const openEpSegments = episode?.scriptData?.segments || episode?.scriptSegments || [];
    if (openEpSegments.length > 0 && req.query.prioritizeMirror !== "false") {
      setImmediate(() => {
        try {
          prioritizeEpisodeVoiceBankMirrors(openEpSegments);
        } catch (_err) {
          // Non-fatal background prioritization
        }
      });
    }

    // Recompute stat ETag only if hydration modified episode-data.json on disk
    const postEpDataStamp = await safeStatStamp(path.join(epDir, "episode-data.json"));
    const finalEtag = postEpDataStamp === epDataStamp
      ? statEtag
      : ('W/"' + createHash("sha1")
          .update(`ep:${cleanSeries}:${cleanEp}:${seriesStamp}:${postEpDataStamp}:${audioDirStamp}`)
          .digest("base64url") + '"');

    await sendOptimizedJson(req, res, { success: true, episode }, {
      etag: finalEtag,
      cacheKey: `episode::${cleanSeries}::${cleanEp}`,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.route("/:seriesId/episodes/:episodeId/waveform-peaks")
  .get(async (req, res) => {
    try {
      const cleanSeries = sanitizeProjectName(req.params.seriesId);
      const cleanEp = sanitizeEpisodeId(req.params.episodeId);
      const epDir = path.join(uploadsDir, "projects", cleanSeries, "episodes", cleanEp);
      if (!await isSafeUploadPathAsync(epDir, uploadsDir)) {
        return res.json({ success: true, peaks: {} });
      }
      const peaksPath = path.join(epDir, "waveform-peaks.json");
      let raw;
      try { raw = JSON.parse(await fs.promises.readFile(peaksPath, "utf8")); } catch (err) {
        if (err.code === "ENOENT") return res.json({ success: true, peaks: {} });
        throw err;
      }
      return res.json({ success: true, peaks: raw && typeof raw === "object" ? raw : {} });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  })
  .post(async (req, res) => {
    try {
      const cleanSeries = sanitizeProjectName(req.params.seriesId);
      const cleanEp = sanitizeEpisodeId(req.params.episodeId);
      const epDir = path.join(uploadsDir, "projects", cleanSeries, "episodes", cleanEp);
      if (!await isSafeUploadPathAsync(epDir, uploadsDir)) {
        return res.status(404).json({ success: false, error: "Episode directory missing" });
      }
      try { await fs.promises.access(epDir); } catch (err) {
        if (err.code === "ENOENT") return res.status(404).json({ success: false, error: "Episode directory missing" });
        throw err;
      }
      const incoming = req.body?.peaks;
      if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
        return res.status(400).json({ success: false, error: "peaks map required" });
      }
      const peaksPath = path.join(epDir, "waveform-peaks.json");
      const lockKey = `${cleanSeries}:${cleanEp}`;
      const prevLock = waveformPeaksLocks.get(lockKey) || Promise.resolve();
      const writeTask = prevLock.then(async () => {
        let merged = {};
        try {
          const existing = JSON.parse(await fs.promises.readFile(peaksPath, "utf8"));
          if (existing && typeof existing === "object" && !Array.isArray(existing)) merged = existing;
        } catch (err) {
          if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
        }
        let added = 0;
        for (const [k, vals] of Object.entries(incoming)) {
          if (typeof k !== "string" || k.length > 400 || !Array.isArray(vals) || vals.length === 0) continue;
          merged[k] = vals.slice(0, 256).map((n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0))));
          added++;
        }
        const keys = Object.keys(merged);
        if (keys.length > 400) {
          for (const oldKey of keys.slice(0, keys.length - 400)) {
            delete merged[oldKey];
          }
        }
        if (added > 0) {
          const rand = randomBytes(4).toString("hex");
          const tmpPath = `${peaksPath}.tmp_${process.pid}_${Date.now()}_${rand}`;
          await fs.promises.writeFile(tmpPath, JSON.stringify(merged), "utf8");
          try {
            await fs.promises.rename(tmpPath, peaksPath);
          } catch (renameErr) {
            try {
              await fs.promises.copyFile(tmpPath, peaksPath);
              await fs.promises.unlink(tmpPath);
            } catch (copyErr) {
              try { await fs.promises.unlink(tmpPath); } catch (_) {}
              copyErr.cause = renameErr;
              throw copyErr;
            }
          }
        }
        return added;
      });
      const tail = writeTask.then(() => undefined, () => undefined);
      waveformPeaksLocks.set(lockKey, tail);
      let added;
      try {
        added = await writeTask;
      } finally {
        if (waveformPeaksLocks.get(lockKey) === tail) {
          waveformPeaksLocks.delete(lockKey);
        }
      }
      return res.json({ success: true, saved: added });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

router.post("/:seriesId/episodes", async (req, res) => {
  try {
    const { seriesId } = req.params;
    const { customTitle, requestedNumber } = req.body || {};
    const newEp = await createNewEpisode(seriesId, { customTitle, requestedNumber });
    invalidateSeriesListCache(seriesId);
    res.json({ success: true, episode: newEp });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete("/:seriesId/episodes/:episodeId", async (req, res) => {
  try {
    const { seriesId, episodeId } = req.params;
    const result = await withSeriesMetadataLock(seriesId, () => deleteEpisode(seriesId, episodeId));
    if (!result.success) {
      return res.status(400).json(result);
    }
    invalidateSeriesListCache(seriesId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete("/:seriesId", async (req, res) => {
  try {
    const { seriesId } = req.params;
    const result = await withSeriesMetadataLock(seriesId, () => deleteSeries(seriesId));
    if (!result.success) {
      return res.status(400).json(result);
    }
    invalidateSeriesListCache(null);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post("/:seriesId/episodes/:episodeId/reset", async (req, res) => {
  try {
    const { seriesId, episodeId } = req.params;
    const { resetType } = req.body || {};
    const result = await resetEpisodeState(seriesId, episodeId, { resetType });
    invalidateSeriesListCache(seriesId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.patch("/:seriesId/episodes/:episodeId/timeline", async (req, res) => {
  try {
    const { seriesId, episodeId } = req.params;
    // Reject timeline operations for series whose directory no longer exists
    const cleanId = sanitizeProjectName(seriesId);
    const seriesDir = path.join(uploadsDir, "projects", cleanId);
    if (!await pathExistsAsync(seriesDir)) {
      return res.status(410).json({ success: false, error: `Series "${cleanId}" has been deleted`, gone: true });
    }
    const result = await persistEpisodeTimelineOperation({
      seriesId,
      episodeId,
      ...(req.body || {}),
    });
    invalidateSeriesListCache(seriesId);
    res.json(result);
  } catch (err) {
    const status = /required|requires|Unsupported/.test(err.message) ? 400 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

router.post("/:seriesId/sync", async (req, res) => {
  try {
    const { seriesId } = req.params;
    const { series } = req.body || {};
    if (!series) return res.status(400).json({ error: "series payload required" });
    // Reject sync requests for series whose directory no longer exists on disk
    // to prevent stale frontend state from resurrecting deleted folders.
    const cleanId = sanitizeProjectName(seriesId);
    const seriesDir = path.join(uploadsDir, "projects", cleanId);
    if (!await pathExistsAsync(seriesDir)) {
      return res.status(410).json({ success: false, error: `Series "${cleanId}" has been deleted`, gone: true });
    }
    const saved = await syncSeriesMetadataSafely(seriesId, series);
    invalidateSeriesListCache(seriesId);
    res.json(req.get("Prefer") === "return=minimal" ? { success: true } : { success: true, series: saved });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.use("/", seriesScanSrtRoutes);

module.exports = router;

