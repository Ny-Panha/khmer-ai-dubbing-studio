const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveWebAppPort,
  resolveWebAppUrlFromEnv,
  verifyTelegramInitData,
  signTelegramInitData,
  createWebAppServer,
  computeFilteredRevenue,
  computeAdminStats,
  filterAndSortMembers,
  resolveAdminNotifyChatIds,
  callTelegramWithRetry,
  notifyAdminsPaymentSubmitted,
  notifyAdminsPaymentApproved
} = require('./webappServer');
const {
  WEBAPP_BUTTON_LABEL,
  resolveWebAppUrl,
  buildAdminReplyKeyboard,
  buildCustomerReplyKeyboard,
  buildMiniAppInlineKeyboard,
  buildWelcomeKeyboard
} = require('./ui');

const TEST_BOT_TOKEN = '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11';
const ADMIN_USER = { id: 900001, first_name: 'Nha', username: 'ny_panha' };
const REGULAR_USER = { id: 200002, first_name: 'Dara', username: 'dara_user' };

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-webapp-test-'));
  const filePath = path.join(dir, 'db.json');
  process.env.DB_PATH = filePath;
  const db = require('./db');
  db.initDB();
  return {
    db,
    cleanup: () => {
      delete process.env.DB_PATH;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function startTestServer({
  db,
  bot = null,
  nowDate = new Date('2026-12-08T00:00:00Z'),
  nowProvider = null,
  adminChatId = String(ADMIN_USER.id),
  adminIds = '',
  retryOptions = { attempts: 3, baseDelayMs: 0 }
}) {
  const server = createWebAppServer({
    db,
    bot,
    botToken: TEST_BOT_TOKEN,
    uiConfig: {
      brandName: 'Dragon Town VIP',
      price1m: '1.00',
      price3m: '2.50',
      price6m: '4.50',
      bankName: 'ABA Bank',
      accountName: 'NY PANHA',
      accountUsd: '007830386',
      adminUsername: 'ny_panha'
    },
    vipChannelId: '-1001234567890',
    adminChatId,
    adminIds,
    nowProvider: nowProvider || (() => nowDate),
    retryOptions,
    logger: { log: () => {}, warn: () => {}, error: () => {} }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

test('computeFilteredRevenue uses Phnom Penh dates and excludes non-approved payments', () => {
  const nowDate = new Date('2026-12-10T00:00:00.000Z');
  const payments = [
    { status: 'approved', planPriceUsd: '0.25', reviewedAt: '2026-12-09T16:59:59.999Z' },
    { status: 'approved', planPriceUsd: '2.50', reviewedAt: '2026-12-09T17:00:00.000Z' },
    { status: 'approved', planPriceUsd: '1.00', approvedAt: '2026-12-08T17:00:00.000Z' },
    { status: 'approved', planPriceUsd: '4.00', createdAt: '2026-11-30T17:00:00.000Z' },
    { status: 'approved', planPriceUsd: '3.00', reviewedAt: '2025-12-31T17:00:00.000Z' },
    { status: 'approved', planPriceUsd: '8.00', reviewedAt: '2025-12-31T16:59:59.999Z' },
    { status: 'approved', planPriceUsd: '2.00', reviewedAt: '2026-12-10T16:59:59.999Z' },
    { status: 'pending', planPriceUsd: '100.00', requestedAt: '2026-12-10T10:00:00.000Z' },
    { status: 'rejected', planPriceUsd: '100.00', reviewedAt: '2026-12-10T10:00:00.000Z' }
  ];

  const day = computeFilteredRevenue(payments, { range: 'day' }, nowDate);
  assert.equal(day.filteredRevenue, 4.5);
  assert.equal(day.filteredPaymentsCount, 2);
  assert.equal(day.from, '2026-12-10');
  assert.equal(day.to, '2026-12-10');

  const month = computeFilteredRevenue(payments, { range: 'month' }, nowDate);
  assert.equal(month.filteredRevenue, 9.75);
  assert.equal(month.filteredPaymentsCount, 5);
  assert.equal(month.periodLabel, '2026-12');

  const year = computeFilteredRevenue(payments, { range: 'year' }, nowDate);
  assert.equal(year.filteredRevenue, 12.75);
  assert.equal(year.filteredPaymentsCount, 6);

  const custom = computeFilteredRevenue(payments, {
    range: 'custom',
    from: '2026-12-09',
    to: '2026-12-10'
  }, nowDate);
  assert.equal(custom.filteredRevenue, 5.75);
  assert.equal(custom.filteredPaymentsCount, 4);

  const all = computeFilteredRevenue(payments, { range: 'all' }, nowDate);
  assert.equal(all.filteredRevenue, 20.75);
  assert.equal(all.filteredPaymentsCount, 7);
  assert.equal(computeAdminStats([], {}, nowDate, payments).revenueTotalUsd, 20.75);

  assert.throws(
    () => computeFilteredRevenue(payments, { range: 'custom', from: '2026-12-11', to: '2026-12-10' }, nowDate),
    { statusCode: 400 }
  );
  assert.throws(
    () => computeFilteredRevenue(payments, { range: 'day', date: '2026-02-30' }, nowDate),
    { statusCode: 400 }
  );
});

test('computeFilteredRevenue uses the approved plan price instead of the requested price', () => {
  const nowDate = new Date('2026-12-10T00:00:00.000Z');
  const payments = [
    {
      status: 'approved',
      planId: '3m',
      approvedPlanId: '1m',
      planPriceUsd: '2.50',
      reviewedAt: '2026-12-09T17:00:00.000Z'
    },
    {
      status: 'approved',
      planId: '1m',
      approvedPlanId: '3m',
      planPriceUsd: '1.00',
      reviewedAt: '2026-12-09T17:00:00.000Z'
    }
  ];

  const result = computeFilteredRevenue(payments, { range: 'all' }, nowDate);
  assert.equal(result.filteredRevenue, 3.5);
  assert.equal(result.filteredPaymentsCount, 2);
});

test('admin stats endpoint rejects invalid revenue filter dates', async () => {
  const ctx = makeTempDb();
  const nowDate = new Date('2026-12-10T00:00:00.000Z');
  const srv = await startTestServer({ db: ctx.db, nowDate });
  const adminInitData = signTelegramInitData({
    auth_date: Math.floor(nowDate.getTime() / 1000),
    user: ADMIN_USER
  }, TEST_BOT_TOKEN);

  try {
    const response = await fetch(`${srv.baseUrl}/api/webapp/admin/stats?range=custom&from=2026-12-11&to=2026-12-10`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error, 'invalid_revenue_filter');
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});

test('filterAndSortMembers filters days and Phnom Penh date ranges, then applies sorting and combined search', () => {
  const nowDate = new Date('2026-12-01T00:00:00.000Z');
  const dayMs = 24 * 60 * 60 * 1000;
  const makeMember = (userId, days, overrides = {}) => ({
    userId,
    name: overrides.name || `Member ${userId}`,
    username: overrides.username || '',
    status: days === null ? 'expired' : 'active',
    expiresAt: new Date(nowDate.getTime() + (days === null ? -5 : days) * dayMs).toISOString(),
    joinedAt: overrides.joinedAt || '2026-12-01T00:00:00.000Z',
    ...overrides
  });
  const dayMembers = [
    makeMember('15', 15),
    makeMember('35', 35),
    makeMember('90', 90),
    makeMember('120', 120),
    makeMember('expired', null)
  ];

  const dayRange = filterAndSortMembers(dayMembers, {
    nowDate,
    minDays: '35',
    maxDays: '120'
  });
  assert.deepEqual(dayRange.map(member => member.userId), ['35', '90', '120']);
  assert.deepEqual(
    filterAndSortMembers(dayMembers, { nowDate, minDays: '120', maxDays: '35' }).map(member => member.userId),
    ['35', '90', '120']
  );
  assert.deepEqual(
    filterAndSortMembers(dayMembers, { nowDate, sort: 'longest' }).map(member => member.userId),
    ['120', '90', '35', '15', 'expired']
  );
  assert.deepEqual(
    filterAndSortMembers(dayMembers, { nowDate, sort: 'soonest' }).map(member => member.userId),
    ['15', '35', '90', '120', 'expired']
  );
  assert.deepEqual(
    filterAndSortMembers([
      makeMember('earlier', 35, { joinedAt: '2026-11-30T17:00:00.000Z' }),
      makeMember('later', 90, { joinedAt: '2026-12-01T17:00:00.000Z' }),
      makeMember('missing', 120, { joinedAt: null })
    ], { nowDate, sort: 'newest' }).map(member => member.userId),
    ['later', 'earlier', 'missing']
  );

  const boundaryMembers = [
    makeMember('before', 120, {
      expiresAt: '2026-12-09T16:59:59.999Z',
      joinedAt: '2026-12-09T17:00:00.000Z'
    }),
    makeMember('start', 90, {
      expiresAt: '2026-12-09T17:00:00.000Z',
      joinedAt: '2026-12-10T16:59:59.999Z'
    }),
    makeMember('end', 35, {
      expiresAt: '2026-12-10T16:59:59.999Z',
      joinedAt: '2026-12-10T17:00:00.000Z'
    }),
    makeMember('after', 15, {
      expiresAt: '2026-12-10T17:00:00.000Z',
      joinedAt: null
    })
  ];
  assert.deepEqual(
    filterAndSortMembers(boundaryMembers, {
      nowDate,
      from: '2026-12-10',
      to: '2026-12-10',
      dateField: 'expiresAt'
    }).map(member => member.userId).sort(),
    ['end', 'start']
  );
  assert.deepEqual(
    filterAndSortMembers(boundaryMembers, {
      nowDate,
      from: '2026-12-10',
      to: '2026-12-10',
      dateField: 'joinedAt'
    }).map(member => member.userId).sort(),
    ['before', 'start']
  );

  const combined = [
    makeMember('dara35', 35, { name: 'Dara 35d', username: 'dara35', joinedAt: '2026-12-09T17:00:00.000Z' }),
    makeMember('dara90', 90, { name: 'Dara 90d', username: 'dara90', joinedAt: '2026-12-10T16:59:59.999Z' }),
    makeMember('dara120', 120, { name: 'Dara 120d', username: 'dara120', joinedAt: '2026-12-10T17:00:00.000Z' }),
    makeMember('sokha90', 90, { name: 'Sokha 90d', joinedAt: '2026-12-10T00:00:00.000Z' }),
    makeMember('daraExpired', null, { name: 'Dara Expired', joinedAt: '2026-12-10T00:00:00.000Z' })
  ];
  assert.deepEqual(
    filterAndSortMembers(combined, {
      nowDate,
      filter: 'active',
      search: 'dara',
      minDays: '35',
      maxDays: '90',
      dateField: 'joinedAt',
      from: '2026-12-10',
      to: '2026-12-10',
      sort: 'longest'
    }).map(member => member.userId),
    ['dara90', 'dara35']
  );
  assert.throws(
    () => filterAndSortMembers(dayMembers, { nowDate, from: '2026-12-11', to: '2026-12-10' }),
    { statusCode: 400 }
  );
});

test('admin members endpoint combines search, remaining days, date range and sort parameters', async () => {
  const ctx = makeTempDb();
  const nowDate = new Date('2026-12-01T00:00:00.000Z');
  const dayMs = 24 * 60 * 60 * 1000;
  for (const [userId, name, days, joinedAt] of [
    ['dara35', 'Dara 35d', 35, '2026-12-09T17:00:00.000Z'],
    ['dara90', 'Dara 90d', 90, '2026-12-10T16:59:59.999Z'],
    ['dara120', 'Dara 120d', 120, '2026-12-10T00:00:00.000Z'],
    ['daraExpired', 'Dara Expired', null, '2026-12-10T00:00:00.000Z']
  ]) {
    ctx.db.saveUser({
      userId,
      name,
      status: days === null ? 'expired' : 'active',
      expiresAt: new Date(nowDate.getTime() + (days === null ? -5 : days) * dayMs).toISOString(),
      joinedAt
    });
  }

  const srv = await startTestServer({ db: ctx.db, nowDate });
  const adminInitData = signTelegramInitData({
    auth_date: Math.floor(nowDate.getTime() / 1000),
    user: ADMIN_USER
  }, TEST_BOT_TOKEN);

  try {
    const query = new URLSearchParams({
      filter: 'active',
      search: 'dara',
      dateField: 'joinedAt',
      from: '2026-12-10',
      to: '2026-12-10',
      minDays: '35',
      maxDays: '90',
      sort: 'longest'
    });
    const response = await fetch(`${srv.baseUrl}/api/webapp/admin/members?${query}`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.members.map(member => member.userId), ['dara90', 'dara35']);
    assert.equal(body.total, 2);
    assert.equal(body.members[0].joinedAt, '2026-12-10T16:59:59.999Z');
    assert.equal(body.members[0].joinedAtFormatted, '10/12/2026');

    const newestResponse = await fetch(
      `${srv.baseUrl}/api/webapp/admin/members?filter=all&dateField=joinedAt&sort=newest`,
      { headers: { 'X-Telegram-Init-Data': adminInitData } }
    );
    assert.equal(newestResponse.status, 200);
    const newestBody = await newestResponse.json();
    assert.equal(newestBody.members[0].userId, 'dara90');
    assert.equal(newestBody.members[0].joinedAtFormatted, '10/12/2026');
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});

test('verifyTelegramInitData validates authentic signatures and rejects tampered or expired payloads', () => {
  const nowSec = 1765152000;
  const validInitData = signTelegramInitData(
    {
      auth_date: nowSec - 120,
      query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
      user: ADMIN_USER
    },
    TEST_BOT_TOKEN
  );

  const okRes = verifyTelegramInitData(validInitData, TEST_BOT_TOKEN, { nowSec });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.user.id, String(ADMIN_USER.id));
  assert.equal(okRes.user.username, 'ny_panha');

  // Tampered user payload must fail signature check
  const tampered = validInitData.replace('900001', '900002');
  const tamperedRes = verifyTelegramInitData(tampered, TEST_BOT_TOKEN, { nowSec });
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.error, 'invalid_signature');

  // Wrong bot token must fail
  const wrongTokenRes = verifyTelegramInitData(validInitData, '999999:WRONG_TOKEN', { nowSec });
  assert.equal(wrongTokenRes.ok, false);
  assert.equal(wrongTokenRes.error, 'invalid_signature');

  // Expired auth_date (> 24h) must fail
  const expiredInitData = signTelegramInitData(
    {
      auth_date: nowSec - 90000,
      user: ADMIN_USER
    },
    TEST_BOT_TOKEN
  );
  const expiredRes = verifyTelegramInitData(expiredInitData, TEST_BOT_TOKEN, { nowSec, maxAgeSec: 86400 });
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.error, 'init_data_expired');

  // Missing initData must fail
  assert.equal(verifyTelegramInitData('', TEST_BOT_TOKEN, { nowSec }).ok, false);
});

test('Mini App API enforces auth, Admin vs non-Admin 403, stats/members filter, add-days, and revoke/reduce + kick', async () => {
  const ctx = makeTempDb();
  const nowDate = new Date('2026-12-08T00:00:00Z');
  const nowSec = Math.floor(nowDate.getTime() / 1000);

  const sentMessages = [];
  const kickedCalls = [];
  const unbannedCalls = [];
  const mockBot = {
    sendMessage: async (chatId, text) => {
      sentMessages.push({ chatId: String(chatId), text });
      return { message_id: 1 };
    },
    banChatMember: async (chatId, userId) => {
      kickedCalls.push({ chatId: String(chatId), userId: String(userId) });
    },
    unbanChatMember: async (chatId, userId) => {
      unbannedCalls.push({ chatId: String(chatId), userId: String(userId) });
    }
  };

  // Seed DB with 3 users: active (>3d), expiring_soon (<=3d), expired
  ctx.db.saveUser({
    userId: '200002',
    name: 'Dara Active',
    username: 'dara_user',
    status: 'active',
    expiresAt: new Date(nowDate.getTime() + 20 * 86400000).toISOString(),
    planName: 'Dragon Town VIP — 1 ខែ'
  });
  ctx.db.saveUser({
    userId: '300003',
    name: 'Sokha Soon',
    username: 'sokha_soon',
    status: 'active',
    expiresAt: new Date(nowDate.getTime() + 2 * 86400000).toISOString(),
    planName: 'Dragon Town VIP — 1 ខែ'
  });
  ctx.db.saveUser({
    userId: '400004',
    name: 'Vanna Expired',
    username: 'vanna_exp',
    status: 'expired',
    expiresAt: new Date(nowDate.getTime() - 5 * 86400000).toISOString()
  });

  const srv = await startTestServer({ db: ctx.db, bot: mockBot, nowDate });
  const adminInitData = signTelegramInitData({ auth_date: nowSec - 10, user: ADMIN_USER }, TEST_BOT_TOKEN);
  const userInitData = signTelegramInitData({ auth_date: nowSec - 10, user: REGULAR_USER }, TEST_BOT_TOKEN);

  try {
    // 1. Missing initData -> 401
    const unauthRes = await fetch(`${srv.baseUrl}/api/webapp/me`);
    assert.equal(unauthRes.status, 401);

    // 2. Non-admin /me -> 200 with isAdmin: false & VIP status
    const userMeRes = await fetch(`${srv.baseUrl}/api/webapp/me`, {
      headers: { 'X-Telegram-Init-Data': userInitData }
    });
    assert.equal(userMeRes.status, 200);
    const userMe = await userMeRes.json();
    assert.equal(userMe.isAdmin, false);
    assert.equal(userMe.vip.isActive, true);
    assert.equal(userMe.vip.daysLeft, 20);
    assert.equal(userMe.plans.length, 3);

    // 3. Non-admin hitting admin endpoints -> 403
    const forbiddenStats = await fetch(`${srv.baseUrl}/api/webapp/admin/stats`, {
      headers: { 'X-Telegram-Init-Data': userInitData }
    });
    assert.equal(forbiddenStats.status, 403);

    const forbiddenAdd = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/add-days`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': userInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '200002', days: 30 })
    });
    assert.equal(forbiddenAdd.status, 403);

    // 4. Admin /stats -> accurate counts
    const statsRes = await fetch(`${srv.baseUrl}/api/webapp/admin/stats`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    assert.equal(statsRes.status, 200);
    const statsJson = await statsRes.json();
    assert.equal(statsJson.stats.activeCount, 2);
    assert.equal(statsJson.stats.expiringSoonCount, 1);
    assert.equal(statsJson.stats.expiredCount, 1);

    // 5. Admin /members search & filter
    const soonRes = await fetch(`${srv.baseUrl}/api/webapp/admin/members?filter=expiring_soon`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    const soonJson = await soonRes.json();
    assert.equal(soonJson.members.length, 1);
    assert.equal(soonJson.members[0].userId, '300003');

    const searchRes = await fetch(`${srv.baseUrl}/api/webapp/admin/members?search=vanna`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    const searchJson = await searchRes.json();
    assert.equal(searchJson.members.length, 1);
    assert.equal(searchJson.members[0].userId, '400004');

    // 6. Admin add-days for existing active user (stacks +30d) + note + DM notification
    const addRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/add-days`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: '@dara_user', days: 30, note: 'Paid ABA $1', notifyUser: true })
    });
    assert.equal(addRes.status, 200);
    const addJson = await addRes.json();
    assert.equal(addJson.ok, true);
    assert.equal(addJson.userId, '200002');
    assert.equal(addJson.member.daysLeft, 50);
    assert.equal(addJson.member.note, 'Paid ABA $1');
    assert.equal(addJson.notified, true);
    assert.equal(sentMessages.length, 1);

    // 7. Admin add-days for brand-new userId
    const newVipRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/add-days`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '500005', name: 'New VIP', days: 7, notifyUser: false })
    });
    assert.equal(newVipRes.status, 200);
    const newVipJson = await newVipRes.json();
    assert.equal(newVipJson.member.isActive, true);
    assert.equal(newVipJson.member.daysLeft, 7);
    assert.equal(newVipJson.member.name, 'New VIP');

    // 8. Admin reduce days (-10d on 50d user -> 40d left)
    const reduceRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/remove`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '200002', mode: 'reduce', days: 10 })
    });
    assert.equal(reduceRes.status, 200);
    const reduceJson = await reduceRes.json();
    assert.equal(reduceJson.member.isActive, true);
    assert.equal(reduceJson.member.daysLeft, 40);

    // 9. Admin immediate revoke + kickFromGroup
    const revokeRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/remove`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '300003', mode: 'revoke', kickFromGroup: true, notifyUser: true })
    });
    assert.equal(revokeRes.status, 200);
    const revokeJson = await revokeRes.json();
    assert.equal(revokeJson.revoked, true);
    assert.equal(revokeJson.kicked, true);
    assert.equal(revokeJson.member.isActive, false);
    assert.equal(kickedCalls.length, 1);
    assert.equal(kickedCalls[0].userId, '300003');
    assert.equal(unbannedCalls.length, 1);

    // 10. Static index.html serves cleanly & path traversal is blocked
    const htmlRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('telegram-web-app.js'));

    const traversalRes = await fetch(`${srv.baseUrl}/../db.js`);
    assert.ok(traversalRes.status === 403 || traversalRes.status === 404);
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});

test('health returns 503 when database health read fails', async () => {
  const brokenDb = { readDB: () => { throw new Error('db unavailable'); } };
  const srv = await startTestServer({ db: brokenDb });
  try {
    const response = await fetch(`${srv.baseUrl}/health`);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).ok, false);
  } finally {
    await srv.close();
  }
});

test('Mini App returns complete user payment history and rejects invalid payment transitions', async () => {
  const ctx = makeTempDb();
  const nowDate = new Date('2026-12-09T12:00:00Z');
  for (let i = 0; i < 13; i++) {
    ctx.db.savePendingPayment({ id: `history_${i}`, userId: String(REGULAR_USER.id), planId: '1m', fileUniqueId: `history_slip_${i}` });
  }
  ctx.db.updatePayment('history_0', { status: 'rejected' });
  const srv = await startTestServer({ db: ctx.db, nowDate });
  const initData = signTelegramInitData({ auth_date: Math.floor(nowDate.getTime() / 1000) - 10, user: REGULAR_USER }, TEST_BOT_TOKEN);
  try {
    const me = await fetch(`${srv.baseUrl}/api/webapp/me`, { headers: { 'X-Telegram-Init-Data': initData } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).myPayments.length, 13);

    const reject = await fetch(`${srv.baseUrl}/api/webapp/admin/payments/reject`, {
      method: 'POST', headers: { 'X-Telegram-Init-Data': signTelegramInitData({ auth_date: Math.floor(nowDate.getTime() / 1000) - 10, user: ADMIN_USER }, TEST_BOT_TOKEN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentId: 'history_0' })
    });
    assert.equal(reject.status, 409);
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});
test('Mini App new features: payment approval/rejection, revenue stats, broadcast, bulk days, invite link, plan selection, and zero-emoji UI', async () => {
  const ctx = makeTempDb();
  const nowDate = new Date('2026-12-09T12:00:00Z');
  const nowSec = Math.floor(nowDate.getTime() / 1000);

  const sentMessages = [];
  const inviteCalls = [];
  const mockBot = {
    sendMessage: async (chatId, text) => {
      sentMessages.push({ chatId: String(chatId), text });
      return { message_id: sentMessages.length };
    },
    unbanChatMember: async () => {},
    createChatInviteLink: async (chatId, opts) => {
      inviteCalls.push({ chatId, opts });
      return { invite_link: `https://t.me/+MockInvite${inviteCalls.length}` };
    }
  };

  ctx.db.saveUser({
    userId: '200002',
    name: 'Dara Active',
    username: 'dara_user',
    status: 'active',
    expiresAt: new Date(nowDate.getTime() + 10 * 86400000).toISOString(),
    planName: 'Dragon Town VIP — 1 ខែ'
  });

  ctx.db.savePendingPayment({
    id: 'pay_pending_1',
    userId: '600006',
    name: 'Sokha Buyer',
    username: 'sokha_buyer',
    planId: '3m',
    planTitle: 'Dragon Town VIP — 3 ខែ',
    planDays: 90,
    planPriceUsd: '2.50',
    transactionId: 'TRX998877',
    fileUniqueId: 'slip_unique_1'
  });

  ctx.db.savePendingPayment({
    id: 'pay_pending_2',
    userId: '700007',
    name: 'Nita Reject',
    username: 'nita_user',
    planId: '1m',
    planTitle: 'Dragon Town VIP — 1 ខែ',
    planDays: 30,
    planPriceUsd: '1.00',
    transactionId: 'TRX112233',
    fileUniqueId: 'slip_unique_2'
  });

  const srv = await startTestServer({ db: ctx.db, bot: mockBot, nowDate });
  const adminInitData = signTelegramInitData({ auth_date: nowSec - 10, user: ADMIN_USER }, TEST_BOT_TOKEN);
  const userInitData = signTelegramInitData({ auth_date: nowSec - 10, user: REGULAR_USER }, TEST_BOT_TOKEN);

  try {
    // 1. User selects a plan & fetches KHQR image
    const selRes = await fetch(`${srv.baseUrl}/api/webapp/me/select-plan`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': userInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ planId: '3m' })
    });
    assert.equal(selRes.status, 200);
    const selJson = await selRes.json();
    assert.equal(selJson.selectedPlanId, '3m');

    const khqrRes = await fetch(`${srv.baseUrl}/api/webapp/khqr/3m`, {
      headers: { 'X-Telegram-Init-Data': userInitData }
    });
    assert.equal(khqrRes.status, 200);
    assert.equal(khqrRes.headers.get('content-type'), 'image/png');

    // 2. Non-admin cannot access new admin endpoints
    const forbiddenPay = await fetch(`${srv.baseUrl}/api/webapp/admin/payments`, {
      headers: { 'X-Telegram-Init-Data': userInitData }
    });
    assert.equal(forbiddenPay.status, 403);

    // 3. Admin lists pending payments
    const listPayRes = await fetch(`${srv.baseUrl}/api/webapp/admin/payments?status=pending`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    assert.equal(listPayRes.status, 200);
    const listPayJson = await listPayRes.json();
    assert.equal(listPayJson.counts.pending, 2);
    assert.equal(listPayJson.payments.length, 2);

    // 4. Admin approves pay_pending_1 -> activates 90d VIP, creates 1-time invite link, updates revenue
    const approveRes = await fetch(`${srv.baseUrl}/api/webapp/admin/payments/approve`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentId: 'pay_pending_1' })
    });
    assert.equal(approveRes.status, 200);
    const approveJson = await approveRes.json();
    assert.equal(approveJson.ok, true);
    assert.equal(approveJson.member.isActive, true);
    assert.equal(approveJson.member.daysLeft, 90);
    assert.ok(approveJson.inviteLink.startsWith('https://t.me/+MockInvite'));

    // 5. Admin rejects pay_pending_2 -> releases slip lock and notifies user
    const rejectRes = await fetch(`${srv.baseUrl}/api/webapp/admin/payments/reject`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentId: 'pay_pending_2', reason: 'Amount mismatch', notifyUser: true })
    });
    assert.equal(rejectRes.status, 200);
    const rejectJson = await rejectRes.json();
    assert.equal(rejectJson.payment.status, 'rejected');
    assert.equal(ctx.db.isSlipUsed('slip_unique_2'), false);

    // 6. Revenue stats reflect approved $2.50 payment
    const statsRes = await fetch(`${srv.baseUrl}/api/webapp/admin/stats`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    const statsJson = await statsRes.json();
    assert.equal(statsJson.stats.revenueTotalUsd, 2.5);
    assert.equal(statsJson.stats.approvedPaymentsCount, 1);
    assert.equal(statsJson.stats.pendingPaymentsCount, 0);

    // 7. Update note, send reminder, generate invite link
    const noteRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/update-note`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '200002', note: 'VIP loyal' })
    });
    assert.equal((await noteRes.json()).member.note, 'VIP loyal');

    const remindRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/remind`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '200002' })
    });
    assert.equal(remindRes.status, 200);

    const inviteRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/invite-link`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '200002', notifyUser: true })
    });
    assert.equal((await inviteRes.json()).notified, true);

    // 8. Bulk add-days-all, add-days-batch & Broadcast
    const batchRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/add-days-batch`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets: '800001\n800002, @unknown_handle', days: 15, notifyUser: false })
    });
    const batchJson = await batchRes.json();
    assert.equal(batchRes.status, 200);
    assert.equal(batchJson.updatedCount, 2);
    assert.deepEqual(batchJson.failedTargets, ['@unknown_handle']);

    const bulkRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/add-days-all`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ days: 5, notifyUsers: false })
    });
    const bulkJson = await bulkRes.json();
    assert.equal(bulkJson.updatedCount, 4);

    const bcastRes = await fetch(`${srv.baseUrl}/api/webapp/admin/broadcast`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audience: 'active', message: 'New episode released!' })
    });
    const bcastJson = await bcastRes.json();
    assert.equal(bcastJson.sentCount, 4);

    // 9. Activity logs recorded actions
    const logsRes = await fetch(`${srv.baseUrl}/api/webapp/admin/logs?limit=10`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    const logsJson = await logsRes.json();
    assert.ok(logsJson.logs.length >= 5);

    // 10. In-app receipt submission, anti-duplicate, referral reward, catalog, settings, analytics, CSV export, backup
    const samplePngBytes = fs.readFileSync(path.join(__dirname, 'assets', '1$.png')).toString('base64');
    const submitRes = await fetch(`${srv.baseUrl}/api/webapp/me/submit-receipt`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': userInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        planId: '1m',
        imageBase64: `data:image/png;base64,${samplePngBytes}`,
        transactionId: 'INAPP999',
        referrerId: '500005'
      })
    });
    assert.equal(submitRes.status, 200);
    const submitJson = await submitRes.json();
    assert.equal(submitJson.payment.status, 'pending');

    // Duplicate receipt upload must return 409
    const dupRes = await fetch(`${srv.baseUrl}/api/webapp/me/submit-receipt`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': userInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        planId: '1m',
        imageBase64: `data:image/png;base64,${samplePngBytes}`
      })
    });
    assert.equal(dupRes.status, 409);

    // Admin fetches local receipt photo preview -> 200 image/png
    const photoRes = await fetch(`${srv.baseUrl}/api/webapp/admin/payment-photo/${submitJson.payment.id}`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    assert.equal(photoRes.status, 200);

    // Seed referrer 500005 & approve in-app receipt -> referrer receives +3 bonus days
    ctx.db.saveUser({
      userId: '500005',
      name: 'Referrer User',
      status: 'active',
      expiresAt: new Date(nowDate.getTime() + 10 * 86400000).toISOString()
    });
    const appInAppRes = await fetch(`${srv.baseUrl}/api/webapp/admin/payments/approve`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentId: submitJson.payment.id })
    });
    const appInAppJson = await appInAppRes.json();
    assert.equal(appInAppJson.referralReward.rewarded, true);
    assert.equal(appInAppJson.referralReward.bonusDays, 3);

    // Catalog CRUD + Settings update + Analytics + CSV Export + Backup DB
    const catRes = await fetch(`${srv.baseUrl}/api/webapp/admin/catalog`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test Anime EP 1', genre: 'Anime', episodesCount: 'EP 1-12' })
    });
    const catJson = await catRes.json();
    assert.equal(catJson.items.length, 1);

    const setRes = await fetch(`${srv.baseUrl}/api/webapp/admin/settings`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ price1m: '1.25', referralBonusDays: 5, announcementBanner: 'Promo!' })
    });
    const setJson = await setRes.json();
    assert.equal(setJson.settings.price1m, '1.25');
    assert.equal(setJson.settings.referralBonusDays, 5);

    const anRes = await fetch(`${srv.baseUrl}/api/webapp/admin/analytics?days=14`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    const anJson = await anRes.json();
    assert.equal(anJson.dailyRevenue.length, 14);

    const csvRes = await fetch(`${srv.baseUrl}/api/webapp/admin/export-csv`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    assert.equal(csvRes.status, 200);
    assert.ok((await csvRes.text()).includes('User ID,Name,Username'));

    const bakRes = await fetch(`${srv.baseUrl}/api/webapp/admin/backup-db`, {
      headers: { 'X-Telegram-Init-Data': adminInitData }
    });
    assert.equal(bakRes.status, 200);
    const bakJson = await bakRes.json();
    assert.ok(bakJson.users);

    // 11. React client source files contain zero emoji pictographs in UI icons
    const clientFiles = [
      path.join(__dirname, 'client', 'index.html'),
      path.join(__dirname, 'client', 'src', 'App.jsx'),
      path.join(__dirname, 'client', 'src', 'components', 'AddVipSheet.jsx'),
      path.join(__dirname, 'client', 'src', 'components', 'BottomSheet.jsx'),
      path.join(__dirname, 'client', 'src', 'components', 'AdminHomeTab.jsx'),
      path.join(__dirname, 'client', 'src', 'components', 'AdminMembersTab.jsx'),
      path.join(__dirname, 'client', 'src', 'components', 'AdminPaymentsTab.jsx'),
      path.join(__dirname, 'client', 'src', 'components', 'AdminRequestsTab.jsx'),
      path.join(__dirname, 'client', 'src', 'components', 'AdminManageTab.jsx'),
      path.join(__dirname, 'client', 'src', 'components', 'UserGuestView.jsx'),
      path.join(__dirname, 'client', 'src', 'components', 'UserRequestsTab.jsx')
    ];
    const emojiRe = /\p{Emoji_Presentation}/u;
    for (const filePath of clientFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(emojiRe.test(content), false, `Found emoji in ${filePath}`);
    }
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});

test('ui keyboards place web_app button only on inline keyboards (never Reply Keyboard) so Telegram sends signed initData', () => {
  assert.equal(resolveWebAppUrl({ webAppUrl: 'http://localhost:3050' }), null);
  assert.equal(resolveWebAppUrl({ webAppUrl: 'https://demo.trycloudflare.com' }), 'https://demo.trycloudflare.com');

  // Reply keyboards must NEVER contain web_app (Telegram omits initData for Reply Keyboard web_apps)
  const adminReplyKb = buildAdminReplyKeyboard({ webAppUrl: 'https://demo.trycloudflare.com' });
  assert.equal(adminReplyKb.keyboard.length, 3);
  assert.equal(adminReplyKb.keyboard.flat().some(b => Boolean(b.web_app)), false);

  const customerReplyKb = buildCustomerReplyKeyboard({ webAppUrl: 'https://demo.trycloudflare.com' });
  assert.equal(customerReplyKb.keyboard.length, 1);
  assert.equal(customerReplyKb.keyboard.flat().some(b => Boolean(b.web_app)), false);

  // Inline keyboards DO include web_app when HTTPS URL is configured
  assert.equal(buildMiniAppInlineKeyboard({}), undefined);
  const inlineKb = buildMiniAppInlineKeyboard({ webAppUrl: 'https://demo.trycloudflare.com' });
  assert.deepEqual(inlineKb.inline_keyboard[0][0], {
    text: WEBAPP_BUTTON_LABEL,
    web_app: { url: 'https://demo.trycloudflare.com' }
  });

  const welcomeWithUrl = buildWelcomeKeyboard({ webAppUrl: 'https://demo.trycloudflare.com' });
  const lastRow = welcomeWithUrl.inline_keyboard[welcomeWithUrl.inline_keyboard.length - 1];
  assert.deepEqual(lastRow[0], {
    text: WEBAPP_BUTTON_LABEL,
    web_app: { url: 'https://demo.trycloudflare.com' }
  });
});

test('Render readiness: /health & /healthz, PORT override, RENDER_EXTERNAL_URL fallback, and DATA_DIR persistence', async () => {
  // 1. PORT > WEBAPP_PORT > 3050 precedence
  assert.equal(resolveWebAppPort({ PORT: '10000', WEBAPP_PORT: '3050' }), 10000);
  assert.equal(resolveWebAppPort({ WEBAPP_PORT: '4040' }), 4040);
  assert.equal(resolveWebAppPort({}), 3050);
  assert.equal(resolveWebAppPort({ PORT: 'not-a-port' }), 3050);

  // 2. WEBAPP_URL explicit vs RENDER_EXTERNAL_URL fallback
  assert.equal(
    resolveWebAppUrlFromEnv({
      WEBAPP_URL: 'https://custom.example.com',
      RENDER_EXTERNAL_URL: 'https://bot.onrender.com'
    }),
    'https://custom.example.com'
  );
  assert.equal(
    resolveWebAppUrlFromEnv({ RENDER_EXTERNAL_URL: 'https://bot.onrender.com' }),
    'https://bot.onrender.com'
  );
  assert.equal(resolveWebAppUrlFromEnv({ RENDER_EXTERNAL_URL: 'http://insecure.local' }), null);

  // 3. DATA_DIR auto-creates nested folder and persists db.json
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-render-datadir-'));
  const nestedDataDir = path.join(baseTmp, 'mounted', 'data');
  const prevDbPath = process.env.DB_PATH;
  const prevDataDir = process.env.DATA_DIR;
  delete process.env.DB_PATH;
  process.env.DATA_DIR = nestedDataDir;

  try {
    const db = require('./db');
    db.initDB();
    const expectedPath = path.join(nestedDataDir, 'db.json');
    assert.equal(db.getDbPath(), expectedPath);
    assert.equal(fs.existsSync(expectedPath), true);

    db.saveUser({
      userId: '777001',
      name: 'Render Persist User',
      status: 'active',
      expiresAt: new Date(Date.now() + 10 * 86400000).toISOString()
    });
    const rawSaved = JSON.parse(fs.readFileSync(expectedPath, 'utf8'));
    assert.equal(rawSaved.users['777001'].name, 'Render Persist User');

    // validateAndRestoreDB rejects malformed payloads and restores valid backup JSON
    assert.equal(db.validateAndRestoreDB('not-json').ok, false);
    assert.equal(db.validateAndRestoreDB('{"payments":{}}').ok, false);
    const restoreRes = db.validateAndRestoreDB(JSON.stringify({
      users: {
        '888001': { userId: '888001', name: 'Restored VIP', status: 'active' }
      },
      payments: { p1: { id: 'p1', status: 'approved' } }
    }));
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.usersCount, 1);
    assert.equal(db.getUser('888001').name, 'Restored VIP');

    // 4. GET /health and GET /healthz return 200 { ok: true, service: 'telegram-vip-bot' }
    const srv = await startTestServer({ db });
    try {
      for (const endpoint of ['/health', '/healthz']) {
        const res = await fetch(`${srv.baseUrl}${endpoint}`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.deepEqual(body, { ok: true, service: 'telegram-vip-bot' });
      }
    } finally {
      await srv.close();
    }
  } finally {
    if (prevDbPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = prevDbPath;
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('Mini App approval for 3m ($2.50) and 6m ($4.50) posts VIP Group welcome and edits Admin DM receipt caption', async () => {
  const { db, cleanup } = makeTempDb();
  const sentMessages = [];
  const editedCaptions = [];
  const sentPhotos = [];

  const mockBot = {
    sendPhoto: async (chatId, buf, opts) => {
      sentPhotos.push({ chatId, opts });
      return { message_id: 5500 + sentPhotos.length, photo: [{ file_id: `file_${sentPhotos.length}` }] };
    },
    unbanChatMember: async () => true,
    createChatInviteLink: async () => ({ invite_link: 'https://t.me/+mockInviteLink90d' }),
    sendMessage: async (chatId, text, opts) => {
      sentMessages.push({ chatId: String(chatId), text, opts });
      return { message_id: 6600 + sentMessages.length };
    },
    editMessageCaption: async (caption, opts) => {
      editedCaptions.push({ caption, opts });
      return true;
    }
  };

  const nowDate = new Date('2026-12-13T03:29:00.000Z');
  const srv = await startTestServer({ db, bot: mockBot, nowDate });
  const buyerInit = signTelegramInitData({
    auth_date: Math.floor(nowDate.getTime() / 1000),
    user: { id: 8132802129, first_name: 'Hanxiang', username: 'lululu1234567890' }
  }, TEST_BOT_TOKEN);
  const adminInit = signTelegramInitData({
    auth_date: Math.floor(nowDate.getTime() / 1000),
    user: ADMIN_USER
  }, TEST_BOT_TOKEN);

  try {
    for (const { planId, expectedLabel, expectedDays } of [
      { planId: '3m', expectedLabel: '3 ខែ', expectedDays: 90 },
      { planId: '6m', expectedLabel: '6 ខែ', expectedDays: 180 }
    ]) {
      sentMessages.length = 0;
      editedCaptions.length = 0;
      const fakePng = Buffer.from(`fake-receipt-${planId}-${Date.now()}-${'X'.repeat(80)}`).toString('base64');

      const submitRes = await fetch(`${srv.baseUrl}/api/webapp/me/submit-receipt`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-telegram-init-data': buyerInit
        },
        body: JSON.stringify({
          planId,
          imageBase64: `data:image/png;base64,${fakePng}`
        })
      });
      assert.equal(submitRes.status, 200);
      const submitBody = await submitRes.json();
      assert.equal(submitBody.ok, true);
      const paymentId = submitBody.payment.id;

      // Receipt forwarded to Admin DM must include inline Approve/Reject keyboard
      const lastPhoto = sentPhotos[sentPhotos.length - 1];
      assert.ok(lastPhoto.opts.reply_markup?.inline_keyboard?.length > 0);

      const approveRes = await fetch(`${srv.baseUrl}/api/webapp/admin/payments/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-telegram-init-data': adminInit
        },
        body: JSON.stringify({ paymentId, planId })
      });
      assert.equal(approveRes.status, 200);
      const approveBody = await approveRes.json();
      assert.equal(approveBody.ok, true);
      assert.equal(approveBody.notified, true);
      assert.equal(approveBody.groupAnnounced, true);
      assert.equal(approveBody.adminReceiptUpdated, true);

      // 1. Buyer DM sent with invite link
      const buyerDm = sentMessages.find(m => m.chatId === '8132802129');
      assert.ok(buyerDm && buyerDm.text.includes('https://t.me/+mockInviteLink90d'));

      // 2. VIP Group welcome announcement posted to General Topic (message_thread_id: 1)
      const groupMsg = sentMessages.find(m => m.chatId === '-1001234567890');
      assert.ok(groupMsg, `Expected VIP group welcome announcement for ${planId}`);
      assert.equal(groupMsg.opts.message_thread_id, 1);
      assert.ok(groupMsg.text.includes(`Dragon Town VIP — ${expectedLabel}`));
      assert.ok(groupMsg.text.includes('Hanxiang'));
      assert.ok(groupMsg.text.includes(`${expectedDays} ថ្ងៃ`));

      // 3. Admin DM receipt caption edited to show APPROVED + Link + Expiry
      assert.equal(editedCaptions.length, 1);
      assert.equal(String(editedCaptions[0].opts.chat_id), String(ADMIN_USER.id));
      assert.ok(editedCaptions[0].caption.includes(`APPROVED (${expectedLabel} • ${expectedDays} ថ្ងៃ)`));
      assert.ok(editedCaptions[0].caption.includes('https://t.me/+mockInviteLink90d'));
    }
  } finally {
    await srv.close();
    cleanup();
  }
});

