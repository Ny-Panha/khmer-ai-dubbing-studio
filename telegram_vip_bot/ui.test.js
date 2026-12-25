const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DUPLICATE_RECEIPT_MESSAGE,
  DEFAULT_MENU_COMMANDS,
  ADMIN_MENU_COMMANDS,
  normalizeAccountNumber,
  getPlans,
  resolvePlan,
  resolveAdminContactUrl,
  buildAdminReplyKeyboard,
  buildCustomerReplyKeyboard,
  buildWelcomeCaption,
  buildWelcomeKeyboard,
  buildAdminApprovalKeyboard,
  buildAdminPaymentSubmitCaption,
  buildAdminPaymentApprovedMessage,
  computeStackedSubscription,
  buildVipStatusView,
  buildPaymentReceivedView,
  buildAdminExpiryAlertCard,
  buildAdminMembersPageView,
  buildExpiringSoonView,
  buildAddDaysPickerView,
  buildAddDaysPromptView,
  buildAddDaysConfirmView,
  classifyCallbackAction
} = require('./ui');

function assertBalancedTag(html, tagName) {
  const openCount = (html.match(new RegExp(`<${tagName}>`, 'g')) || []).length;
  const closeCount = (html.match(new RegExp(`</${tagName}>`, 'g')) || []).length;
  assert.equal(openCount, closeCount, `Unbalanced <${tagName}> tags`);
  return openCount;
}

test('getPlans exposes 1m ($1.00), 3m ($2.50), and 6m ($4.50) mapped to dedicated QR images', () => {
  const plans = getPlans();
  assert.deepEqual(
    plans.map(p => ({ id: p.id, priceUsd: p.priceUsd, days: p.days, imagePath: p.imagePath })),
    [
      { id: '1m', priceUsd: '1.00', days: 30, imagePath: 'assets/1$.png' },
      { id: '3m', priceUsd: '2.50', days: 90, imagePath: 'assets/2.5$.png' },
      { id: '6m', priceUsd: '4.50', days: 180, imagePath: 'assets/4.5$.png' }
    ]
  );
  assert.equal(resolvePlan('unknown_id').id, '1m');
  assert.equal(resolvePlan('3m').days, 90);
  assert.equal(resolvePlan('6m').days, 180);
});

test('buildWelcomeCaption renders HTML blockquotes, 1-tap copy without spaces, trust line, and per-plan savings', () => {
  const baseConfig = {
    brandName: 'Dragon Town VIP',
    price1m: '1.00',
    price3m: '2.50',
    price6m: '4.50',
    priceKhr: '4,000',
    durationDays: 30,
    bankName: 'ABA Bank',
    accountName: 'NY PANHA',
    accountUsd: '007 830 386',
    accountKhr: ''
  };

  for (const [planId, expectedTitle, expectedPrice, expectedSavings] of [
    ['1m', 'Dragon Town VIP — 1 ខែ', '$1.00 / 30 ថ្ងៃ', null],
    ['3m', 'Dragon Town VIP — 3 ខែ', '$2.50 / 90 ថ្ងៃ', 'ចំណេញ $0.50'],
    ['6m', 'Dragon Town VIP — 6 ខែ', '$4.50 / 180 ថ្ងៃ', 'ចំណេញ $1.50']
  ]) {
    const caption = buildWelcomeCaption(baseConfig, { planId });
    assert.ok(caption.length < 1024, `Caption too long for ${planId}: ${caption.length}`);
    assert.equal(assertBalancedTag(caption, 'blockquote'), 2);
    assertBalancedTag(caption, 'b');
    assertBalancedTag(caption, 'i');
    assertBalancedTag(caption, 'code');

    assert.ok(caption.includes(expectedTitle), `Missing title for ${planId}`);
    assert.ok(caption.includes(expectedPrice), `Missing price for ${planId}`);
    if (expectedSavings) {
      assert.ok(caption.includes(expectedSavings), `Missing savings badge for ${planId}`);
    }
    assert.match(caption, /<code>007830386<\/code> <i>\(ចុច Copy\)<\/i>/);
    assert.doesNotMatch(caption, /<code>007 830 386<\/code>/);
    assert.match(caption, /១–៥ នាទី/);
    assert.doesNotMatch(caption, /4,000 ៛/);
  }
});

