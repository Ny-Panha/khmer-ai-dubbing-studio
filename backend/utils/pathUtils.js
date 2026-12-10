const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const isNodeTest = Boolean(process.env.NODE_TEST_CONTEXT) || process.execArgv.includes("--test");
let uploadsDir;

if (isNodeTest) {
  // Keep the test runner away from real uploads, including when a test exits early.
  const inheritedTestUploadsDir = process.env.DRAGONDUB_TEST_UPLOADS_DIR;
  if (inheritedTestUploadsDir) {
    uploadsDir = path.resolve(inheritedTestUploadsDir);
    const relativeToTemp = path.relative(os.tmpdir(), uploadsDir);
    const outsideTemp = !relativeToTemp ||
      relativeToTemp === ".." ||
      relativeToTemp.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeToTemp);
    if (outsideTemp) {
      throw new Error("DRAGONDUB_TEST_UPLOADS_DIR must be inside os.tmpdir()");
    }
  } else {
    uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "khmer-ai-dubbing-test-uploads-"));
    process.env.DRAGONDUB_TEST_UPLOADS_DIR = uploadsDir;
    process.once("exit", () => {
      fs.rmSync(uploadsDir, { recursive: true, force: true });
    });
  }
} else {
  uploadsDir = path.join(__dirname, "..", "uploads");
}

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
function extractScopedMediaTarget(cleanInput, scope = {}) {
  let decoded = String(cleanInput || "");
  try {
    if (decoded.includes("%")) decoded = safeDecodeURI(decoded);
  } catch {}
  const norm = decoded.replace(/\\/g, "/");
  const projMatch = norm.match(/(?:^|\/)projects\/([^/]+)(?:\/|$)/i);
  const epMatch = norm.match(/(?:^|\/)episodes\/([^/]+)(?:\/|$)/i);
  const seriesId = scope?.seriesId || (projMatch?.[1] ? sanitizeProjectName(projMatch[1]) : null);
  const episodeId = scope?.episodeId || (epMatch?.[1] ? sanitizeEpisodeId(epMatch[1]) : null);
  const hasExplicitPathScope = Boolean(
    projMatch?.[1] ||
    epMatch?.[1] ||
    /^\/?uploads\//i.test(norm) ||
    path.isAbsolute(cleanInput)
  );
  return {
    seriesId: seriesId ? sanitizeProjectName(seriesId) : null,
    episodeId: episodeId ? sanitizeEpisodeId(episodeId) : null,
    hasExplicitPathScope,
    hasProjectInPath: Boolean(projMatch?.[1]),
    hasEpisodeInPath: Boolean(epMatch?.[1]),
  };
}

function isResolvedPathWithinScope(candidatePath, mediaScope) {
  if (!candidatePath || !mediaScope) return true;
  if (!mediaScope.seriesId && !mediaScope.episodeId) return true;
  const norm = safeDecodeURI(String(candidatePath)).replace(/\\/g, "/");
  const projMatch = norm.match(/(?:^|\/)projects\/([^/]+)(?:\/|$)/i);
  const epMatch = norm.match(/(?:^|\/)episodes\/([^/]+)(?:\/|$)/i);
  if (mediaScope.seriesId) {
    if (!projMatch?.[1] || sanitizeProjectName(projMatch[1]) !== mediaScope.seriesId) return false;
  }
  if (mediaScope.episodeId) {
    if (!epMatch?.[1] || sanitizeEpisodeId(epMatch[1]) !== mediaScope.episodeId) return false;
  }
  return true;
}

function findInScopedSubfoldersSync(baseDir, cleanBase, mediaScope = null) {
  for (const folder of ["video", "audio", "subtitles", ""]) {
    const candidate = path.join(baseDir, folder, cleanBase);
    if (!isSafeUploadPath(candidate, uploadsDir) || !fs.existsSync(candidate)) continue;
    if (!mediaScope || isResolvedPathWithinScope(candidate, mediaScope)) return candidate;
  }
  return null;
}