test('POST /api/webapp/admin/vip/remove with mode=purge deletes user, payments, revenue, slips/hashes, and kicks from group without touching other members', async () => {
  const { db, cleanup } = makeTempDb();
  const banned = [];
  const unbanned = [];
  const mockBot = {
    banChatMember: async (chatId, userId) => {
      banned.push({ chatId: String(chatId), userId: String(userId) });
      return true;
    },
    unbanChatMember: async (chatId, userId, opts) => {
      unbanned.push({ chatId: String(chatId), userId: String(userId), opts });
      return true;
    }
  };

  const nowDate = new Date('2026-12-14T08:00:00.000Z');
  db.saveUser({
    userId: '8293490463',
    name: 'Test Account',
    status: 'active',
    planId: '3m',
    expiresAt: '2027-05-06T23:33:02.348Z'
  });
  db.saveUser({
    userId: '381535371',
    name: 'Real Buyer',
    status: 'active',
    planId: '1m',
    expiresAt: '2027-01-08T12:21:46.862Z'
  });
  db.setSelectedPlan('8293490463', '3m');
  db.setSelectedPlan('381535371', '1m');

  const testHash1 = 'a'.repeat(64);
  const testHash2 = 'b'.repeat(64);
  const realHash = 'c'.repeat(64);
  db.savePendingPayment({
    id: 'pay_test_1',
    userId: 8293490463,
    name: 'Test Account',
    planId: '1m',
    planPriceUsd: '1.00',
    imageHash: testHash1,
    fileUniqueId: 'SLIP_TEST_1'
  });
  db.updatePayment('pay_test_1', { status: 'approved', approvedPlanId: '1m', approvedDays: 30 });
  db.savePendingPayment({
    id: 'pay_test_2',
    userId: '8293490463',
    name: 'Test Account',
    planId: '3m',
    planPriceUsd: '2.50',
    imageHash: testHash2,
    fileUniqueId: 'SLIP_TEST_2'
  });
  db.updatePayment('pay_test_2', { status: 'approved', approvedPlanId: '3m', approvedDays: 90 });

  db.savePendingPayment({
    id: 'pay_real_1',
    userId: 381535371,
    name: 'Real Buyer',
    planId: '1m',
    planPriceUsd: '1.00',
    imageHash: realHash,
    fileUniqueId: 'SLIP_REAL_1'
  });
  db.updatePayment('pay_real_1', { status: 'approved', approvedPlanId: '1m', approvedDays: 30 });

  const srv = await startTestServer({ db, bot: mockBot, nowDate });
  const adminInit = signTelegramInitData({
    auth_date: Math.floor(nowDate.getTime() / 1000),
    user: ADMIN_USER
  }, TEST_BOT_TOKEN);

  try {
    const purgeRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/remove`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-telegram-init-data': adminInit
      },
      body: JSON.stringify({
        userId: '8293490463',
        mode: 'purge',
        removePayments: true,
        kickFromGroup: true
      })
    });
    assert.equal(purgeRes.status, 200);
    const purgeBody = await purgeRes.json();
    assert.equal(purgeBody.ok, true);
    assert.equal(purgeBody.mode, 'purge');
    assert.equal(purgeBody.deletedUser, true);
    assert.equal(purgeBody.removedPaymentsCount, 2);
    assert.equal(purgeBody.removedApprovedPaymentsCount, 2);
    assert.equal(purgeBody.removedApprovedUsd, 3.5);
    assert.equal(purgeBody.kicked, true);

    assert.equal(banned.length, 1);
    assert.equal(banned[0].userId, '8293490463');
    assert.equal(unbanned.length, 1);
    assert.equal(unbanned[0].userId, '8293490463');

    // Verify DB state: test user & payments/slips/hashes gone, real buyer intact
    const snap = db.readDB();
    assert.equal(snap.users['8293490463'], undefined);
    assert.equal(snap.selectedPlans['8293490463'], undefined);
    assert.equal(snap.payments['pay_test_1'], undefined);
    assert.equal(snap.payments['pay_test_2'], undefined);
    assert.equal(snap.usedSlips['SLIP_TEST_1'], undefined);
    assert.equal(snap.usedSlips['SLIP_TEST_2'], undefined);
    assert.equal(snap.usedTransactions.byImageHash[testHash1], undefined);
    assert.equal(snap.usedTransactions.byImageHash[testHash2], undefined);

    assert.ok(snap.users['381535371']);
    assert.ok(snap.payments['pay_real_1']);
    assert.ok(snap.usedSlips['SLIP_REAL_1']);
    assert.ok(snap.usedTransactions.byImageHash[realHash]);

    // Verify stats revenue dropped from $4.50 to $1.00
    const statsRes = await fetch(`${srv.baseUrl}/api/webapp/admin/stats?range=all`, {
      headers: { 'x-telegram-init-data': adminInit }
    });
    assert.equal(statsRes.status, 200);
    const statsBody = await statsRes.json();
    assert.equal(statsBody.stats.activeCount, 1);
    assert.equal(statsBody.stats.revenueTotalUsd, 1);
    assert.equal(statsBody.revenueFilter.filteredRevenue, 1);
    assert.equal(statsBody.revenueFilter.filteredPaymentsCount, 1);
  } finally {
    await srv.close();
    cleanup();
  }
});

test('User /api/webapp/me exposes myDayHistory for admin add-days, bulk add, reduce-days, and referral bonuses with timestamps and reasons', async () => {
  const ctx = makeTempDb();
  let tick = 0;
  const baseMs = new Date('2026-12-16T04:00:00Z').getTime();
  const nowProvider = () => new Date(baseMs + (tick++) * 60000);
  const nowSec = Math.floor(baseMs / 1000);

  const sentDms = [];
  const mockBot = {
    sendMessage: async (chatId, text) => {
      sentDms.push({ chatId: String(chatId), text });
      return { message_id: sentDms.length };
    },
    unbanChatMember: async () => {},
    createChatInviteLink: async () => ({ invite_link: 'https://t.me/+MockRefInvite' })
  };

  ctx.db.saveUser({
    userId: String(REGULAR_USER.id),
    name: 'Regular Viewer',
    username: REGULAR_USER.username,
    status: 'active',
    expiresAt: new Date(baseMs + 5 * 86400000).toISOString()
  });

  // Referrer link recorded before friend pays
  ctx.db.recordReferral({ referrerId: String(REGULAR_USER.id), referredUserId: '777001' });
  ctx.db.savePendingPayment({
    id: 'pay_ref_friend_1',
    userId: '777001',
    name: 'Invited Friend',
    planId: '1m',
    planTitle: 'Dragon Town VIP — 1 ខែ',
    planDays: 30,
    planPriceUsd: '1.00'
  });

  const srv = await startTestServer({ db: ctx.db, bot: mockBot, nowProvider });
  const adminInitData = signTelegramInitData({ auth_date: nowSec - 5, user: ADMIN_USER }, TEST_BOT_TOKEN);
  const userInitData = signTelegramInitData({ auth_date: nowSec - 5, user: REGULAR_USER }, TEST_BOT_TOKEN);

  try {
    // 1. Admin adds +7 days with explicit reason while preserving separate member note
    const addRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/add-days`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: String(REGULAR_USER.id),
        days: 7,
        reason: 'កាដូពិសេស',
        note: 'VIP note stays clean',
        notifyUser: true
      })
    });
    assert.equal(addRes.status, 200);
    assert.match(sentDms[0].text, /កាដូពិសេស/);

    // 2. Admin bulk adds +2 days to all active VIPs with reason
    const allRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/add-days-all`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        days: 2,
        reason: 'សំណងថ្ងៃប្រព័ន្ធ',
        notifyUsers: false
      })
    });
    assert.equal(allRes.status, 200);

    // 3. Admin approves invited friend's payment -> REGULAR_USER receives +3 referral bonus days
    const appRes = await fetch(`${srv.baseUrl}/api/webapp/admin/payments/approve`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentId: 'pay_ref_friend_1' })
    });
    assert.equal(appRes.status, 200);

    // 4. Admin reduces 1 day with reason
    const redRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/remove`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: String(REGULAR_USER.id),
        mode: 'reduce',
        days: 1,
        reason: 'កែតម្រូវថ្ងៃខុស'
      })
    });
    assert.equal(redRes.status, 200);

    // 5. User fetches /api/webapp/me and sees all 4 day-history records newest-first with days, timestamp, and reason
    const meRes = await fetch(`${srv.baseUrl}/api/webapp/me`, {
      headers: { 'X-Telegram-Init-Data': userInitData }
    });
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json();
    assert.equal(meJson.myDayHistory.length, 4);

    assert.equal(meJson.myDayHistory[0].days, -1);
    assert.equal(meJson.myDayHistory[0].action, 'reduce');
    assert.equal(meJson.myDayHistory[0].reason, 'កែតម្រូវថ្ងៃខុស');
    assert.ok(meJson.myDayHistory[0].createdAt);

    assert.equal(meJson.myDayHistory[1].days, 3);
    assert.equal(meJson.myDayHistory[1].source, 'referral');
    assert.match(meJson.myDayHistory[1].reason, /រង្វាន់ណែនាំមិត្ត/);

    assert.equal(meJson.myDayHistory[2].days, 2);
    assert.equal(meJson.myDayHistory[2].source, 'admin_all');
    assert.equal(meJson.myDayHistory[2].reason, 'សំណងថ្ងៃប្រព័ន្ធ');

    assert.equal(meJson.myDayHistory[3].days, 7);
    assert.equal(meJson.myDayHistory[3].source, 'admin_webapp');
    assert.equal(meJson.myDayHistory[3].reason, 'កាដូពិសេស');
    assert.equal(meJson.myDayHistory[3].actorName, 'Nha');

    // 6. Purging user cleans dayHistory too
    const purgeRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/remove`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: String(REGULAR_USER.id),
        mode: 'purge',
        removePayments: true,
        kickFromGroup: false
      })
    });
    assert.equal(purgeRes.status, 200);
    assert.equal(ctx.db.getDayHistoryByUser(REGULAR_USER.id).length, 0);
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});

test('Concurrent payment approval grants VIP only once and update-note logs admin activity', async () => {
  const ctx = makeTempDb();
  const nowDate = new Date('2026-12-10T10:00:00Z');
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  let createLinkCount = 0;

  const mockBot = {
    unbanChatMember: async () => {},
    createChatInviteLink: async () => {
      createLinkCount++;
      await new Promise(r => setTimeout(r, 40));
      return { invite_link: `https://t.me/+Concurrent_${createLinkCount}` };
    },
    sendMessage: async () => ({}),
    editMessageCaption: async () => ({})
  };

  ctx.db.savePendingPayment({
    id: 'pay_race_1',
    userId: String(REGULAR_USER.id),
    name: 'Race Tester',
    username: 'racetester',
    planId: '1m',
    planTitle: '1 Month',
    planDays: 30,
    planPriceUsd: '1.00',
    transactionId: 'TRXRACE1',
    fileUniqueId: 'uniq_race_1'
  });

  const srv = await startTestServer({ db: ctx.db, bot: mockBot, nowDate });
  const adminInitData = signTelegramInitData({ auth_date: nowSec - 10, user: ADMIN_USER }, TEST_BOT_TOKEN);

  try {
    // Fire two simultaneous approve calls for the same paymentId
    const [r1, r2] = await Promise.all([
      fetch(`${srv.baseUrl}/api/webapp/admin/payments/approve`, {
        method: 'POST',
        headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentId: 'pay_race_1' })
      }),
      fetch(`${srv.baseUrl}/api/webapp/admin/payments/approve`, {
        method: 'POST',
        headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentId: 'pay_race_1' })
      })
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(createLinkCount, 1, 'Second concurrent approve must be rejected before creating invite link');

    const user = ctx.db.getUser(REGULAR_USER.id);
    const grantedDays = Math.round((new Date(user.expiresAt).getTime() - nowDate.getTime()) / 86400000);
    assert.equal(grantedDays, 30, 'Must grant exactly 30 days, never 60 days from double approve');

    // Update note records admin activity
    const noteRes = await fetch(`${srv.baseUrl}/api/webapp/admin/vip/update-note`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': adminInitData, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: String(REGULAR_USER.id), note: 'Verified note' })
    });
    assert.equal(noteRes.status, 200);
    const logs = ctx.db.getActivityLogs(10);
    assert.ok(logs.some(l => l.type === 'update_member' && l.targetUserId === String(REGULAR_USER.id)));
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});

