const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWebAppServer, signTelegramInitData } = require('./webappServer');

const PREVIEW_PORT = Number(process.env.PREVIEW_PORT || 3055);
const PREVIEW_BOT_TOKEN = '999000:LOCAL-PREVIEW-ONLY-TOKEN';
const ADMIN_USER = { id: 900001, first_name: 'Nha', last_name: 'Panha', username: 'ny_panha' };
const GUEST_USER = { id: 200002, first_name: 'Dara', last_name: 'VIP', username: 'dara_user' };

function createTempPreviewDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-webapp-preview-'));
  process.env.DB_PATH = path.join(dir, 'preview-db.json');
  const db = require('./db');
  db.initDB();

  const now = Date.now();
  const day = 86400000;

  db.saveUser({
    userId: '200002',
    name: 'Sok Dara',
    username: 'dara_user',
    status: 'active',
    planId: '1m',
    planName: 'Dragon Town VIP — 1 ខែ',
    planDays: 30,
    joinedAt: new Date(now - 14 * day).toISOString(),
    expiresAt: new Date(now + 16 * day).toISOString(),
    note: 'បង់ ABA $1.00'
  });

  db.saveUser({
    userId: '300003',
    name: 'Chantha Meas',
    username: 'chantha_vip',
    status: 'active',
    planId: '3m',
    planName: 'Dragon Town VIP — 3 ខែ',
    planDays: 90,
    joinedAt: new Date(now - 88 * day).toISOString(),
    expiresAt: new Date(now + 2 * day).toISOString(),
    note: 'ជិតផុតកំណត់'
  });

  db.saveUser({
    userId: '400004',
    name: 'Vanna Kim',
    username: 'vanna_k',
    status: 'expired',
    planId: '1m',
    planName: 'Dragon Town VIP — 1 ខែ',
    planDays: 30,
    joinedAt: new Date(now - 35 * day).toISOString(),
    expiresAt: new Date(now - 5 * day).toISOString()
  });

  db.savePendingPayment({
    id: 'pay_preview_1',
    userId: '500005',
    name: 'Rithy Pich',
    username: 'rithy_p',
    planId: '3m',
    planTitle: 'Dragon Town VIP — 3 ខែ',
    planDays: 90,
    planPriceUsd: '2.50',
    transactionId: 'KHQR88221199',
    imageHash: 'a'.repeat(64),
    photoFileId: 'mock_photo_1',
    fileUniqueId: 'mock_unique_1'
  });

  db.savePendingPayment({
    id: 'pay_preview_2',
    userId: '600006',
    name: 'Srey Leak',
    username: 'sreyleak',
    planId: '1m',
    planTitle: 'Dragon Town VIP — 1 ខែ',
    planDays: 30,
    planPriceUsd: '1.00',
    transactionId: 'ABA44556677',
    imageHash: 'b'.repeat(64),
    photoFileId: 'mock_photo_2',
    fileUniqueId: 'mock_unique_2'
  });
  db.updatePayment('pay_preview_2', { status: 'approved', approvedPlanId: '1m', approvedDays: 30 });

  db.appendActivityLog({
    type: 'approve_payment',
    actorId: String(ADMIN_USER.id),
    actorName: 'Nha Panha',
    targetUserId: '600006',
    targetName: 'Srey Leak',
    summary: 'Approve វិក្កយបត្រ 1 ខែ ($1.00) របស់ Srey Leak'
  });

  db.addCatalogItem({
    title: 'Battle Through The Heavens (ភាគថ្មី)',
    genre: 'Anime',
    episodesCount: 'EP 1 - 125',
    quality: 'Full HD'
  });

  db.addCatalogItem({
    title: 'Soul Land II: The Peerless Tang Clan',
    genre: 'Anime',
    episodesCount: 'EP 1 - 80',
    quality: '1080p'
  });

  return {
    db,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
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
  const guestInit = signTelegramInitData({ auth_date: nowSec, user: GUEST_USER }, PREVIEW_BOT_TOKEN);

  const adminUrl = `http://127.0.0.1:${PREVIEW_PORT}/#${new URLSearchParams({ tgWebAppData: adminInit }).toString()}`;
  const guestUrl = `http://127.0.0.1:${PREVIEW_PORT}/#${new URLSearchParams({ tgWebAppData: guestInit }).toString()}`;

  console.log('\n====================================================');
  console.log(' Dragon Town VIP — Local UI Preview (Safe Temp DB)');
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
