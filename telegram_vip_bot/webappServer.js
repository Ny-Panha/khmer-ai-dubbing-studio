const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const {
  DEFAULT_PLAN_ID,
  getPlans,
  resolvePlan,
  resolveAdminContactUrl,
  resolveWebAppUrl,
  getUserExpiresAt,
  computeStackedSubscription,
  buildRenewVipKeyboard,
  buildContactAdminKeyboard,
  buildAdminApprovalKeyboard,
  buildAdminPaymentSubmitCaption,
  buildAdminPaymentApprovedMessage,
  buildAdminDramaRequestCard,
  buildUserDramaRequestStatusMessage,
  getDramaRequestStatusLabel,
  formatDate,
  escapeHTML
} = require('./ui');
const {
  DAY_MS,
  THREE_DAYS_MS,
  addDaysToUser,
  addDaysToAllActiveUsers,
  kickAndUnbanExpiredUser
} = require('./expiry');
const {
  DEFAULT_BAKONG_API_URL,
  sha256Buffer,
  downloadTelegramPhotoBuffer
} = require('./paymentVerification');

const DEFAULT_AUTH_MAX_AGE_SEC = 24 * 60 * 60; // 24 hours
const FUTURE_SKEW_TOLERANCE_SEC = 300; // 5 minutes
const MAX_JSON_BODY_BYTES = 64 * 1024; // 64 KB
const MAX_RECEIPT_BODY_BYTES = 6 * 1024 * 1024; // 6 MB for base64 receipt upload
const DEFAULT_WEBAPP_PORT = 3050;
const DEFAULT_WEBAPP_HOST = '0.0.0.0';

function resolveWebAppPort(env = process.env) {
  const raw = env?.PORT || env?.WEBAPP_PORT || DEFAULT_WEBAPP_PORT;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
    return parsed;
  }
  return DEFAULT_WEBAPP_PORT;
}

function resolveWebAppUrlFromEnv(env = process.env) {
  const explicit = resolveWebAppUrl({ webAppUrl: env?.WEBAPP_URL || '' });
  if (explicit) return explicit;
  return resolveWebAppUrl({ webAppUrl: env?.RENDER_EXTERNAL_URL || '' });
}

function formatPhnomPenhDate(date) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Phnom_Penh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  }).format(date);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon'
};

/**
 * Parse comma/space separated admin IDs from ADMIN_CHAT_ID, ADMIN_ID, ADMIN_IDS.
 */
function parseAdminIdSet({ adminChatId = '', adminId = '', adminIds = '' } = {}) {
  const result = new Set();
  const sources = [adminChatId, adminId, adminIds];
  for (const src of sources) {
    if (!src) continue;
    const parts = Array.isArray(src) ? src : String(src).split(/[\s,;]+/);
    for (const part of parts) {
      const clean = String(part || '').trim();
      if (/^\d+$/.test(clean)) {
        result.add(clean);
      }
    }
  }
  return result;
}

/**
 * Check if a verified Telegram user object is an Admin.
 */
function isVerifiedAdmin(user, { adminIdSet = new Set(), adminUsername = '' } = {}) {
  if (!user || !user.id) return false;
  const uid = String(user.id).trim();
  if (adminIdSet.size > 0) {
    return adminIdSet.has(uid);
  }
  const cleanAdminUsername = String(adminUsername || '').trim().replace(/^@+/, '').toLowerCase();
  const userHandle = String(user.username || '').trim().replace(/^@+/, '').toLowerCase();
  return Boolean(cleanAdminUsername && userHandle && userHandle === cleanAdminUsername);
}

/**
 * Strict Telegram WebApp initData HMAC-SHA256 verification.
 * Spec: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
function verifyTelegramInitData(initData, botToken, {
  maxAgeSec = DEFAULT_AUTH_MAX_AGE_SEC,
  nowSec = Math.floor(Date.now() / 1000)
} = {}) {
  const raw = String(initData || '').trim();
  if (!raw) {
    return { ok: false, error: 'missing_init_data' };
  }
  const token = String(botToken || '').trim();
  if (!token) {
    return { ok: false, error: 'missing_bot_token' };
  }

  let params;
  try {
    params = new URLSearchParams(raw);
  } catch {
    return { ok: false, error: 'malformed_init_data' };
  }

  const receivedHash = String(params.get('hash') || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(receivedHash)) {
    return { ok: false, error: 'invalid_hash_format' };
  }

  const pairs = [];
  for (const [key, value] of params.entries()) {
    if (key === 'hash') continue;
    pairs.push([key, value]);
  }
  if (pairs.length === 0) {
    return { ok: false, error: 'empty_payload' };
  }

  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(token)
    .digest();

  const expectedHashHex = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  const receivedBuf = Buffer.from(receivedHash, 'hex');
  const expectedBuf = Buffer.from(expectedHashHex, 'hex');
  if (receivedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(receivedBuf, expectedBuf)) {
    return { ok: false, error: 'invalid_signature' };
  }

  const authDateRaw = params.get('auth_date');
  const authDate = Number.parseInt(String(authDateRaw || ''), 10);
  if (!Number.isFinite(authDate) || authDate <= 0) {
    return { ok: false, error: 'missing_auth_date' };
  }

  if (maxAgeSec > 0) {
    const ageSec = nowSec - authDate;
    if (ageSec > maxAgeSec) {
      return { ok: false, error: 'init_data_expired' };
    }
    if (authDate > nowSec + FUTURE_SKEW_TOLERANCE_SEC) {
      return { ok: false, error: 'auth_date_in_future' };
    }
  }

  const userRaw = params.get('user');
  if (!userRaw) {
    return { ok: false, error: 'missing_user' };
  }

  let user;
  try {
    user = JSON.parse(userRaw);
  } catch {
    return { ok: false, error: 'invalid_user_json' };
  }

  if (!user || typeof user !== 'object' || !/^\d+$/.test(String(user.id || ''))) {
    return { ok: false, error: 'invalid_user_id' };
  }

  return {
    ok: true,
    authDate,
    queryId: params.get('query_id') || null,
    user: {
      id: String(user.id),
      first_name: user.first_name || '',
      last_name: user.last_name || '',
      username: user.username ? String(user.username).replace(/^@+/, '') : '',
      language_code: user.language_code || '',
      photo_url: user.photo_url || ''
    }
  };
}

/**
 * Helper used in tests (and optional local tooling) to generate valid Telegram WebApp initData.
 */
function signTelegramInitData(fields = {}, botToken) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    if (k === 'hash' || v === undefined || v === null) continue;
    params.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const pairs = [];
  for (const [k, v] of params.entries()) {
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(String(botToken)).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

function classifyMemberRecord(user, nowDate = new Date()) {
  const nowMs = nowDate.getTime();
  const expiresAt = getUserExpiresAt(user);
  const joinedAt = user?.joinedAt || null;
  const joinedDate = joinedAt ? new Date(joinedAt) : null;
  const validJoinedDate = joinedDate && Number.isFinite(joinedDate.getTime()) ? joinedDate : null;
  const expMs = expiresAt ? expiresAt.getTime() : 0;
  const isActive = Boolean(user && user.status === 'active' && expiresAt && expMs > nowMs);
  const msLeft = expiresAt ? expMs - nowMs : 0;
  const daysLeft = isActive ? Math.max(1, Math.ceil(msLeft / DAY_MS)) : 0;
  const isExpiringSoon = Boolean(isActive && msLeft <= THREE_DAYS_MS);

  let effectiveStatus = 'expired';
  if (isExpiringSoon) {
    effectiveStatus = 'expiring_soon';
  } else if (isActive) {
    effectiveStatus = 'active';
  } else if (user?.status === 'expired_pending_action') {
    effectiveStatus = 'expired_pending';
  }

  return {
    userId: String(user?.userId || ''),
    name: user?.name || `User ${user?.userId || ''}`,
    username: user?.username ? String(user.username).replace(/^@+/, '') : '',
    status: user?.status || 'expired',
    effectiveStatus,
    isActive,
    isExpiringSoon,
    daysLeft,
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    expiresAtFormatted: expiresAt ? formatDate(expiresAt) : null,
    joinedAt,
    joinedAtFormatted: validJoinedDate ? formatPhnomPenhDate(validJoinedDate) : null,
    planId: user?.planId || null,
    planName: user?.planName || null,
    planDays: user?.planDays || user?.durationDays || null,
    note: user?.note || ''
  };
}

function getPhnomPenhDateKey(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Phnom_Penh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function parseRevenueDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;

  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, date };
}

function revenueDayStartMs(date) {
  return date.getTime() - (7 * 60 * 60 * 1000);
}

function getPaymentTimestamp(payment) {
  return payment?.reviewedAt || payment?.approvedAt || payment?.createdAt || payment?.requestedAt || null;
}

function getPaymentAmount(payment) {
  return Number.parseFloat(String(payment?.planPriceUsd || payment?.priceUsd || '0').replace(/[^0-9.]/g, ''));
}

function getFilteredPaymentAmount(payment, planConfig = {}) {
  if (payment?.approvedPlanId) {
    const approvedPlan = getPlans(planConfig).find(plan => plan.id === String(payment.approvedPlanId));
    if (approvedPlan) {
      return Number.parseFloat(String(approvedPlan.priceUsd || '0').replace(/[^0-9.]/g, ''));
    }
  }
  return getPaymentAmount(payment);
}

function computeFilteredRevenue(payments = [], filter = {}, nowDate = new Date(), planConfig = {}) {
  const range = String(filter.range || 'month').trim().toLowerCase();
  if (!['day', 'month', 'year', 'custom', 'all'].includes(range)) {
    throw Object.assign(new Error('Invalid revenue range.'), { statusCode: 400 });
  }

  const today = getPhnomPenhDateKey(nowDate);
  let from = null;
  let to = null;

  if (range === 'day') {
    from = filter.date || today;
    to = from;
  } else if (range === 'month') {
    const month = String(filter.month || today.slice(0, 7));
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      throw Object.assign(new Error('Invalid month. Use YYYY-MM.'), { statusCode: 400 });
    }
    from = `${month}-01`;
    const [year, monthNumber] = month.split('-').map(Number);
    const monthEnd = new Date(0);
    monthEnd.setUTCHours(0, 0, 0, 0);
    monthEnd.setUTCFullYear(year, monthNumber, 0);
    to = `${month}-${String(monthEnd.getUTCDate()).padStart(2, '0')}`;
  } else if (range === 'year') {
    const year = String(filter.year || today.slice(0, 4));
    if (!/^\d{4}$/.test(year) || Number(year) < 1) {
      throw Object.assign(new Error('Invalid year. Use YYYY.'), { statusCode: 400 });
    }
    from = `${year}-01-01`;
    to = `${year}-12-31`;
  } else if (range === 'custom') {
    from = filter.from;
    to = filter.to;
    if (!parseRevenueDate(from) || !parseRevenueDate(to)) {
      throw Object.assign(new Error('Custom range requires valid from and to dates (YYYY-MM-DD).'), { statusCode: 400 });
    }
    if (from > to) {
      throw Object.assign(new Error('Custom range start date must not be after the end date.'), { statusCode: 400 });
    }
  }

  const fromDate = from ? parseRevenueDate(from) : null;
  const toDate = to ? parseRevenueDate(to) : null;
  if ((from && !fromDate) || (to && !toDate)) {
    throw Object.assign(new Error('Invalid date. Use YYYY-MM-DD.'), { statusCode: 400 });
  }

  const startMs = fromDate ? revenueDayStartMs(fromDate.date) : null;
  const endExclusiveMs = toDate
    ? revenueDayStartMs(new Date(toDate.date.getTime() + 24 * 60 * 60 * 1000))
    : null;
  let filteredRevenue = 0;
  let filteredPaymentsCount = 0;

  for (const payment of payments) {
    if (!payment || payment.status !== 'approved') continue;

    const timestamp = getPaymentTimestamp(payment);
    const timestampMs = timestamp ? new Date(timestamp).getTime() : NaN;
    if (range !== 'all') {
      if (!Number.isFinite(timestampMs) || timestampMs < startMs || timestampMs >= endExclusiveMs) continue;
    }

    filteredPaymentsCount++;
    const amount = getFilteredPaymentAmount(payment, planConfig);
    if (Number.isFinite(amount) && amount > 0) filteredRevenue += amount;
  }

  return {
    filteredRevenue: Number(filteredRevenue.toFixed(2)),
    filteredPaymentsCount,
    range,
    from,
    to,
    periodLabel: range === 'all' ? 'all' : range === 'custom' ? `${from} – ${to}` : range === 'day' ? from : range === 'month' ? from.slice(0, 7) : from.slice(0, 4)
  };
}