test('Drama Request API: submit ok, validation, HTML escaping, rate limits, duplicate pending, user isolation, non-admin 403, and admin status notify + delete', async () => {
  const ctx = makeTempDb();
  let currentMs = new Date('2026-12-18T10:00:00Z').getTime();
  const sentMessages = [];
  const mockBot = {
    sendMessage: async (chatId, text, opts) => {
      sentMessages.push({ chatId: String(chatId), text, opts });
      return { message_id: sentMessages.length };
    }
  };

  const srv = await startTestServer({
    db: ctx.db,
    bot: mockBot,
    nowProvider: () => new Date(currentMs)
  });

  const SECOND_USER = { id: 300003, first_name: 'Sophy', username: 'sophy_kh' };
  const makeInit = (user) => signTelegramInitData({
    auth_date: Math.floor(currentMs / 1000) - 5,
    user
  }, TEST_BOT_TOKEN);

  try {
    // 1. Empty title rejected
    const emptyRes = await fetch(`${srv.baseUrl}/api/webapp/requests`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '   ', link: '', note: '' })
    });
    assert.equal(emptyRes.status, 400);
    const emptyJson = await emptyRes.json();
    assert.equal(emptyJson.error, 'empty_title');

    // 1b. Invalid link rejected & >500 note rejected
    const badLinkRes = await fetch(`${srv.baseUrl}/api/webapp/requests`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Valid Title', link: 'javascript:alert(1)' })
    });
    assert.equal(badLinkRes.status, 400);
    assert.equal((await badLinkRes.json()).error, 'invalid_link');

    const longNoteRes = await fetch(`${srv.baseUrl}/api/webapp/requests`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Valid Title', note: 'a'.repeat(501) })
    });
    assert.equal(longNoteRes.status, 400);
    assert.equal((await longNoteRes.json()).error, 'note_too_long');

    // 2. Submit OK + admin notified with inline buttons & HTML escaped
    const submit1 = await fetch(`${srv.baseUrl}/api/webapp/requests`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Love <script>alert(1)</script> Drama',
        link: 'https://www.tiktok.com/@demo/video/12345',
        note: 'សុំភាគពេញ <b>VIP</b>'
      })
    });
    assert.equal(submit1.status, 201);
    const submit1Json = await submit1.json();
    assert.equal(submit1Json.ok, true);
    assert.equal(submit1Json.request.status, 'pending');
    assert.equal(submit1Json.request.userId, String(REGULAR_USER.id));
    assert.equal(submit1Json.adminNotifiedCount, 1);

    const adminMsg = sentMessages.find(m => m.chatId === String(ADMIN_USER.id));
    assert.ok(adminMsg, 'Admin must receive notification for new drama request');
    assert.equal(adminMsg.text.includes('<script>'), false, 'HTML tags in title must be escaped');
    assert.ok(adminMsg.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(adminMsg.text.includes('&lt;b&gt;VIP&lt;/b&gt;'));
    const inlineRow = adminMsg.opts?.reply_markup?.inline_keyboard?.[0] || [];
    assert.deepEqual(
      inlineRow.map(b => b.callback_data),
      [
        `dr_status:${submit1Json.request.id}:approved`,
        `dr_status:${submit1Json.request.id}:done`,
        `dr_status:${submit1Json.request.id}:rejected`
      ]
    );
    for (const btn of inlineRow) {
      assert.ok(Buffer.byteLength(btn.callback_data, 'utf8') <= 64);
    }

    // 3. Duplicate pending rejected (same title + user while pending)
    const dupRes = await fetch(`${srv.baseUrl}/api/webapp/requests`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '  love <script>alert(1)</script> drama  ' })
    });
    assert.equal(dupRes.status, 409);
    assert.equal((await dupRes.json()).error, 'duplicate_pending_request');

    // 4. Rate limit: 1 submit/minute cooldown
    currentMs += 10 * 1000; // +10s (< 60s)
    const cooldownRes = await fetch(`${srv.baseUrl}/api/webapp/requests`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Drama Two' })
    });
    assert.equal(cooldownRes.status, 429);
    assert.equal((await cooldownRes.json()).error, 'rate_limit_cooldown');

    // Advance > 60s -> submit #2 and #3 succeed; #4 hits max 3 pending limit
    currentMs += 65 * 1000;
    const submit2 = await fetch(`${srv.baseUrl}/api/webapp/requests`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Drama Two', link: 'https://youtu.be/abc123' })
    });
    assert.equal(submit2.status, 201);

    currentMs += 65 * 1000;
    const submit3 = await fetch(`${srv.baseUrl}/api/webapp/requests`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Drama Three', link: 'https://fb.watch/xyz999/' })
    });
    assert.equal(submit3.status, 201);

    currentMs += 65 * 1000;
    const maxPendingRes = await fetch(`${srv.baseUrl}/api/webapp/requests`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Drama Four' })
    });
    assert.equal(maxPendingRes.status, 429);
    assert.equal((await maxPendingRes.json()).error, 'max_pending_requests');

    // 5. User sees only own requests
    const otherSubmit = await fetch(`${srv.baseUrl}/api/webapp/requests`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(SECOND_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Other User Drama' })
    });
    assert.equal(otherSubmit.status, 201);

    const user1Me = await fetch(`${srv.baseUrl}/api/webapp/requests/me`, {
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER) }
    });
    assert.equal(user1Me.status, 200);
    const user1MeJson = await user1Me.json();
    assert.equal(user1MeJson.requests.length, 3);
    assert.ok(user1MeJson.requests.every(r => r.userId === String(REGULAR_USER.id)));

    const user2Me = await fetch(`${srv.baseUrl}/api/webapp/requests/me`, {
      headers: { 'X-Telegram-Init-Data': makeInit(SECOND_USER) }
    });
    const user2MeJson = await user2Me.json();
    assert.equal(user2MeJson.requests.length, 1);
    assert.equal(user2MeJson.requests[0].title, 'Other User Drama');

    // 6. Non-admin gets 403 on all admin request endpoints
    const nonAdminList = await fetch(`${srv.baseUrl}/api/webapp/admin/requests`, {
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER) }
    });
    assert.equal(nonAdminList.status, 403);

    const nonAdminStatus = await fetch(`${srv.baseUrl}/api/webapp/admin/requests/${submit1Json.request.id}/status`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' })
    });
    assert.equal(nonAdminStatus.status, 403);

    const nonAdminDelete = await fetch(`${srv.baseUrl}/api/webapp/admin/requests/${submit1Json.request.id}`, {
      method: 'DELETE',
      headers: { 'X-Telegram-Init-Data': makeInit(REGULAR_USER) }
    });
    assert.equal(nonAdminDelete.status, 403);

    // 7. Admin lists all, updates status -> notifies user (mock bot), filters by status, and deletes
    const adminListRes = await fetch(`${srv.baseUrl}/api/webapp/admin/requests?status=all`, {
      headers: { 'X-Telegram-Init-Data': makeInit(ADMIN_USER) }
    });
    assert.equal(adminListRes.status, 200);
    const adminListJson = await adminListRes.json();
    assert.equal(adminListJson.counts.all, 4);
    assert.equal(adminListJson.counts.pending, 4);

    const beforeMsgCount = sentMessages.length;
    const statusUpdateRes = await fetch(`${srv.baseUrl}/api/webapp/admin/requests/${submit1Json.request.id}/status`, {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': makeInit(ADMIN_USER), 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'done' })
    });
    assert.equal(statusUpdateRes.status, 200);
    const statusUpdateJson = await statusUpdateRes.json();
    assert.equal(statusUpdateJson.request.status, 'done');
    assert.equal(statusUpdateJson.notified, true);

    const userNotice = sentMessages.slice(beforeMsgCount).find(m => m.chatId === String(REGULAR_USER.id));
    assert.ok(userNotice, 'Requesting user must be notified on admin status change');
    assert.ok(userNotice.text.includes('រួចរាល់'));
    assert.equal(userNotice.text.includes('<script>'), false);

    const doneFilterRes = await fetch(`${srv.baseUrl}/api/webapp/admin/requests?status=done`, {
      headers: { 'X-Telegram-Init-Data': makeInit(ADMIN_USER) }
    });
    const doneFilterJson = await doneFilterRes.json();
    assert.equal(doneFilterJson.requests.length, 1);
    assert.equal(doneFilterJson.requests[0].id, submit1Json.request.id);

    const delRes = await fetch(`${srv.baseUrl}/api/webapp/admin/requests/${submit1Json.request.id}`, {
      method: 'DELETE',
      headers: { 'X-Telegram-Init-Data': makeInit(ADMIN_USER) }
    });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).deletedId, submit1Json.request.id);

    const afterDelList = await fetch(`${srv.baseUrl}/api/webapp/admin/requests?status=all`, {
      headers: { 'X-Telegram-Init-Data': makeInit(ADMIN_USER) }
    });
    assert.equal((await afterDelList.json()).counts.all, 3);
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});

