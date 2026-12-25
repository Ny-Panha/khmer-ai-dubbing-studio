const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  sha256Buffer,
  extractTransactionIdFromText,
  downloadTelegramPhotoBuffer,
  buildBakongDynamicKhqr,
  checkBakongTransactionByMd5
} = require('./paymentVerification');
const {
  runExpirySweep,
  handleAdminExpiryAction,
  checkBotGroupPermissions,
  addDaysToUser,
  addDaysToAllActiveUsers
} = require('./expiry');
const {
  LEGACY_VIP_SEED_FLAG,
  LEGACY_APPROVED_VIPS,
  seedLegacyVipsOnce
} = require('./legacyVipSeed');

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-vip-test-'));
  const filePath = path.join(dir, 'db.json');
  process.env.DB_PATH = filePath;
  const db = require('./db');
  db.initDB();
  return {
    db,
    filePath,
    cleanup: () => {
      delete process.env.DB_PATH;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('db used_transactions blocks duplicate image_hash and transaction_id across pending/approved and unlocks on reject', () => {
  const ctx = makeTempDb();
  try {
    const { db } = ctx;
    const imgHash = sha256Buffer(Buffer.from('fake-aba-receipt-bytes-1'));
    const trxId = 'TRX123456789';

    assert.equal(db.findDuplicateTransaction({ imageHash: imgHash, transactionId: trxId }).duplicate, false);

    db.savePendingPayment({
      id: 'pay_1',
      userId: 1001,
      transactionId: trxId,
      imageHash: imgHash,
      fileUniqueId: 'uniq_1'
    });

    // While pending: duplicate image_hash OR duplicate transaction_id (even from another user!) must block
    const dupHash = db.findDuplicateTransaction({ imageHash: imgHash });
    assert.equal(dupHash.duplicate, true);
    assert.equal(dupHash.reason, 'image_hash');

    const dupTrx = db.findDuplicateTransaction({ transactionId: ' trx 123456789 ' });
    assert.equal(dupTrx.duplicate, true);
    assert.equal(dupTrx.reason, 'transaction_id');

    // If Admin rejects, pending lock releases
    db.updatePayment('pay_1', { status: 'rejected' });
    assert.equal(db.findDuplicateTransaction({ imageHash: imgHash, transactionId: trxId }).duplicate, false);

    // Once approved, it stays permanently locked forever
    db.savePendingPayment({
      id: 'pay_2',
      userId: 1001,
      transactionId: trxId,
      imageHash: imgHash,
      fileUniqueId: 'uniq_2'
    });
    db.updatePayment('pay_2', { status: 'approved' });
    db.recordVerifiedTransaction({
      paymentId: 'pay_2',
      userId: 1001,
      transactionId: trxId,
      imageHash: imgHash,
      fileUniqueId: 'uniq_2'
    });

    assert.equal(db.findDuplicateTransaction({ imageHash: imgHash }).duplicate, true);
    assert.equal(db.findDuplicateTransaction({ transactionId: trxId }).duplicate, true);
  } finally {
    ctx.cleanup();
  }
});

test('paymentVerification extracts Trx IDs, generates dynamic Bakong KHQR MD5, and verifies Bakong API', async () => {
  assert.equal(extractTransactionIdFromText('ABA Bank Transfer Trx. ID: 9876543210AB'), '9876543210AB');
  assert.equal(extractTransactionIdFromText('Ref No: KHQR_556677'), 'KHQR_556677');
  assert.equal(extractTransactionIdFromText('hello world'), null);

  const khqr = buildBakongDynamicKhqr({
    bakongAccountId: 'ny_panha@abaa',
    merchantName: 'NY PANHA',
    amountUsd: '2.50',
    billNumber: 'DT12345'
  });
  assert.ok(khqr.qrString.startsWith('000201010212'));
  assert.match(khqr.md5, /^[a-f0-9]{32}$/);

  const paidRes = await checkBakongTransactionByMd5({
    md5: khqr.md5,
    token: 'test-token',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        responseCode: 0,
        data: { hash: 'bk_hash_abc123', amount: 2.5, currency: 'USD' }
      })
    })
  });
  assert.equal(paidRes.paid, true);
  assert.equal(paidRes.transactionId, 'BK_HASH_ABC123');

  const pendingRes = await checkBakongTransactionByMd5({
    md5: khqr.md5,
    token: 'test-token',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ responseCode: 1, responseMessage: 'Transaction could not be found' })
    })
  });
  assert.equal(pendingRes.paid, false);
});

