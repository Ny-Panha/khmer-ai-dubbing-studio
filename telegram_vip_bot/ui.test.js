const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  normalizeAccountNumber,
  getPlans,
  resolvePlan,
  resolveAdminContactUrl,
  buildWelcomeCaption,
  buildWelcomeKeyboard,
  buildAdminApprovalKeyboard,
  buildVipStatusView,
  buildPaymentReceivedView,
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
    priceKhr: '4,000', // stays hidden when accountKhr is blank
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

test('buildWelcomeCaption fallback mode adjusts step 1 gracefully and supports optional KHR on 1m', () => {
  const caption = buildWelcomeCaption({
    price1m: '1.00',
    priceKhr: '4,000',
    accountUsd: '007 830 386',
    accountKhr: '009 858 816'
  }, { planId: '1m', withPhoto: false });

  assert.match(caption, /QR មិនអាចបង្ហាញបាន/);
  assert.match(caption, /4,000 ៛/);
  assert.match(caption, /<code>009858816<\/code> <i>\(ចុច Copy\)<\/i>/);
  assert.equal(assertBalancedTag(caption, 'blockquote'), 2);
});

test('buildWelcomeKeyboard shows 3 plan buttons (1 / 2.5 / 4.5) with active checkmark plus status, resend, and Admin', () => {
  const kb1m = buildWelcomeKeyboard({ adminUsername: '@ny_panha' }, { selectedPlanId: '1m' });
  assert.equal(kb1m.inline_keyboard.length, 3);
  assert.deepEqual(kb1m.inline_keyboard[0], [
    { text: '✅ 1 ខែ $1', callback_data: 'plan:1m' },
    { text: '3 ខែ $2.5', callback_data: 'plan:3m' },
    { text: '6 ខែ $4.5', callback_data: 'plan:6m' }
  ]);
  assert.deepEqual(kb1m.inline_keyboard[1], [
    { text: '📊 ពិនិត្យស្ថានភាព VIP', callback_data: 'check_vip_status' }
  ]);
  assert.deepEqual(kb1m.inline_keyboard[2], [
    { text: '🔄 ផ្ញើ QR ម្តងទៀត', callback_data: 'resend_qr' },
    { text: '💬 ទាក់ទង Admin', url: 'https://t.me/ny_panha' }
  ]);

  const kb3m = buildWelcomeKeyboard({ adminUsername: 'ny_panha' }, { selectedPlanId: '3m' });
  assert.deepEqual(kb3m.inline_keyboard[0], [
    { text: '1 ខែ $1', callback_data: 'plan:1m' },
    { text: '✅ 3 ខែ $2.5', callback_data: 'plan:3m' },
    { text: '6 ខែ $4.5', callback_data: 'plan:6m' }
  ]);

  assert.equal(
    resolveAdminContactUrl({ adminUsername: '', adminChatId: '1625903743' }),
    'tg://user?id=1625903743'
  );
  const kbNoAdmin = buildWelcomeKeyboard({ adminUsername: '', adminChatId: '' });
  assert.equal(kbNoAdmin.inline_keyboard[2].length, 1);
  assert.equal(kbNoAdmin.inline_keyboard[2][0].callback_data, 'resend_qr');
});

test('buildAdminApprovalKeyboard highlights selected plan, offers quick plan overrides, and stays under 64-byte callback_data limit', () => {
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
  assert.deepEqual(kb.inline_keyboard[1], [
    { text: '✅ 1 ខែ ($1)', callback_data: 'approve:8293490463:pay_1794654788232:1m' },
    { text: '✅ 6 ខែ ($4.5)', callback_data: 'approve:8293490463:pay_1794654788232:6m' }
  ]);

  for (const row of kb.inline_keyboard) {
    for (const btn of row) {
      assert.ok(Buffer.byteLength(btn.callback_data, 'utf8') <= 64, `callback_data too long: ${btn.callback_data}`);
    }
  }
});