test('Payment submit + approve sends Telegram admin chat message with retry, photo-to-text fallback, and all required fields', async () => {
  const ctx = makeTempDb();
  const nowDate = new Date('2026-12-25T01:45:00.000Z');
  const nowSec = Math.floor(nowDate.getTime() / 1000);

  let sendPhotoAttempts = 0;
  let forcePhotoFailAlways = false;
  const sentPhotos = [];
  const sentMessages = [];
  const editedTexts = [];
  const editedCaptions = [];

  const mockBot = {
    sendPhoto: async (chatId, media, opts) => {
      sendPhotoAttempts += 1;
      if (forcePhotoFailAlways || sendPhotoAttempts === 1) {
        throw new Error('EFATAL: AggregateError');
      }
      sentPhotos.push({ chatId: String(chatId), media, opts });
      return { message_id: 7000 + sentPhotos.length, photo: [{ file_id: `fid_${sentPhotos.length}` }] };
    },
    sendMessage: async (chatId, text, opts) => {
      sentMessages.push({ chatId: String(chatId), text, opts });
      return { message_id: 8000 + sentMessages.length };
    },
    editMessageCaption: async (caption, opts) => {
      editedCaptions.push({ caption, opts });
      return true;
    },
    editMessageText: async (text, opts) => {
      editedTexts.push({ text, opts });
      return true;
    },
    unbanChatMember: async () => true,
    createChatInviteLink: async () => ({ invite_link: 'https://t.me/+AdminNotifyInvite' })
  };

  // Use adminIds with empty adminChatId to prove ADMIN_IDS-only deployments still notify all admins
  const srv = await startTestServer({
    db: ctx.db,
    bot: mockBot,
    nowDate,
    adminChatId: '',
    adminIds: `${ADMIN_USER.id},900009`,
    retryOptions: { attempts: 3, baseDelayMs: 0 }
  });

  const buyerInit = signTelegramInitData({
    auth_date: nowSec - 5,
    user: { id: 555001, first_name: 'Rithy', last_name: 'Test', username: 'rithy_vip' }
  }, TEST_BOT_TOKEN);
  const adminInit = signTelegramInitData({
    auth_date: nowSec - 5,
    user: ADMIN_USER
  }, TEST_BOT_TOKEN);

  try {
    // Case 1: First sendPhoto hits transient EFATAL: AggregateError -> retries & delivers to BOTH admins
    const slip1 = Buffer.from(`receipt-case-1-${'A'.repeat(100)}`).toString('base64');
    const sub1 = await fetch(`${srv.baseUrl}/api/webapp/me/submit-receipt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': buyerInit },
      body: JSON.stringify({
        planId: '3m',
        imageBase64: `data:image/png;base64,${slip1}`,
        transactionId: 'ABA2026001'
      })
    });
    assert.equal(sub1.status, 200);
    const sub1Json = await sub1.json();
    assert.equal(sub1Json.ok, true);
    assert.equal(sub1Json.adminNotifiedCount, 2);
    assert.equal(sendPhotoAttempts, 3, '1 failed attempt + 1 retry for admin 1 + 1 send for admin 2');
    assert.equal(sentPhotos.length, 2);
    assert.deepEqual(sentPhotos.map(p => p.chatId).sort(), ['900001', '900009']);

    // Verify ALL 6 required fields on payment submit notification
    const submitCaption = sentPhotos[0].opts.caption;
    assert.ok(submitCaption.includes('Rithy Test'), 'submit must include name');
    assert.ok(submitCaption.includes('@rithy_vip'), 'submit must include username');
    assert.ok(submitCaption.includes('Dragon Town VIP — 3 ខែ'), 'submit must include plan');
    assert.ok(submitCaption.includes('$2.50'), 'submit must include amount');
    assert.ok(submitCaption.includes('25/12/2026'), 'submit must include time');
    assert.ok(submitCaption.includes('កំពុងរង់ចាំ (Pending)'), 'submit must include pending status');

    // Approve payment #1 -> BOTH admins receive a Telegram sendMessage with all 6 required fields + old captions edited
    const app1 = await fetch(`${srv.baseUrl}/api/webapp/admin/payments/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': adminInit },
      body: JSON.stringify({ paymentId: sub1Json.payment.id, planId: '3m' })
    });
    assert.equal(app1.status, 200);
    const app1Json = await app1.json();
    assert.equal(app1Json.ok, true);
    assert.equal(app1Json.adminNotifiedCount, 2);
    assert.equal(editedCaptions.length, 2);

    const adminApproveMsgs = sentMessages.filter(m => m.chatId === '900001' || m.chatId === '900009');
    assert.equal(adminApproveMsgs.length, 2);
    for (const msg of adminApproveMsgs) {
      assert.ok(msg.text.includes('Rithy Test'), 'approve must include name');
      assert.ok(msg.text.includes('@rithy_vip'), 'approve must include username');
      assert.ok(msg.text.includes('Dragon Town VIP — 3 ខែ'), 'approve must include plan');
      assert.ok(msg.text.includes('$2.50'), 'approve must include amount');
      assert.ok(msg.text.includes('25/12/2026'), 'approve must include time');
      assert.ok(msg.text.includes('អនុម័តរួចរាល់ (Approved)'), 'approve must include approved status');
    }

    // Case 2: Persistent sendPhoto failure -> falls back to sendMessage so admin STILL gets notified + local photo preserved
    forcePhotoFailAlways = true;
    sentMessages.length = 0;
    editedTexts.length = 0;

    const slip2 = Buffer.from(`receipt-case-2-${'B'.repeat(100)}`).toString('base64');
    const sub2 = await fetch(`${srv.baseUrl}/api/webapp/me/submit-receipt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': buyerInit },
      body: JSON.stringify({
        planId: '6m',
        imageBase64: `data:image/png;base64,${slip2}`
      })
    });
    assert.equal(sub2.status, 200);
    const sub2Json = await sub2.json();
    assert.equal(sub2Json.adminNotifiedCount, 2);

    const fallbackMsgs = sentMessages.filter(m => m.chatId === '900001' || m.chatId === '900009');
    assert.equal(fallbackMsgs.length, 2, 'Fallback text message must arrive in every admin chat');
    assert.ok(fallbackMsgs[0].text.includes('Rithy Test'));
    assert.ok(fallbackMsgs[0].text.includes('@rithy_vip'));
    assert.ok(fallbackMsgs[0].text.includes('Dragon Town VIP — 6 ខែ'));
    assert.ok(fallbackMsgs[0].text.includes('$4.50'));
    assert.ok(fallbackMsgs[0].text.includes('កំពុងរង់ចាំ (Pending)'));
    assert.ok(fallbackMsgs[0].opts?.reply_markup?.inline_keyboard?.length > 0);

    // Local receipt photo must still be available in Mini App when sendPhoto fell back to text
    const photoPreviewRes = await fetch(`${srv.baseUrl}/api/webapp/admin/payment-photo/${sub2Json.payment.id}`, {
      headers: { 'X-Telegram-Init-Data': adminInit }
    });
    assert.equal(photoPreviewRes.status, 200);

    // Approve payment #2 -> edits fallback text messages via editMessageText AND sends fresh approval notification
    sentMessages.length = 0;
    const app2 = await fetch(`${srv.baseUrl}/api/webapp/admin/payments/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': adminInit },
      body: JSON.stringify({ paymentId: sub2Json.payment.id, planId: '6m' })
    });
    assert.equal(app2.status, 200);
    const app2Json = await app2.json();
    assert.equal(app2Json.adminReceiptUpdated, true);
    assert.equal(app2Json.adminNotifiedCount, 2);
    assert.equal(editedTexts.length, 2);

    const approve2Msgs = sentMessages.filter(m => m.chatId === '900001' || m.chatId === '900009');
    assert.equal(approve2Msgs.length, 2);
    assert.ok(approve2Msgs[0].text.includes('$4.50'));
    assert.ok(approve2Msgs[0].text.includes('អនុម័តរួចរាល់ (Approved)'));
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});

