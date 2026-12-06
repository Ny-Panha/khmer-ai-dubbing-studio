const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  sha256Buffer,
  extractTransactionIdFromText,
  buildBakongDynamicKhqr,
  checkBakongTransactionByMd5
} = require('./paymentVerification');
const {
  runExpirySweep,
  checkBotGroupPermissions
} = require('./expiry');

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
  assert.match(botSrc, /pruneOldData/);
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
