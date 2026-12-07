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
  createWebAppServer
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

async function startTestServer({ db, bot = null, nowDate = new Date('2026-12-08T00:00:00Z') }) {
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
    adminChatId: String(ADMIN_USER.id),
    nowProvider: () => nowDate,
    logger: { log: () => {}, warn: () => {}, error: () => {} }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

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
