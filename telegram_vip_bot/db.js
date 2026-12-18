const fs = require('fs');
const path = require('path');

let activeDbPath = path.join(__dirname, 'data', 'db.json');
let memoryDB = null;

function createEmptyDB() {
  return {
    users: {},
    payments: {},
    usedSlips: {},
    usedTransactions: {
      byTransactionId: {},
      byImageHash: {}
    },
    selectedPlans: {},
    bakongSessions: {},
    activityLogs: [],
    dayHistory: [],
    catalog: [],
    dramaRequests: [],
    settings: {
      referralBonusDays: 3,
      announcementBanner: ''
    },
    referrals: {},
    meta: {}
  };
}

function normalizeDBShape(data) {
  const safe = data && typeof data === 'object' ? data : createEmptyDB();
  if (!safe.users || typeof safe.users !== 'object') safe.users = {};
  if (!safe.payments || typeof safe.payments !== 'object') safe.payments = {};
  if (!safe.usedSlips || typeof safe.usedSlips !== 'object') safe.usedSlips = {};
  if (!safe.usedTransactions || typeof safe.usedTransactions !== 'object') {
    safe.usedTransactions = { byTransactionId: {}, byImageHash: {} };
  }
  if (!safe.usedTransactions.byTransactionId || typeof safe.usedTransactions.byTransactionId !== 'object') {
    safe.usedTransactions.byTransactionId = {};
  }
  if (!safe.usedTransactions.byImageHash || typeof safe.usedTransactions.byImageHash !== 'object') {
    safe.usedTransactions.byImageHash = {};
  }
  if (!safe.selectedPlans || typeof safe.selectedPlans !== 'object') safe.selectedPlans = {};
  if (!safe.bakongSessions || typeof safe.bakongSessions !== 'object') safe.bakongSessions = {};
  if (!Array.isArray(safe.activityLogs)) safe.activityLogs = [];
  if (!Array.isArray(safe.dayHistory)) safe.dayHistory = [];
  if (!Array.isArray(safe.catalog)) safe.catalog = [];
  if (!Array.isArray(safe.dramaRequests)) safe.dramaRequests = [];
  if (!safe.settings || typeof safe.settings !== 'object') {
    safe.settings = { referralBonusDays: 3, announcementBanner: '' };
  }
  if (!safe.referrals || typeof safe.referrals !== 'object') safe.referrals = {};
  if (!safe.meta || typeof safe.meta !== 'object') safe.meta = {};
  return safe;
}

function normalizeTransactionId(trxId) {
  if (!trxId) return null;
  const clean = String(trxId).trim().replace(/\s+/g, '').toUpperCase();
  return clean.length >= 4 ? clean : null;
}

function normalizeImageHash(imageHash) {
  if (!imageHash) return null;
  const clean = String(imageHash).trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(clean) ? clean : null;
}

function resolveDbFile() {
  const customPath = process.env.DB_PATH ? String(process.env.DB_PATH).trim() : '';
  const dataDir = process.env.DATA_DIR ? String(process.env.DATA_DIR).trim() : '';
  const candidatePath = customPath || (dataDir ? path.join(dataDir, 'db.json') : '');

  if (candidatePath) {
    try {
      const targetDir = path.dirname(candidatePath);
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }
      fs.accessSync(targetDir, fs.constants.W_OK);
      return candidatePath;
    } catch (err) {
      const envLabel = customPath ? `DB_PATH="${customPath}"` : `DATA_DIR="${dataDir}"`;
      console.warn(`⚠️ Cannot write to ${envLabel} (${err.message}). Falling back to local data/db.json`);
    }
  }
  const defaultPath = path.join(__dirname, 'data', 'db.json');
  const defaultDir = path.dirname(defaultPath);
  if (!fs.existsSync(defaultDir)) {
    fs.mkdirSync(defaultDir, { recursive: true });
  }
  return defaultPath;
}

function initDB() {
  const nextPath = resolveDbFile();
  if (nextPath !== activeDbPath) {
    activeDbPath = nextPath;
    memoryDB = null;
  }
  if (!fs.existsSync(activeDbPath)) {
    const initialData = createEmptyDB();
    fs.writeFileSync(activeDbPath, JSON.stringify(initialData, null, 2), 'utf8');
    memoryDB = initialData;
  }
}

function readDB() {
  initDB();
  try {
    const raw = fs.readFileSync(activeDbPath, 'utf8');
    if (raw && raw.trim().length > 0) {
      const data = normalizeDBShape(JSON.parse(raw));
      memoryDB = data;
      return data;
    }
  } catch (err) {
    if (memoryDB) return normalizeDBShape(memoryDB);
    console.error('Error reading DB:', err.message);
  }
  return normalizeDBShape(memoryDB);
}

