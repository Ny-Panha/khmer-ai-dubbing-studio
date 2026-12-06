const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const uploadsDir = path.join(__dirname, "..", "uploads");
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

/**
 * Computes SHA-256 hash of a file using streaming I/O (prevents OOM / event-loop freeze on multi-GB videos)
 * @param {string} filePath
 * @returns {Promise<string|null>}
 */
function getFileSha256(filePath) {
  return new Promise((resolve) => {
    if (!filePath || typeof filePath !== "string") return resolve(null);
    try {
      const hash = crypto.createHash("sha256");
      const stream = fs.createReadStream(filePath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("end", () => resolve(hash.digest("hex")));
      stream.on("error", () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

/**
 * Safely decodes a URI component up to 3 times to unwrap single or double-encoded traversal sequences (%252e%252e -> %2e%2e -> ..)
 */
function safeDecodeURI(uri) {
  if (typeof uri !== "string") return "";
  let prev = uri;
  let decoded = uri;
  for (let i = 0; i < 3; i++) {
    try {
      decoded = decodeURIComponent(prev);
      if (decoded === prev) break;
      prev = decoded;
    } catch (_) {
      break;
    }
  }
  return decoded;
}

/**
 * Validates that candidatePath is strictly contained within baseDir,
 * resolving symlinks and normalizing separators/casing on Windows.
 */
function isSafeUploadPath(candidatePath, baseDir = uploadsDir) {
  if (!candidatePath || typeof candidatePath !== "string") return false;
  if (candidatePath.includes("\0")) return false;

  try {
    const canonicalBase = fs.realpathSync(path.resolve(baseDir));
    let canonicalTarget;
    if (fs.existsSync(candidatePath)) {
      canonicalTarget = fs.realpathSync(path.resolve(candidatePath));
    } else {
      canonicalTarget = path.resolve(candidatePath);
    }

    const normBase = process.platform === "win32" ? canonicalBase.toLowerCase() : canonicalBase;
    const normTarget = process.platform === "win32" ? canonicalTarget.toLowerCase() : canonicalTarget;

    const rel = path.relative(normBase, normTarget);
    // Target must be strictly inside base (not equal to base itself, not escaping with '..', not absolute)
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      return false;
    }

    // Disallow dotfiles / hidden folders anywhere in the relative path (e.g. .env, .git/config)
    const relParts = rel.split(/[\\/]/);
    if (relParts.some((part) => part.startsWith("."))) {
      return false;
    }

    return true;
  } catch (_) {
    return false;
  }
}

async function isSafeUploadPathAsync(candidatePath, baseDir = uploadsDir) {
  if (!candidatePath || typeof candidatePath !== "string" || candidatePath.includes("\0")) return false;

  try {
    const canonicalBase = await fs.promises.realpath(path.resolve(baseDir));
    let canonicalTarget;
    try {
      canonicalTarget = await fs.promises.realpath(path.resolve(candidatePath));
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
      canonicalTarget = path.resolve(candidatePath);
    }

    const normBase = process.platform === "win32" ? canonicalBase.toLowerCase() : canonicalBase;
    const normTarget = process.platform === "win32" ? canonicalTarget.toLowerCase() : canonicalTarget;
    const rel = path.relative(normBase, normTarget);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
    return !rel.split(/[\\/]/).some((part) => part.startsWith("."));
  } catch (_) {
    return false;
  }
}

/**
 * Clean & sanitize project / drama name for folder & file paths
 */
function sanitizeProjectName(name) {
  if (!name) return "drama_project";
  let decoded = name;
  try {
    const candidate = Buffer.from(name, "latin1").toString("utf8");
    if (candidate && candidate !== name && !candidate.includes("\uFFFD")) {
      decoded = candidate;
    }
  } catch (_) {}

  const ext = path.extname(decoded).toLowerCase();
  const KNOWN_EXTS = [".mp4", ".mkv", ".avi", ".mov", ".webm", ".ts", ".flv", ".wmv", ".m4v", ".3gp"];
  const base = KNOWN_EXTS.includes(ext) ? path.basename(decoded, ext) : path.basename(decoded);
  const cleaned = base
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[\uD800-\uDFFF]/g, "")
    .replace(/[/\\?%*:|"<>~#&!$;^{}`]/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "drama_project";
  return cleaned;
}

function sanitizeEpisodeId(id) {
  if (!id) return "ep_1";
  const cleaned = String(id)
    .replace(/[/\\?%*:|"<>~#&!$;^{}`\s]/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "ep_1";
  return cleaned;
}

/**
 * Ensure project folder structure exists:
 * For Episodes:
 * uploads/projects/<seriesName>/episodes/<episodeId>/
 *   ├── video/
 *   ├── audio/
 *   └── subtitles/
 */
function ensureProjectDirs(projectName, episodeId = null, seriesId = null) {
  const cleanSeries = sanitizeProjectName(seriesId || projectName || "drama_project");

  if (episodeId) {
    const cleanEpisode = sanitizeEpisodeId(episodeId);
    const seriesDir = path.join(uploadsDir, "projects", cleanSeries);
    const episodeDir = path.join(seriesDir, "episodes", cleanEpisode);
    const videoDir = path.join(episodeDir, "video");
    const audioDir = path.join(episodeDir, "audio");
    const subDir = path.join(episodeDir, "subtitles");

    if (!fs.existsSync(videoDir)) fs.mkdirSync(videoDir, { recursive: true });
    if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });
    if (!fs.existsSync(subDir)) fs.mkdirSync(subDir, { recursive: true });

    return {
      projectDir: episodeDir,
      seriesDir,
      episodeDir,
      videoDir,
      audioDir,
      subDir,
      cleanName: `${cleanSeries}_${cleanEpisode}`,
      cleanSeries,
      cleanEpisode,
      isEpisode: true,
    };
  }

  // Fallback for non-episode single project structure (100% backwards compatible)
  const projectDir = path.join(uploadsDir, "projects", cleanSeries);
  const videoDir = path.join(projectDir, "video");
  const audioDir = path.join(projectDir, "audio");
  const subDir = path.join(projectDir, "subtitles");

  if (!fs.existsSync(videoDir)) fs.mkdirSync(videoDir, { recursive: true });
  if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });
  if (!fs.existsSync(subDir)) fs.mkdirSync(subDir, { recursive: true });

  return {
    projectDir,
    seriesDir: projectDir,
    episodeDir: projectDir,
    videoDir,
    audioDir,
    subDir,
    cleanName: cleanSeries,
    cleanSeries,
    cleanEpisode: null,
    isEpisode: false,
  };
}

/**
 * Robust media resolver: finds media files strictly inside uploadsDir (prevents path traversal)
 */
function resolveMediaFile(filePathOrRel) {
  if (!filePathOrRel || typeof filePathOrRel !== "string") return null;
  const cleanInput = String(filePathOrRel).split("?")[0].split("#")[0].trim();
  if (!cleanInput || cleanInput.includes("\0")) return null;

  const isUploadsUrl = /^[/\\]uploads[/\\]/i.test(cleanInput);
  if (!isUploadsUrl && path.isAbsolute(cleanInput)) {
    if (isSafeUploadPath(cleanInput, uploadsDir) && fs.existsSync(cleanInput)) {
      return cleanInput;
    }
    return null;
  }

  const normRel = cleanInput.replace(/^[/\\]?uploads[/\\]?/i, "");
  if (!normRel || /(^|[/\\])\.\.([/\\]|$)/.test(normRel)) {
    return null;
  }

  const directInUploads = path.resolve(uploadsDir, normRel);
  if (isSafeUploadPath(directInUploads, uploadsDir) && fs.existsSync(directInUploads)) {
    return directInUploads;
  }

  const rawInUploads = path.resolve(uploadsDir, cleanInput.replace(/^[/\\]+/, ""));
  if (isSafeUploadPath(rawInUploads, uploadsDir) && fs.existsSync(rawInUploads)) {
    return rawInUploads;
  }

  const cleanBase = path.basename(normRel);
  if (!cleanBase || cleanBase === "." || cleanBase === ".." || cleanBase.startsWith(".")) {
    return isSafeUploadPath(directInUploads, uploadsDir) ? directInUploads : null;
  }

  const inRoot = path.join(uploadsDir, cleanBase);
  if (isSafeUploadPath(inRoot, uploadsDir) && fs.existsSync(inRoot)) return inRoot;

  // Search projects directory (including episode subdirectories)
  const projectsDir = path.join(uploadsDir, "projects");
  if (fs.existsSync(projectsDir)) {
    try {
      const items = fs.readdirSync(projectsDir, { withFileTypes: true });
      for (const item of items) {
        if (item.isDirectory()) {
          const seriesPath = path.join(projectsDir, item.name);
          const directPaths = [
            path.join(seriesPath, "video", cleanBase),
            path.join(seriesPath, "audio", cleanBase),
            path.join(seriesPath, "subtitles", cleanBase),
            path.join(seriesPath, cleanBase),
          ];
          for (const tp of directPaths) {
            if (isSafeUploadPath(tp, uploadsDir) && fs.existsSync(tp)) return tp;
          }

          // Check episodes subdirectories
          const epSubdir = path.join(seriesPath, "episodes");
          if (fs.existsSync(epSubdir)) {
            const epItems = fs.readdirSync(epSubdir, { withFileTypes: true });
            for (const epItem of epItems) {
              if (epItem.isDirectory()) {
                const epPath = path.join(epSubdir, epItem.name);
                const epTestPaths = [
                  path.join(epPath, "video", cleanBase),
                  path.join(epPath, "audio", cleanBase),
                  path.join(epPath, "subtitles", cleanBase),
                  path.join(epPath, cleanBase),
                ];
                for (const etp of epTestPaths) {
                  if (isSafeUploadPath(etp, uploadsDir) && fs.existsSync(etp)) return etp;
                }
              }
            }
          }
        }
      }
    } catch {}
  }
  return isSafeUploadPath(directInUploads, uploadsDir) ? directInUploads : null;
}

async function resolveMediaFileAsync(filePathOrRel) {
  if (!filePathOrRel || typeof filePathOrRel !== "string") return null;
  const cleanInput = String(filePathOrRel).split("?")[0].split("#")[0].trim();
  if (!cleanInput || cleanInput.includes("\0")) return null;

  const exists = async (target) => {
    try { await fs.promises.access(target); return true; } catch (err) {
      if (err.code === "ENOENT") return false;
      throw err;
    }
  };

  const isUploadsUrl = /^[/\\]uploads[/\\]/i.test(cleanInput);
  if (!isUploadsUrl && path.isAbsolute(cleanInput)) {
    if (await isSafeUploadPathAsync(cleanInput, uploadsDir) && await exists(cleanInput)) {
      return cleanInput;
    }
    return null;
  }

  const normRel = cleanInput.replace(/^[/\\]?uploads[/\\]?/i, "");
  if (!normRel || /(^|[/\\])\.\.([/\\]|$)/.test(normRel)) {
    return null;
  }

  const directInUploads = path.resolve(uploadsDir, normRel);
  const directSafe = await isSafeUploadPathAsync(directInUploads, uploadsDir);
  if (directSafe && await exists(directInUploads)) return directInUploads;

  const rawInUploads = path.resolve(uploadsDir, cleanInput.replace(/^[/\\]+/, ""));
  if (await isSafeUploadPathAsync(rawInUploads, uploadsDir) && await exists(rawInUploads)) {
    return rawInUploads;
  }

  const cleanBase = path.basename(normRel);
  if (!cleanBase || cleanBase === "." || cleanBase === ".." || cleanBase.startsWith(".")) {
    return directSafe ? directInUploads : null;
  }

  const inRoot = path.join(uploadsDir, cleanBase);
  if (await isSafeUploadPathAsync(inRoot, uploadsDir) && await exists(inRoot)) return inRoot;

  const projectsDir = path.join(uploadsDir, "projects");
  let items;
  try { items = await fs.promises.readdir(projectsDir, { withFileTypes: true }); } catch (err) {
    if (err.code === "ENOENT") return directSafe ? directInUploads : null;
    throw err;
  }
  for (const item of items) {
    if (!item.isDirectory()) continue;
    const seriesPath = path.join(projectsDir, item.name);
    for (const folder of ["video", "audio", "subtitles", ""]) {
      const target = path.join(seriesPath, folder, cleanBase);
      if (await isSafeUploadPathAsync(target, uploadsDir) && await exists(target)) return target;
    }
    const epSubdir = path.join(seriesPath, "episodes");
    let epItems;
    try { epItems = await fs.promises.readdir(epSubdir, { withFileTypes: true }); } catch (err) {
      if (err.code === "ENOENT") continue;
      throw err;
    }
    for (const epItem of epItems) {
      if (!epItem.isDirectory()) continue;
      const epPath = path.join(epSubdir, epItem.name);
      for (const folder of ["video", "audio", "subtitles", ""]) {
        const target = path.join(epPath, folder, cleanBase);
        if (await isSafeUploadPathAsync(target, uploadsDir) && await exists(target)) return target;
      }
    }
  }
  return directSafe ? directInUploads : null;
}

/**
 * Safely decodes multipart form filenames that may have been read as Latin-1 by Multer.
 */
function decodeMultipartFilename(name) {
  if (!name || typeof name !== "string") return "";
  try {
    const candidate = Buffer.from(name, "latin1").toString("utf8");
    if (candidate && candidate !== name && !candidate.includes("\uFFFD")) {
      return candidate;
    }
  } catch (_) {}
  return name;
}

module.exports = {
  uploadsDir,
  getFileSha256,
  safeDecodeURI,
  isSafeUploadPath,
  isSafeUploadPathAsync,
  sanitizeProjectName,
  sanitizeEpisodeId,
  ensureProjectDirs,
  resolveMediaFile,
  resolveMediaFileAsync,
  decodeMultipartFilename,
};

