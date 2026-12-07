const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const {
  getPlans,
  resolveAdminContactUrl,
  resolveWebAppUrl,
  getUserExpiresAt,
  formatDate,
  escapeHTML
} = require('./ui');
const {
  DAY_MS,
  THREE_DAYS_MS,
  addDaysToUser,
  kickAndUnbanExpiredUser
} = require('./expiry');

const DEFAULT_AUTH_MAX_AGE_SEC = 24 * 60 * 60; // 24 hours
const FUTURE_SKEW_TOLERANCE_SEC = 300; // 5 minutes
const MAX_JSON_BODY_BYTES = 64 * 1024; // 64 KB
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

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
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
    joinedAt: user?.joinedAt || null,
    planId: user?.planId || null,
    planName: user?.planName || null,
    planDays: user?.planDays || user?.durationDays || null,
    note: user?.note || ''
  };
}

function computeAdminStats(users = [], dbStats = {}, nowDate = new Date()) {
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

  return {
    totalUsers: activeCount + expiredCount,
    activeCount,
    expiringSoonCount,
    expiredCount,
    pendingPaymentsCount: Number(dbStats?.pendingPayments || 0)
  };
}

function filterAndSortMembers(users = [], { filter = 'all', search = '', nowDate = new Date() } = {}) {
  const cleanFilter = String(filter || 'all').trim().toLowerCase();
  const cleanSearch = String(search || '').trim().toLowerCase().replace(/^@+/, '');

  const classified = users
    .filter(u => u && u.userId)
    .map(u => classifyMemberRecord(u, nowDate));

  const filtered = classified.filter(item => {
    if (cleanFilter === 'active' && !item.isActive) return false;
    if (cleanFilter === 'expiring_soon' && !item.isExpiringSoon) return false;
    if (cleanFilter === 'expired' && item.isActive) return false;

    if (cleanSearch) {
      const hay = `${item.name} ${item.username} ${item.userId} ${item.planName || ''} ${item.note || ''}`.toLowerCase();
      if (!hay.includes(cleanSearch)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    // Active (soonest expiring first), then expired (most recently expired first)
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    const aMs = a.expiresAt ? new Date(a.expiresAt).getTime() : 0;
    const bMs = b.expiresAt ? new Date(b.expiresAt).getTime() : 0;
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
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(content);
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal Server Error');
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
  logger = console
} = {}) {
  const adminIdSet = parseAdminIdSet({ adminChatId, adminId, adminIds });

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // Health check endpoints (public, no secrets — Render healthCheckPath & UptimeRobot)
    if (method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
      return sendJson(res, 200, { ok: true, service: 'telegram-vip-bot' });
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
        // 1. GET /api/webapp/me
        if (method === 'GET' && pathname === '/api/webapp/me') {
          const dbUser = db.getUser(tgUser.id);
          const hasPending = db.hasPendingPayment(tgUser.id);
          const vipSummary = dbUser ? classifyMemberRecord(dbUser, nowDate) : null;
          const plans = getPlans(uiConfig).map(p => ({
            id: p.id,
            emoji: p.emoji,
            label: p.label,
            title: p.title,
            priceUsd: p.priceUsd,
            fullPrice: p.fullPrice,
            days: p.days,
            savingsText: p.savingsText
          }));

          return sendJson(res, 200, {
            ok: true,
            user: tgUser,
            isAdmin,
            brandName: (uiConfig.brandName || 'Dragon Town VIP').trim(),
            adminContactUrl: resolveAdminContactUrl(uiConfig),
            bankInfo: {
              bankName: (uiConfig.bankName || 'ABA Bank').trim(),
              accountName: (uiConfig.accountName || '').trim(),
              accountUsd: (uiConfig.accountUsd || '').trim()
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
              planName: vipSummary ? vipSummary.planName : null
            },
            plans
          });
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

          // 2. GET /api/webapp/admin/stats
          if (method === 'GET' && pathname === '/api/webapp/admin/stats') {
            const users = db.getAllUsers();
            const dbStats = typeof db.getDbStats === 'function' ? db.getDbStats() : {};
            return sendJson(res, 200, {
              ok: true,
              stats: computeAdminStats(users, dbStats, nowDate)
            });
          }

          // 3. GET /api/webapp/admin/members
          if (method === 'GET' && pathname === '/api/webapp/admin/members') {
            const filter = urlObj.searchParams.get('filter') || 'all';
            const search = urlObj.searchParams.get('search') || '';
            const users = db.getAllUsers();
            const members = filterAndSortMembers(users, { filter, search, nowDate });
            const dbStats = typeof db.getDbStats === 'function' ? db.getDbStats() : {};
            return sendJson(res, 200, {
              ok: true,
              filter,
              search,
              total: members.length,
              stats: computeAdminStats(users, dbStats, nowDate),
              members
            });
          }

          // 4. POST /api/webapp/admin/vip/add-days
          if (method === 'POST' && pathname === '/api/webapp/admin/vip/add-days') {
            const body = await readJsonBody(req);
            const target = String(body.userId || body.target || '').trim();
            const days = Number.parseInt(String(body.days || ''), 10);
            const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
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
              logger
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

            return sendJson(res, 200, {
              ok: true,
              userId: resAdd.userId,
              daysAdded: resAdd.daysAdded,
              notified: resAdd.notified,
              member: classifyMemberRecord(finalUser, nowDate)
            });
          }

          // 5. POST /api/webapp/admin/vip/remove
          if (method === 'POST' && pathname === '/api/webapp/admin/vip/remove') {
            const body = await readJsonBody(req);
            const target = String(body.userId || body.target || '').trim();
            const mode = body.mode === 'reduce' ? 'reduce' : 'revoke';
            const reduceDays = mode === 'reduce' ? Number.parseInt(String(body.days || ''), 10) : 0;
            const kickFromGroup = Boolean(body.kickFromGroup);
            const notifyUser = Boolean(body.notifyUser);
            const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';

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
  computeAdminStats,
  filterAndSortMembers,
  createWebAppServer
};