test('runExpirySweep sends 3-day reminder once and kicks then unbans after 1500ms on expiry', async () => {
  const ctx = makeTempDb();
  try {
    const { db } = ctx;
    const now = new Date('2026-12-06T12:00:00Z');

    // User A: 2 days left -> should receive 3-day warning once
    db.saveUser({
      userId: '2001',
      name: 'WarnUser',
      planDays: 30,
      expiresAt: new Date(now.getTime() + 2 * 86400000).toISOString(),
      status: 'active',
      warned3d: false
    });

    // User B: expired 5 seconds ago -> should be banned, waited 1500ms, unbanned, marked expired, DM'd
    db.saveUser({
      userId: '2002',
      name: 'ExpiredUser',
      planDays: 90,
      expiresAt: new Date(now.getTime() - 5000).toISOString(),
      status: 'active',
      warned3d: true
    });

    // User C: already left group -> banChatMember throws USER_NOT_PARTICIPANT, still marks expired cleanly
    db.saveUser({
      userId: '2003',
      name: 'LeftUser',
      planDays: 30,
      expiresAt: new Date(now.getTime() - 5000).toISOString(),
      status: 'active',
      warned3d: true
    });

    const events = [];
    const mockBot = {
      banChatMember: async (chatId, userId) => {
        events.push(`ban:${chatId}:${userId}`);
        if (String(userId) === '2003') {
          throw new Error('ETELEGRAM: 400 Bad Request: USER_NOT_PARTICIPANT');
        }
      },
      unbanChatMember: async (chatId, userId, opts) => {
        events.push(`unban:${chatId}:${userId}:${opts.only_if_banned}`);
      },
      sendMessage: async (chatId, text, opts) => {
        events.push(`dm:${chatId}:${opts?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data || 'none'}`);
      }
    };

    const sleepCalls = [];
    const res = await runExpirySweep({
      bot: mockBot,
      db,
      vipChannelId: '-1004237997546',
      adminChatId: '1625903743',
      uiConfig: { adminUsername: 'ny_panha' },
      autoKickOnExpiry: true,
      now,
      unbanDelayMs: 1500,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        events.push(`sleep:${ms}`);
      },
      logger: { log: () => {}, warn: () => {} }
    });

    assert.equal(res.warned, 1);
    assert.equal(res.kicked, 1);
    assert.deepEqual(sleepCalls, [1500]);

    // Verify exact order: ban -> sleep(1500) -> unban(only_if_banned=true)
    const banIdx = events.indexOf('ban:-1004237997546:2002');
    const sleepIdx = events.indexOf('sleep:1500');
    const unbanIdx = events.indexOf('unban:-1004237997546:2002:true');
    assert.ok(banIdx !== -1 && sleepIdx > banIdx && unbanIdx > sleepIdx);

    // User 2001 warned3d marked true; User 2002 & 2003 marked expired
    assert.equal(db.getUser('2001').warned3d, true);
    assert.equal(db.getUser('2002').status, 'expired');
    assert.equal(db.getUser('2003').status, 'expired');

    // Second sweep immediately after should NOT re-warn User 2001 or re-kick 2002/2003
    const res2 = await runExpirySweep({
      bot: mockBot,
      db,
      vipChannelId: '-1004237997546',
      adminChatId: '1625903743',
      autoKickOnExpiry: true,
      now,
      unbanDelayMs: 1500,
      sleep: async () => {},
      logger: { log: () => {}, warn: () => {} }
    });
    assert.equal(res2.warned, 0);
    assert.equal(res2.kicked, 0);
  } finally {
    ctx.cleanup();
  }
});