function writeDB(data) {
  const normalized = normalizeDBShape(data);
  memoryDB = normalized;
  try {
    const tmpPath = `${activeDbPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(normalized, null, 2), 'utf8');
    fs.renameSync(tmpPath, activeDbPath);
    return true;
  } catch {
    try {
      fs.writeFileSync(activeDbPath, JSON.stringify(normalized, null, 2), 'utf8');
      return true;
    } catch (fallbackErr) {
      console.error('Error writing DB:', fallbackErr.message);
      return false;
    }
  }
}

function getUser(userId) {
  const db = readDB();
  return db.users[String(userId)] || null;
}

function saveUser(userData) {
  const db = readDB();
  const key = String(userData.userId);
  const merged = {
    ...db.users[key],
    ...userData,
    userId: key,
    updatedAt: new Date().toISOString()
  };

  // Keep canonical expiry/reminder fields synchronized across old & new schemas
  const resolvedExpiry = userData.expiresAt || userData.expiryDate || merged.expiresAt || merged.expiryDate;
  if (resolvedExpiry) {
    merged.expiresAt = resolvedExpiry;
    merged.expiryDate = resolvedExpiry;
  }
  const resolvedDays = userData.planDays || userData.durationDays || merged.planDays || merged.durationDays;
  if (resolvedDays) {
    merged.planDays = Number(resolvedDays);
    merged.durationDays = Number(resolvedDays);
  }
  if (typeof userData.warned3d === 'boolean') {
    merged.warned3d = userData.warned3d;
    merged.reminderSent = userData.warned3d;
  } else if (typeof userData.reminderSent === 'boolean') {
    merged.warned3d = userData.reminderSent;
    merged.reminderSent = userData.reminderSent;
  }
  if (typeof userData.adminNotifiedExpired === 'boolean') {
    merged.adminNotifiedExpired = userData.adminNotifiedExpired;
  }
  if (userData.username) {
    merged.username = String(userData.username).replace(/^@+/, '');
  }

  db.users[key] = merged;
  writeDB(db);
  return db.users[key];
}

function deleteUserAndData(userId, { removePayments = true, removeActivityLogs = false } = {}) {
  const uid = String(userId || '').trim();
  if (!uid) {
    return {
      ok: false,
      userId: '',
      deletedUser: false,
      removedPaymentsCount: 0,
      removedApprovedPaymentsCount: 0,
      removedApprovedUsd: 0,
      removedSlipsCount: 0,
      removedHashesCount: 0,
      removedTrxIdsCount: 0,
      removedActivityLogsCount: 0,
      removedDayHistoryCount: 0
    };
  }

  const db = readDB();
  const existed = Boolean(db.users[uid]);
  if (existed) {
    delete db.users[uid];
  }
  if (db.selectedPlans && Object.prototype.hasOwnProperty.call(db.selectedPlans, uid)) {
    delete db.selectedPlans[uid];
  }
  if (db.bakongSessions && Object.prototype.hasOwnProperty.call(db.bakongSessions, uid)) {
    delete db.bakongSessions[uid];
  }
  if (db.referrals && Object.prototype.hasOwnProperty.call(db.referrals, uid)) {
    delete db.referrals[uid];
  }

  const removedPaymentIds = new Set();
  let removedPaymentsCount = 0;
  let removedApprovedPaymentsCount = 0;
  let removedApprovedUsd = 0;
  let removedSlipsCount = 0;
  let removedHashesCount = 0;
  let removedTrxIdsCount = 0;
  let removedActivityLogsCount = 0;
  let removedDayHistoryCount = 0;

  if (removePayments) {
    for (const [paymentId, payment] of Object.entries(db.payments || {})) {
      if (payment && String(payment.userId) === uid) {
        removedPaymentIds.add(String(paymentId));
        removedPaymentsCount++;
        if (payment.status === 'approved') {
          removedApprovedPaymentsCount++;
          const amount = Number.parseFloat(String(payment.planPriceUsd || payment.priceUsd || '0').replace(/[^0-9.]/g, ''));
          if (Number.isFinite(amount) && amount > 0) {
            removedApprovedUsd += amount;
          }
        }
        delete db.payments[paymentId];
      }
    }

    for (const [slipKey, rec] of Object.entries(db.usedSlips || {})) {
      if (rec && (String(rec.userId) === uid || removedPaymentIds.has(String(rec.paymentId)))) {
        delete db.usedSlips[slipKey];
        removedSlipsCount++;
      }
    }

    for (const [hashKey, rec] of Object.entries(db.usedTransactions?.byImageHash || {})) {
      if (rec && (String(rec.userId) === uid || removedPaymentIds.has(String(rec.paymentId)))) {
        delete db.usedTransactions.byImageHash[hashKey];
        removedHashesCount++;
      }
    }

    for (const [trxKey, rec] of Object.entries(db.usedTransactions?.byTransactionId || {})) {
      if (rec && (String(rec.userId) === uid || removedPaymentIds.has(String(rec.paymentId)))) {
        delete db.usedTransactions.byTransactionId[trxKey];
        removedTrxIdsCount++;
      }
    }
  }

  if (removeActivityLogs && Array.isArray(db.activityLogs)) {
    const beforeLen = db.activityLogs.length;
    db.activityLogs = db.activityLogs.filter(log => !log || String(log.targetUserId) !== uid);
    removedActivityLogsCount = beforeLen - db.activityLogs.length;
  }

  if (removeActivityLogs && Array.isArray(db.dayHistory)) {
    const beforeDayLen = db.dayHistory.length;
    db.dayHistory = db.dayHistory.filter(entry => !entry || String(entry.userId) !== uid);
    removedDayHistoryCount = beforeDayLen - db.dayHistory.length;
  }

  writeDB(db);
  return {
    ok: true,
    userId: uid,
    deletedUser: existed,
    removedPaymentsCount,
    removedApprovedPaymentsCount,
    removedApprovedUsd: Number(removedApprovedUsd.toFixed(2)),
    removedSlipsCount,
    removedHashesCount,
    removedTrxIdsCount,
    removedActivityLogsCount,
    removedDayHistoryCount
  };
}

function getAllUsers() {
  const db = readDB();
  return Object.values(db.users);
}

function getAllPayments() {
  const db = readDB();
  return Object.values(db.payments || {});
}

function getPaymentsByUser(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return [];
  return getAllPayments()
    .filter(p => p && String(p.userId) === uid)
    .sort((a, b) => new Date(b.requestedAt || 0).getTime() - new Date(a.requestedAt || 0).getTime());
}

const MAX_ACTIVITY_LOGS = 200;

function appendActivityLog({
  type = 'info',
  actorId = null,
  actorName = '',
  targetUserId = null,
  targetName = '',
  summary = '',
  meta = null
} = {}) {
  const db = readDB();
  const entry = {
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: String(type || 'info'),
    actorId: actorId ? String(actorId) : null,
    actorName: String(actorName || '').slice(0, 120),
    targetUserId: targetUserId ? String(targetUserId) : null,
    targetName: String(targetName || '').slice(0, 120),
    summary: String(summary || '').slice(0, 400),
    meta: meta && typeof meta === 'object' ? meta : null,
    createdAt: new Date().toISOString()
  };
  db.activityLogs.push(entry);
  if (db.activityLogs.length > MAX_ACTIVITY_LOGS) {
    db.activityLogs = db.activityLogs.slice(-MAX_ACTIVITY_LOGS);
  }
  writeDB(db);
  return entry;
}

function getActivityLogs(limit = 50) {
  const db = readDB();
  const max = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(200, Number(limit))) : 50;
  return (db.activityLogs || []).slice(-max).reverse();
}

const MAX_DAY_HISTORY = 2000;

function appendDayHistory({
  userId = null,
  days = 0,
  action = 'add',
  source = 'admin',
  reason = '',
  actorId = null,
  actorName = '',
  previousExpiresAt = null,
  newExpiresAt = null,
  createdAt = null,
  type = null,
  caption = null,
  admin = null,
  addedAt = null,
  oldExpiry = null,
  newExpiry = null
} = {}) {
  const uid = String(userId || '').trim();
  const parsedDays = Number.parseInt(String(days), 10);
  if (!uid || !Number.isFinite(parsedDays) || parsedDays === 0) {
    return null;
  }
  const normalizedAction = action === 'reduce' || parsedDays < 0 ? 'reduce' : 'add';
  const parsedDate = createdAt ? new Date(createdAt) : new Date();
  const isoCreatedAt = Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();

  const db = readDB();
  const entry = {
    id: `dh_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    userId: uid,
    type: type || (normalizedAction === 'add' && String(source || '').startsWith('admin') ? 'admin_grant' : 'day_adjustment'),
    days: parsedDays,
    action: normalizedAction,
    source: String(source || 'admin').trim().slice(0, 60) || 'admin',
    reason: String(reason || caption || '').trim().slice(0, 240),
    caption: String(caption || reason || '').trim().slice(0, 240),
    admin: String(admin || actorName || actorId || '').trim().slice(0, 120) || null,
    actorId: actorId ? String(actorId).trim() : null,
    actorName: String(actorName || '').trim().slice(0, 120),
    added_at: addedAt || isoCreatedAt,
    old_expiry: oldExpiry || (previousExpiresAt ? String(previousExpiresAt) : null),
    new_expiry: newExpiry || (newExpiresAt ? String(newExpiresAt) : null),
    previousExpiresAt: previousExpiresAt ? String(previousExpiresAt) : null,
    newExpiresAt: newExpiresAt ? String(newExpiresAt) : null,
    createdAt: isoCreatedAt
  };
  db.dayHistory.push(entry);
  if (db.dayHistory.length > MAX_DAY_HISTORY) {
    db.dayHistory = db.dayHistory.slice(-MAX_DAY_HISTORY);
  }
  writeDB(db);
  return entry;
}