async function findInScopedSubfoldersAsync(baseDir, cleanBase, exists, mediaScope = null) {
  for (const folder of ["video", "audio", "subtitles", ""]) {
    const candidate = path.join(baseDir, folder, cleanBase);
    if (!(await isSafeUploadPathAsync(candidate, uploadsDir)) || !(await exists(candidate))) continue;
    if (!mediaScope || isResolvedPathWithinScope(candidate, mediaScope)) return candidate;
  }
  return null;
}

function resolveDirectScopedPathSync(cleanInput, mediaScope) {
  const isUploadsUrl = /^[/\\]uploads[/\\]/i.test(cleanInput);
  if (!isUploadsUrl && path.isAbsolute(cleanInput)) {
    const absOk = isSafeUploadPath(cleanInput, uploadsDir) && fs.existsSync(cleanInput);
    return { handled: true, found: absOk && isResolvedPathWithinScope(cleanInput, mediaScope) ? cleanInput : null };
  }
  const normRel = safeDecodeURI(cleanInput).replace(/^[/\\]?uploads[/\\]?/i, "");
  if (!normRel || /(^|[/\\])\.\.([/\\]|$)/.test(normRel)) return { handled: true, found: null };

  for (const rel of [normRel, cleanInput.replace(/^[/\\]+/, "")]) {
    const candidate = path.resolve(uploadsDir, rel);
    if (isSafeUploadPath(candidate, uploadsDir) && fs.existsSync(candidate)) {
      return { handled: true, found: isResolvedPathWithinScope(candidate, mediaScope) ? candidate : null };
    }
  }
  return { handled: false, normRel };
}

async function resolveDirectScopedPathAsync(cleanInput, mediaScope, exists) {
  const isUploadsUrl = /^[/\\]uploads[/\\]/i.test(cleanInput);
  if (!isUploadsUrl && path.isAbsolute(cleanInput)) {
    const absOk = await isSafeUploadPathAsync(cleanInput, uploadsDir) && await exists(cleanInput);
    return { handled: true, found: absOk && isResolvedPathWithinScope(cleanInput, mediaScope) ? cleanInput : null };
  }
  const normRel = safeDecodeURI(cleanInput).replace(/^[/\\]?uploads[/\\]?/i, "");
  if (!normRel || /(^|[/\\])\.\.([/\\]|$)/.test(normRel)) return { handled: true, found: null };

  for (const rel of [normRel, cleanInput.replace(/^[/\\]+/, "")]) {
    const candidate = path.resolve(uploadsDir, rel);
    if (await isSafeUploadPathAsync(candidate, uploadsDir) && await exists(candidate)) {
      return { handled: true, found: isResolvedPathWithinScope(candidate, mediaScope) ? candidate : null };
    }
  }
  return { handled: false, normRel };
}

function scanUnscopedProjectsSync(projectsDir, cleanBase) {
  if (!fs.existsSync(projectsDir)) return null;
  try {
    for (const item of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      const seriesPath = path.join(projectsDir, item.name);
      const directHit = findInScopedSubfoldersSync(seriesPath, cleanBase);
      if (directHit) return directHit;
      const epSubdir = path.join(seriesPath, "episodes");
      if (!fs.existsSync(epSubdir)) continue;
      for (const epItem of fs.readdirSync(epSubdir, { withFileTypes: true })) {
        if (!epItem.isDirectory()) continue;
        const epHit = findInScopedSubfoldersSync(path.join(epSubdir, epItem.name), cleanBase);
        if (epHit) return epHit;
      }
    }
  } catch (_err) {
    return null;
  }
  return null;
}