test('buildWelcomeKeyboard shows full 1M/3M/6M plan selector buttons and utility row', () => {
  const kb1m = buildWelcomeKeyboard({ adminUsername: '@ny_panha' }, { selectedPlanId: '1m' });
  assert.equal(kb1m.inline_keyboard.length, 4);
  assert.deepEqual(kb1m.inline_keyboard[0], [{ text: '✅ 💎 1 ខែ — $1.00', callback_data: 'plan:1m' }]);
  assert.deepEqual(kb1m.inline_keyboard[1], [{ text: '🔥 3 ខែ — $2.50', callback_data: 'plan:3m' }]);
  assert.deepEqual(kb1m.inline_keyboard[2], [{ text: '👑 6 ខែ — $4.50', callback_data: 'plan:6m' }]);
  assert.deepEqual(kb1m.inline_keyboard[3], [
    { text: '📊 ពិនិត្យស្ថានភាព VIP', callback_data: 'check_vip_status' },
    { text: '💬 ទាក់ទង Admin', url: 'https://t.me/ny_panha' }
  ]);

  const kbBakong = buildWelcomeKeyboard(
    { adminUsername: 'ny_panha' },
    { selectedPlanId: '3m', hasBakongPoll: true }
  );
  assert.equal(kbBakong.inline_keyboard.length, 5);
  assert.equal(kbBakong.inline_keyboard[3][0].callback_data, 'verify_bakong:3m');

  assert.equal(
    resolveAdminContactUrl({ adminUsername: '', adminChatId: '1625903743' }),
    'tg://user?id=1625903743'
  );
});

test('computeStackedSubscription stacks planDays onto active expiresAt and resets warned3d', () => {
  const now = new Date('2026-12-06T00:00:00Z');
  const plan3m = resolvePlan('3m'); // 90 days

  // Fresh or expired user starts from now
  const fresh = computeStackedSubscription({
    existingUser: { status: 'expired', expiresAt: '2026-11-01T00:00:00Z' },
    plan: plan3m,
    now
  });
  assert.equal(fresh.stackedFromExisting, false);
  assert.equal(fresh.planDays, 90);
  assert.equal(fresh.warned3d, false);
  assert.equal(fresh.expiresAt, '2027-03-06T00:00:00.000Z');

  // Active user with 10 days remaining stacks 90 days onto existing expiresAt -> 100 days from now
  const activeRenew = computeStackedSubscription({
    existingUser: {
      status: 'active',
      joinedAt: '2026-11-16T00:00:00Z',
      expiresAt: '2026-12-16T00:00:00Z',
      warned3d: true
    },
    plan: plan3m,
    now
  });
  assert.equal(activeRenew.stackedFromExisting, true);
  assert.equal(activeRenew.joinedAt, '2026-11-16T00:00:00Z');
  assert.equal(activeRenew.warned3d, false);
  assert.equal(activeRenew.adminNotifiedExpired, false);
  assert.equal(activeRenew.expiresAt, '2027-03-16T00:00:00.000Z');
});

test('buildAdminApprovalKeyboard highlights selected plan and stays within 64-byte callback_data', () => {
  const kb = buildAdminApprovalKeyboard({
    userId: 8293490463,
    paymentId: 'pay_1794654788232',
    selectedPlanId: '3m'
  });

  assert.equal(kb.inline_keyboard.length, 2);
  assert.deepEqual(kb.inline_keyboard[0], [
    { text: '✅ Approve 3 ខែ ($2.5)', callback_data: 'approve:8293490463:pay_1794654788232:3m' },
    { text: '❌ Reject', callback_data: 'reject:8293490463:pay_1794654788232' }
  ]);
  for (const row of kb.inline_keyboard) {
    for (const btn of row) {
      assert.ok(Buffer.byteLength(btn.callback_data, 'utf8') <= 64, `callback_data too long: ${btn.callback_data}`);
    }
  }
});