test('buildVipStatusView handles Active VIP (with saved planName), Pending Payment, and Non-VIP states', () => {
  const now = new Date('2026-12-06T12:00:00Z');
  const config = { brandName: 'Dragon Town VIP', adminUsername: 'ny_panha' };

  const activeView = buildVipStatusView({
    user: {
      status: 'active',
      planName: 'Dragon Town VIP — 3 ខែ',
      joinedAt: '2026-12-01T12:00:00Z',
      expiryDate: '2027-03-01T12:00:00Z'
    },
    firstName: 'Nha',
    config,
    now
  });
  assert.equal(activeView.isActive, true);
  assert.match(activeView.text, /Dragon Town VIP — 3 ខែ/);
  assert.match(activeView.text, /85 ថ្ងៃទៀត/);
  assert.equal(assertBalancedTag(activeView.text, 'blockquote'), 1);

  const pendingView = buildVipStatusView({ user: null, hasPendingPayment: true, config, now });
  assert.equal(pendingView.isActive, false);
  assert.match(pendingView.text, /១–៥ នាទី/);

  const nonVipView = buildVipStatusView({ user: null, hasPendingPayment: false, config, now });
  assert.equal(nonVipView.isActive, false);
  assert.equal(nonVipView.reply_markup.inline_keyboard[0][0].callback_data, 'resend_qr');
  assert.equal(nonVipView.reply_markup.inline_keyboard[0][1].url, 'https://t.me/ny_panha');
});

test('buildPaymentReceivedView displays chosen plan price and trust window', () => {
  const view = buildPaymentReceivedView({ adminUsername: 'ny_panha' }, { planId: '3m' });
  assert.match(view.text, /Dragon Town VIP — 3 ខែ \(\$2\.50\)/);
  assert.match(view.text, /១–៥ នាទី/);
  assert.equal(assertBalancedTag(view.text, 'blockquote'), 1);
  assert.equal(view.reply_markup.inline_keyboard[0][0].callback_data, 'check_vip_status');
  assert.equal(view.reply_markup.inline_keyboard[0][1].url, 'https://t.me/ny_panha');
});

test('classifyCallbackAction isolates user actions (plan/status/resend) from Admin-only approve/reject', () => {
  assert.deepEqual(classifyCallbackAction('plan:1m'), { scope: 'user', action: 'select_plan', planId: '1m' });
  assert.deepEqual(classifyCallbackAction('plan:3m'), { scope: 'user', action: 'select_plan', planId: '3m' });
  assert.deepEqual(classifyCallbackAction('plan:6m'), { scope: 'user', action: 'select_plan', planId: '6m' });
  assert.equal(classifyCallbackAction('plan:99m').scope, 'unknown');

  assert.deepEqual(classifyCallbackAction('check_vip_status'), { scope: 'user', action: 'check_vip_status' });
  assert.deepEqual(classifyCallbackAction('resend_qr'), { scope: 'user', action: 'resend_qr' });

  assert.deepEqual(classifyCallbackAction('approve:8293490463:pay_123:3m'), {
    scope: 'admin',
    action: 'approve',
    targetUserId: '8293490463',
    paymentId: 'pay_123',
    planId: '3m'
  });
  // Backward compatible 3-part approve callback
  assert.deepEqual(classifyCallbackAction('approve:8293490463:pay_123'), {
    scope: 'admin',
    action: 'approve',
    targetUserId: '8293490463',
    paymentId: 'pay_123',
    planId: null
  });
  assert.equal(classifyCallbackAction('approve:8293490463:pay_123:badplan').scope, 'unknown');
  assert.deepEqual(classifyCallbackAction('reject:8293490463:pay_123'), {
    scope: 'admin',
    action: 'reject',
    targetUserId: '8293490463',
    paymentId: 'pay_123'
  });
  assert.equal(normalizeAccountNumber(' 007  830\t386 '), '007830386');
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
      `Expected compact 4:5..1:1 QR for ${plan.imagePath}, got ${width}x${height} (${ratio.toFixed(3)})`
    );
  }
});