test('callTelegramWithRetry fails fast on 403 and notifyAdminsPaymentSubmitted/Approved deduplicate admin recipients', async () => {
  let forbiddenCalls = 0;
  await assert.rejects(
    () => callTelegramWithRetry(
      async () => {
        forbiddenCalls += 1;
        const err = new Error('ETELEGRAM: 403 Forbidden: bot was blocked by the user');
        err.response = { statusCode: 403 };
        throw err;
      },
      { attempts: 3, baseDelayMs: 0 }
    ),
    /403 Forbidden/
  );
  assert.equal(forbiddenCalls, 1, '403 Forbidden must not be retried');

  const recipients = resolveAdminNotifyChatIds({
    adminChatId: '1625903743',
    adminIdSet: new Set(['1625903743', '900009'])
  });
  assert.deepEqual(recipients, ['1625903743', '900009']);

  const delivered = [];
  const botStub = {
    sendPhoto: async (chatId, fileId, opts) => {
      delivered.push({ type: 'photo', chatId, fileId, caption: opts.caption });
      return { message_id: 101 };
    },
    sendMessage: async (chatId, text) => {
      delivered.push({ type: 'message', chatId, text });
      return { message_id: 102 };
    }
  };

  const subRes = await notifyAdminsPaymentSubmitted({
    bot: botStub,
    adminChatId: '1625903743',
    adminIdSet: new Set(['1625903743']),
    payment: { id: 'pay_bot_1', userId: '333', name: 'Vicheka', username: 'vicheka' },
    plan: { id: '1m', title: 'Dragon Town VIP — 1 ខែ', days: 30, priceUsd: '1.00' },
    photoSource: 'tg_file_id_1',
    source: 'bot',
    now: new Date('2026-12-25T02:00:00Z'),
    retryOptions: { attempts: 2, baseDelayMs: 0 }
  });
  assert.equal(subRes.notifiedCount, 1);
  assert.equal(delivered.filter(d => d.type === 'photo').length, 1);
  assert.ok(delivered[0].caption.includes('Vicheka'));
  assert.ok(delivered[0].caption.includes('@vicheka'));
  assert.ok(delivered[0].caption.includes('$1.00'));
  assert.ok(delivered[0].caption.includes('Pending'));

  const appRes = await notifyAdminsPaymentApproved({
    bot: botStub,
    adminChatId: '1625903743',
    adminIdSet: new Set(['1625903743']),
    payment: { id: 'pay_bot_1', userId: '333', name: 'Vicheka', username: 'vicheka' },
    plan: { id: '1m', title: 'Dragon Town VIP — 1 ខែ', days: 30, priceUsd: '1.00' },
    source: 'bakong_md5',
    now: new Date('2026-12-25T02:01:00Z'),
    retryOptions: { attempts: 2, baseDelayMs: 0 }
  });
  assert.equal(appRes.notifiedCount, 1);
  const appMsg = delivered.find(d => d.type === 'message');
  assert.ok(appMsg.text.includes('Vicheka'));
  assert.ok(appMsg.text.includes('Bakong (Approved)'));
});