test('checkBotGroupPermissions reports can_invite_users and can_restrict_members accurately', async () => {
  const perm = await checkBotGroupPermissions({
    vipChannelId: '-1004237997546',
    bot: {
      getMe: async () => ({ id: 999, username: 'dragontown_member_bot' }),
      getChat: async () => ({ title: 'Dragon Town VIP 🎬' }),
      getChatMember: async () => ({
        status: 'administrator',
        can_invite_users: true,
        can_restrict_members: true
      })
    }
  });
  assert.equal(perm.ok, true);
  assert.equal(perm.chatTitle, 'Dragon Town VIP 🎬');
  assert.equal(perm.canInviteUsers, true);
  assert.equal(perm.canRestrictMembers, true);
});

test('bot.js enforces 24h (86400s) 1-time invite links, 10-minute cron, and startup sweep', () => {
  const botSrc = fs.readFileSync(path.join(__dirname, 'bot.js'), 'utf8');
  assert.match(botSrc, /member_limit:\s*1/);
  assert.match(botSrc, /Math\.floor\(Date\.now\(\)\s*\/\s*1000\)\s*\+\s*86400\b/);
  assert.match(botSrc, /cron\.schedule\('\*\/10 \* \* \* \*'/);
  assert.match(botSrc, /executeExpirySweep\('startup'\)/);
  assert.match(botSrc, /\/check_permissions/);
  assert.match(botSrc, /\/test_expire/);
  assert.match(botSrc, /\/db_stats/);
  assert.match(botSrc, /add_days/);
  assert.match(botSrc, /add_days_all/);
  assert.match(botSrc, /pruneOldData/);
  assert.match(botSrc, /setDefaultResultOrder\('ipv4first'\)/);
  assert.match(botSrc, /setDefaultAutoSelectFamily\(false\)/);
  assert.match(botSrc, /family:\s*4/);
  assert.match(botSrc, /notifyAdminsPaymentSubmitted/);
  assert.match(botSrc, /notifyAdminsPaymentApproved/);
});

test('db.pruneOldData removes stale rejected/pending/session records while preserving users and approved fraud locks', () => {
  const ctx = makeTempDb();
  try {
    const { db, filePath } = ctx;
    const now = new Date('2026-12-06T12:00:00Z');
    const oldRejectedIso = new Date(now.getTime() - 45 * 86400000).toISOString();
    const oldPendingIso = new Date(now.getTime() - 10 * 86400000).toISOString();
    const recentPendingIso = new Date(now.getTime() - 1 * 86400000).toISOString();
    const oldSessionIso = new Date(now.getTime() - 48 * 3600000).toISOString();

    db.saveUser({
      userId: '3001',
      name: 'VipUser',
      planDays: 30,
      expiresAt: new Date(now.getTime() + 10 * 86400000).toISOString(),
      status: 'active'
    });

    const approvedHash = sha256Buffer(Buffer.from('approved-slip'));
    db.savePendingPayment({
      id: 'pay_approved',
      userId: '3001',
      transactionId: 'TRX_KEEP_01',
      imageHash: approvedHash,
      fileUniqueId: 'uniq_keep_01'
    });
    db.updatePayment('pay_approved', { status: 'approved' });
    db.recordVerifiedTransaction({
      paymentId: 'pay_approved',
      userId: '3001',
      transactionId: 'TRX_KEEP_01',
      imageHash: approvedHash,
      fileUniqueId: 'uniq_keep_01'
    });

    // Inject old rejected payment, stale pending payment, recent pending payment, and old bakong session
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    raw.payments.pay_old_rej = {
      id: 'pay_old_rej',
      userId: '3002',
      status: 'rejected',
      requestedAt: oldRejectedIso,
      reviewedAt: oldRejectedIso
    };
    raw.payments.pay_old_pend = {
      id: 'pay_old_pend',
      userId: '3003',
      transactionId: 'TRX_STALE_PEND',
      status: 'pending',
      requestedAt: oldPendingIso
    };
    raw.usedTransactions.byTransactionId.TRX_STALE_PEND = {
      transactionId: 'TRX_STALE_PEND',
      paymentId: 'pay_old_pend',
      status: 'pending',
      recordedAt: oldPendingIso
    };
    raw.payments.pay_fresh_pend = {
      id: 'pay_fresh_pend',
      userId: '3004',
      transactionId: 'TRX_FRESH_PEND',
      status: 'pending',
      requestedAt: recentPendingIso
    };
    raw.usedTransactions.byTransactionId.TRX_FRESH_PEND = {
      transactionId: 'TRX_FRESH_PEND',
      paymentId: 'pay_fresh_pend',
      status: 'pending',
      recordedAt: recentPendingIso
    };
    raw.bakongSessions['3005'] = {
      userId: '3005',
      md5: 'abcd',
      createdAt: oldSessionIso,
      updatedAt: oldSessionIso
    };
    fs.writeFileSync(filePath, JSON.stringify(raw, null, 2), 'utf8');
    db.initDB();

    const pruneRes = db.pruneOldData({ now });
    assert.equal(pruneRes.prunedPayments, 2);
    assert.equal(pruneRes.prunedBakongSessions, 1);
    assert.equal(pruneRes.prunedPendingLocks, 1);

    // Users & approved fraud locks remain untouched; fresh pending remains
    assert.ok(db.getUser('3001'));
    assert.equal(db.findDuplicateTransaction({ transactionId: 'TRX_KEEP_01', imageHash: approvedHash }).duplicate, true);
    assert.equal(db.getPayment('pay_old_rej'), null);
    assert.equal(db.getPayment('pay_old_pend'), null);
    assert.equal(db.findDuplicateTransaction({ transactionId: 'TRX_STALE_PEND' }).duplicate, false);
    assert.ok(db.getPayment('pay_fresh_pend'));
    assert.equal(db.getBakongSession('3005'), null);

    const stats = db.getDbStats();
    assert.equal(stats.dbPath, filePath);
    assert.equal(stats.usingCustomDbPath, true);
    assert.ok(stats.fileSizeBytes > 0);
    assert.equal(stats.usersTotal, 1);
    assert.equal(stats.approvedPayments, 1);
    assert.equal(stats.pendingPayments, 1);
  } finally {
    ctx.cleanup();
  }
});

test('AUTO_KICK_ON_EXPIRY=false alerts Admin once with manual buttons and DMs user without auto-kicking', async () => {
  const ctx = makeTempDb();
  try {
    const { db } = ctx;
    const now = new Date('2026-12-06T12:00:00Z');

    db.saveUser({
      userId: '4001',
      name: 'Dara',
      username: 'dara_vip',
      planName: 'Dragon Town VIP — 1 ខែ',
      planDays: 30,
      expiresAt: new Date(now.getTime() - 60000).toISOString(),
      status: 'active',
      warned3d: true,
      adminNotifiedExpired: false
    });

    const sent = [];
    const kicks = [];
    const mockBot = {
      banChatMember: async (chatId, userId) => {
        kicks.push(`ban:${chatId}:${userId}`);
      },
      unbanChatMember: async (chatId, userId) => {
        kicks.push(`unban:${chatId}:${userId}`);
      },
      sendMessage: async (chatId, text, opts) => {
        sent.push({ chatId: String(chatId), text, opts });
      }
    };

    const res1 = await runExpirySweep({
      bot: mockBot,
      db,
      vipChannelId: '-1004237997546',
      adminChatId: '1625903743',
      uiConfig: { adminUsername: 'ny_panha' },
      autoKickOnExpiry: false,
      now,
      logger: { log: () => {}, warn: () => {} }
    });

    assert.equal(res1.kicked, 0);
    assert.equal(res1.alertedAdmin, 1);
    assert.equal(kicks.length, 0);

    const userMsg = sent.find(m => m.chatId === '4001');
    const adminMsg = sent.find(m => m.chatId === '1625903743');
    assert.ok(userMsg);
    assert.equal(userMsg.opts?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data, 'renew_vip');
    assert.ok(adminMsg);
    assert.match(adminMsg.text, /Dara/);
    assert.match(adminMsg.text, /@dara_vip/);
    assert.equal(adminMsg.opts?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data, 'exp_kick:4001');
    assert.equal(adminMsg.opts?.reply_markup?.inline_keyboard?.[1]?.[0]?.callback_data, 'exp_remind:4001');
    assert.equal(adminMsg.opts?.reply_markup?.inline_keyboard?.[1]?.[1]?.callback_data, 'exp_grace3d:4001');

    const saved = db.getUser('4001');
    assert.equal(saved.status, 'expired_pending_action');
    assert.equal(saved.adminNotifiedExpired, true);

    // Second sweep must NOT spam Admin or user again
    const res2 = await runExpirySweep({
      bot: mockBot,
      db,
      vipChannelId: '-1004237997546',
      adminChatId: '1625903743',
      uiConfig: { adminUsername: 'ny_panha' },
      autoKickOnExpiry: false,
      now,
      logger: { log: () => {}, warn: () => {} }
    });
    assert.equal(res2.alertedAdmin, 0);
    assert.equal(sent.length, 2);
  } finally {
    ctx.cleanup();
  }
});

test('exp_kick kicks expired user, refuses to kick if already renewed, and exp_grace3d extends 3 days', async () => {
  const ctx = makeTempDb();
  try {
    const { db } = ctx;
    const now = new Date('2026-12-06T12:00:00Z');

    // User 5001 is expired -> exp_kick must ban -> 1500ms -> unban & mark expired
    db.saveUser({
      userId: '5001',
      name: 'ExpiredMember',
      planDays: 30,
      expiresAt: new Date(now.getTime() - 10000).toISOString(),
      status: 'expired_pending_action',
      adminNotifiedExpired: true
    });

    // User 5002 already renewed before Admin clicked Kick -> must REFUSE to kick
    db.saveUser({
      userId: '5002',
      name: 'RenewedMember',
      planDays: 30,
      expiresAt: new Date(now.getTime() + 29 * 86400000).toISOString(),
      status: 'active',
      adminNotifiedExpired: false
    });

    // User 5003 is expired -> exp_grace3d extends +3 days and resets adminNotifiedExpired
    db.saveUser({
      userId: '5003',
      name: 'GraceMember',
      planDays: 30,
      expiresAt: new Date(now.getTime() - 5000).toISOString(),
      status: 'expired_pending_action',
      adminNotifiedExpired: true
    });

    const events = [];
    const mockBot = {
      banChatMember: async (chatId, userId) => events.push(`ban:${chatId}:${userId}`),
      unbanChatMember: async (chatId, userId, opts) => events.push(`unban:${chatId}:${userId}:${opts.only_if_banned}`),
      sendMessage: async (chatId, text, opts) => events.push(`dm:${chatId}:${opts?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data || 'none'}`)
    };

    const kickRes = await handleAdminExpiryAction({
      action: 'exp_kick',
      targetUserId: '5001',
      bot: mockBot,
      db,
      vipChannelId: '-1004237997546',
      now,
      unbanDelayMs: 1500,
      sleep: async (ms) => events.push(`sleep:${ms}`),
      logger: { log: () => {}, warn: () => {} }
    });
    assert.equal(kickRes.ok, true);
    assert.equal(kickRes.kicked, true);
    assert.equal(kickRes.clearMarkup, true);
    assert.equal(db.getUser('5001').status, 'expired');
    assert.deepEqual(events.slice(0, 4), [
      'ban:-1004237997546:5001',
      'sleep:1500',
      'unban:-1004237997546:5001:true',
      'dm:5001:renew_vip'
    ]);

    const prevLen = events.length;
    const safeRefusal = await handleAdminExpiryAction({
      action: 'exp_kick',
      targetUserId: '5002',
      bot: mockBot,
      db,
      vipChannelId: '-1004237997546',
      now,
      logger: { log: () => {}, warn: () => {} }
    });
    assert.equal(safeRefusal.preventedKick, true);
    assert.match(safeRefusal.toastText, /បានបន្ត VIP រួចហើយ/);
    assert.equal(events.length, prevLen);
    assert.equal(db.getUser('5002').status, 'active');

    const remindRes = await handleAdminExpiryAction({
      action: 'exp_remind',
      targetUserId: '5003',
      bot: mockBot,
      db,
      vipChannelId: '-1004237997546',
      now,
      logger: { log: () => {}, warn: () => {} }
    });
    assert.equal(remindRes.reminded, true);
    assert.equal(remindRes.clearMarkup, false);

    const graceRes = await handleAdminExpiryAction({
      action: 'exp_grace3d',
      targetUserId: '5003',
      bot: mockBot,
      db,
      vipChannelId: '-1004237997546',
      now,
      logger: { log: () => {}, warn: () => {} }
    });
    assert.equal(graceRes.graced, true);
    assert.equal(graceRes.clearMarkup, true);
    const gracedUser = db.getUser('5003');
    assert.equal(gracedUser.status, 'active');
    assert.equal(gracedUser.adminNotifiedExpired, false);
    assert.equal(new Date(gracedUser.expiresAt).getTime(), now.getTime() + 3 * 86400000);
  } finally {
    ctx.cleanup();
  }
});

test('seedLegacyVipsOnce restores 31 legacy VIPs once, respects newer expiries, and stays idempotent', () => {
  const ctx = makeTempDb();
  try {
    const { db } = ctx;
    assert.equal(LEGACY_APPROVED_VIPS.length, 31);

    // Pre-existing member 5879648522 already renewed with a newer expiry (2027-02-01) -> must NOT be overwritten
    const newerExpiry = '2027-02-01T00:00:00.000Z';
    db.saveUser({
      userId: '5879648522',
      name: 'Renewed 🤝',
      username: 'nnbbnnnnnj',
      planId: '1m',
      expiresAt: newerExpiry,
      status: 'active',
      inviteLink: 'https://t.me/+kept'
    });

    const logs = [];
    const logger = { log: msg => logs.push(msg) };

    const firstRun = seedLegacyVipsOnce({ db, logger });
    assert.equal(firstRun.skipped, false);
    assert.equal(firstRun.restored, 30);
    assert.equal(firstRun.skippedNewer, 1);
    assert.equal(firstRun.total, 31);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /\[SEED\] Restored 30 legacy VIP members into/);

    assert.equal(db.getUser('5879648522').expiresAt, newerExpiry);
    assert.equal(db.getUser('5879648522').inviteLink, 'https://t.me/+kept');

    const firstSeeded = db.getUser('5889530629');
    assert.equal(firstSeeded.status, 'active');
    assert.equal(firstSeeded.planDays, 30);
    assert.equal(firstSeeded.username, 'Denial_Yago');
    assert.equal(new Date(firstSeeded.expiresAt).getTime(), Date.parse('2026-12-26T04:30:00Z'));

    const emptyUsernameSeeded = db.getUser('8664259965');
    assert.equal(emptyUsernameSeeded.username, '');
    assert.equal(new Date(emptyUsernameSeeded.expiresAt).getTime(), Date.parse('2026-12-29T01:42:00Z'));

    assert.equal(db.readDB().meta[LEGACY_VIP_SEED_FLAG], true);

    // Simulate later kicking a seeded member; 2nd run MUST skip and NOT resurrect them
    db.saveUser({ userId: '5889530629', status: 'expired', adminNotifiedExpired: true });
    const secondRun = seedLegacyVipsOnce({ db, logger });
    assert.equal(secondRun.skipped, true);
    assert.equal(secondRun.restored, 0);
    assert.equal(db.getUser('5889530629').status, 'expired');
    assert.equal(logs.length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('seedLegacyVipsOnce inserts all 31 members on an empty database and bot.js calls it on startup', () => {
  const ctx = makeTempDb();
  try {
    const { db } = ctx;
    const logs = [];
    const res = seedLegacyVipsOnce({ db, logger: { log: msg => logs.push(msg) } });
    assert.equal(res.restored, 31);
    assert.equal(db.getAllUsers().length, 31);
    assert.match(logs[0], /\[SEED\] Restored 31 legacy VIP members into/);

    const botSrc = fs.readFileSync(path.join(__dirname, 'bot.js'), 'utf8');
    assert.match(botSrc, /seedLegacyVipsOnce/);
  } finally {
    ctx.cleanup();
  }
});

test('addDaysToUser stacks days on active user, supports @username, reactivates expired user, and tolerates DM errors', async () => {
  const ctx = makeTempDb();
  try {
    const { db } = ctx;
    const now = new Date('2026-12-07T12:00:00Z');

    // Active user with 2 days left & warned3d=true -> adding 15 days should stack to 17 days & reset warned3d=false
    db.saveUser({
      userId: '7001',
      name: 'ActiveVip',
      username: 'active_vip',
      planDays: 30,
      expiresAt: new Date(now.getTime() + 2 * 86400000).toISOString(),
      status: 'active',
      warned3d: true
    });

    // Expired user -> adding 15 days starts from now and reactivates
    db.saveUser({
      userId: '7002',
      name: 'ExpiredVip',
      username: 'expired_vip',
      planDays: 30,
      expiresAt: new Date(now.getTime() - 10 * 86400000).toISOString(),
      status: 'expired',
      adminNotifiedExpired: true
    });

    const dms = [];
    const mockBot = {
      sendMessage: async (chatId, text) => {
        if (String(chatId) === '7002') throw new Error('ETELEGRAM: 403 Forbidden: bot was blocked by the user');
        dms.push({ chatId: String(chatId), text });
      }
    };

    // Add 15 days by @username (case-insensitive)
    const res1 = await addDaysToUser({
      db,
      bot: mockBot,
      target: '@ACTIVE_VIP',
      days: 15,
      now,
      logger: { log: () => {}, warn: () => {} }
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.userId, '7001');
    assert.equal(res1.daysAdded, 15);
    assert.equal(res1.wasActive, true);
    assert.equal(res1.notified, true);
    assert.equal(res1.newExpiresAt.getTime(), now.getTime() + 17 * 86400000);
    assert.equal(db.getUser('7001').warned3d, false);
    assert.equal(dms.length, 1);
    assert.match(dms[0].text, /15 ថ្ងៃ/);

    // Add 15 days to expired user by numeric ID (blocked DM should still succeed)
    const res2 = await addDaysToUser({
      db,
      bot: mockBot,
      target: '7002',
      days: 15,
      now,
      logger: { log: () => {}, warn: () => {} }
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.wasActive, false);
    assert.equal(res2.notified, false);
    assert.equal(res2.newExpiresAt.getTime(), now.getTime() + 15 * 86400000);
    assert.equal(db.getUser('7002').status, 'active');
    assert.equal(db.getUser('7002').adminNotifiedExpired, false);

    // Unknown @username and invalid days
    const missing = await addDaysToUser({ db, target: '@nobody_here', days: 15, now });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'user_not_found');

    const badDays = await addDaysToUser({ db, target: '7001', days: 0, now });
    assert.equal(badDays.ok, false);
    assert.equal(badDays.error, 'invalid_days');
  } finally {
    ctx.cleanup();
  }
});

test('addDaysToAllActiveUsers extends only active VIP members and reports DM delivery counts', async () => {
  const ctx = makeTempDb();
  try {
    const { db } = ctx;
    const now = new Date('2026-12-07T12:00:00Z');

    db.saveUser({
      userId: '8001',
      name: 'Vip1',
      expiresAt: new Date(now.getTime() + 5 * 86400000).toISOString(),
      status: 'active',
      warned3d: false
    });
    db.saveUser({
      userId: '8002',
      name: 'Vip2',
      expiresAt: new Date(now.getTime() + 1 * 86400000).toISOString(),
      status: 'active',
      warned3d: true
    });
    db.saveUser({
      userId: '8003',
      name: 'OldExpired',
      expiresAt: new Date(now.getTime() - 2 * 86400000).toISOString(),
      status: 'expired'
    });

    const mockBot = {
      sendMessage: async (chatId) => {
        if (String(chatId) === '8002') throw new Error('blocked');
      }
    };

    const res = await addDaysToAllActiveUsers({
      db,
      bot: mockBot,
      days: 15,
      now,
      logger: { log: () => {}, warn: () => {} }
    });

    assert.equal(res.ok, true);
    assert.equal(res.daysAdded, 15);
    assert.equal(res.updatedCount, 2);
    assert.equal(res.notifiedCount, 1);
    assert.equal(res.failedNotifyCount, 1);

    assert.equal(new Date(db.getUser('8001').expiresAt).getTime(), now.getTime() + 20 * 86400000);
    assert.equal(new Date(db.getUser('8002').expiresAt).getTime(), now.getTime() + 16 * 86400000);
    assert.equal(db.getUser('8002').warned3d, false);
    // Expired user untouched
    assert.equal(db.getUser('8003').status, 'expired');
    assert.equal(new Date(db.getUser('8003').expiresAt).getTime(), now.getTime() - 2 * 86400000);
  } finally {
    ctx.cleanup();
  }
});

test('downloadTelegramPhotoBuffer falls back to Node IPv4 http and bot.getFileStream when fetch fails', async () => {
  const { Readable } = require('node:stream');
  const http = require('node:http');
  const payload = JSON.stringify({ users: { '1': { userId: '1' } } });

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(payload);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const bufFromHttp = await downloadTelegramPhotoBuffer({
      bot: { getFileLink: async () => `http://127.0.0.1:${port}/db.json` },
      fileId: 'file_1',
      fetchImpl: async () => { throw new TypeError('fetch failed'); }
    });
    assert.equal(bufFromHttp.toString('utf8'), payload);

    const bufFromStream = await downloadTelegramPhotoBuffer({
      bot: {
        getFileLink: async () => 'http://127.0.0.1:1/unreachable.json',
        getFileStream: () => Readable.from([Buffer.from(payload, 'utf8')])
      },
      fileId: 'file_2',
      fetchImpl: async () => { throw new TypeError('fetch failed'); },
      timeoutMs: 1500
    });
    assert.equal(bufFromStream.toString('utf8'), payload);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('claimPendingPayment atomic state guard, Bakong amount validation, and partial kick handling', async () => {
  const { verifyBakongPaidAmount } = require('./paymentVerification');
  const { kickAndUnbanExpiredUser } = require('./expiry');
  const ctx = makeTempDb();
  try {
    const { db } = ctx;
    db.savePendingPayment({
      id: 'pay_claim_1',
      userId: '5001',
      planId: '3m',
      planDays: 90,
      planPriceUsd: '2.50',
      transactionId: 'TRXCLAIM1'
    });

    const firstClaim = db.claimPendingPayment('pay_claim_1', { targetStatus: 'approving', approvedBy: 'admin1' });
    assert.equal(firstClaim.ok, true);
    assert.equal(firstClaim.payment.status, 'approving');

    // Concurrent second claim or reject while approving must fail
    const secondClaim = db.claimPendingPayment('pay_claim_1', { targetStatus: 'approving' });
    assert.equal(secondClaim.ok, false);
    assert.equal(secondClaim.reason, 'already_processing');
    assert.equal(db.findDuplicateTransaction({ transactionId: 'TRXCLAIM1' }).duplicate, true);

    // Release returns status to pending; rejecting after approval is blocked
    db.releasePendingPaymentClaim('pay_claim_1');
    assert.equal(db.getPayment('pay_claim_1').status, 'pending');
    db.updatePayment('pay_claim_1', { status: 'approved' });
    const rejectApproved = db.claimPendingPayment('pay_claim_1', { targetStatus: 'rejected' });
    assert.equal(rejectApproved.ok, false);
    assert.equal(rejectApproved.reason, 'already_approved');

    // Bakong amount/currency guard
    assert.equal(verifyBakongPaidAmount({ paidAmount: 2.5, paidCurrency: 'USD', expectedUsd: '2.50' }).valid, true);
    assert.equal(verifyBakongPaidAmount({ paidAmount: 1.0, paidCurrency: 'USD', expectedUsd: '2.50' }).valid, false);
    assert.equal(verifyBakongPaidAmount({ paidAmount: 10000, paidCurrency: 'KHR', expectedUsd: '2.50' }).valid, true);
    assert.equal(verifyBakongPaidAmount({ paidAmount: 4000, paidCurrency: 'KHR', expectedUsd: '2.50' }).valid, false);

    // Partial kick failure (ban succeeds, unban throws) still reports kicked: true
    const partialKick = await kickAndUnbanExpiredUser({
      vipChannelId: '-100123',
      userId: '5001',
      unbanDelayMs: 0,
      sleep: async () => {},
      logger: { log: () => {}, warn: () => {} },
      bot: {
        banChatMember: async () => {},
        unbanChatMember: async () => { throw new Error('unban timeout'); }
      }
    });
    assert.equal(partialKick.kicked, true);
    assert.equal(partialKick.unbanned, false);
    assert.match(partialKick.error, /unban timeout/);
  } finally {
    ctx.cleanup();
  }
});