function computeRevenueStats(payments = [], nowDate = new Date()) {
  const nowDayKey = getPhnomPenhDateKey(nowDate);
  const nowMonthKey = nowDayKey.slice(0, 7);
  let totalUsd = 0;
  let monthUsd = 0;
  let todayUsd = 0;
  let pendingCount = 0;
  let approvedCount = 0;
  let rejectedCount = 0;

  for (const p of payments) {
    if (!p || typeof p !== 'object') continue;
    if (p.status === 'pending') pendingCount++;
    else if (p.status === 'rejected') rejectedCount++;
    else if (p.status === 'approved') {
      approvedCount++;
      const price = getPaymentAmount(p);
      if (Number.isFinite(price) && price > 0) {
        totalUsd += price;
        const timestamp = getPaymentTimestamp(p);
        const timestampMs = timestamp ? new Date(timestamp).getTime() : NaN;
        if (Number.isFinite(timestampMs)) {
          const dateKey = getPhnomPenhDateKey(new Date(timestampMs));
          if (dateKey.slice(0, 7) === nowMonthKey) monthUsd += price;
          if (dateKey === nowDayKey) todayUsd += price;
        }
      }
    }
  }

  return {
    totalUsd: Number(totalUsd.toFixed(2)),
    monthUsd: Number(monthUsd.toFixed(2)),
    todayUsd: Number(todayUsd.toFixed(2)),
    pendingCount,
    approvedCount,
    rejectedCount,
    allCount: payments.length
  };
}

function computeAdminStats(users = [], dbStats = {}, nowDate = new Date(), payments = null) {
  let activeCount = 0;
  let expiringSoonCount = 0;
  let expiredCount = 0;

  for (const u of users) {
    if (!u || !u.userId) continue;
    const item = classifyMemberRecord(u, nowDate);
    if (item.isActive) {
      activeCount++;
      if (item.isExpiringSoon) {
        expiringSoonCount++;
      }
    } else {
      expiredCount++;
    }
  }

  const revenue = Array.isArray(payments) ? computeRevenueStats(payments, nowDate) : null;

  return {
    totalUsers: activeCount + expiredCount,
    activeCount,
    expiringSoonCount,
    expiredCount,
    pendingPaymentsCount: revenue ? revenue.pendingCount : Number(dbStats?.pendingPayments || 0),
    approvedPaymentsCount: revenue ? revenue.approvedCount : Number(dbStats?.approvedPayments || 0),
    rejectedPaymentsCount: revenue ? revenue.rejectedCount : Number(dbStats?.rejectedPayments || 0),
    revenueTotalUsd: revenue ? revenue.totalUsd : 0,
    revenueMonthUsd: revenue ? revenue.monthUsd : 0,
    revenueTodayUsd: revenue ? revenue.todayUsd : 0,
    pendingDramaRequestsCount: Number(dbStats?.pendingDramaRequests || 0)
  };
}