async function scanUnscopedProjectsAsync(projectsDir, cleanBase, exists) {
  let items;
  try {
    items = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  for (const item of items) {
    if (!item.isDirectory()) continue;
    const seriesPath = path.join(projectsDir, item.name);
    const directHit = await findInScopedSubfoldersAsync(seriesPath, cleanBase, exists);
    if (directHit) return directHit;
    const epSubdir = path.join(seriesPath, "episodes");
    let epItems;
    try {
      epItems = await fs.promises.readdir(epSubdir, { withFileTypes: true });
    } catch (err) {
      if (err.code === "ENOENT") continue;
      throw err;
    }
    for (const epItem of epItems) {
      if (!epItem.isDirectory()) continue;
      const epHit = await findInScopedSubfoldersAsync(path.join(epSubdir, epItem.name), cleanBase, exists);
      if (epHit) return epHit;
    }
  }
  return null;
}

function isValidCleanBasename(cleanBase) {
  return Boolean(cleanBase && cleanBase !== "." && cleanBase !== ".." && !cleanBase.startsWith("."));
}

function getScopedBaseDir(projectsDir, mediaScope) {
  if (!mediaScope?.seriesId) return null;
  const seriesPath = path.join(projectsDir, mediaScope.seriesId);
  return mediaScope.episodeId ? path.join(seriesPath, "episodes", mediaScope.episodeId) : seriesPath;
}

function resolveMediaFile(filePathOrRel, scope = {}) {
  if (!filePathOrRel || typeof filePathOrRel !== "string") return null;
  const cleanInput = String(filePathOrRel).split("?")[0].split("#")[0].trim();
  if (!cleanInput || cleanInput.includes("\0")) return null;

  const mediaScope = extractScopedMediaTarget(cleanInput, scope);
  const directRes = resolveDirectScopedPathSync(cleanInput, mediaScope);
  if (directRes.handled) return directRes.found;

  const cleanBase = path.basename(directRes.normRel);
  if (!isValidCleanBasename(cleanBase)) return null;

  const projectsDir = path.join(uploadsDir, "projects");
  const scopedBase = getScopedBaseDir(projectsDir, mediaScope);
  if (mediaScope.hasExplicitPathScope || mediaScope.hasProjectInPath || mediaScope.hasEpisodeInPath || mediaScope.seriesId) {
    return scopedBase ? findInScopedSubfoldersSync(scopedBase, cleanBase, mediaScope) : null;
  }

  const inRoot = path.join(uploadsDir, cleanBase);
  if (isSafeUploadPath(inRoot, uploadsDir) && fs.existsSync(inRoot)) return inRoot;
  return scanUnscopedProjectsSync(projectsDir, cleanBase);
}

async function resolveMediaFileAsync(filePathOrRel, scope = {}) {
  if (!filePathOrRel || typeof filePathOrRel !== "string") return null;
  const cleanInput = String(filePathOrRel).split("?")[0].split("#")[0].trim();
  if (!cleanInput || cleanInput.includes("\0")) return null;

  const exists = async (target) => {
    try { await fs.promises.access(target); return true; } catch (err) {
      if (err.code === "ENOENT") return false;
      throw err;
    }
  };

  const mediaScope = extractScopedMediaTarget(cleanInput, scope);
  const directRes = await resolveDirectScopedPathAsync(cleanInput, mediaScope, exists);
  if (directRes.handled) return directRes.found;

  const cleanBase = path.basename(directRes.normRel);
  if (!isValidCleanBasename(cleanBase)) return null;

  const projectsDir = path.join(uploadsDir, "projects");
  const scopedBase = getScopedBaseDir(projectsDir, mediaScope);
  if (mediaScope.hasExplicitPathScope || mediaScope.hasProjectInPath || mediaScope.hasEpisodeInPath || mediaScope.seriesId) {
    return scopedBase ? await findInScopedSubfoldersAsync(scopedBase, cleanBase, exists, mediaScope) : null;
  }

  const inRoot = path.join(uploadsDir, cleanBase);
  if (await isSafeUploadPathAsync(inRoot, uploadsDir) && await exists(inRoot)) return inRoot;
  return scanUnscopedProjectsAsync(projectsDir, cleanBase, exists);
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