function getDayHistoryByUser(userId, limit = 50) {
  const uid = String(userId || '').trim();
  if (!uid) return [];
  const max = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(200, Number(limit))) : 50;
  const db = readDB();
  return (db.dayHistory || [])
    .filter(item => item && String(item.userId) === uid)
    .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
    .slice(0, max);
}

function getCatalog() {
  const db = readDB();
  return (db.catalog || []).slice().reverse();
}

function addCatalogItem({ title, genre = 'រឿងចិន', episodesCount = '', quality = 'Full HD', badge = 'ថ្មី' } = {}) {
  const cleanTitle = String(title || '').trim().slice(0, 140);
  if (!cleanTitle) return null;
  const db = readDB();
  const item = {
    id: `cat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    title: cleanTitle,
    genre: String(genre || 'រឿងចិន').trim().slice(0, 50),
    episodesCount: String(episodesCount || '').trim().slice(0, 40),
    quality: String(quality || 'Full HD').trim().slice(0, 30),
    badge: String(badge || 'ថ្មី').trim().slice(0, 30),
    createdAt: new Date().toISOString()
  };
  db.catalog.push(item);
  if (db.catalog.length > 100) {
    db.catalog = db.catalog.slice(-100);
  }
  writeDB(db);
  return item;
}

function deleteCatalogItem(id) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return false;
  const db = readDB();
  const before = db.catalog.length;
  db.catalog = db.catalog.filter(item => item && item.id !== cleanId);
  if (db.catalog.length === before) return false;
  writeDB(db);
  return true;
}

const DRAMA_REQUEST_STATUS_SET = new Set(['pending', 'approved', 'done', 'rejected']);
const MAX_PENDING_REQUESTS_PER_USER = 3;
const DRAMA_REQUEST_COOLDOWN_MS = 60 * 1000;
const MAX_DRAMA_TITLE_LENGTH = 200;
const MAX_DRAMA_LINK_LENGTH = 500;
const MAX_DRAMA_NOTE_LENGTH = 500;

function normalizeDramaTitleForCompare(title) {
  return String(title || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function validateDramaRequestUrl(rawLink) {
  const clean = String(rawLink || '').trim();
  if (!clean) return { ok: true, value: '' };
  if (clean.length > MAX_DRAMA_LINK_LENGTH) {
    return {
      ok: false,
      error: 'invalid_link',
      message: 'លីងវែងពេក (អតិបរមា 500 តួអក្សរ)'
    };
  }
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return {
      ok: false,
      error: 'invalid_link',
      message: 'លីងមិនត្រឹមត្រូវទេ សូមបញ្ចូល URL ដែលចាប់ផ្តើមដោយ https:// ឬ http://'
    };
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || !parsed.hostname.includes('.')) {
    return {
      ok: false,
      error: 'invalid_link',
      message: 'លីងមិនត្រឹមត្រូវទេ សូមបញ្ចូល URL ដែលចាប់ផ្តើមដោយ https:// ឬ http://'
    };
  }
  return { ok: true, value: parsed.toString() };
}

function createDramaRequest({
  userId,
  name = '',
  username = '',
  title = '',
  link = '',
  note = '',
  now = new Date()
} = {}) {
  const uid = String(userId || '').trim();
  if (!uid) {
    return { ok: false, statusCode: 400, error: 'invalid_user', message: 'ព័ត៌មានគណនីមិនត្រឹមត្រូវ' };
  }

  const cleanTitle = String(title || '').trim().replace(/\s+/g, ' ');
  if (!cleanTitle) {
    return { ok: false, statusCode: 400, error: 'empty_title', message: 'សូមបញ្ចូលចំណងជើងរឿងជាមុន' };
  }
  if (cleanTitle.length > MAX_DRAMA_TITLE_LENGTH) {
    return {
      ok: false,
      statusCode: 400,
      error: 'title_too_long',
      message: `ចំណងជើងរឿងវែងពេក (អតិបរមា ${MAX_DRAMA_TITLE_LENGTH} តួអក្សរ)`
    };
  }

  const linkCheck = validateDramaRequestUrl(link);
  if (!linkCheck.ok) {
    return { ok: false, statusCode: 400, error: linkCheck.error, message: linkCheck.message };
  }

  const cleanNote = typeof note === 'string' ? note.trim() : '';
  if (cleanNote.length > MAX_DRAMA_NOTE_LENGTH) {
    return {
      ok: false,
      statusCode: 400,
      error: 'note_too_long',
      message: `កំណត់ចំណាំវែងពេក (អតិបរមា ${MAX_DRAMA_NOTE_LENGTH} តួអក្សរ)`
    };
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isFinite(nowDate.getTime()) ? nowDate.getTime() : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const db = readDB();
  const userRequests = (db.dramaRequests || []).filter(r => r && String(r.userId) === uid);

  // Duplicate pending title + user check (checked before cooldown so exact duplicates get a clear duplicate message)
  const pendingUserRequests = userRequests.filter(r => r.status === 'pending');
  const normTitle = normalizeDramaTitleForCompare(cleanTitle);
  const hasDuplicatePending = pendingUserRequests.some(
    r => normalizeDramaTitleForCompare(r.title) === normTitle
  );
  if (hasDuplicatePending) {
    return {
      ok: false,
      statusCode: 409,
      error: 'duplicate_pending_request',
      message: 'អ្នកបានសុំរឿងនេះរួចហើយ ហើយកំពុងស្ថិតក្នុងការរង់ចាំពិនិត្យ។'
    };
  }

  // Max 3 pending requests per user
  if (pendingUserRequests.length >= MAX_PENDING_REQUESTS_PER_USER) {
    return {
      ok: false,
      statusCode: 429,
      error: 'max_pending_requests',
      message: `អ្នកមានសំណើរឿងកំពុងរង់ចាំគ្រប់ ${MAX_PENDING_REQUESTS_PER_USER} រឿងហើយ សូមរង់ចាំ Admin ពិនិត្យសិន។`
    };
  }

  // 1 submit per minute rate limit
  let latestMs = -Infinity;
  for (const req of userRequests) {
    const ts = new Date(req.createdAt || 0).getTime();
    if (Number.isFinite(ts) && ts > latestMs) {
      latestMs = ts;
    }
  }
  if (Number.isFinite(latestMs) && nowMs - latestMs < DRAMA_REQUEST_COOLDOWN_MS) {
    const waitSec = Math.max(1, Math.ceil((DRAMA_REQUEST_COOLDOWN_MS - (nowMs - latestMs)) / 1000));
    return {
      ok: false,
      statusCode: 429,
      error: 'rate_limit_cooldown',
      message: `អ្នកទើបតែផ្ញើសំណើរឿងរួច សូមរង់ចាំ ${waitSec} វិនាទីទៀតមុននឹងផ្ញើសំណើថ្មី។`
    };
  }

  const cleanUsername = String(username || '').trim().replace(/^@+/, '').slice(0, 64);
  const cleanName = String(name || '').trim().slice(0, 120) || (cleanUsername ? `@${cleanUsername}` : `User ${uid}`);

  const record = {
    id: `req_${nowMs}_${Math.random().toString(36).slice(2, 6)}`,
    userId: uid,
    name: cleanName,
    username: cleanUsername,
    title: cleanTitle,
    link: linkCheck.value,
    note: cleanNote,
    status: 'pending',
    createdAt: nowIso,
    updatedAt: nowIso
  };

  db.dramaRequests.push(record);
  writeDB(db);
  return { ok: true, statusCode: 201, request: record };
}

function getAllDramaRequests({ status = 'all' } = {}) {
  const db = readDB();
  const cleanStatus = String(status || 'all').trim().toLowerCase();
  return (db.dramaRequests || [])
    .filter(item => {
      if (!item || typeof item !== 'object') return false;
      if (cleanStatus === 'all') return true;
      return String(item.status || '').toLowerCase() === cleanStatus;
    })
    .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
}

function getDramaRequestsByUser(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return [];
  return getAllDramaRequests({ status: 'all' }).filter(item => String(item.userId) === uid);
}

function getDramaRequestById(id) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return null;
  const db = readDB();
  return (db.dramaRequests || []).find(item => item && String(item.id) === cleanId) || null;
}

function updateDramaRequestStatus(id, status, { reviewedBy = null, reviewedByName = '', now = new Date() } = {}) {
  const cleanId = String(id || '').trim();
  const cleanStatus = String(status || '').trim().toLowerCase();
  if (!cleanId) {
    return { ok: false, error: 'invalid_request_id', request: null };
  }
  if (!DRAMA_REQUEST_STATUS_SET.has(cleanStatus)) {
    return { ok: false, error: 'invalid_status', request: null };
  }
  const db = readDB();
  const idx = (db.dramaRequests || []).findIndex(item => item && String(item.id) === cleanId);
  if (idx === -1) {
    return { ok: false, error: 'not_found', request: null };
  }
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowIso = Number.isFinite(nowDate.getTime()) ? nowDate.toISOString() : new Date().toISOString();
  const existing = db.dramaRequests[idx];
  const updated = {
    ...existing,
    status: cleanStatus,
    updatedAt: nowIso,
    ...(reviewedBy ? { reviewedBy: String(reviewedBy) } : {}),
    ...(reviewedByName ? { reviewedByName: String(reviewedByName).slice(0, 120) } : {})
  };
  db.dramaRequests[idx] = updated;
  writeDB(db);
  return { ok: true, error: null, previousStatus: existing.status, request: updated };
}

function deleteDramaRequest(id) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return false;
  const db = readDB();
  const before = (db.dramaRequests || []).length;
  db.dramaRequests = (db.dramaRequests || []).filter(item => item && String(item.id) !== cleanId);
  if (db.dramaRequests.length === before) return false;
  writeDB(db);
  return true;
}

function getSettings() {
  const db = readDB();
  return { ...(db.settings || {}) };
}

function updateSettings(patch = {}) {
  const db = readDB();
  const next = { ...(db.settings || {}) };
  for (const key of ['price1m', 'price3m', 'price6m']) {
    if (patch[key] !== undefined && patch[key] !== null && String(patch[key]).trim() !== '') {
      const parsed = Number.parseFloat(String(patch[key]).replace(/[^0-9.]/g, ''));
      if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1000) {
        next[key] = parsed.toFixed(2);
      }
    }
  }
  if (patch.referralBonusDays !== undefined) {
    const days = Number.parseInt(String(patch.referralBonusDays), 10);
    if (Number.isFinite(days) && days >= 0 && days <= 90) {
      next.referralBonusDays = days;
    }
  }
  if (typeof patch.announcementBanner === 'string') {
    next.announcementBanner = patch.announcementBanner.trim().slice(0, 240);
  }
  next.updatedAt = new Date().toISOString();
  db.settings = next;
  writeDB(db);
  return next;
}

function recordReferral({ referrerId, referredUserId } = {}) {
  const refBy = String(referrerId || '').trim();
  const target = String(referredUserId || '').trim();
  if (!/^\d+$/.test(refBy) || !/^\d+$/.test(target) || refBy === target) {
    return { ok: false, reason: 'invalid_referral' };
  }
  const db = readDB();
  if (db.referrals[target]) {
    return { ok: false, reason: 'already_referred', referral: db.referrals[target] };
  }
  db.referrals[target] = {
    referrerId: refBy,
    referredUserId: target,
    status: 'pending',
    rewardDays: 0,
    createdAt: new Date().toISOString(),
    rewardedAt: null
  };
  writeDB(db);
  return { ok: true, referral: db.referrals[target] };
}

function rewardReferralIfPending(referredUserId, bonusDays = 3) {
  const target = String(referredUserId || '').trim();
  const days = Number.parseInt(String(bonusDays), 10);
  if (!target || !Number.isFinite(days) || days <= 0) return { rewarded: false };
  const db = readDB();
  const rec = db.referrals[target];
  if (!rec || rec.status === 'rewarded') {
    return { rewarded: false };
  }
  rec.status = 'rewarded';
  rec.rewardDays = days;
  rec.rewardedAt = new Date().toISOString();
  db.referrals[target] = rec;
  writeDB(db);
  return { rewarded: true, referrerId: rec.referrerId, bonusDays: days, referral: rec };
}

function getReferralStatsForUser(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return { totalReferred: 0, rewardedCount: 0, totalRewardDays: 0 };
  const db = readDB();
  const all = Object.values(db.referrals || {}).filter(r => r && r.referrerId === uid);
  const rewarded = all.filter(r => r.status === 'rewarded');
  const totalRewardDays = rewarded.reduce((acc, r) => acc + Number(r.rewardDays || 0), 0);
  return {
    totalReferred: all.length,
    rewardedCount: rewarded.length,
    totalRewardDays
  };
}

function isBlockingStatus(status) {
  return status === 'pending' || status === 'approving' || status === 'approved';
}

function findDuplicateTransaction({ transactionId = null, imageHash = null, fileUniqueId = null } = {}) {
  const db = readDB();
  const normTrx = normalizeTransactionId(transactionId);
  const normHash = normalizeImageHash(imageHash);

  if (normTrx) {
    const rec = db.usedTransactions.byTransactionId[normTrx];
    if (rec && isBlockingStatus(rec.status)) {
      return { duplicate: true, reason: 'transaction_id', key: normTrx, record: rec };
    }
  }

  if (normHash) {
    const rec = db.usedTransactions.byImageHash[normHash];
    if (rec && isBlockingStatus(rec.status)) {
      return { duplicate: true, reason: 'image_hash', key: normHash, record: rec };
    }
  }

  if (fileUniqueId) {
    const rec = db.usedSlips[String(fileUniqueId)];
    if (rec && isBlockingStatus(rec.status)) {
      return { duplicate: true, reason: 'file_unique_id', key: String(fileUniqueId), record: rec };
    }
  }

  return { duplicate: false, reason: null, key: null, record: null };
}

function savePendingPayment(paymentData) {
  const db = readDB();
  const paymentId = String(paymentData.id);
  const normTrx = normalizeTransactionId(paymentData.transactionId);
  const normHash = normalizeImageHash(paymentData.imageHash);
  const nowIso = new Date().toISOString();

  db.payments[paymentId] = {
    ...paymentData,
    id: paymentId,
    transactionId: normTrx || null,
    imageHash: normHash || null,
    status: 'pending',
    requestedAt: nowIso
  };

  if (paymentData.fileUniqueId) {
    db.usedSlips[String(paymentData.fileUniqueId)] = {
      userId: paymentData.userId,
      paymentId,
      usedAt: nowIso,
      status: 'pending'
    };
  }

  if (normHash) {
    db.usedTransactions.byImageHash[normHash] = {
      imageHash: normHash,
      transactionId: normTrx || null,
      userId: paymentData.userId,
      paymentId,
      status: 'pending',
      recordedAt: nowIso
    };
  }

  if (normTrx) {
    db.usedTransactions.byTransactionId[normTrx] = {
      transactionId: normTrx,
      imageHash: normHash || null,
      userId: paymentData.userId,
      paymentId,
      status: 'pending',
      recordedAt: nowIso
    };
  }

  writeDB(db);
  return db.payments[paymentId];
}

function getPayment(id) {
  const db = readDB();
  return db.payments[String(id)] || null;
}

function updatePayment(id, updates = {}) {
  const db = readDB();
  const paymentId = String(id);
  const existing = db.payments[paymentId];
  if (!existing) return null;

  const nowIso = new Date().toISOString();
  const nextTrx = normalizeTransactionId(updates.transactionId || existing.transactionId);
  const nextHash = normalizeImageHash(updates.imageHash || existing.imageHash);
  const nextStatus = updates.status || existing.status;

  const updated = {
    ...existing,
    ...updates,
    transactionId: nextTrx || null,
    imageHash: nextHash || null,
    status: nextStatus,
    reviewedAt: nowIso
  };
  db.payments[paymentId] = updated;

  if (nextStatus === 'rejected') {
    // Only lock receipts once approved/verified (pending prevents double-submits; rejected releases lock)
    if (existing.fileUniqueId && db.usedSlips[existing.fileUniqueId]?.paymentId === paymentId) {
      delete db.usedSlips[existing.fileUniqueId];
    }
    if (nextHash && db.usedTransactions.byImageHash[nextHash]?.paymentId === paymentId) {
      delete db.usedTransactions.byImageHash[nextHash];
    }
    if (nextTrx && db.usedTransactions.byTransactionId[nextTrx]?.paymentId === paymentId) {
      delete db.usedTransactions.byTransactionId[nextTrx];
    }
  } else {
    if (existing.fileUniqueId && db.usedSlips[existing.fileUniqueId]) {
      db.usedSlips[existing.fileUniqueId].status = nextStatus;
    }
    if (nextHash) {
      db.usedTransactions.byImageHash[nextHash] = {
        ...db.usedTransactions.byImageHash[nextHash],
        imageHash: nextHash,
        transactionId: nextTrx || null,
        userId: existing.userId,
        paymentId,
        status: nextStatus,
        recordedAt: db.usedTransactions.byImageHash[nextHash]?.recordedAt || nowIso,
        updatedAt: nowIso
      };
    }
    if (nextTrx) {
      db.usedTransactions.byTransactionId[nextTrx] = {
        ...db.usedTransactions.byTransactionId[nextTrx],
        transactionId: nextTrx,
        imageHash: nextHash || null,
        userId: existing.userId,
        paymentId,
        status: nextStatus,
        recordedAt: db.usedTransactions.byTransactionId[nextTrx]?.recordedAt || nowIso,
        updatedAt: nowIso
      };
    }
  }

  writeDB(db);
  return db.payments[paymentId];
}

function claimPendingPayment(id, { targetStatus = 'approving', ...updates } = {}) {
  const paymentId = String(id || '').trim();
  if (!paymentId) {
    return { ok: false, reason: 'invalid_payment_id', payment: null };
  }
  const existing = getPayment(paymentId);
  if (!existing) {
    return { ok: false, reason: 'not_found', payment: null };
  }
  if (existing.status === 'approved') {
    return { ok: false, reason: 'already_approved', payment: existing };
  }
  if (existing.status === 'approving') {
    return { ok: false, reason: 'already_processing', payment: existing };
  }
  if (existing.status !== 'pending') {
    return { ok: false, reason: 'invalid_payment_state', payment: existing };
  }
  const updated = updatePayment(paymentId, { ...updates, status: targetStatus });
  return { ok: Boolean(updated), reason: updated ? null : 'not_found', payment: updated };
}

function releasePendingPaymentClaim(id) {
  const paymentId = String(id || '').trim();
  if (!paymentId) return null;
  const existing = getPayment(paymentId);
  if (!existing || existing.status !== 'approving') return existing || null;
  return updatePayment(paymentId, { status: 'pending' });
}

function recordVerifiedTransaction({ paymentId, userId, transactionId = null, imageHash = null, fileUniqueId = null, provider = 'manual' } = {}) {
  const db = readDB();
  const normTrx = normalizeTransactionId(transactionId);
  const normHash = normalizeImageHash(imageHash);
  const nowIso = new Date().toISOString();

  if (normTrx) {
    const existing = db.usedTransactions.byTransactionId[normTrx];
    if (existing && existing.status === 'approved' && existing.paymentId !== String(paymentId)) {
      return { ok: false, reason: 'duplicate_transaction_id' };
    }
    db.usedTransactions.byTransactionId[normTrx] = {
      transactionId: normTrx,
      imageHash: normHash || null,
      userId,
      paymentId: String(paymentId),
      provider,
      status: 'approved',
      recordedAt: nowIso
    };
  }

  if (normHash) {
    const existing = db.usedTransactions.byImageHash[normHash];
    if (existing && existing.status === 'approved' && existing.paymentId !== String(paymentId)) {
      return { ok: false, reason: 'duplicate_image_hash' };
    }
    db.usedTransactions.byImageHash[normHash] = {
      imageHash: normHash,
      transactionId: normTrx || null,
      userId,
      paymentId: String(paymentId),
      provider,
      status: 'approved',
      recordedAt: nowIso
    };
  }

  if (fileUniqueId) {
    db.usedSlips[String(fileUniqueId)] = {
      userId,
      paymentId: String(paymentId),
      usedAt: nowIso,
      status: 'approved'
    };
  }

  writeDB(db);
  return { ok: true };
}

function isSlipUsed(fileUniqueId) {
  if (!fileUniqueId) return false;
  return findDuplicateTransaction({ fileUniqueId }).duplicate;
}

function hasPendingPayment(userId) {
  const db = readDB();
  const payments = Object.values(db.payments);
  return payments.some(p => String(p.userId) === String(userId) && (p.status === 'pending' || p.status === 'approving'));
}

function getSelectedPlan(userId) {
  const db = readDB();
  return db.selectedPlans[String(userId)] || null;
}

function setSelectedPlan(userId, planId) {
  const db = readDB();
  db.selectedPlans[String(userId)] = String(planId);
  writeDB(db);
  return db.selectedPlans[String(userId)];
}

function saveBakongSession(userId, session) {
  const db = readDB();
  db.bakongSessions[String(userId)] = {
    ...session,
    userId: String(userId),
    updatedAt: new Date().toISOString()
  };
  writeDB(db);
  return db.bakongSessions[String(userId)];
}

function getBakongSession(userId) {
  const db = readDB();
  return db.bakongSessions[String(userId)] || null;
}

function clearBakongSession(userId) {
  const db = readDB();
  delete db.bakongSessions[String(userId)];
  writeDB(db);
}

function getDbPath() {
  initDB();
  return activeDbPath;
}

function getDbStats() {
  const db = readDB();
  const dbPath = activeDbPath;
  const customPath = process.env.DB_PATH || (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'db.json') : null);
  const usingCustomDbPath = Boolean(customPath && dbPath === customPath);
  let fileSizeBytes = 0;
  try {
    if (fs.existsSync(dbPath)) {
      fileSizeBytes = fs.statSync(dbPath).size;
    }
  } catch {
    fileSizeBytes = 0;
  }

  const users = Object.values(db.users);
  const nowMs = Date.now();
  const activeUsers = users.filter(u => u.status === 'active' && new Date(u.expiresAt || u.expiryDate || 0).getTime() > nowMs).length;
  const expiredUsers = users.length - activeUsers;

  const payments = Object.values(db.payments);
  const pendingPayments = payments.filter(p => p.status === 'pending').length;
  const approvedPayments = payments.filter(p => p.status === 'approved').length;
  const rejectedPayments = payments.filter(p => p.status === 'rejected').length;

  const dramaRequests = Array.isArray(db.dramaRequests) ? db.dramaRequests : [];
  const pendingDramaRequests = dramaRequests.filter(r => r && r.status === 'pending').length;

  return {
    dbPath,
    configuredDbPath: customPath,
    usingCustomDbPath,
    isPersistentDisk: usingCustomDbPath && (dbPath.startsWith('/var/data') || dbPath.startsWith('/data')),
    fileSizeBytes,
    usersTotal: users.length,
    activeUsers,
    expiredUsers,
    paymentsTotal: payments.length,
    pendingPayments,
    approvedPayments,
    rejectedPayments,
    dramaRequestsTotal: dramaRequests.length,
    pendingDramaRequests,
    usedTransactionIds: Object.keys(db.usedTransactions.byTransactionId).length,
    usedImageHashes: Object.keys(db.usedTransactions.byImageHash).length,
    usedSlips: Object.keys(db.usedSlips).length,
    selectedPlans: Object.keys(db.selectedPlans).length,
    bakongSessions: Object.keys(db.bakongSessions).length
  };
}

function parseTimestampMs(value) {
  if (!value) return NaN;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

/**
 * Remove expired transient records (old rejected/stale-pending payments and expired Bakong sessions)
 * while strictly preserving all user profiles and approved anti-duplicate transaction locks.
 */
function pruneOldData({
  now = new Date(),
  rejectedPaymentMaxAgeDays = 30,
  pendingPaymentMaxAgeDays = 7,
  bakongSessionMaxAgeHours = 24
} = {}) {
  const db = readDB();
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  const rejectedCutoffMs = nowMs - rejectedPaymentMaxAgeDays * 86400000;
  const pendingCutoffMs = nowMs - pendingPaymentMaxAgeDays * 86400000;
  const sessionCutoffMs = nowMs - bakongSessionMaxAgeHours * 3600000;

  let prunedPayments = 0;
  let prunedBakongSessions = 0;
  let prunedPendingLocks = 0;
  const removedPendingPaymentIds = new Set();

  for (const [paymentId, payment] of Object.entries(db.payments)) {
    if (!payment || typeof payment !== 'object') continue;
    if (payment.status === 'approved') continue;

    const tsMs = parseTimestampMs(payment.reviewedAt || payment.requestedAt);
    if (!Number.isFinite(tsMs)) continue;

    if (payment.status === 'rejected' && tsMs < rejectedCutoffMs) {
      delete db.payments[paymentId];
      prunedPayments++;
    } else if (payment.status === 'pending' && tsMs < pendingCutoffMs) {
      delete db.payments[paymentId];
      removedPendingPaymentIds.add(paymentId);
      prunedPayments++;
    }
  }

  for (const [key, rec] of Object.entries(db.usedTransactions.byTransactionId)) {
    if (!rec || rec.status === 'approved') continue;
    const tsMs = parseTimestampMs(rec.updatedAt || rec.recordedAt);
    const shouldDrop =
      rec.status === 'rejected' ||
      removedPendingPaymentIds.has(String(rec.paymentId)) ||
      (rec.status === 'pending' && Number.isFinite(tsMs) && tsMs < pendingCutoffMs);
    if (shouldDrop) {
      delete db.usedTransactions.byTransactionId[key];
      prunedPendingLocks++;
    }
  }

  for (const [key, rec] of Object.entries(db.usedTransactions.byImageHash)) {
    if (!rec || rec.status === 'approved') continue;
    const tsMs = parseTimestampMs(rec.updatedAt || rec.recordedAt);
    const shouldDrop =
      rec.status === 'rejected' ||
      removedPendingPaymentIds.has(String(rec.paymentId)) ||
      (rec.status === 'pending' && Number.isFinite(tsMs) && tsMs < pendingCutoffMs);
    if (shouldDrop) {
      delete db.usedTransactions.byImageHash[key];
      prunedPendingLocks++;
    }
  }

  for (const [key, rec] of Object.entries(db.usedSlips)) {
    if (!rec || rec.status === 'approved') continue;
    const tsMs = parseTimestampMs(rec.usedAt);
    const shouldDrop =
      rec.status === 'rejected' ||
      removedPendingPaymentIds.has(String(rec.paymentId)) ||
      (rec.status === 'pending' && Number.isFinite(tsMs) && tsMs < pendingCutoffMs);
    if (shouldDrop) {
      delete db.usedSlips[key];
      prunedPendingLocks++;
    }
  }

  for (const [userId, session] of Object.entries(db.bakongSessions)) {
    if (!session || typeof session !== 'object') {
      delete db.bakongSessions[userId];
      prunedBakongSessions++;
      continue;
    }
    const tsMs = parseTimestampMs(session.updatedAt || session.createdAt);
    if (Number.isFinite(tsMs) && tsMs < sessionCutoffMs) {
      delete db.bakongSessions[userId];
      prunedBakongSessions++;
    }
  }

  const totalPruned = prunedPayments + prunedBakongSessions + prunedPendingLocks;
  if (totalPruned > 0) {
    writeDB(db);
  }

  return {
    prunedPayments,
    prunedBakongSessions,
    prunedPendingLocks,
    totalPruned
  };
}

function validateAndRestoreDB(rawJsonText) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawJsonText || ''));
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'invalid_shape' };
  }
  if (!parsed.users || typeof parsed.users !== 'object' || Array.isArray(parsed.users)) {
    return { ok: false, error: 'missing_users_object' };
  }
  const normalized = normalizeDBShape(parsed);
  const wrote = writeDB(normalized);
  if (!wrote) {
    return { ok: false, error: 'write_failed' };
  }
  return {
    ok: true,
    usersCount: Object.keys(normalized.users).length,
    paymentsCount: Object.keys(normalized.payments).length
  };
}

module.exports = {
  initDB,
  readDB,
  writeDB,
  validateAndRestoreDB,
  getDbPath,
  getDbStats,
  pruneOldData,
  getUser,
  saveUser,
  deleteUserAndData,
  getAllUsers,
  getAllPayments,
  getPaymentsByUser,
  appendActivityLog,
  getActivityLogs,
  appendDayHistory,
  getDayHistoryByUser,
  getCatalog,
  addCatalogItem,
  deleteCatalogItem,
  validateDramaRequestUrl,
  createDramaRequest,
  getAllDramaRequests,
  getDramaRequestsByUser,
  getDramaRequestById,
  updateDramaRequestStatus,
  deleteDramaRequest,
  getSettings,
  updateSettings,
  recordReferral,
  rewardReferralIfPending,
  getReferralStatsForUser,
  normalizeTransactionId,
  normalizeImageHash,
  findDuplicateTransaction,
  savePendingPayment,
  getPayment,
  updatePayment,
  claimPendingPayment,
  releasePendingPaymentClaim,
  recordVerifiedTransaction,
  isSlipUsed,
  hasPendingPayment,
  getSelectedPlan,
  setSelectedPlan,
  saveBakongSession,
  getBakongSession,
  clearBakongSession
};