function filterAndSortMembers(users = [], {
  filter = 'all',
  search = '',
  dateField = 'expiresAt',
  from = '',
  to = '',
  minDays: rawMinDays = '',
  maxDays: rawMaxDays = '',
  sort = 'soonest',
  nowDate = new Date()
} = {}) {
  const cleanFilter = String(filter || 'all').trim().toLowerCase();
  const cleanSearch = String(search || '').trim().toLowerCase().replace(/^@+/, '');
  const cleanDateField = String(dateField || 'expiresAt').trim();
  const cleanSort = String(sort || 'soonest').trim().toLowerCase();
  if (!['expiresAt', 'joinedAt'].includes(cleanDateField)) {
    throw Object.assign(new Error('Invalid member date field.'), { statusCode: 400 });
  }
  if (!['soonest', 'longest', 'newest'].includes(cleanSort)) {
    throw Object.assign(new Error('Invalid member sort order.'), { statusCode: 400 });
  }

  const parseDaysBound = value => {
    const raw = String(value ?? '').trim();
    if (!/^\d+$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : null;
  };
  let minDays = parseDaysBound(rawMinDays);
  let maxDays = parseDaysBound(rawMaxDays);
  if (minDays !== null && maxDays !== null && minDays > maxDays) {
    [minDays, maxDays] = [maxDays, minDays];
  }

  const cleanFrom = String(from || '').trim();
  const cleanTo = String(to || '').trim();
  const fromDate = cleanFrom ? parseRevenueDate(cleanFrom) : null;
  const toDate = cleanTo ? parseRevenueDate(cleanTo) : null;
  if ((cleanFrom && !fromDate) || (cleanTo && !toDate)) {
    throw Object.assign(new Error('Member date filters must use valid YYYY-MM-DD dates.'), { statusCode: 400 });
  }
  if (cleanFrom && cleanTo && cleanFrom > cleanTo) {
    throw Object.assign(new Error('Member date range start must not be after the end date.'), { statusCode: 400 });
  }
  const startMs = fromDate ? revenueDayStartMs(fromDate.date) : null;
  const endExclusiveMs = toDate
    ? revenueDayStartMs(new Date(toDate.date.getTime() + 24 * 60 * 60 * 1000))
    : null;
  const hasDayBounds = minDays !== null || maxDays !== null;
  const hasDateBounds = Boolean(cleanFrom || cleanTo);

  const classified = users
    .filter(u => u && u.userId)
    .map(u => classifyMemberRecord(u, nowDate));

  const filtered = classified.filter(item => {
    if (cleanFilter === 'active' && !item.isActive) return false;
    if (cleanFilter === 'expiring_soon' && !item.isExpiringSoon) return false;
    if (cleanFilter === 'expired' && item.isActive) return false;
    if (hasDayBounds) {
      if (!item.isActive) return false;
      if (minDays !== null && item.daysLeft < minDays) return false;
      if (maxDays !== null && item.daysLeft > maxDays) return false;
    }

    if (hasDateBounds) {
      const timestamp = item[cleanDateField];
      const timestampMs = timestamp ? new Date(timestamp).getTime() : NaN;
      if (!Number.isFinite(timestampMs)) return false;
      if (startMs !== null && timestampMs < startMs) return false;
      if (endExclusiveMs !== null && timestampMs >= endExclusiveMs) return false;
    }

    if (cleanSearch) {
      const hay = `${item.name} ${item.username} ${item.userId} ${item.planName || ''} ${item.note || ''}`.toLowerCase();
      if (!hay.includes(cleanSearch)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    const aMs = a.expiresAt ? new Date(a.expiresAt).getTime() : 0;
    const bMs = b.expiresAt ? new Date(b.expiresAt).getTime() : 0;
    if (cleanSort === 'newest') {
      const aJoinedMs = a.joinedAt ? new Date(a.joinedAt).getTime() : NaN;
      const bJoinedMs = b.joinedAt ? new Date(b.joinedAt).getTime() : NaN;
      const aHasJoinedAt = Number.isFinite(aJoinedMs);
      const bHasJoinedAt = Number.isFinite(bJoinedMs);
      if (aHasJoinedAt !== bHasJoinedAt) return aHasJoinedAt ? -1 : 1;
      return aHasJoinedAt ? bJoinedMs - aJoinedMs : 0;
    }

    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    if (a.isActive && cleanSort === 'longest') {
      return b.daysLeft - a.daysLeft || bMs - aMs;
    }
    return a.isActive ? aMs - bMs : bMs - aMs;
  });

  return filtered;
}

function resolveTargetUserForApi(db, target) {
  const raw = String(target || '').trim();
  if (!raw) return { userId: null, user: null, error: 'invalid_target' };
  if (/^\d+$/.test(raw)) {
    return { userId: raw, user: db.getUser(raw), error: null };
  }
  const handle = raw.replace(/^@+/, '').trim().toLowerCase();
  if (!handle) return { userId: null, user: null, error: 'invalid_target' };
  const found = db.getAllUsers().find(
    u => u && u.username && String(u.username).replace(/^@+/, '').trim().toLowerCase() === handle
  );
  if (!found) {
    return { userId: null, user: null, error: 'user_not_found' };
  }
  return { userId: String(found.userId), user: found, error: null };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', err => reject(err));
  });
}

function serveStaticFile(req, res, webappDir, pathname) {
  const relPath = pathname === '/' || pathname === '' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (relPath.includes('..') || relPath.includes('\0')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  const rootResolved = path.resolve(webappDir);
  const targetPath = path.resolve(rootResolved, relPath);
  if (targetPath !== rootResolved && !targetPath.startsWith(`${rootResolved}${path.sep}`)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(targetPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  try {
    const content = fs.readFileSync(targetPath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': ext === '.html' ? 'no-store, max-age=0' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(content);
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal Server Error');
  }
}

function resolveSafeKhqrAssetPath(plan, baseDir = __dirname) {
  if (!plan || !plan.imagePath) return null;
  const assetsRoot = path.resolve(baseDir, 'assets');
  const candidate = path.resolve(baseDir, String(plan.imagePath));
  if (candidate.startsWith(`${assetsRoot}${path.sep}`) && fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory()) {
    return candidate;
  }
  if (plan.id === '1m') {
    for (const rel of ['assets/1$.png', 'assets/khqr.png', 'assets/khqr.jpg']) {
      const fb = path.resolve(baseDir, rel);
      if (fb.startsWith(`${assetsRoot}${path.sep}`) && fs.existsSync(fb)) {
        return fb;
      }
    }
  }
  return null;
}

function logAdminActivity(db, entry) {
  if (db && typeof db.appendActivityLog === 'function') {
    try {
      db.appendActivityLog(entry);
    } catch {
      // Non-fatal logging failure
    }
  }
}

function getEffectiveUiConfig(db, uiConfig = {}) {
  const settings = db && typeof db.getSettings === 'function' ? db.getSettings() : {};
  return {
    ...uiConfig,
    ...(settings.price1m ? { price1m: settings.price1m, priceUsd: settings.price1m } : {}),
    ...(settings.price3m ? { price3m: settings.price3m } : {}),
    ...(settings.price6m ? { price6m: settings.price6m } : {})
  };
}

function buildDailyRevenueSeries(payments = [], nowDate = new Date(), daysCount = 14) {
  const buckets = [];
  const byKey = new Map();
  for (let i = daysCount - 1; i >= 0; i--) {
    const d = new Date(nowDate.getTime() - i * DAY_MS);
    const key = d.toISOString().slice(0, 10);
    const label = `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const item = { date: key, label, amountUsd: 0, count: 0 };
    buckets.push(item);
    byKey.set(key, item);
  }
  for (const p of payments) {
    if (!p || p.status !== 'approved') continue;
    const key = String(p.reviewedAt || p.requestedAt || '').slice(0, 10);
    const bucket = byKey.get(key);
    if (!bucket) continue;
    const price = Number.parseFloat(String(p.planPriceUsd || p.priceUsd || '0').replace(/[^0-9.]/g, ''));
    if (Number.isFinite(price) && price > 0) {
      bucket.amountUsd = Number((bucket.amountUsd + price).toFixed(2));
      bucket.count += 1;
    }
  }
  return buckets;
}

function escapeCsvCell(value) {
  const str = String(value === undefined || value === null ? '' : value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function sanitizePaymentForApi(payment) {
  if (!payment || typeof payment !== 'object') return null;
  return {
    id: String(payment.id || ''),
    userId: String(payment.userId || ''),
    name: payment.name || `User ${payment.userId || ''}`,
    username: payment.username ? String(payment.username).replace(/^@+/, '') : '',
    planId: payment.planId || DEFAULT_PLAN_ID,
    planTitle: payment.planTitle || 'VIP',
    planDays: Number(payment.planDays || 30),
    planPriceUsd: payment.planPriceUsd || '1.00',
    approvedPlanId: payment.approvedPlanId || null,
    approvedDays: payment.approvedDays || null,
    transactionId: payment.transactionId || null,
    imageHashShort: payment.imageHash ? `${String(payment.imageHash).slice(0, 12)}...` : null,
    hasPhoto: Boolean(payment.photoFileId || payment.localReceiptBase64),
    status: payment.status || 'pending',
    rejectReason: payment.rejectReason || '',
    requestedAt: payment.requestedAt || null,
    reviewedAt: payment.reviewedAt || null
  };
}

function buildFallbackAdminReceiptCaption(payment = {}, plan = {}) {
  return buildAdminPaymentSubmitCaption({
    payment,
    plan,
    source: 'webapp',
    now: payment.createdAt || payment.requestedAt || new Date()
  });
}

function defaultRetrySleep(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

function isRetryableTelegramError(err) {
  if (!err) return false;
  const statusCode = Number(err?.response?.statusCode || err?.response?.body?.error_code || 0);
  if (statusCode === 429 || statusCode >= 500) return true;
  if (statusCode >= 400 && statusCode < 500) return false;
  const msg = String(err?.message || '').toLowerCase();
  if (
    msg.includes('400 bad request') ||
    msg.includes('401 unauthorized') ||
    msg.includes('403 forbidden') ||
    msg.includes('404 not found') ||
    msg.includes('bot was blocked') ||
    msg.includes('chat not found')
  ) {
    return false;
  }
  return true;
}

async function callTelegramWithRetry(fn, {
  attempts = 3,
  baseDelayMs = 400,
  sleep = defaultRetrySleep
} = {}) {
  const maxAttempts = Math.max(1, Number(attempts) || 1);
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isRetryableTelegramError(err)) {
        throw err;
      }
      if (baseDelayMs > 0) {
        await sleep(baseDelayMs * attempt);
      }
    }
  }
  throw lastErr;
}

async function postWelcomeToVipGroup(bot, vipChannelId, text, logger = console) {
  if (!bot || !vipChannelId || typeof bot.sendMessage !== 'function') return false;
  try {
    await bot.sendMessage(vipChannelId, text, { message_thread_id: 1, parse_mode: 'HTML' });
    return true;
  } catch {
    try {
      await bot.sendMessage(vipChannelId, text, { parse_mode: 'HTML' });
      return true;
    } catch (err) {
      logger.warn(`[WebApp] Could not post VIP welcome announcement to group: ${err.message}`);
      return false;
    }
  }
}

function sanitizeDramaRequestForApi(item) {
  if (!item || typeof item !== 'object') return null;
  return {
    id: String(item.id || ''),
    userId: String(item.userId || ''),
    name: item.name || `User ${item.userId || ''}`,
    username: item.username ? String(item.username).replace(/^@+/, '') : '',
    title: String(item.title || ''),
    link: String(item.link || ''),
    note: String(item.note || ''),
    status: String(item.status || 'pending').toLowerCase(),
    statusLabel: getDramaRequestStatusLabel(item.status),
    createdAt: item.createdAt || null,
    updatedAt: item.updatedAt || null
  };
}

function computeDramaRequestCounts(requests = []) {
  const counts = { all: 0, pending: 0, approved: 0, done: 0, rejected: 0 };
  for (const item of requests) {
    if (!item || typeof item !== 'object') continue;
    counts.all += 1;
    const status = String(item.status || 'pending').toLowerCase();
    if (Object.prototype.hasOwnProperty.call(counts, status)) {
      counts[status] += 1;
    }
  }
  return counts;
}

function resolveAdminNotifyChatIds({ adminChatId = '', adminIdSet = new Set() } = {}) {
  const recipients = new Set();
  if (adminChatId && /^-?\d+$/.test(String(adminChatId).trim())) {
    recipients.add(String(adminChatId).trim());
  }
  if (adminIdSet && typeof adminIdSet[Symbol.iterator] === 'function') {
    for (const id of adminIdSet) {
      const clean = String(id || '').trim();
      if (/^-?\d+$/.test(clean)) {
        recipients.add(clean);
      }
    }
  }
  return [...recipients];
}

async function notifyAdminsNewDramaRequest({
  bot,
  adminChatId = '',
  adminIdSet = new Set(),
  request,
  logger = console,
  retryOptions = {}
} = {}) {
  if (!bot || typeof bot.sendMessage !== 'function' || !request) {
    return { notifiedCount: 0, recipients: [] };
  }
  const recipients = resolveAdminNotifyChatIds({ adminChatId, adminIdSet });
  if (recipients.length === 0) {
    return { notifiedCount: 0, recipients: [] };
  }
  const card = buildAdminDramaRequestCard(request);
  let notifiedCount = 0;
  for (const chatId of recipients) {
    try {
      await callTelegramWithRetry(
        () => bot.sendMessage(chatId, card.text, {
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: card.reply_markup
        }),
        retryOptions
      );
      notifiedCount += 1;
    } catch (err) {
      logger.warn(`[DramaRequest] Failed to notify admin ${chatId}: ${err.message}`);
    }
  }
  return { notifiedCount, recipients };
}

async function notifyAdminsPaymentSubmitted({
  bot,
  adminChatId = '',
  adminIdSet = new Set(),
  payment = {},
  plan = {},
  photoSource = null,
  fileOptions = undefined,
  uiConfig = {},
  source = 'bot',
  now = new Date(),
  logger = console,
  retryOptions = {}
} = {}) {
  const caption = payment.adminCaption || buildAdminPaymentSubmitCaption({
    payment,
    plan,
    source,
    now
  });
  const recipients = resolveAdminNotifyChatIds({ adminChatId, adminIdSet });
  if (!bot || recipients.length === 0) {
    if (recipients.length === 0) {
      logger.warn(`[PaymentNotify] No admin chat ID configured (ADMIN_CHAT_ID / ADMIN_IDS); skipping submit notification for payment=${payment.id || ''}`);
    }
    return {
      notifiedCount: 0,
      recipients,
      deliveries: [],
      photoFileId: null,
      primaryMessageId: null,
      primaryMessageType: null,
      adminMessageIds: {},
      caption
    };
  }

  const approvalKb = buildAdminApprovalKeyboard({
    userId: payment.userId,
    paymentId: payment.id,
    selectedPlanId: plan.id || payment.planId || DEFAULT_PLAN_ID,
    config: uiConfig
  });

  const deliveries = [];
  const adminMessageIds = {};
  let uploadedFileId = typeof photoSource === 'string' ? photoSource : null;
  let photoFileId = null;

  for (const chatId of recipients) {
    let delivered = false;

    if (photoSource && typeof bot.sendPhoto === 'function') {
      try {
        const mediaToSend = uploadedFileId || photoSource;
        const sendOpts = {
          caption,
          parse_mode: 'HTML',
          reply_markup: approvalKb
        };
        const sentMsg = await callTelegramWithRetry(
          () => (uploadedFileId || !fileOptions
            ? bot.sendPhoto(chatId, mediaToSend, sendOpts)
            : bot.sendPhoto(chatId, mediaToSend, sendOpts, fileOptions)),
          retryOptions
        );
        const photos = Array.isArray(sentMsg?.photo) ? sentMsg.photo : [];
        if (photos.length > 0) {
          const fid = photos[photos.length - 1].file_id;
          if (fid) {
            photoFileId = photoFileId || fid;
            uploadedFileId = uploadedFileId || fid;
          }
        }
        const messageId = sentMsg?.message_id || null;
        deliveries.push({ chatId, messageId, method: 'photo' });
        if (messageId) {
          adminMessageIds[chatId] = { messageId, method: 'photo' };
        }
        delivered = true;
      } catch (photoErr) {
        logger.warn(`[PaymentNotify] sendPhoto failed for admin ${chatId} (payment=${payment.id || ''}): ${photoErr.message}`);
      }
    }

    if (!delivered && typeof bot.sendMessage === 'function') {
      try {
        const sentMsg = await callTelegramWithRetry(
          () => bot.sendMessage(chatId, caption, {
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: approvalKb
          }),
          retryOptions
        );
        const messageId = sentMsg?.message_id || null;
        deliveries.push({ chatId, messageId, method: 'message' });
        if (messageId) {
          adminMessageIds[chatId] = { messageId, method: 'message' };
        }
        delivered = true;
      } catch (msgErr) {
        logger.error(`[PaymentNotify] Failed to notify admin ${chatId} on payment submit (${payment.id || ''}): ${msgErr.message}`);
      }
    }
  }

  const primaryChatId = adminChatId ? String(adminChatId).trim() : '';
  const primaryDelivery = deliveries.find(d => d.chatId === primaryChatId) || deliveries[0] || null;

  return {
    notifiedCount: deliveries.length,
    recipients,
    deliveries,
    photoFileId,
    primaryMessageId: primaryDelivery?.messageId || null,
    primaryMessageType: primaryDelivery?.method || null,
    adminMessageIds,
    caption
  };
}

async function notifyAdminsPaymentApproved({
  bot,
  adminChatId = '',
  adminIdSet = new Set(),
  payment = {},
  plan = {},
  expiresAt = null,
  source = 'manual',
  approvedByName = '',
  now = new Date(),
  logger = console,
  retryOptions = {}
} = {}) {
  const text = buildAdminPaymentApprovedMessage({
    payment,
    plan,
    expiresAt,
    source,
    approvedByName,
    now
  });
  const recipients = resolveAdminNotifyChatIds({ adminChatId, adminIdSet });
  if (!bot || typeof bot.sendMessage !== 'function' || recipients.length === 0) {
    if (recipients.length === 0) {
      logger.warn(`[PaymentNotify] No admin chat ID configured (ADMIN_CHAT_ID / ADMIN_IDS); skipping approval notification for payment=${payment.id || ''}`);
    }
    return { notifiedCount: 0, recipients, deliveries: [], text };
  }

  const deliveries = [];
  for (const chatId of recipients) {
    try {
      const sentMsg = await callTelegramWithRetry(
        () => bot.sendMessage(chatId, text, {
          parse_mode: 'HTML',
          disable_web_page_preview: true
        }),
        retryOptions
      );
      deliveries.push({ chatId, messageId: sentMsg?.message_id || null });
    } catch (err) {
      logger.warn(`[PaymentNotify] Failed to notify admin ${chatId} on payment approve (${payment.id || ''}): ${err.message}`);
    }
  }

  return {
    notifiedCount: deliveries.length,
    recipients,
    deliveries,
    text
  };
}

async function updateAdminSubmittedPaymentMessages({
  bot,
  payment = {},
  adminChatId = '',
  baseCaption = '',
  footerHtml = '',
  skipChatId = null,
  skipMessageId = null,
  logger = console,
  retryOptions = {}
} = {}) {
  if (!bot || !payment) return { updatedCount: 0 };

  const targets = [];
  const seen = new Set();
  if (payment.adminMessageIds && typeof payment.adminMessageIds === 'object') {
    for (const [chatId, entry] of Object.entries(payment.adminMessageIds)) {
      const cleanChatId = String(chatId || '').trim();
      const messageId = typeof entry === 'object' ? entry?.messageId : entry;
      const method = typeof entry === 'object' && entry?.method ? entry.method : (payment.adminMessageType || 'photo');
      if (cleanChatId && messageId) {
        const key = `${cleanChatId}:${messageId}`;
        if (!seen.has(key)) {
          seen.add(key);
          targets.push({ chatId: cleanChatId, messageId, method });
        }
      }
    }
  }
  if (adminChatId && payment.adminMessageId) {
    const cleanChatId = String(adminChatId).trim();
    const key = `${cleanChatId}:${payment.adminMessageId}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push({
        chatId: cleanChatId,
        messageId: payment.adminMessageId,
        method: payment.adminMessageType || 'photo'
      });
    }
  }

  const fullText = `${baseCaption}\n\n${footerHtml}`;
  let updatedCount = 0;

  for (const target of targets) {
    if (
      skipChatId !== null &&
      skipMessageId !== null &&
      String(target.chatId) === String(skipChatId) &&
      String(target.messageId) === String(skipMessageId)
    ) {
      continue;
    }

    try {
      if (target.method === 'message' && typeof bot.editMessageText === 'function') {
        await callTelegramWithRetry(
          () => bot.editMessageText(fullText, {
            chat_id: target.chatId,
            message_id: target.messageId,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard: [] }
          }),
          retryOptions
        );
        updatedCount += 1;
      } else if (typeof bot.editMessageCaption === 'function') {
        await callTelegramWithRetry(
          () => bot.editMessageCaption(fullText, {
            chat_id: target.chatId,
            message_id: target.messageId,
            parse_mode: 'HTML'
          }),
          retryOptions
        );
        updatedCount += 1;
      }
    } catch (editErr) {
      logger.warn(`[WebApp] Could not update Admin receipt card (${target.chatId}:${target.messageId}) for ${payment.id || ''}: ${editErr.message}`);
    }
  }

  return { updatedCount };
}

async function notifyUserDramaRequestStatus({ bot, request, logger = console } = {}) {
  if (!bot || typeof bot.sendMessage !== 'function' || !request?.userId) {
    return false;
  }
  try {
    await bot.sendMessage(request.userId, buildUserDramaRequestStatusMessage(request), {
      parse_mode: 'HTML',
      disable_web_page_preview: true
    });
    return true;
  } catch (err) {
    logger.warn(`[DramaRequest] Failed to notify user ${request.userId}: ${err.message}`);
    return false;
  }
}

function createWebAppServer({
  db,
  bot = null,
  botToken = process.env.BOT_TOKEN || '',
  uiConfig = {},
  vipChannelId = null,
  adminChatId = process.env.ADMIN_CHAT_ID || '',
  adminId = process.env.ADMIN_ID || '',
  adminIds = process.env.ADMIN_IDS || '',
  adminUsername = process.env.ADMIN_USERNAME || '',
  authMaxAgeSec = DEFAULT_AUTH_MAX_AGE_SEC,
  webappDir = path.join(__dirname, 'webapp'),
  nowProvider = () => new Date(),
  retryOptions = {},
  logger = console
} = {}) {
  const adminIdSet = parseAdminIdSet({ adminChatId, adminId, adminIds });

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // Health check endpoints (public, no secrets — Render healthCheckPath & UptimeRobot)
    if (method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
      try {
        if (!db || typeof db.readDB !== 'function') {
          throw new Error('database_unavailable');
        }
        db.readDB();
        return sendJson(res, 200, { ok: true, service: 'telegram-vip-bot' });
      } catch (err) {
        logger.error(`[WebApp] Health check failed: ${err.message}`);
        return sendJson(res, 503, { ok: false, service: 'telegram-vip-bot', error: 'dependency_unavailable' });
      }
    }

    // API routes (all require verified Telegram WebApp initData)
    if (pathname.startsWith('/api/webapp/')) {
      const initDataHeader = req.headers['x-telegram-init-data'];
      const nowDate = nowProvider();
      const verified = verifyTelegramInitData(initDataHeader, botToken, {
        maxAgeSec: authMaxAgeSec,
        nowSec: Math.floor(nowDate.getTime() / 1000)
      });

      if (!verified.ok) {
        return sendJson(res, 401, {
          ok: false,
          error: verified.error,
          message: 'Telegram WebApp authentication failed. Please open this Mini App inside Telegram.'
        });
      }

      const tgUser = verified.user;
      const isAdmin = isVerifiedAdmin(tgUser, { adminIdSet, adminUsername });

      try {
        const effectiveUiConfig = getEffectiveUiConfig(db, uiConfig);
        const appSettings = typeof db.getSettings === 'function' ? db.getSettings() : {};

        // 1. GET /api/webapp/me
        if (method === 'GET' && pathname === '/api/webapp/me') {
          const dbUser = db.getUser(tgUser.id);
          const hasPending = db.hasPendingPayment(tgUser.id);
          const vipSummary = dbUser ? classifyMemberRecord(dbUser, nowDate) : null;
          const selectedPlanId = typeof db.getSelectedPlan === 'function'
            ? (db.getSelectedPlan(tgUser.id) || DEFAULT_PLAN_ID)
            : DEFAULT_PLAN_ID;
          const plans = getPlans(effectiveUiConfig).map(p => ({
            id: p.id,
            emoji: p.emoji,
            label: p.label,
            title: p.title,
            priceUsd: p.priceUsd,
            fullPrice: p.fullPrice,
            days: p.days,
            savingsText: p.savingsText,
            hasKhqr: Boolean(resolveSafeKhqrAssetPath(p))
          }));
          const myPayments = typeof db.getPaymentsByUser === 'function'
            ? db.getPaymentsByUser(tgUser.id).map(sanitizePaymentForApi)
            : [];
          const myDayHistory = typeof db.getDayHistoryByUser === 'function'
            ? db.getDayHistoryByUser(tgUser.id, 50)
            : [];
          const referralStats = typeof db.getReferralStatsForUser === 'function'
            ? db.getReferralStatsForUser(tgUser.id)
            : { totalReferred: 0, rewardedCount: 0, totalRewardDays: 0 };
          const catalog = typeof db.getCatalog === 'function' ? db.getCatalog() : [];

          return sendJson(res, 200, {
            ok: true,
            user: tgUser,
            isAdmin,
            brandName: (effectiveUiConfig.brandName || 'Dragon Town VIP').trim(),
            botUsername: (effectiveUiConfig.botUsername || process.env.BOT_USERNAME || '').trim().replace(/^@+/, ''),
            adminContactUrl: resolveAdminContactUrl(effectiveUiConfig),
            selectedPlanId,
            announcementBanner: appSettings.announcementBanner || '',
            bankInfo: {
              bankName: (effectiveUiConfig.bankName || 'ABA Bank').trim(),
              accountName: (effectiveUiConfig.accountName || '').trim(),
              accountUsd: (effectiveUiConfig.accountUsd || '').trim(),
              accountKhr: (effectiveUiConfig.accountKhr || '').trim()
            },
            vip: {
              isActive: Boolean(vipSummary?.isActive),
              isExpiringSoon: Boolean(vipSummary?.isExpiringSoon),
              hasPendingPayment: hasPending,
              status: vipSummary ? vipSummary.effectiveStatus : (hasPending ? 'pending' : 'none'),
              daysLeft: vipSummary ? vipSummary.daysLeft : 0,
              expiresAt: vipSummary ? vipSummary.expiresAt : null,
              expiresAtFormatted: vipSummary ? vipSummary.expiresAtFormatted : null,
              joinedAt: vipSummary ? vipSummary.joinedAt : null,
              planName: vipSummary ? vipSummary.planName : null,
              planDays: vipSummary ? vipSummary.planDays : null,
              inviteLink: vipSummary?.isActive && dbUser?.inviteLink ? dbUser.inviteLink : null
            },
            plans,
            myPayments,
            myDayHistory,
            referral: {
              code: String(tgUser.id),
              bonusDays: Number(appSettings.referralBonusDays ?? 3),
              ...referralStats
            },
            catalog
          });
        }

        // 1b. POST /api/webapp/me/select-plan
        if (method === 'POST' && pathname === '/api/webapp/me/select-plan') {
          const body = await readJsonBody(req);
          const plan = resolvePlan(body.planId, effectiveUiConfig);
          if (typeof db.setSelectedPlan === 'function') {
            db.setSelectedPlan(tgUser.id, plan.id);
          }
          return sendJson(res, 200, {
            ok: true,
            selectedPlanId: plan.id,
            plan: {
              id: plan.id,
              label: plan.label,
              title: plan.title,
              priceUsd: plan.priceUsd,
              fullPrice: plan.fullPrice,
              days: plan.days,
              savingsText: plan.savingsText,
              hasKhqr: Boolean(resolveSafeKhqrAssetPath(plan))
            }
          });
        }

        // 1c. POST /api/webapp/me/submit-receipt (In-App Receipt Upload + Anti-Duplicate)
        if (method === 'POST' && pathname === '/api/webapp/me/submit-receipt') {
          const body = await readJsonBody(req, MAX_RECEIPT_BODY_BYTES);
          const plan = resolvePlan(body.planId || DEFAULT_PLAN_ID, effectiveUiConfig);
          const rawDataUrl = String(body.imageBase64 || '').trim();
          const trxRaw = typeof body.transactionId === 'string' ? body.transactionId.trim() : '';
          const referrerId = typeof body.referrerId === 'string' ? body.referrerId.trim() : '';

          if (!rawDataUrl) {
            return sendJson(res, 400, { ok: false, error: 'missing_receipt_image', message: 'សូមជ្រើសរើសរូបភាពវិក្កយបត្រជាមុន' });
          }

          let mimeType = 'image/jpeg';
          let base64Payload = rawDataUrl;
          const dataUrlMatch = rawDataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i);
          if (dataUrlMatch) {
            mimeType = dataUrlMatch[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : dataUrlMatch[1].toLowerCase();
            base64Payload = dataUrlMatch[2];
          }
          const imgBuf = Buffer.from(base64Payload, 'base64');
          if (!imgBuf || imgBuf.length < 64 || imgBuf.length > 4 * 1024 * 1024) {
            return sendJson(res, 400, { ok: false, error: 'invalid_receipt_image', message: 'ទំហំរូបភាពមិនត្រឹមត្រូវ (អតិបរមា 4MB)' });
          }

          const imageHash = sha256Buffer(imgBuf);
          const dup = db.findDuplicateTransaction({
            transactionId: trxRaw || null,
            imageHash
          });
          if (dup.duplicate) {
            return sendJson(res, 409, {
              ok: false,
              error: 'duplicate_receipt',
              reason: dup.reason,
              message: 'វិក្កយបត្រនេះត្រូវបានប្រើប្រាស់រួចហើយ! សូមផ្ញើវិក្កយបត្រថ្មី។'
            });
          }

          if (referrerId && typeof db.recordReferral === 'function') {
            db.recordReferral({ referrerId, referredUserId: tgUser.id });
          }

          const paymentId = `pay_${Date.now()}`;
          const fullName = `${tgUser.first_name || ''} ${tgUser.last_name || ''}`.trim() || `User ${tgUser.id}`;
          const adminCaption = buildAdminPaymentSubmitCaption({
            payment: {
              id: paymentId,
              userId: tgUser.id,
              name: fullName,
              username: tgUser.username || null,
              planId: plan.id,
              planTitle: plan.title,
              planDays: plan.days,
              planPriceUsd: plan.priceUsd,
              transactionId: trxRaw || null,
              imageHash,
              requestedAt: nowDate.toISOString()
            },
            plan,
            source: 'webapp',
            now: nowDate
          });

          // Persist and lock duplicate transaction/image hash BEFORE awaiting Telegram forwarding
          let savedPayment = db.savePendingPayment({
            id: paymentId,
            userId: tgUser.id,
            name: fullName,
            username: tgUser.username || null,
            planId: plan.id,
            planTitle: plan.title,
            planDays: plan.days,
            planPriceUsd: plan.priceUsd,
            transactionId: trxRaw || null,
            imageHash,
            photoFileId: null,
            adminMessageId: null,
            adminMessageType: null,
            adminMessageIds: {},
            adminCaption,
            localReceiptBase64: imgBuf.toString('base64'),
            localReceiptMime: mimeType
          });

          // Forward slip to Admin Telegram chat(s) with retry + text fallback so Admin always gets notified
          const notifyRes = await notifyAdminsPaymentSubmitted({
            bot,
            adminChatId,
            adminIdSet,
            payment: savedPayment,
            plan,
            photoSource: imgBuf,
            fileOptions: { filename: `receipt-${paymentId}.jpg`, contentType: mimeType },
            uiConfig: effectiveUiConfig,
            source: 'webapp',
            now: nowDate,
            logger,
            retryOptions
          });

          if (notifyRes.photoFileId || notifyRes.primaryMessageId || Object.keys(notifyRes.adminMessageIds).length > 0) {
            savedPayment = db.updatePayment(paymentId, {
              photoFileId: notifyRes.photoFileId || undefined,
              adminMessageId: notifyRes.primaryMessageId || undefined,
              adminMessageType: notifyRes.primaryMessageType || undefined,
              adminMessageIds: Object.keys(notifyRes.adminMessageIds).length > 0 ? notifyRes.adminMessageIds : undefined,
              ...(notifyRes.photoFileId ? { localReceiptBase64: undefined, localReceiptMime: undefined } : {})
            }) || savedPayment;
          }

          return sendJson(res, 200, {
            ok: true,
            payment: sanitizePaymentForApi(savedPayment),
            adminNotifiedCount: notifyRes.notifiedCount
          });
        }

        // 1d. GET /api/webapp/catalog
        if (method === 'GET' && pathname === '/api/webapp/catalog') {
          const items = typeof db.getCatalog === 'function' ? db.getCatalog() : [];
          return sendJson(res, 200, { ok: true, items });
        }

        // 1d-2. POST /api/webapp/requests (Submit Drama Request)
        if (method === 'POST' && pathname === '/api/webapp/requests') {
          const body = await readJsonBody(req);
          if (typeof db.createDramaRequest !== 'function') {
            return sendJson(res, 500, { ok: false, error: 'not_supported', message: 'Database មិនគាំទ្រសំណើរឿងទេ' });
          }
          const fullName = `${tgUser.first_name || ''} ${tgUser.last_name || ''}`.trim() || `User ${tgUser.id}`;
          const created = db.createDramaRequest({
            userId: tgUser.id,
            name: fullName,
            username: tgUser.username || '',
            title: body.title,
            link: body.link,
            note: body.note,
            now: nowDate
          });
          if (!created.ok) {
            return sendJson(res, created.statusCode || 400, {
              ok: false,
              error: created.error,
              message: created.message
            });
          }

          const notifyRes = await notifyAdminsNewDramaRequest({
            bot,
            adminChatId,
            adminIdSet,
            request: created.request,
            logger,
            retryOptions
          });

          return sendJson(res, 201, {
            ok: true,
            request: sanitizeDramaRequestForApi(created.request),
            adminNotifiedCount: notifyRes.notifiedCount
          });
        }

        // 1d-3. GET /api/webapp/requests/me (Current User's Own Drama Requests)
        if (method === 'GET' && pathname === '/api/webapp/requests/me') {
          const requests = typeof db.getDramaRequestsByUser === 'function'
            ? db.getDramaRequestsByUser(tgUser.id).map(sanitizeDramaRequestForApi)
            : [];
          return sendJson(res, 200, {
            ok: true,
            requests
          });
        }

        // 1e. GET /api/webapp/khqr/:planId
        if (method === 'GET' && pathname.startsWith('/api/webapp/khqr/')) {
          const planId = pathname.slice('/api/webapp/khqr/'.length).trim();
          const plan = resolvePlan(planId, effectiveUiConfig);
          const assetPath = resolveSafeKhqrAssetPath(plan);
          if (!assetPath) {
            return sendJson(res, 404, { ok: false, error: 'khqr_not_found', message: 'KHQR image not found' });
          }
          const ext = path.extname(assetPath).toLowerCase();
          const contentType = MIME_TYPES[ext] || 'image/png';
          const bytes = fs.readFileSync(assetPath);
          res.writeHead(200, {
            'Content-Type': contentType,
            'Cache-Control': 'private, max-age=300',
            'X-Content-Type-Options': 'nosniff'
          });
          res.end(bytes);
          return;
        }

        // Admin-only routes
        if (pathname.startsWith('/api/webapp/admin/')) {
          if (!isAdmin) {
            return sendJson(res, 403, {
              ok: false,
              error: 'forbidden',
              message: 'Admin permission required.'
            });
          }

          const actorName = `${tgUser.first_name || ''} ${tgUser.last_name || ''}`.trim() || tgUser.username || tgUser.id;

          // 2. GET /api/webapp/admin/stats
          if (method === 'GET' && pathname === '/api/webapp/admin/stats') {
            const users = db.getAllUsers();
            const payments = typeof db.getAllPayments === 'function' ? db.getAllPayments() : [];
            const dbStats = typeof db.getDbStats === 'function' ? db.getDbStats() : {};
            let revenueFilter;
            try {
              revenueFilter = computeFilteredRevenue(payments, {
                range: urlObj.searchParams.get('range') || 'month',
                date: urlObj.searchParams.get('date'),
                month: urlObj.searchParams.get('month'),
                year: urlObj.searchParams.get('year'),
                from: urlObj.searchParams.get('from'),
                to: urlObj.searchParams.get('to')
              }, nowDate, getEffectiveUiConfig(db, uiConfig));
            } catch (err) {
              return sendJson(res, err.statusCode || 400, {
                ok: false,
                error: 'invalid_revenue_filter',
                message: err.message
              });
            }
            return sendJson(res, 200, {
              ok: true,
              stats: computeAdminStats(users, dbStats, nowDate, payments),
              revenueFilter
            });
          }

          // 3. GET /api/webapp/admin/members
          if (method === 'GET' && pathname === '/api/webapp/admin/members') {
            const filter = urlObj.searchParams.get('filter') || 'all';
            const search = urlObj.searchParams.get('search') || '';
            const users = db.getAllUsers();
            const payments = typeof db.getAllPayments === 'function' ? db.getAllPayments() : [];
            const members = filterAndSortMembers(users, {
              filter,
              search,
              dateField: urlObj.searchParams.get('dateField') || 'expiresAt',
              from: urlObj.searchParams.get('from') || '',
              to: urlObj.searchParams.get('to') || '',
              minDays: urlObj.searchParams.get('minDays') || '',
              maxDays: urlObj.searchParams.get('maxDays') || '',
              sort: urlObj.searchParams.get('sort') || 'soonest',
              nowDate
            });
            const dbStats = typeof db.getDbStats === 'function' ? db.getDbStats() : {};
            return sendJson(res, 200, {
              ok: true,
              filter,
              search,
              total: members.length,
              stats: computeAdminStats(users, dbStats, nowDate, payments),
              members
            });
          }

          // 4. POST /api/webapp/admin/vip/add-days
          if (method === 'POST' && pathname === '/api/webapp/admin/vip/add-days') {
            const body = await readJsonBody(req);
            const target = String(body.userId || body.target || '').trim();
            const days = Number.parseInt(String(body.days || ''), 10);
            const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
            const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 240) : '';
            const effectiveReason = reason || note || 'Admin បន្ថែមថ្ងៃ VIP';
            const notifyUser = body.notifyUser !== false;
            const optionalName = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
            const optionalUsername = typeof body.username === 'string' ? body.username.trim().replace(/^@+/, '').slice(0, 64) : '';

            if (!target) {
              return sendJson(res, 400, { ok: false, error: 'invalid_target', message: 'សូមបញ្ចូល User ID ឬ @username' });
            }
            if (!Number.isFinite(days) || days < 1 || days > 3650) {
              return sendJson(res, 400, { ok: false, error: 'invalid_days', message: 'ចំនួនថ្ងៃត្រូវនៅចន្លោះ 1 ដល់ 3650' });
            }

            const resAdd = await addDaysToUser({
              db,
              bot,
              target,
              days,
              uiConfig,
              notifyUser,
              now: nowDate,
              logger,
              reason: effectiveReason,
              source: 'admin_webapp',
              actorId: tgUser.id,
              actorName
            });

            if (!resAdd.ok) {
              const status = resAdd.error === 'user_not_found' ? 404 : 400;
              return sendJson(res, status, {
                ok: false,
                error: resAdd.error,
                message: resAdd.error === 'user_not_found'
                  ? 'រកមិនឃើញសមាជិកនេះក្នុង Database ទេ (សូមប្រើលេខ User ID បើជាសមាជិកថ្មី)'
                  : 'ទិន្នន័យមិនត្រឹមត្រូវ'
              });
            }

            // Persist optional metadata (name/username/note) if supplied
            let finalUser = resAdd.user;
            if (optionalName || optionalUsername || note) {
              const patch = { userId: resAdd.userId };
              if (optionalName && !finalUser.name) patch.name = optionalName;
              if (optionalUsername && !finalUser.username) patch.username = optionalUsername;
              if (note) patch.note = note;
              finalUser = db.saveUser(patch);
            }

            logAdminActivity(db, {
              type: 'add_days',
              actorId: tgUser.id,
              actorName,
              targetUserId: resAdd.userId,
              targetName: finalUser.name || resAdd.userId,
              summary: `បន្ថែម +${resAdd.daysAdded} ថ្ងៃ ដល់ ${finalUser.name || resAdd.userId}${reason || note ? ` (${reason || note})` : ''}`
            });

            return sendJson(res, 200, {
              ok: true,
              userId: resAdd.userId,
              daysAdded: resAdd.daysAdded,
              notified: resAdd.notified,
              member: classifyMemberRecord(finalUser, nowDate)
            });
          }

          // 4b. POST /api/webapp/admin/vip/add-days-all
          if (method === 'POST' && pathname === '/api/webapp/admin/vip/add-days-all') {
            const body = await readJsonBody(req);
            const days = Number.parseInt(String(body.days || ''), 10);
            const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 240) : '';
            const effectiveReason = reason || 'Admin បន្ថែមថ្ងៃជូន VIP ទាំងអស់';
            const notifyUsers = body.notifyUsers !== false;
            if (!Number.isFinite(days) || days < 1 || days > 3650) {
              return sendJson(res, 400, { ok: false, error: 'invalid_days', message: 'ចំនួនថ្ងៃត្រូវនៅចន្លោះ 1 ដល់ 3650' });
            }

            const bulkRes = await addDaysToAllActiveUsers({
              db,
              bot,
              days,
              uiConfig,
              notifyUsers,
              now: nowDate,
              logger,
              reason: effectiveReason,
              source: 'admin_all',
              actorId: tgUser.id,
              actorName
            });

            logAdminActivity(db, {
              type: 'add_days_all',
              actorId: tgUser.id,
              actorName,
              summary: `បន្ថែម +${days} ថ្ងៃ ជូន VIP សកម្ម ${bulkRes.updatedCount} នាក់${reason ? ` (${reason})` : ''}`
            });

            return sendJson(res, 200, {
              ok: true,
              daysAdded: bulkRes.daysAdded,
              updatedCount: bulkRes.updatedCount,
              notifiedCount: bulkRes.notifiedCount,
              failedNotifyCount: bulkRes.failedNotifyCount
            });
          }

          // 4b-2. POST /api/webapp/admin/vip/add-days-batch
          if (method === 'POST' && pathname === '/api/webapp/admin/vip/add-days-batch') {
            const body = await readJsonBody(req);
            const days = Number.parseInt(String(body.days || ''), 10);
            const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
            const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 240) : '';
            const effectiveReason = reason || note || 'Admin បន្ថែមថ្ងៃជាក្រុម';
            const notifyUser = body.notifyUser !== false;
            const rawList = Array.isArray(body.targets)
              ? body.targets
              : String(body.targets || '').split(/[\s,;]+/);
            const uniqueTargets = [...new Set(rawList.map(t => String(t || '').trim()).filter(Boolean))].slice(0, 100);

            if (uniqueTargets.length === 0) {
              return sendJson(res, 400, { ok: false, error: 'invalid_targets', message: 'សូមបញ្ចូល User ID ឬ @username យ៉ាងតិច ១' });
            }
            if (!Number.isFinite(days) || days < 1 || days > 3650) {
              return sendJson(res, 400, { ok: false, error: 'invalid_days', message: 'ចំនួនថ្ងៃត្រូវនៅចន្លោះ 1 ដល់ 3650' });
            }

            let updatedCount = 0;
            const failedTargets = [];
            for (const target of uniqueTargets) {
              const r = await addDaysToUser({
                db,
                bot,
                target,
                days,
                uiConfig: effectiveUiConfig,
                notifyUser,
                now: nowDate,
                logger,
                reason: effectiveReason,
                source: 'admin_batch',
                actorId: tgUser.id,
                actorName
              });
              if (r.ok) {
                if (note) db.saveUser({ userId: r.userId, note });
                updatedCount++;
              } else {
                failedTargets.push(target);
              }
            }

            logAdminActivity(db, {
              type: 'add_days',
              actorId: tgUser.id,
              actorName,
              summary: `បន្ថែម +${days} ថ្ងៃ ជូន ${updatedCount}/${uniqueTargets.length} នាក់${reason || note ? ` (${reason || note})` : ''}`
            });

            return sendJson(res, 200, {
              ok: true,
              daysAdded: days,
              totalTargets: uniqueTargets.length,
              updatedCount,
              failedTargets
            });
          }

          // 4c. POST /api/webapp/admin/vip/update-note
          if (method === 'POST' && pathname === '/api/webapp/admin/vip/update-note') {
            const body = await readJsonBody(req);
            const target = String(body.userId || body.target || '').trim();
            const resolved = resolveTargetUserForApi(db, target);
            if (resolved.error || !resolved.user) {
              return sendJson(res, 404, { ok: false, error: 'user_not_found', message: 'រកមិនឃើញសមាជិកនេះក្នុង Database ទេ' });
            }
            const patch = { userId: resolved.userId };
            if (typeof body.note === 'string') patch.note = body.note.trim().slice(0, 300);
            if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim().slice(0, 120);
            const saved = db.saveUser(patch);
            logAdminActivity(db, {
              type: 'update_member',
              actorId: tgUser.id,
              actorName,
              targetUserId: resolved.userId,
              targetName: saved.name || resolved.userId,
              summary: `កែព័ត៌មាន/ចំណាំសមាជិក ${saved.name || resolved.userId}`
            });
            return sendJson(res, 200, {
              ok: true,
              member: classifyMemberRecord(saved, nowDate)
            });
          }

          // 4d. POST /api/webapp/admin/vip/invite-link
          if (method === 'POST' && pathname === '/api/webapp/admin/vip/invite-link') {
            const body = await readJsonBody(req);
            const targetUserId = body.userId ? String(body.userId).trim() : `admin-${Date.now()}`;
            const notifyUser = Boolean(body.notifyUser && body.userId);
            if (!bot || typeof bot.createChatInviteLink !== 'function' || !vipChannelId) {
              return sendJson(res, 400, {
                ok: false,
                error: 'missing_channel_or_bot',
                message: 'មិនទាន់កំណត់ VIP_CHANNEL_ID ឬ Bot មិនទាន់ភ្ជាប់ទេ'
              });
            }

            const expireUnix = Math.floor(nowDate.getTime() / 1000) + 86400;
            const linkObj = await bot.createChatInviteLink(vipChannelId, {
              member_limit: 1,
              expire_date: expireUnix,
              name: `VIP-${targetUserId}`
            });

            let notified = false;
            if (notifyUser && typeof bot.sendMessage === 'function') {
              try {
                await bot.sendMessage(
                  targetUserId,
                  `🔗 <b>Link ចូលក្រុម VIP (ប្រើបាន 1 នាក់ / 24 ម៉ោង)៖</b>\n\n${linkObj.invite_link}\n\n⚠️ <i>Link នេះសម្រាប់ប្រើតែ 1 នាក់ប៉ុណ្ណោះ!</i>`,
                  { parse_mode: 'HTML' }
                );
                notified = true;
              } catch (dmErr) {
                logger.warn(`[WebApp] Failed to DM invite link to ${targetUserId}: ${dmErr.message}`);
              }
            }

            logAdminActivity(db, {
              type: 'invite_link',
              actorId: tgUser.id,
              actorName,
              targetUserId: body.userId ? String(body.userId) : null,
              summary: body.userId ? `បង្កើត Link 1-Time ជូន ${body.userId}` : 'បង្កើត Link 1-Time ថ្មី'
            });

            return sendJson(res, 200, {
              ok: true,
              inviteLink: linkObj.invite_link,
              notified
            });
          }

          // 4e. POST /api/webapp/admin/vip/remind
          if (method === 'POST' && pathname === '/api/webapp/admin/vip/remind') {
            const body = await readJsonBody(req);
            const resolved = resolveTargetUserForApi(db, body.userId || body.target);
            if (resolved.error || !resolved.user) {
              return sendJson(res, 404, { ok: false, error: 'user_not_found', message: 'រកមិនឃើញសមាជិកនេះក្នុង Database ទេ' });
            }
            if (!bot || typeof bot.sendMessage !== 'function') {
              return sendJson(res, 400, { ok: false, error: 'bot_unavailable', message: 'Bot មិនអាចផ្ញើសារបានទេ' });
            }
            const member = classifyMemberRecord(resolved.user, nowDate);
            const renewKb = buildRenewVipKeyboard(uiConfig, '🔄 បន្ត VIP ឥឡូវនេះ');
            const msgText = member.isActive
              ? `⏰ <b>ជម្រាបសួរ ${escapeHTML(member.name)}!</b>\n\n` +
                `💎 កញ្ចប់ VIP របស់អ្នកនឹងផុតកំណត់នៅ <b>${escapeHTML(member.expiresAtFormatted || '')}</b> (នៅសល់ <b>${member.daysLeft} ថ្ងៃ</b>)។\n` +
                `សូមចុចប៊ូតុងខាងក្រោមដើម្បីបន្តសមាជិកភាពជាមុន ✅`
              : `⚠️ <b>ជម្រាបសួរ ${escapeHTML(member.name)}!</b>\n\n` +
                `កញ្ចប់ VIP របស់អ្នកបានផុតកំណត់ហើយ។ សូមចុចប៊ូតុងខាងក្រោមដើម្បីបន្តសមាជិកភាពឡើងវិញ!`;

            await bot.sendMessage(resolved.userId, msgText, { parse_mode: 'HTML', reply_markup: renewKb });
            db.saveUser({ userId: resolved.userId, warned3d: true, reminderSent: true });
            logAdminActivity(db, {
              type: 'remind',
              actorId: tgUser.id,
              actorName,
              targetUserId: resolved.userId,
              targetName: member.name,
              summary: `ផ្ញើសាររំលឹកបន្ត VIP ទៅ ${member.name}`
            });
            return sendJson(res, 200, { ok: true, userId: resolved.userId });
          }

          // 5. POST /api/webapp/admin/vip/remove
          if (method === 'POST' && pathname === '/api/webapp/admin/vip/remove') {
            const body = await readJsonBody(req);
            const target = String(body.userId || body.target || '').trim();
            const mode = body.mode === 'reduce'
              ? 'reduce'
              : body.mode === 'purge'
                ? 'purge'
                : 'revoke';
            const reduceDays = mode === 'reduce' ? Number.parseInt(String(body.days || ''), 10) : 0;
            const kickFromGroup = Boolean(body.kickFromGroup);
            const notifyUser = Boolean(body.notifyUser);
            const removePayments = mode === 'purge' ? body.removePayments !== false : Boolean(body.removePayments);
            const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
            const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 240) : '';

            if (!target) {
              return sendJson(res, 400, { ok: false, error: 'invalid_target', message: 'សូមបញ្ចូល User ID ឬ @username' });
            }

            const resolved = resolveTargetUserForApi(db, target);
            if (resolved.error || !resolved.user) {
              return sendJson(res, 404, {
                ok: false,
                error: resolved.error || 'user_not_found',
                message: 'រកមិនឃើញសមាជិកនេះក្នុង Database ទេ'
              });
            }

            const existing = resolved.user;
            const targetUserId = resolved.userId;

            if (mode === 'purge') {
              if (typeof db.deleteUserAndData !== 'function') {
                return sendJson(res, 500, { ok: false, error: 'not_supported', message: 'Database មិនគាំទ្រការលុបទាំងស្រុងទេ' });
              }

              const existingPayments = typeof db.getPaymentsByUser === 'function'
                ? db.getPaymentsByUser(targetUserId)
                : [];
              let computedRemovedApprovedUsd = 0;
              for (const p of existingPayments) {
                if (p && p.status === 'approved') {
                  const amount = getFilteredPaymentAmount(p, effectiveUiConfig);
                  if (Number.isFinite(amount) && amount > 0) {
                    computedRemovedApprovedUsd += amount;
                  }
                }
              }

              const purgeResult = db.deleteUserAndData(targetUserId, {
                removePayments,
                removeActivityLogs: true
              });

              let kicked = false;
              let kickError = null;
              if (kickFromGroup && bot && vipChannelId) {
                const kickRes = await kickAndUnbanExpiredUser({
                  bot,
                  vipChannelId,
                  userId: targetUserId,
                  logger
                });
                kicked = Boolean(kickRes.kicked);
                kickError = kickRes.error || null;
              }

              let notified = false;
              if (notifyUser && bot && typeof bot.sendMessage === 'function') {
                try {
                  await bot.sendMessage(
                    targetUserId,
                    `⚠️ <b>សមាជិកភាព VIP របស់អ្នកត្រូវបានដកចេញដោយ Admin។</b>\n` +
                    `សូមទាក់ទង Admin ឬប្រើ /start ដើម្បីចុះឈ្មោះថ្មី!`,
                    { parse_mode: 'HTML' }
                  );
                  notified = true;
                } catch (dmErr) {
                  logger.warn(`[WebApp] Could not DM purged userId=${targetUserId}: ${dmErr.message}`);
                }
              }

              const removedUsd = Number(
                (removePayments ? computedRemovedApprovedUsd : 0).toFixed(2)
              );
              logAdminActivity(db, {
                type: 'purge_user',
                actorId: tgUser.id,
                actorName,
                targetUserId,
                targetName: existing.name || targetUserId,
                summary: `លុបសមាជិក ${existing.name || targetUserId}${removePayments ? ` & ដកលុយ $${removedUsd.toFixed(2)}` : ''}${kicked ? ' & Kick' : ''}`
              });

              return sendJson(res, 200, {
                ok: true,
                mode: 'purge',
                deletedUser: purgeResult.deletedUser,
                removedPaymentsCount: purgeResult.removedPaymentsCount,
                removedApprovedPaymentsCount: purgeResult.removedApprovedPaymentsCount,
                removedApprovedUsd: removedUsd,
                kicked,
                kickError,
                notified
              });
            }

            if (mode === 'reduce') {
              if (!Number.isFinite(reduceDays) || reduceDays < 1 || reduceDays > 3650) {
                return sendJson(res, 400, { ok: false, error: 'invalid_days', message: 'ចំនួនថ្ងៃត្រូវនៅចន្លោះ 1 ដល់ 3650' });
              }
              const currentExpiry = getUserExpiresAt(existing);
              const baseMs = currentExpiry ? currentExpiry.getTime() : nowDate.getTime();
              const nextMs = baseMs - reduceDays * DAY_MS;
              const nextDate = new Date(nextMs);
              const stillActive = nextMs > nowDate.getTime();

              const saved = db.saveUser({
                userId: targetUserId,
                expiresAt: nextDate.toISOString(),
                expiryDate: nextDate.toISOString(),
                status: stillActive ? 'active' : 'expired',
                adminNotifiedExpired: !stillActive,
                ...(note ? { note } : {})
              });

              let kicked = false;
              let kickError = null;
              if (!stillActive && kickFromGroup && bot && vipChannelId) {
                const kickRes = await kickAndUnbanExpiredUser({
                  bot,
                  vipChannelId,
                  userId: targetUserId,
                  logger
                });
                kicked = Boolean(kickRes.kicked);
                kickError = kickRes.error || null;
              }

              if (typeof db.appendDayHistory === 'function') {
                db.appendDayHistory({
                  userId: targetUserId,
                  days: -reduceDays,
                  action: 'reduce',
                  source: 'admin_reduce',
                  reason: reason || note || 'Admin ដកចំនួនថ្ងៃ VIP',
                  actorId: tgUser.id,
                  actorName,
                  previousExpiresAt: currentExpiry ? currentExpiry.toISOString() : null,
                  newExpiresAt: nextDate.toISOString(),
                  createdAt: nowDate.toISOString()
                });
              }

              logAdminActivity(db, {
                type: 'reduce_days',
                actorId: tgUser.id,
                actorName,
                targetUserId,
                targetName: saved.name || targetUserId,
                summary: `ដក -${reduceDays} ថ្ងៃ ពី ${saved.name || targetUserId}${reason || note ? ` (${reason || note})` : ''}`
              });

              return sendJson(res, 200, {
                ok: true,
                mode: 'reduce',
                daysReduced: reduceDays,
                revoked: !stillActive,
                kicked,
                kickError,
                member: classifyMemberRecord(saved, nowDate)
              });
            }

            // Immediate revoke
            const nowIso = nowDate.toISOString();
            const saved = db.saveUser({
              userId: targetUserId,
              expiresAt: nowIso,
              expiryDate: nowIso,
              status: 'expired',
              adminNotifiedExpired: true,
              ...(note ? { note } : {})
            });

            let kicked = false;
            let kickError = null;
            if (kickFromGroup && bot && vipChannelId) {
              const kickRes = await kickAndUnbanExpiredUser({
                bot,
                vipChannelId,
                userId: targetUserId,
                logger
              });
              kicked = Boolean(kickRes.kicked);
              kickError = kickRes.error || null;
            }

            let notified = false;
            if (notifyUser && bot && typeof bot.sendMessage === 'function') {
              try {
                await bot.sendMessage(
                  targetUserId,
                  `⚠️ <b>សមាជិកភាព VIP របស់អ្នកត្រូវបានបញ្ចប់ដោយ Admin។</b>\n` +
                  `សូមទាក់ទង Admin ឬប្រើ /start ដើម្បីបន្តសមាជិកភាពថ្មី!`,
                  { parse_mode: 'HTML' }
                );
                notified = true;
              } catch (dmErr) {
                logger.warn(`[WebApp] Could not DM revoked userId=${targetUserId}: ${dmErr.message}`);
              }
            }

            logAdminActivity(db, {
              type: 'revoke',
              actorId: tgUser.id,
              actorName,
              targetUserId,
              targetName: saved.name || targetUserId,
              summary: `ដកសិទ្ធិ VIP ${saved.name || targetUserId}${kicked ? ' & Kick' : ''}`
            });

            return sendJson(res, 200, {
              ok: true,
              mode: 'revoke',
              revoked: true,
              kicked,
              kickError,
              notified,
              member: classifyMemberRecord(saved, nowDate)
            });
          }

          // 6. GET /api/webapp/admin/payments
          if (method === 'GET' && pathname === '/api/webapp/admin/payments') {
            const statusFilter = String(urlObj.searchParams.get('status') || 'all').trim().toLowerCase();
            const allPayments = typeof db.getAllPayments === 'function' ? db.getAllPayments() : [];
            const revenue = computeRevenueStats(allPayments, nowDate);
            const filtered = allPayments
              .filter(p => {
                if (!p || typeof p !== 'object') return false;
                if (statusFilter === 'all') return true;
                return String(p.status || '').toLowerCase() === statusFilter;
              })
              .sort((a, b) => new Date(b.requestedAt || 0).getTime() - new Date(a.requestedAt || 0).getTime())
              .map(sanitizePaymentForApi);

            return sendJson(res, 200, {
              ok: true,
              status: statusFilter,
              counts: {
                all: revenue.allCount,
                pending: revenue.pendingCount,
                approved: revenue.approvedCount,
                rejected: revenue.rejectedCount
              },
              revenue: {
                totalUsd: revenue.totalUsd,
                monthUsd: revenue.monthUsd,
                todayUsd: revenue.todayUsd
              },
              payments: filtered
            });
          }

          // 7. GET /api/webapp/admin/payment-photo/:paymentId
          if (method === 'GET' && pathname.startsWith('/api/webapp/admin/payment-photo/')) {
            const paymentId = decodeURIComponent(pathname.slice('/api/webapp/admin/payment-photo/'.length)).trim();
            const payment = typeof db.getPayment === 'function' ? db.getPayment(paymentId) : null;
            if (!payment) {
              return sendJson(res, 404, { ok: false, error: 'photo_not_found', message: 'រកមិនឃើញរូបភាពវិក្កយបត្រទេ' });
            }
            if (payment.localReceiptBase64) {
              const buf = Buffer.from(payment.localReceiptBase64, 'base64');
              res.writeHead(200, {
                'Content-Type': payment.localReceiptMime || 'image/jpeg',
                'Cache-Control': 'private, max-age=300',
                'X-Content-Type-Options': 'nosniff'
              });
              res.end(buf);
              return;
            }
            if (!payment.photoFileId || !bot) {
              return sendJson(res, 404, { ok: false, error: 'photo_not_found', message: 'រកមិនឃើញរូបភាពវិក្កយបត្រទេ' });
            }
            const buf = await downloadTelegramPhotoBuffer({ bot, fileId: payment.photoFileId });
            if (!buf) {
              return sendJson(res, 404, { ok: false, error: 'photo_unavailable', message: 'មិនអាចទាញរូបភាពវិក្កយបត្របានទេ' });
            }
            res.writeHead(200, {
              'Content-Type': 'image/jpeg',
              'Cache-Control': 'private, max-age=300',
              'X-Content-Type-Options': 'nosniff'
            });
            res.end(buf);
            return;
          }

          // 8. POST /api/webapp/admin/payments/approve
          if (method === 'POST' && pathname === '/api/webapp/admin/payments/approve') {
            const body = await readJsonBody(req);
            const paymentId = String(body.paymentId || '').trim();
            if (!paymentId || typeof db.getPayment !== 'function') {
              return sendJson(res, 400, { ok: false, error: 'invalid_payment_id', message: 'Payment ID មិនត្រឹមត្រូវ' });
            }
            const claim = typeof db.claimPendingPayment === 'function'
              ? db.claimPendingPayment(paymentId, { targetStatus: 'approving', approvedBy: tgUser.id })
              : (() => {
                  const p = db.getPayment(paymentId);
                  if (!p) return { ok: false, reason: 'not_found', payment: null };
                  if (p.status === 'approved') return { ok: false, reason: 'already_approved', payment: p };
                  if (p.status === 'approving') return { ok: false, reason: 'already_processing', payment: p };
                  if (p.status !== 'pending') return { ok: false, reason: 'invalid_payment_state', payment: p };
                  return { ok: true, payment: db.updatePayment(paymentId, { status: 'approving', approvedBy: tgUser.id }) };
                })();
            if (!claim.ok) {
              if (claim.reason === 'not_found') {
                return sendJson(res, 404, { ok: false, error: 'payment_not_found', message: 'រកមិនឃើញវិក្កយបត្រនេះទេ' });
              }
              if (claim.reason === 'already_approved') {
                return sendJson(res, 409, { ok: false, error: 'already_approved', message: 'វិក្កយបត្រនេះបាន Approve រួចហើយ' });
              }
              return sendJson(res, 409, {
                ok: false,
                error: claim.reason || 'invalid_payment_state',
                message: 'វិក្កយបត្រនេះកំពុងដំណើរការ ឬមិនអាច Approve បានទេ'
              });
            }
            const payment = claim.payment;

            const approvedPlan = resolvePlan(body.planId || payment.planId || DEFAULT_PLAN_ID, effectiveUiConfig);
            const targetUserId = String(payment.userId);
            const existingUser = db.getUser(targetUserId);
            const stacked = computeStackedSubscription({ existingUser, plan: approvedPlan, now: nowDate });

            let inviteLink = null;
            let inviteError = null;
            let userSaved = false;
            try {
              if (bot && vipChannelId) {
                if (typeof bot.unbanChatMember === 'function') {
                  await bot.unbanChatMember(vipChannelId, targetUserId, { only_if_banned: true }).catch(() => {});
                }
                if (typeof bot.createChatInviteLink === 'function') {
                  try {
                    const linkObj = await bot.createChatInviteLink(vipChannelId, {
                      member_limit: 1,
                      expire_date: Math.floor(nowDate.getTime() / 1000) + 86400,
                      name: `VIP-${targetUserId}`
                    });
                    inviteLink = linkObj?.invite_link || null;
                  } catch (err) {
                    inviteError = err.message;
                  }
                }
              }

              var savedUser = db.saveUser({
                userId: targetUserId,
                name: payment.name || existingUser?.name || undefined,
                username: payment.username || existingUser?.username || undefined,
                planId: stacked.planId,
                planName: stacked.planName,
                planDays: stacked.planDays,
                durationDays: stacked.durationDays,
                joinedAt: stacked.joinedAt,
                expiresAt: stacked.expiresAt,
                expiryDate: stacked.expiryDate,
                status: 'active',
                ...(inviteLink ? { inviteLink } : {}),
                warned3d: false,
                reminderSent: false,
                adminNotifiedExpired: false
              });
              userSaved = true;
            } catch (approveErr) {
              if (!userSaved && typeof db.releasePendingPaymentClaim === 'function') {
                db.releasePendingPaymentClaim(paymentId);
              }
              throw approveErr;
            }

            const updatedPayment = db.updatePayment(paymentId, {
              status: 'approved',
              approvedPlanId: approvedPlan.id,
              approvedDays: approvedPlan.days,
              planPriceUsd: approvedPlan.priceUsd,
              approvedBy: tgUser.id,
              localReceiptBase64: undefined
            });

            if (typeof db.recordVerifiedTransaction === 'function') {
              db.recordVerifiedTransaction({
                paymentId,
                userId: targetUserId,
                transactionId: payment.transactionId || null,
                imageHash: payment.imageHash || null,
                fileUniqueId: payment.fileUniqueId || null,
                provider: 'webapp_admin'
              });
            }

            // Reward referrer if this buyer arrived via referral link
            let referralReward = null;
            if (typeof db.rewardReferralIfPending === 'function') {
              const bonusDays = Number(appSettings.referralBonusDays ?? 3);
              const refRes = db.rewardReferralIfPending(targetUserId, bonusDays);
              if (refRes.rewarded && refRes.referrerId) {
                await addDaysToUser({
                  db,
                  bot,
                  target: refRes.referrerId,
                  days: refRes.bonusDays,
                  uiConfig: effectiveUiConfig,
                  notifyUser: true,
                  now: nowDate,
                  logger,
                  reason: `រង្វាន់ណែនាំមិត្ត (+${refRes.bonusDays} ថ្ងៃ)`,
                  source: 'referral',
                  actorId: tgUser.id,
                  actorName
                });
                referralReward = refRes;
              }
            }

            let notified = false;
            let groupAnnounced = false;
            let adminReceiptUpdated = false;
            const expiryObj = new Date(stacked.expiresAt);
            if (bot && typeof bot.sendMessage === 'function') {
              const stackNotice = stacked.stackedFromExisting
                ? `\n➕ <i>ថ្ងៃថ្មី (${approvedPlan.days} ថ្ងៃ) ត្រូវបានបូកបន្ថែមលើសុពលភាពចាស់រួចរាល់!</i>`
                : '';
              const linkSection = inviteLink
                ? `\n\n🔗 <b>Link ចូលក្រុម VIP (ប្រើបាន 1 នាក់ / 24 ម៉ោង)៖</b>\n${inviteLink}\n\n⚠️ <b>ចំណាំ៖</b> Link នេះសម្រាប់ប្រើតែ <b>1 នាក់ប៉ុណ្ណោះ</b> ហើយនឹងផុតសុពលភាពភ្លាមៗពេលចុចចូលរួច!`
                : '';
              try {
                await bot.sendMessage(
                  targetUserId,
                  `🎉 <b>សូមស្វាគមន៍មកកាន់ ${escapeHTML(approvedPlan.title)}!</b>\n\n` +
                  `<blockquote>🌟 <b>សូមអរគុណសម្រាប់ការជាវសមាជិក VIP របស់យើងខ្ញុំ</b>\n` +
                  `⌛ <b>សុពលភាព៖ ${escapeHTML(approvedPlan.label)} (${approvedPlan.days} ថ្ងៃ)</b>\n` +
                  `📅 <b>ផុតកំណត់៖ ${escapeHTML(formatDate(expiryObj))}</b>${stackNotice}</blockquote>${linkSection}`,
                  { parse_mode: 'HTML' }
                );
                notified = true;
              } catch (dmErr) {
                logger.warn(`[WebApp] Failed to DM approved user ${targetUserId}: ${dmErr.message}`);
              }

              const displayName = savedUser.name || payment.name || existingUser?.name || 'សមាជិកថ្មី';
              const generalText =
                `🎉 <b>សូមស្វាគមន៍មកកាន់ ${escapeHTML(approvedPlan.title)}!</b>\n\n` +
                `👤 <b>សមាជិក៖</b> ${escapeHTML(displayName)}\n` +
                `⌛ <b>រយៈពេលសមាជិក៖</b> ${escapeHTML(approvedPlan.label)} (${approvedPlan.days} ថ្ងៃ)\n` +
                `📅 <b>ផុតកំណត់នៅ៖</b> ${escapeHTML(formatDate(expiryObj))}\n\n` +
                `✨ <b>សូមរីករាយជាមួយការចែករំលែក និងអត្ថប្រយោជន៍ VIP!</b> ✨`;
              groupAnnounced = await postWelcomeToVipGroup(bot, vipChannelId, generalText, logger);
            }

            const baseCaption = payment.adminCaption || buildFallbackAdminReceiptCaption(payment, approvedPlan);
            const linkLine = inviteLink ? `\n🔗 Link: ${inviteLink}` : '';
            const cardUpdateRes = await updateAdminSubmittedPaymentMessages({
              bot,
              payment,
              adminChatId,
              baseCaption,
              footerHtml: `✅ <b>APPROVED (${escapeHTML(approvedPlan.label)} • ${approvedPlan.days} ថ្ងៃ)</b>${linkLine}\n📅 ផុតកំណត់: ${escapeHTML(formatDate(expiryObj))}`,
              logger,
              retryOptions
            });
            adminReceiptUpdated = cardUpdateRes.updatedCount > 0;

            const adminApproveNotify = await notifyAdminsPaymentApproved({
              bot,
              adminChatId,
              adminIdSet,
              payment: {
                ...(updatedPayment || payment),
                name: savedUser.name || payment.name || existingUser?.name || '',
                username: savedUser.username || payment.username || existingUser?.username || ''
              },
              plan: approvedPlan,
              expiresAt: expiryObj,
              source: 'webapp_admin',
              approvedByName: actorName,
              now: nowDate,
              logger,
              retryOptions
            });

            logAdminActivity(db, {
              type: 'approve_payment',
              actorId: tgUser.id,
              actorName,
              targetUserId,
              targetName: savedUser.name || targetUserId,
              summary: `Approve វិក្កយបត្រ ${approvedPlan.label} ($${approvedPlan.priceUsd}) របស់ ${savedUser.name || targetUserId}`
            });

            return sendJson(res, 200, {
              ok: true,
              payment: sanitizePaymentForApi(updatedPayment),
              member: classifyMemberRecord(savedUser, nowDate),
              inviteLink,
              inviteError,
              notified,
              groupAnnounced,
              adminReceiptUpdated,
              adminNotifiedCount: adminApproveNotify.notifiedCount,
              referralReward
            });
          }

          // 9. POST /api/webapp/admin/payments/reject
          if (method === 'POST' && pathname === '/api/webapp/admin/payments/reject') {
            const body = await readJsonBody(req);
            const paymentId = String(body.paymentId || '').trim();
            const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 240) : '';
            const notifyUser = body.notifyUser !== false;
            if (!paymentId || typeof db.getPayment !== 'function') {
              return sendJson(res, 400, { ok: false, error: 'invalid_payment_id', message: 'Payment ID មិនត្រឹមត្រូវ' });
            }
            const claim = typeof db.claimPendingPayment === 'function'
              ? db.claimPendingPayment(paymentId, { targetStatus: 'rejected', rejectReason: reason, rejectedBy: tgUser.id })
              : (() => {
                  const p = db.getPayment(paymentId);
                  if (!p) return { ok: false, reason: 'not_found', payment: null };
                  if (p.status === 'approved') return { ok: false, reason: 'already_approved', payment: p };
                  if (p.status !== 'pending') return { ok: false, reason: 'invalid_payment_state', payment: p };
                  return { ok: true, payment: db.updatePayment(paymentId, { status: 'rejected', rejectReason: reason, rejectedBy: tgUser.id }) };
                })();
            if (!claim.ok) {
              if (claim.reason === 'not_found') {
                return sendJson(res, 404, { ok: false, error: 'payment_not_found', message: 'រកមិនឃើញវិក្កយបត្រនេះទេ' });
              }
              if (claim.reason === 'already_approved') {
                return sendJson(res, 409, { ok: false, error: 'already_approved', message: 'វិក្កយបត្រនេះបាន Approve រួចហើយ' });
              }
              return sendJson(res, 409, { ok: false, error: claim.reason || 'invalid_payment_state', message: 'វិក្កយបត្រនេះមិនអាច Reject បានទេ' });
            }
            const payment = claim.payment;
            const updatedPayment = payment;

            let notified = false;
            if (notifyUser && bot && typeof bot.sendMessage === 'function') {
              const rejectOpts = { parse_mode: 'HTML' };
              const contactKb = buildContactAdminKeyboard(uiConfig);
              if (contactKb) rejectOpts.reply_markup = contactKb;
              const reasonLine = reason ? `\n📌 មូលហេតុ៖ <i>${escapeHTML(reason)}</i>` : '';
              try {
                await bot.sendMessage(
                  payment.userId,
                  `⚠️ <b>ការជូនដំណឹង៖</b>\n\nវិក្កយបត្ររបស់អ្នកមិនត្រូវបានអនុម័តទេ។${reasonLine}\nសូមពិនិត្យឡើងវិញ ឬទាក់ទង Admin ដោយផ្ទាល់!`,
                  rejectOpts
                );
                notified = true;
              } catch (dmErr) {
                logger.warn(`[WebApp] Failed to DM rejected user ${payment.userId}: ${dmErr.message}`);
              }
            }

            const rejectBaseCaption = payment.adminCaption || buildFallbackAdminReceiptCaption(payment);
            const rejectReasonLine = reason ? `\n📌 មូលហេតុ៖ <i>${escapeHTML(reason)}</i>` : '';
            await updateAdminSubmittedPaymentMessages({
              bot,
              payment,
              adminChatId,
              baseCaption: rejectBaseCaption,
              footerHtml: `❌ <b>REJECTED ដោយ Admin</b>${rejectReasonLine}`,
              logger,
              retryOptions
            });

            logAdminActivity(db, {
              type: 'reject_payment',
              actorId: tgUser.id,
              actorName,
              targetUserId: payment.userId,
              targetName: payment.name || payment.userId,
              summary: `Reject វិក្កយបត្ររបស់ ${payment.name || payment.userId}`
            });

            return sendJson(res, 200, {
              ok: true,
              payment: sanitizePaymentForApi(updatedPayment),
              notified
            });
          }

          // 10. POST /api/webapp/admin/broadcast
          if (method === 'POST' && pathname === '/api/webapp/admin/broadcast') {
            const body = await readJsonBody(req);
            const audience = String(body.audience || 'active').trim().toLowerCase();
            const message = typeof body.message === 'string' ? body.message.trim() : '';
            if (!message || message.length > 2000) {
              return sendJson(res, 400, { ok: false, error: 'invalid_message', message: 'សូមបញ្ចូលខ្លឹមសារ (1-2000 តួអក្សរ)' });
            }
            if (!bot || typeof bot.sendMessage !== 'function') {
              return sendJson(res, 400, { ok: false, error: 'bot_unavailable', message: 'Bot មិនអាចផ្ញើសារបានទេ' });
            }

            const filterArg = ['active', 'expiring_soon', 'expired', 'all'].includes(audience) ? audience : 'active';
            const targets = filterAndSortMembers(db.getAllUsers(), { filter: filterArg, nowDate });
            const brand = (uiConfig.brandName || 'Dragon Town VIP').trim();
            const formatted = `📢 <b>សេចក្តីជូនដំណឹង — ${escapeHTML(brand)}</b>\n\n${escapeHTML(message)}`;

            let sentCount = 0;
            let failedCount = 0;
            for (const m of targets) {
              try {
                await bot.sendMessage(m.userId, formatted, { parse_mode: 'HTML' });
                sentCount++;
              } catch {
                failedCount++;
              }
            }

            logAdminActivity(db, {
              type: 'broadcast',
              actorId: tgUser.id,
              actorName,
              summary: `ផ្សាយដំណឹង (${filterArg}) ទៅ ${sentCount}/${targets.length} នាក់`
            });

            return sendJson(res, 200, {
              ok: true,
              audience: filterArg,
              totalTargets: targets.length,
              sentCount,
              failedCount
            });
          }

          // 11. GET /api/webapp/admin/logs
          if (method === 'GET' && pathname === '/api/webapp/admin/logs') {
            const limit = Number.parseInt(urlObj.searchParams.get('limit') || '50', 10);
            const logs = typeof db.getActivityLogs === 'function' ? db.getActivityLogs(limit) : [];
            return sendJson(res, 200, { ok: true, logs });
          }

          // 12. GET /api/webapp/admin/analytics
          if (method === 'GET' && pathname === '/api/webapp/admin/analytics') {
            const days = Math.max(7, Math.min(30, Number.parseInt(urlObj.searchParams.get('days') || '14', 10) || 14));
            const users = db.getAllUsers();
            const payments = typeof db.getAllPayments === 'function' ? db.getAllPayments() : [];
            const dbStats = typeof db.getDbStats === 'function' ? db.getDbStats() : {};
            return sendJson(res, 200, {
              ok: true,
              stats: computeAdminStats(users, dbStats, nowDate, payments),
              dailyRevenue: buildDailyRevenueSeries(payments, nowDate, days)
            });
          }

          // 13. POST /api/webapp/admin/vip/remind-expiring
          if (method === 'POST' && pathname === '/api/webapp/admin/vip/remind-expiring') {
            if (!bot || typeof bot.sendMessage !== 'function') {
              return sendJson(res, 400, { ok: false, error: 'bot_unavailable', message: 'Bot មិនអាចផ្ញើសារបានទេ' });
            }
            const targets = filterAndSortMembers(db.getAllUsers(), { filter: 'expiring_soon', nowDate });
            const renewKb = buildRenewVipKeyboard(effectiveUiConfig, '🔄 បន្ត VIP ឥឡូវនេះ');
            let sentCount = 0;
            let failedCount = 0;

            for (const m of targets) {
              try {
                await bot.sendMessage(
                  m.userId,
                  `⏰ <b>ជម្រាបសួរ ${escapeHTML(m.name)}!</b>\n\n` +
                  `💎 កញ្ចប់ VIP របស់អ្នកជិតផុតកំណត់នៅ <b>${escapeHTML(m.expiresAtFormatted || '')}</b> (សល់ <b>${m.daysLeft} ថ្ងៃ</b>)។\n` +
                  `សូមចុចប៊ូតុងខាងក្រោមដើម្បីបន្តសមាជិកភាពជាមុន ✅`,
                  { parse_mode: 'HTML', reply_markup: renewKb }
                );
                db.saveUser({ userId: m.userId, warned3d: true, reminderSent: true });
                sentCount++;
              } catch {
                failedCount++;
              }
            }

            logAdminActivity(db, {
              type: 'remind_batch',
              actorId: tgUser.id,
              actorName,
              summary: `រំលឹកសមាជិកជិតផុតកំណត់ ${sentCount}/${targets.length} នាក់`
            });

            return sendJson(res, 200, {
              ok: true,
              totalTargets: targets.length,
              sentCount,
              failedCount
            });
          }

          // 14. GET /api/webapp/admin/export-csv
          if (method === 'GET' && pathname === '/api/webapp/admin/export-csv') {
            const members = filterAndSortMembers(db.getAllUsers(), { filter: 'all', nowDate });
            const headers = ['User ID', 'Name', 'Username', 'Status', 'Days Left', 'Expires At', 'Plan', 'Note'];
            const rows = [headers.join(',')];
            for (const m of members) {
              rows.push([
                escapeCsvCell(m.userId),
                escapeCsvCell(m.name),
                escapeCsvCell(m.username ? `@${m.username}` : ''),
                escapeCsvCell(m.effectiveStatus),
                escapeCsvCell(m.daysLeft),
                escapeCsvCell(m.expiresAtFormatted || ''),
                escapeCsvCell(m.planName || ''),
                escapeCsvCell(m.note || '')
              ].join(','));
            }
            const csvText = `\uFEFF${rows.join('\r\n')}`;
            res.writeHead(200, {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': `attachment; filename="vip-members-${nowDate.toISOString().slice(0, 10)}.csv"`,
              'Cache-Control': 'no-store'
            });
            res.end(csvText);
            return;
          }

          // 15. GET /api/webapp/admin/backup-db
          if (method === 'GET' && pathname === '/api/webapp/admin/backup-db') {
            const snapshot = typeof db.readDB === 'function' ? db.readDB() : { users: db.getAllUsers() };
            const jsonText = JSON.stringify(snapshot, null, 2);
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Disposition': `attachment; filename="vip-db-backup-${nowDate.toISOString().slice(0, 10)}.json"`,
              'Cache-Control': 'no-store'
            });
            res.end(jsonText);
            return;
          }

          // 16. POST /api/webapp/admin/catalog & DELETE /api/webapp/admin/catalog/:id
          if (method === 'POST' && pathname === '/api/webapp/admin/catalog') {
            const body = await readJsonBody(req);
            if (typeof db.addCatalogItem !== 'function') {
              return sendJson(res, 500, { ok: false, error: 'not_supported' });
            }
            const item = db.addCatalogItem(body);
            if (!item) {
              return sendJson(res, 400, { ok: false, error: 'invalid_title', message: 'សូមបញ្ចូលចំណងជើងរឿង' });
            }
            logAdminActivity(db, {
              type: 'catalog_add',
              actorId: tgUser.id,
              actorName,
              summary: `បន្ថែមរឿងថ្មី៖ ${item.title}`
            });
            return sendJson(res, 200, { ok: true, item, items: db.getCatalog() });
          }

          if (method === 'DELETE' && pathname.startsWith('/api/webapp/admin/catalog/')) {
            const id = decodeURIComponent(pathname.slice('/api/webapp/admin/catalog/'.length)).trim();
            const deleted = typeof db.deleteCatalogItem === 'function' ? db.deleteCatalogItem(id) : false;
            if (!deleted) {
              return sendJson(res, 404, { ok: false, error: 'not_found', message: 'រកមិនឃើញរឿងនេះទេ' });
            }
            return sendJson(res, 200, { ok: true, items: db.getCatalog() });
          }

          // 17. GET & POST /api/webapp/admin/settings
          if (method === 'GET' && pathname === '/api/webapp/admin/settings') {
            return sendJson(res, 200, {
              ok: true,
              settings: appSettings,
              plans: getPlans(effectiveUiConfig)
            });
          }

          if (method === 'POST' && pathname === '/api/webapp/admin/settings') {
            const body = await readJsonBody(req);
            if (typeof db.updateSettings !== 'function') {
              return sendJson(res, 500, { ok: false, error: 'not_supported' });
            }
            const updated = db.updateSettings(body);
            const nextEffective = getEffectiveUiConfig(db, uiConfig);
            logAdminActivity(db, {
              type: 'settings_update',
              actorId: tgUser.id,
              actorName,
              summary: 'បានកែប្រែតម្លៃកញ្ចប់ ឬការកំណត់ VIP App'
            });
            return sendJson(res, 200, {
              ok: true,
              settings: updated,
              plans: getPlans(nextEffective)
            });
          }

          // 18. GET /api/webapp/admin/requests
          if (method === 'GET' && pathname === '/api/webapp/admin/requests') {
            const statusFilter = String(urlObj.searchParams.get('status') || 'all').trim().toLowerCase();
            const allRequests = typeof db.getAllDramaRequests === 'function'
              ? db.getAllDramaRequests({ status: 'all' })
              : [];
            const counts = computeDramaRequestCounts(allRequests);
            const filtered = statusFilter === 'all'
              ? allRequests
              : allRequests.filter(item => String(item.status || '').toLowerCase() === statusFilter);
            return sendJson(res, 200, {
              ok: true,
              status: statusFilter,
              counts,
              requests: filtered.map(sanitizeDramaRequestForApi)
            });
          }

          // 19. POST /api/webapp/admin/requests/:id/status
          const statusMatch = pathname.match(/^\/api\/webapp\/admin\/requests\/([^/]+)\/status$/);
          if (method === 'POST' && statusMatch) {
            const requestId = decodeURIComponent(statusMatch[1]).trim();
            const body = await readJsonBody(req);
            const nextStatus = String(body.status || '').trim().toLowerCase();
            if (typeof db.updateDramaRequestStatus !== 'function') {
              return sendJson(res, 500, { ok: false, error: 'not_supported' });
            }
            const resUpdate = db.updateDramaRequestStatus(requestId, nextStatus, {
              reviewedBy: tgUser.id,
              reviewedByName: actorName,
              now: nowDate
            });
            if (!resUpdate.ok) {
              if (resUpdate.error === 'not_found') {
                return sendJson(res, 404, { ok: false, error: 'request_not_found', message: 'រកមិនឃើញសំណើរឿងនេះទេ' });
              }
              return sendJson(res, 400, { ok: false, error: resUpdate.error || 'invalid_status', message: 'ស្ថានភាពមិនត្រឹមត្រូវទេ' });
            }

            const notified = await notifyUserDramaRequestStatus({
              bot,
              request: resUpdate.request,
              logger
            });

            logAdminActivity(db, {
              type: 'drama_request_status',
              actorId: tgUser.id,
              actorName,
              targetUserId: resUpdate.request.userId,
              targetName: resUpdate.request.name,
              summary: `ប្តូរស្ថានភាពសំណើរឿង "${resUpdate.request.title}" → ${getDramaRequestStatusLabel(resUpdate.request.status)}`
            });

            return sendJson(res, 200, {
              ok: true,
              request: sanitizeDramaRequestForApi(resUpdate.request),
              notified
            });
          }

          // 20. DELETE /api/webapp/admin/requests/:id
          const deleteMatch = pathname.match(/^\/api\/webapp\/admin\/requests\/([^/]+)$/);
          if (method === 'DELETE' && deleteMatch) {
            const requestId = decodeURIComponent(deleteMatch[1]).trim();
            const existing = typeof db.getDramaRequestById === 'function' ? db.getDramaRequestById(requestId) : null;
            const deleted = typeof db.deleteDramaRequest === 'function' ? db.deleteDramaRequest(requestId) : false;
            if (!deleted) {
              return sendJson(res, 404, { ok: false, error: 'request_not_found', message: 'រកមិនឃើញសំណើរឿងនេះទេ' });
            }
            logAdminActivity(db, {
              type: 'drama_request_delete',
              actorId: tgUser.id,
              actorName,
              targetUserId: existing?.userId || null,
              targetName: existing?.name || '',
              summary: `លុបសំណើរឿង "${existing?.title || requestId}"`
            });
            return sendJson(res, 200, { ok: true, deletedId: requestId });
          }
        }

        return sendJson(res, 404, { ok: false, error: 'not_found' });
      } catch (err) {
        const statusCode = err.statusCode || 500;
        if (statusCode >= 500) {
          logger.error('[WebApp API] Error:', err.message);
        }
        return sendJson(res, statusCode, {
          ok: false,
          error: statusCode === 500 ? 'internal_error' : 'bad_request',
          message: statusCode === 500 ? 'Internal server error' : err.message
        });
      }
    }

    // Serve Mini App static UI files
    if (method === 'GET' || method === 'HEAD') {
      return serveStaticFile(req, res, webappDir, pathname);
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
  });

  return server;
}

module.exports = {
  DEFAULT_AUTH_MAX_AGE_SEC,
  DEFAULT_WEBAPP_PORT,
  DEFAULT_WEBAPP_HOST,
  resolveWebAppPort,
  resolveWebAppUrlFromEnv,
  parseAdminIdSet,
  isVerifiedAdmin,
  verifyTelegramInitData,
  signTelegramInitData,
  classifyMemberRecord,
  computeFilteredRevenue,
  computeAdminStats,
  filterAndSortMembers,
  resolveAdminNotifyChatIds,
  isRetryableTelegramError,
  callTelegramWithRetry,
  notifyAdminsNewDramaRequest,
  notifyAdminsPaymentSubmitted,
  notifyAdminsPaymentApproved,
  updateAdminSubmittedPaymentMessages,
  notifyUserDramaRequestStatus,
  createWebAppServer
};