test('buildVipStatusView and buildPaymentReceivedView render cleanly for all states', () => {
  const now = new Date('2026-12-06T12:00:00Z');
  const config = { brandName: 'Dragon Town VIP', adminUsername: 'ny_panha' };

  const activeView = buildVipStatusView({
    user: {
      status: 'active',
      planName: 'Dragon Town VIP — 3 ខែ',
      planDays: 90,
      joinedAt: '2026-12-01T12:00:00Z',
      expiresAt: '2027-03-01T12:00:00Z'
    },
    firstName: 'Nha',
    config,
    now
  });
  assert.equal(activeView.isActive, true);
  assert.match(activeView.text, /Dragon Town VIP — 3 ខែ \(90 ថ្ងៃ\)/);
  assert.match(activeView.text, /85 ថ្ងៃទៀត/);
  assert.equal(activeView.reply_markup.inline_keyboard[0][0].callback_data, 'renew_vip');

  const receivedView = buildPaymentReceivedView(config, { planId: '3m', transactionId: 'TRX998877' });
  assert.match(receivedView.text, /TRX998877/);
  assert.match(receivedView.text, /១–៥ នាទី/);
  assert.match(DUPLICATE_RECEIPT_MESSAGE, /វិក្កយបត្រនេះត្រូវបានប្រើប្រាស់រួចហើយ/);
});

test('classifyCallbackAction isolates user actions from Admin-only approve/reject actions', () => {
  assert.deepEqual(classifyCallbackAction('plan:3m'), { scope: 'user', action: 'select_plan', planId: '3m' });
  assert.deepEqual(classifyCallbackAction('verify_bakong:6m'), { scope: 'user', action: 'verify_bakong', planId: '6m' });
  assert.deepEqual(classifyCallbackAction('renew_vip'), { scope: 'user', action: 'renew_vip' });
  assert.deepEqual(classifyCallbackAction('check_vip_status'), { scope: 'user', action: 'check_vip_status' });
  assert.deepEqual(classifyCallbackAction('approve:8293490463:pay_123:6m'), {
    scope: 'admin',
    action: 'approve',
    targetUserId: '8293490463',
    paymentId: 'pay_123',
    planId: '6m'
  });
  assert.deepEqual(classifyCallbackAction('exp_kick:8293490463'), {
    scope: 'admin',
    action: 'exp_kick',
    targetUserId: '8293490463'
  });
  assert.deepEqual(classifyCallbackAction('exp_remind:8293490463'), {
    scope: 'admin',
    action: 'exp_remind',
    targetUserId: '8293490463'
  });
  assert.deepEqual(classifyCallbackAction('exp_grace3d:8293490463'), {
    scope: 'admin',
    action: 'exp_grace3d',
    targetUserId: '8293490463'
  });
  assert.equal(classifyCallbackAction('exp_kick:abc').scope, 'unknown');
  assert.equal(classifyCallbackAction('plan:99m').scope, 'unknown');
  assert.deepEqual(classifyCallbackAction('add_days_page:2'), {
    scope: 'admin',
    action: 'add_days_page',
    page: 2
  });
  assert.deepEqual(classifyCallbackAction('add_days_pick:all'), {
    scope: 'admin',
    action: 'add_days_pick',
    mode: 'all',
    targetUserId: 'all'
  });
  assert.deepEqual(classifyCallbackAction('add_days_pick:8293490463'), {
    scope: 'admin',
    action: 'add_days_pick',
    mode: 'user',
    targetUserId: '8293490463'
  });
  assert.deepEqual(classifyCallbackAction('add_days_set:8293490463:15'), {
    scope: 'admin',
    action: 'add_days_set',
    mode: 'user',
    targetUserId: '8293490463',
    days: 15
  });
  assert.deepEqual(classifyCallbackAction('add_days_set:all:15'), {
    scope: 'admin',
    action: 'add_days_set',
    mode: 'all',
    targetUserId: 'all',
    days: 15
  });
  assert.deepEqual(classifyCallbackAction('add_days_confirm:8293490463:15'), {
    scope: 'admin',
    action: 'add_days_confirm',
    targetUserId: '8293490463',
    days: 15
  });
  assert.deepEqual(classifyCallbackAction('add_days_all_confirm:15'), {
    scope: 'admin',
    action: 'add_days_all_confirm',
    days: 15
  });
  assert.deepEqual(classifyCallbackAction('add_days_all_cancel'), {
    scope: 'admin',
    action: 'add_days_cancel'
  });
  assert.deepEqual(classifyCallbackAction('add_days_cancel'), {
    scope: 'admin',
    action: 'add_days_cancel'
  });
  assert.equal(classifyCallbackAction('add_days_all_confirm:0').scope, 'unknown');
  assert.equal(classifyCallbackAction('add_days_all_confirm:abc').scope, 'unknown');
  assert.equal(classifyCallbackAction('add_days_confirm:abc:15').scope, 'unknown');
  assert.deepEqual(classifyCallbackAction('dr_status:req_12345_abcd:approved'), {
    scope: 'admin',
    action: 'drama_request_status',
    requestId: 'req_12345_abcd',
    status: 'approved'
  });
  assert.deepEqual(classifyCallbackAction('dr_status:req_12345_abcd:done'), {
    scope: 'admin',
    action: 'drama_request_status',
    requestId: 'req_12345_abcd',
    status: 'done'
  });
  assert.deepEqual(classifyCallbackAction('dr_status:req_12345_abcd:rejected'), {
    scope: 'admin',
    action: 'drama_request_status',
    requestId: 'req_12345_abcd',
    status: 'rejected'
  });
  assert.equal(classifyCallbackAction('dr_status:req_12345_abcd:unknown_state').scope, 'unknown');
  assert.deepEqual(classifyCallbackAction('cancel_drama_request'), {
    scope: 'user',
    action: 'cancel_drama_request'
  });
  assert.equal(normalizeAccountNumber(' 007  830\t386 '), '007830386');

  const card = buildAdminExpiryAlertCard({
    user: { userId: '8293490463', name: 'Sokha', username: 'sokha_kh', planName: 'Dragon Town VIP — 1 ខែ', planDays: 30 },
    expiresAt: '2026-12-06T12:00:00Z'
  });
  assert.match(card.text, /Sokha/);
  assert.match(card.text, /@sokha_kh/);
  assert.equal(card.reply_markup.inline_keyboard[0][0].callback_data, 'exp_kick:8293490463');
  assert.equal(card.reply_markup.inline_keyboard[1][0].callback_data, 'exp_remind:8293490463');
  assert.equal(card.reply_markup.inline_keyboard[1][1].callback_data, 'exp_grace3d:8293490463');
});

