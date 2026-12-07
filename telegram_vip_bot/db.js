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

function getAllUsers() {
  const db = readDB();
  return Object.values(db.users);
}

function isBlockingStatus(status) {
  return status === 'pending' || status === 'approved';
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
  return payments.some(p => String(p.userId) === String(userId) && p.status === 'pending');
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
  getAllUsers,
  normalizeTransactionId,
  normalizeImageHash,
  findDuplicateTransaction,
  savePendingPayment,
  getPayment,
  updatePayment,
  recordVerifiedTransaction,
  isSlipUsed,
  hasPendingPayment,
  getSelectedPlan,
  setSelectedPlan,
  saveBakongSession,
  getBakongSession,
  clearBakongSession
};
