const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWebAppServer, signTelegramInitData } = require('./webappServer');

const PREVIEW_PORT = Number(process.env.PREVIEW_PORT || 3055);
const PREVIEW_BOT_TOKEN = '999000:LOCAL-PREVIEW-ONLY-TOKEN';
const ADMIN_USER = { id: 900001, first_name: 'Nha', last_name: 'Panha', username: 'ny_panha' };
const GUEST_USER = { id: 200002, first_name: 'Dara', last_name: 'VIP', username: 'dara_user' };

function createTempPreviewDb() {
  const sourceDbPath = path.resolve(
    process.env.PREVIEW_DB_PATH || path.join(__dirname, 'data', 'db.json')
  );
  if (!fs.existsSync(sourceDbPath)) {
    throw new Error(`Local database not found: ${sourceDbPath}`);
  }

  const sourceData = fs.readFileSync(sourceDbPath, 'utf8');
  let snapshot;
  try {
    snapshot = JSON.parse(sourceData);
  } catch (err) {
    throw new Error(`Local database is not valid JSON: ${err.message}`);
  }
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    Array.isArray(snapshot) ||
    !snapshot.users ||
    typeof snapshot.users !== 'object' ||
    Array.isArray(snapshot.users) ||
    !snapshot.payments ||
    typeof snapshot.payments !== 'object' ||
    Array.isArray(snapshot.payments)
  ) {
    throw new Error('Local database must contain users and payments objects.');
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-webapp-preview-'));
  const previewDbPath = path.join(dir, 'preview-db.json');
  try {
    fs.writeFileSync(previewDbPath, sourceData, 'utf8');
    process.env.DB_PATH = previewDbPath;
    const db = require('./db');
    db.initDB();

    return {
      db,
      cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
    };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

async function start() {
  const ctx = createTempPreviewDb();
  let inviteSeq = 1;

  const mockBot = {
    sendMessage: async (chatId, text) => {
      console.log(`[MockBot DM -> ${chatId}] ${String(text).replace(/<[^>]+>/g, '').slice(0, 90)}...`);
      return { message_id: Date.now() };
    },
    banChatMember: async () => {},
    unbanChatMember: async () => {},
    createChatInviteLink: async () => ({
      invite_link: `https://t.me/+PreviewInvite${inviteSeq++}`
    }),
    getFileLink: async () => `http://127.0.0.1:${PREVIEW_PORT}/api/webapp/khqr/1m`
  };

  // Note: mock receipt photo points to local static asset via /preview-receipt.png handled below or khqr
  const sampleReceiptPath = path.join(__dirname, 'assets', '1$.png');
  mockBot.getFileLink = async () => `data:image/png;base64,${fs.readFileSync(sampleReceiptPath).toString('base64')}`;

  const server = createWebAppServer({
    db: ctx.db,
    bot: mockBot,
    botToken: PREVIEW_BOT_TOKEN,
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
    logger: console
  });

  await new Promise(resolve => server.listen(PREVIEW_PORT, '127.0.0.1', resolve));

  const nowSec = Math.floor(Date.now() / 1000);
  const adminInit = signTelegramInitData({ auth_date: nowSec, user: ADMIN_USER }, PREVIEW_BOT_TOKEN);
  let guestUserId = GUEST_USER.id;
  while (guestUserId === ADMIN_USER.id || ctx.db.getUser(guestUserId)) {
    guestUserId++;
  }
  const guestInit = signTelegramInitData({
    auth_date: nowSec,
    user: { ...GUEST_USER, id: guestUserId }
  }, PREVIEW_BOT_TOKEN);

  const adminUrl = `http://127.0.0.1:${PREVIEW_PORT}/#${new URLSearchParams({ tgWebAppData: adminInit }).toString()}`;
  const guestUrl = `http://127.0.0.1:${PREVIEW_PORT}/#${new URLSearchParams({ tgWebAppData: guestInit }).toString()}`;

  console.log('\n====================================================');
  console.log(' Dragon Town VIP — Local UI Preview (Database Snapshot)');
  console.log(` Source: ${path.resolve(process.env.PREVIEW_DB_PATH || path.join(__dirname, 'data', 'db.json'))}`);
  console.log(' Preview actions only affect a temporary copy; the source database stays unchanged.');
  console.log('====================================================');
  console.log('\n[1] Admin View (Open in Chrome/Edge, F12 -> Mobile view):');
  console.log(adminUrl);
  console.log('\n[2] Guest View:');
  console.log(guestUrl);
  console.log('\nPress Ctrl+C to stop preview server.\n');

  const shutdown = () => {
    server.close(() => {
      ctx.cleanup();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch(err => {
  console.error('Preview failed:', err);
  process.exit(1);
});