test('all 3 KHQR asset images (1$, 2.5$, 4.5$) exist and share compact near-square dimensions', () => {
  for (const plan of getPlans()) {
    const imgPath = path.join(__dirname, plan.imagePath);
    assert.ok(fs.existsSync(imgPath), `Missing QR image: ${plan.imagePath}`);
    const buf = fs.readFileSync(imgPath);
    assert.deepEqual(buf.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const ratio = width / height;
    assert.ok(
      ratio >= 0.78 && ratio <= 1.05 && height <= 1050,
      `Expected compact 4:5..1:1 QR for ${plan.imagePath}, got ${width}x${height}`
    );
  }
});

test('persistent admin & customer reply keyboards and scoped menu commands match spec', () => {
  assert.deepEqual(DEFAULT_MENU_COMMANDS.map(c => c.command), ['start', 'status', 'request']);
  assert.deepEqual(ADMIN_MENU_COMMANDS.map(c => c.command), [
    'admin',
    'members',
    'add_days',
    'add_days_all',
    'db_stats',
    'backup_db',
    'restore_db',
    'check_permissions',
    'start'
  ]);

  const adminKb = buildAdminReplyKeyboard();
  assert.equal(adminKb.resize_keyboard, true);
  assert.equal(adminKb.is_persistent, true);
  assert.deepEqual(adminKb.keyboard, [
    [{ text: '👥 សមាជិក VIP' }, { text: '⏰ ជិតផុតកំណត់' }],
    [{ text: '➕ បន្ថែមថ្ងៃ VIP' }, { text: '💾 ស្ថានភាព DB' }],
    [{ text: '🛡️ ឆែកសិទ្ធិ Bot' }, { text: '🎬 មើល UI ភ្ញៀវ' }]
  ]);

  const customerKb = buildCustomerReplyKeyboard();
  assert.equal(customerKb.resize_keyboard, true);
  assert.equal(customerKb.is_persistent, true);
  assert.deepEqual(customerKb.keyboard, [
    [{ text: '💎 ទិញ / បន្ត VIP' }, { text: '📊 ស្ថានភាព VIP របស់ខ្ញុំ' }]
  ]);
});

test('buildAdminMembersPageView paginates 10 per page sorted by soonest expiry and buildExpiringSoonView summarizes 7-day window', () => {
  const now = new Date('2026-12-06T12:00:00Z');
  const users = [];
  for (let i = 1; i <= 12; i++) {
    users.push({
      userId: String(1000 + i),
      name: `Member ${i}`,
      username: i % 2 === 0 ? `user_${i}` : '',
      status: 'active',
      expiresAt: new Date(now.getTime() + (20 - i) * 86400000).toISOString()
    });
  }
  users.push({
    userId: '9999',
    name: 'PendingActionUser',
    username: 'pending_vip',
    status: 'expired_pending_action',
    expiresAt: new Date(now.getTime() - 3600000).toISOString()
  });

  const p1 = buildAdminMembersPageView({ users, page: 1, pageSize: 10, now });
  assert.equal(p1.total, 12);
  assert.equal(p1.totalPages, 2);
  assert.equal(p1.page, 1);
  // Soonest active is Member 12 (8 days left -> 14/12/2026)
  assert.match(p1.text, /1\. <b>Member 12<\/b> \(@user_12\) — <code>14\/12\/2026<\/code>/);
  assert.deepEqual(p1.reply_markup.inline_keyboard[0], [
    { text: 'បន្ទាប់ ➡️', callback_data: 'members_page:2' }
  ]);

  const p2 = buildAdminMembersPageView({ users, page: 2, pageSize: 10, now });
  assert.equal(p2.page, 2);
  assert.match(p2.text, /12\. <b>Member 1<\/b> \(<code>1001<\/code>\)/);
  assert.deepEqual(p2.reply_markup.inline_keyboard[0], [
    { text: '⬅️ មុន', callback_data: 'members_page:1' }
  ]);

  assert.deepEqual(classifyCallbackAction('members_page:2'), {
    scope: 'admin',
    action: 'members_page',
    page: 2
  });

  const soon = buildExpiringSoonView({ users, windowDays: 7, now });
  assert.equal(soon.expiredPendingCount, 1);
  assert.equal(soon.expiringSoonCount, 0);
  assert.equal(soon.total, 1);
  assert.match(soon.text, /PendingActionUser/);

  // Include an active user expiring in 3 days
  users.push({
    userId: '8888',
    name: 'SoonUser',
    username: '',
    status: 'active',
    expiresAt: new Date(now.getTime() + 3 * 86400000).toISOString()
  });
  const soon2 = buildExpiringSoonView({ users, windowDays: 7, now });
  assert.equal(soon2.expiredPendingCount, 1);
  assert.equal(soon2.expiringSoonCount, 1);
  assert.equal(soon2.total, 2);
  assert.match(soon2.text, /SoonUser/);
});

test('interactive Add Days UI builders (picker, prompt, confirm) render valid HTML and <=64-byte callbacks', () => {
  const now = new Date('2026-12-07T12:00:00Z');
  const users = [
    { userId: '8293490463', name: 'Sokha', username: 'sokha_kh', status: 'active', expiresAt: new Date(now.getTime() + 10 * 86400000).toISOString() },
    { userId: '5889530629', name: 'OldMember', username: '', status: 'expired', expiresAt: new Date(now.getTime() - 2 * 86400000).toISOString() }
  ];

  const picker = buildAddDaysPickerView({ users, page: 1, pageSize: 8, now });
  assert.equal(picker.activeCount, 1);
  assert.equal(picker.total, 2);
  assert.equal(picker.reply_markup.inline_keyboard[0][0].callback_data, 'add_days_pick:all');
  assert.equal(picker.reply_markup.inline_keyboard[1][0].callback_data, 'add_days_pick:8293490463');
  assert.equal(picker.reply_markup.inline_keyboard[2][0].callback_data, 'add_days_pick:5889530629');

  const promptUser = buildAddDaysPromptView({ mode: 'user', user: users[0], now });
  assertBalancedTag(promptUser.text, 'blockquote');
  assert.equal(promptUser.reply_markup.inline_keyboard[0][1].callback_data, 'add_days_set:8293490463:15');

  const promptAll = buildAddDaysPromptView({ mode: 'all', activeCount: 31, now });
  assertBalancedTag(promptAll.text, 'blockquote');
  assert.equal(promptAll.reply_markup.inline_keyboard[0][1].callback_data, 'add_days_set:all:15');

  const confirmUser = buildAddDaysConfirmView({ mode: 'user', user: users[0], days: 15, now });
  assertBalancedTag(confirmUser.text, 'blockquote');
  assert.match(confirmUser.text, /\+15 ថ្ងៃ/);
  assert.equal(confirmUser.reply_markup.inline_keyboard[0][0].callback_data, 'add_days_confirm:8293490463:15');
  assert.equal(confirmUser.reply_markup.inline_keyboard[0][1].callback_data, 'add_days_cancel');

  const confirmAll = buildAddDaysConfirmView({ mode: 'all', days: 15, activeCount: 31, now });
  assertBalancedTag(confirmAll.text, 'blockquote');
  assert.equal(confirmAll.reply_markup.inline_keyboard[0][0].callback_data, 'add_days_all_confirm:15');
  assert.equal(confirmAll.reply_markup.inline_keyboard[0][1].callback_data, 'add_days_cancel');

  for (const view of [picker, promptUser, promptAll, confirmUser, confirmAll]) {
    for (const row of view.reply_markup.inline_keyboard) {
      for (const btn of row) {
        assert.ok(Buffer.byteLength(btn.callback_data, 'utf8') <= 64, `callback_data too long: ${btn.callback_data}`);
      }
    }
  }
});

test('buildAdminPaymentSubmitCaption and buildAdminPaymentApprovedMessage include name, username, plan, amount, time, status and escape HTML', () => {
  const now = new Date('2026-12-25T01:30:00.000Z'); // 08:30 Phnom Penh
  const plan3m = resolvePlan('3m');

  const submitCaption = buildAdminPaymentSubmitCaption({
    payment: {
      id: 'pay_test_1',
      userId: '8132802129',
      name: 'Sokha <VIP> & Co',
      username: '@sokha_kh',
      transactionId: 'TRX<99>',
      imageHash: 'abcdef0123456789'.repeat(4),
      requestedAt: now.toISOString()
    },
    plan: plan3m,
    source: 'webapp',
    now
  });

  assert.ok(submitCaption.length < 1024, `Caption exceeded 1024 chars: ${submitCaption.length}`);
  assertBalancedTag(submitCaption, 'b');
  assertBalancedTag(submitCaption, 'code');
  assert.equal(submitCaption.includes('<VIP>'), false);
  assert.ok(submitCaption.includes('Sokha &lt;VIP&gt; &amp; Co'));
  assert.ok(submitCaption.includes('@sokha_kh'));
  assert.ok(submitCaption.includes('Dragon Town VIP — 3 ខែ (90 ថ្ងៃ)'));
  assert.ok(submitCaption.includes('$2.50'));
  assert.ok(submitCaption.includes('25/12/2026'));
  assert.ok(submitCaption.includes('កំពុងរង់ចាំ (Pending)'));
  assert.ok(submitCaption.includes('TRX&lt;99&gt;'));

  const approvedMsg = buildAdminPaymentApprovedMessage({
    payment: {
      id: 'pay_test_1',
      userId: '8132802129',
      name: 'Sokha <VIP>',
      username: '',
      transactionId: 'TRX99'
    },
    plan: plan3m,
    expiresAt: new Date('2027-03-25T01:30:00.000Z'),
    source: 'webapp_admin',
    approvedByName: 'Nha',
    now
  });

  assertBalancedTag(approvedMsg, 'blockquote');
  assertBalancedTag(approvedMsg, 'b');
  assertBalancedTag(approvedMsg, 'code');
  assert.equal(approvedMsg.includes('<VIP>'), false);
  assert.ok(approvedMsg.includes('Sokha &lt;VIP&gt;'));
  assert.ok(approvedMsg.includes('Username៖ គ្មាន'));
  assert.ok(approvedMsg.includes('Dragon Town VIP — 3 ខែ (90 ថ្ងៃ)'));
  assert.ok(approvedMsg.includes('$2.50'));
  assert.ok(approvedMsg.includes('25/12/2026'));
  assert.ok(approvedMsg.includes('អនុម័តរួចរាល់ (Approved)'));
  assert.ok(approvedMsg.includes('Nha'));

  const bakongMsg = buildAdminPaymentApprovedMessage({
    payment: { id: 'bakong_1', userId: '12345', name: 'Dara', username: 'dara_kh' },
    plan: resolvePlan('1m'),
    source: 'bakong_md5',
    now
  });
  assert.ok(bakongMsg.includes('Bakong (Approved)'));
});
