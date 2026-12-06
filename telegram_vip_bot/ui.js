// Pure UI builders, VIP plan catalog, subscription stacking & callback routing helpers.
// Kept side-effect free so formatting, plan selection, keyboards, and expiry stacking can be unit-tested offline.

const DEFAULT_PLAN_ID = '1m';
const VALID_PLAN_IDS = new Set(['1m', '3m', '6m']);
const DUPLICATE_RECEIPT_MESSAGE =
  '❌ វិក្កយបត្រនេះត្រូវបានប្រើប្រាស់រួចហើយ! សូមផ្ញើវិក្កយបត្របង់ប្រាក់ថ្មី។';

function escapeHTML(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatDate(date) {
  const d = new Date(date);
  return d.toLocaleString('en-GB', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

// Strip all whitespace so 1-tap copy inside <code> pastes cleanly into ABA/ACLEDA/Wing apps.
function normalizeAccountNumber(account) {
  return String(account || '').replace(/\s+/g, '').trim();
}

function formatShortUsd(priceUsd) {
  const clean = String(priceUsd || '0').trim().replace(/^\$/, '');
  return `$${clean.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')}`;
}

function formatFullUsd(priceUsd) {
  const num = Number.parseFloat(String(priceUsd || '0').replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(num)) return `$${String(priceUsd || '0.00').trim()}`;
  return `$${num.toFixed(2)}`;
}

function getPlans(config = {}) {
  const brandName = (config.brandName || 'Dragon Town VIP').trim();
  const baseDays = Number.isFinite(Number(config.durationDays)) && Number(config.durationDays) > 0
    ? Number(config.durationDays)
    : 30;
  const price1m = (config.price1m || config.priceUsd || '1.00').trim();
  const price3m = (config.price3m || '2.50').trim();
  const price6m = (config.price6m || '4.50').trim();

  return [
    {
      id: '1m',
      emoji: '💎',
      label: '1 ខែ',
      title: `${brandName} — 1 ខែ`,
      priceUsd: price1m,
      shortPrice: formatShortUsd(price1m),
      fullPrice: formatFullUsd(price1m),
      days: baseDays,
      savingsText: '',
      imagePath: (config.khqrImage1m || 'assets/1$.png').trim()
    },
    {
      id: '3m',
      emoji: '🔥',
      label: '3 ខែ',
      title: `${brandName} — 3 ខែ`,
      priceUsd: price3m,
      shortPrice: formatShortUsd(price3m),
      fullPrice: formatFullUsd(price3m),
      days: baseDays * 3,
      savingsText: '🔥 ចំណេញ $0.50',
      imagePath: (config.khqrImage3m || 'assets/2.5$.png').trim()
    },
    {
      id: '6m',
      emoji: '👑',
      label: '6 ខែ',
      title: `${brandName} — 6 ខែ`,
      priceUsd: price6m,
      shortPrice: formatShortUsd(price6m),
      fullPrice: formatFullUsd(price6m),
      days: baseDays * 6,
      savingsText: '👑 ចំណេញ $1.50',
      imagePath: (config.khqrImage6m || 'assets/4.5$.png').trim()
    }
  ];
}

function resolvePlan(planId, config = {}) {
  const plans = getPlans(config);
  const key = String(planId || '').trim();
  return plans.find(p => p.id === key) || plans[0];
}

function resolveAdminContactUrl({ adminUsername = '', adminChatId = '' } = {}) {
  const raw = String(adminUsername || '').trim();
  if (/^https?:\/\/t\.me\/[A-Za-z0-9_+/?=-]+$/i.test(raw)) {
    return raw;
  }
  const handle = raw.replace(/^@+/, '').trim();
  if (/^[A-Za-z0-9_]{3,64}$/.test(handle)) {
    return `https://t.me/${handle}`;
  }
  const chatId = String(adminChatId || '').trim();
  if (/^\d+$/.test(chatId)) {
    return `tg://user?id=${chatId}`;
  }
  return null;
}

function buildContactAdminKeyboard(config = {}) {
  const adminUrl = resolveAdminContactUrl(config);
  if (!adminUrl) return undefined;
  return {
    inline_keyboard: [
      [{ text: '💬 ទាក់ទង Admin', url: adminUrl }]
    ]
  };
}

function buildRenewVipKeyboard(config = {}, buttonLabel = '🔄 បន្ត VIP') {
  const row = [{ text: buttonLabel, callback_data: 'renew_vip' }];
  const adminUrl = resolveAdminContactUrl(config);
  if (adminUrl) {
    row.push({ text: '💬 ទាក់ទង Admin', url: adminUrl });
  }
  return { inline_keyboard: [row] };
}

function buildWelcomeCaption(config = {}, { planId = DEFAULT_PLAN_ID, withPhoto = true } = {}) {
  const plan = resolvePlan(planId, config);
  const bankName = (config.bankName || 'ABA Bank').trim();
  const accountName = (config.accountName || 'NY PANHA').trim();
  const accountUsdCopy = normalizeAccountNumber(config.accountUsd || '007830386');
  const accountKhrCopy = normalizeAccountNumber(config.accountKhr || '');
  const priceKhr = plan.id === '1m' ? (config.priceKhr || '').trim() : '';
  const hasKhr = Boolean(priceKhr && accountKhrCopy);

  const priceDisplay = `$${escapeHTML(plan.priceUsd)}` + (hasKhr ? ` / ${escapeHTML(priceKhr)} ៛` : '');
  const savingsSuffix = plan.savingsText ? ` • ${escapeHTML(plan.savingsText)}` : '';
  const bankCurrencyLabel = hasKhr ? 'USD / KHR' : 'USD';
  const khrAccountLine = hasKhr
    ? `\n💳 គណនី KHR៖ <code>${escapeHTML(accountKhrCopy)}</code> <i>(ចុច Copy)</i>`
    : '';

  const stepOne = withPhoto
    ? '1️⃣ ជ្រើសកញ្ចប់ខាងក្រោម រួចស្កេន KHQR ខាងលើ ឬផ្ទេរតាមលេខគណនី'
    : '1️⃣ ជ្រើសកញ្ចប់ខាងក្រោម រួចផ្ទេរតាមលេខគណនីខាងលើ <i>(QR មិនអាចបង្ហាញបាន)</i>';

  return (
    `🎬 <b>${escapeHTML(plan.title)}</b>\n` +
    `<i>រឿងចិន &amp; Anime បញ្ចូលសំឡេងខ្មែរ Full HD</i>\n\n` +
    `<blockquote>💎 <b>តម្លៃ៖</b> ${priceDisplay} / ${plan.days} ថ្ងៃ${savingsSuffix}\n` +
    `✅ មើលបានគ្រប់រឿង គ្មានពាណិជ្ជកម្ម\n` +
    `✅ Update ភាគថ្មីរាល់ថ្ងៃ • សំឡេងច្បាស់</blockquote>\n\n` +
    `<blockquote>🏦 <b>${escapeHTML(bankName)} (${bankCurrencyLabel})</b>\n` +
    `👤 ឈ្មោះ៖ <b>${escapeHTML(accountName)}</b>\n` +
    `💳 លេខគណនី៖ <code>${escapeHTML(accountUsdCopy)}</code> <i>(ចុច Copy)</i>${khrAccountLine}</blockquote>\n\n` +
    `📌 <b>របៀបចូលក្រុម VIP</b>\n` +
    `${stepOne}\n` +
    `2️⃣ <b>ផ្ញើរូបវិក្កយបត្រ (Screenshot)</b> មកក្នុង Chat នេះ\n` +
    `3️⃣ រង់ចាំ ១–៥ នាទី ដើម្បីទទួល <b>Link ចូលក្រុម VIP</b> ភ្លាមៗ ✅`
  );
}

function buildWelcomeKeyboard(config = {}, { selectedPlanId = DEFAULT_PLAN_ID, hasBakongPoll = false } = {}) {
  const plans = getPlans(config);
  const activePlan = resolvePlan(selectedPlanId, config);

  const planRows = plans.map(plan => ([{
    text: `${plan.id === activePlan.id ? '✅ ' : ''}${plan.emoji} ${plan.label} — ${plan.fullPrice}`,
    callback_data: `plan:${plan.id}`
  }]));

  const rows = [...planRows];

  if (hasBakongPoll) {
    rows.push([{ text: '⚡ ពិនិត្យការបង់ប្រាក់ KHQR ស្វ័យប្រវត្តិ', callback_data: `verify_bakong:${activePlan.id}` }]);
  }

  const utilityRow = [
    { text: '📊 ពិនិត្យស្ថានភាព VIP', callback_data: 'check_vip_status' }
  ];
  const adminUrl = resolveAdminContactUrl(config);
  if (adminUrl) {
    utilityRow.push({ text: '💬 ទាក់ទង Admin', url: adminUrl });
  }
  rows.push(utilityRow);

  return { inline_keyboard: rows };
}

function buildAdminApprovalKeyboard({ userId, paymentId, selectedPlanId = DEFAULT_PLAN_ID, config = {} } = {}) {
  const plans = getPlans(config);
  const primary = resolvePlan(selectedPlanId, config);
  const others = plans.filter(p => p.id !== primary.id);

  return {
    inline_keyboard: [
      [
        {
          text: `✅ Approve ${primary.label} (${primary.shortPrice})`,
          callback_data: `approve:${userId}:${paymentId}:${primary.id}`
        },
        {
          text: '❌ Reject',
          callback_data: `reject:${userId}:${paymentId}`
        }
      ],
      others.map(plan => ({
        text: `✅ ${plan.label} (${plan.shortPrice})`,
        callback_data: `approve:${userId}:${paymentId}:${plan.id}`
      }))
    ]
  };
}

function getUserExpiresAt(user) {
  if (!user) return null;
  const raw = user.expiresAt || user.expiryDate;
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function computeStackedSubscription({ existingUser, plan, now = new Date() } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const existingExpiry = getUserExpiresAt(existingUser);
  const isAlreadyActive = Boolean(
    existingUser &&
    existingUser.status === 'active' &&
    existingExpiry &&
    existingExpiry.getTime() > nowDate.getTime()
  );

  const baseMs = isAlreadyActive ? existingExpiry.getTime() : nowDate.getTime();
  const planDays = Number(plan?.days) > 0 ? Number(plan.days) : 30;
  const newExpiresAt = new Date(baseMs + planDays * 24 * 60 * 60 * 1000).toISOString();

  return {
    planId: plan.id,
    planName: plan.title,
    planDays,
    durationDays: planDays,
    joinedAt: isAlreadyActive && existingUser.joinedAt ? existingUser.joinedAt : nowDate.toISOString(),
    expiresAt: newExpiresAt,
    expiryDate: newExpiresAt,
    status: 'active',
    warned3d: false,
    reminderSent: false,
    adminNotifiedExpired: false,
    stackedFromExisting: isAlreadyActive
  };
}

function buildVipStatusView({ user, hasPendingPayment = false, firstName = '', config = {}, now = new Date() } = {}) {
  const defaultPlan = resolvePlan(DEFAULT_PLAN_ID, config);
  const planTitle = (user && user.planName) || config.planName || defaultPlan.title;
  const adminUrl = resolveAdminContactUrl(config);
  const expiresAt = getUserExpiresAt(user);

  if (user && user.status === 'active' && expiresAt && expiresAt > now) {
    const daysLeft = Math.max(1, Math.ceil((expiresAt - now) / (1000 * 60 * 60 * 24)));
    const greeting = firstName ? `👑 <b>សួស្តី ${escapeHTML(firstName)}!</b>` : `👑 <b>ស្ថានភាព VIP របស់អ្នក</b>`;
    const joinedLine = user.joinedAt ? `🗓 ថ្ងៃចូល៖ <b>${formatDate(user.joinedAt)}</b>\n` : '';
    const daysMeta = user.planDays ? ` (${user.planDays} ថ្ងៃ)` : '';

    return {
      isActive: true,
      text:
        `${greeting}\n\n` +
        `<blockquote>✅ ស្ថានភាព៖ <b>សមាជិក VIP សកម្ម (Active)</b>\n` +
        `💎 កញ្ចប់៖ <b>${escapeHTML(planTitle)}${daysMeta}</b>\n` +
        `${joinedLine}` +
        `📅 ផុតកំណត់៖ <b>${formatDate(expiresAt)}</b>\n` +
        `⏳ នៅសល់៖ <b>${daysLeft} ថ្ងៃទៀត</b></blockquote>\n\n` +
        `🎬 សូមរីករាយទស្សនារឿងចិន &amp; Anime ទាំងអស់ក្នុង VIP Group!`,
      reply_markup: buildRenewVipKeyboard(config, '🔄 បន្ត VIP បន្ថែម')
    };
  }

  if (hasPendingPayment) {
    return {
      isActive: false,
      text:
        `⏳ <b>ស្ថានភាព VIP របស់អ្នក</b>\n\n` +
        `<blockquote>🕒 ស្ថានភាព៖ <b>កំពុងត្រួតពិនិត្យវិក្កយបត្រ</b>\n` +
        `⏱ រយៈពេលអនុម័ត៖ <b>១–៥ នាទី</b></blockquote>\n\n` +
        `សូមរង់ចាំបន្តិច Admin នឹងផ្ញើ <b>Link ចូលក្រុម VIP</b> ជូនអ្នកភ្លាមៗ ✅`,
      reply_markup: buildContactAdminKeyboard(config)
    };
  }

  const actionRow = [{ text: '🔄 បង្ហាញ KHQR បង់ប្រាក់', callback_data: 'renew_vip' }];
  if (adminUrl) {
    actionRow.push({ text: '💬 ទាក់ទង Admin', url: adminUrl });
  }

  return {
    isActive: false,
    text:
      `⚠️ <b>ស្ថានភាព VIP របស់អ្នក</b>\n\n` +
      `<blockquote>❌ ស្ថានភាព៖ <b>មិនទាន់ជាសមាជិក VIP ឬកញ្ចប់បានផុតកំណត់ហើយ</b></blockquote>\n\n` +
      `ចុចប៊ូតុងខាងក្រោម ឬ /start ដើម្បីជ្រើសកញ្ចប់ និងបង់ប្រាក់ចូលក្រុម VIP!`,
    reply_markup: { inline_keyboard: [actionRow] }
  };
}

function buildPaymentReceivedView(config = {}, { planId = DEFAULT_PLAN_ID, transactionId = null } = {}) {
  const plan = resolvePlan(planId, config);
  const row = [{ text: '📊 ពិនិត្យស្ថានភាព VIP', callback_data: 'check_vip_status' }];
  const adminUrl = resolveAdminContactUrl(config);
  if (adminUrl) {
    row.push({ text: '💬 ទាក់ទង Admin', url: adminUrl });
  }
  const trxLine = transactionId ? `\n🧾 Trx. ID៖ <code>${escapeHTML(transactionId)}</code>` : '';
  return {
    text:
      `✅ <b>ទទួលបានវិក្កយបត្រហើយ!</b>\n\n` +
      `<blockquote>💎 កញ្ចប់៖ <b>${escapeHTML(plan.title)} ($${escapeHTML(plan.priceUsd)})</b>${trxLine}\n` +
      `⏳ Admin កំពុងត្រួតពិនិត្យ (ប្រហែល <b>១–៥ នាទី</b>)\n` +
      `🔗 ពេលផ្ទៀងផ្ទាត់រួច Bot នឹងផ្ញើ <b>Link ចូលក្រុម VIP</b> ជូនអ្នកភ្លាមៗ!</blockquote>\n\n` +
      `សូមអរគុណសម្រាប់ការគាំទ្រ 🙏`,
    reply_markup: { inline_keyboard: [row] }
  };
}

function classifyCallbackAction(data) {
  const raw = String(data || '').trim();
  if (raw === 'check_vip_status' || raw === 'resend_qr' || raw === 'renew_vip') {
    return { scope: 'user', action: raw };
  }
  if (raw.startsWith('plan:')) {
    const planId = raw.slice('plan:'.length).trim();
    if (VALID_PLAN_IDS.has(planId)) {
      return { scope: 'user', action: 'select_plan', planId };
    }
    return { scope: 'unknown', action: '' };
  }
  if (raw.startsWith('verify_bakong:')) {
    const planId = raw.slice('verify_bakong:'.length).trim();
    if (VALID_PLAN_IDS.has(planId)) {
      return { scope: 'user', action: 'verify_bakong', planId };
    }
    return { scope: 'unknown', action: '' };
  }
  const parts = raw.split(':');
  const [action, targetUserId, paymentId, planId] = parts;
  if (action === 'approve' && targetUserId && paymentId) {
    if (planId && !VALID_PLAN_IDS.has(planId)) {
      return { scope: 'unknown', action: '' };
    }
    return {
      scope: 'admin',
      action: 'approve',
      targetUserId,
      paymentId,
      planId: planId || null
    };
  }
  if (action === 'reject' && targetUserId && paymentId) {
    return { scope: 'admin', action: 'reject', targetUserId, paymentId };
  }
  if ((action === 'exp_kick' || action === 'exp_remind' || action === 'exp_grace3d') && targetUserId && /^\d+$/.test(targetUserId)) {
    return { scope: 'admin', action, targetUserId };
  }
  return { scope: 'unknown', action: '' };
}

function buildExpiredUserNoticeText({ expiredDays = 30, removedFromGroup = false } = {}) {
  if (removedFromGroup) {
    return (
      `⚠️ <b>សមាជិកភាព VIP របស់អ្នកបានផុតកំណត់ (${expiredDays} ថ្ងៃ) ហើយ!</b>\n\n` +
      `<blockquote>🎬 ដើម្បីចូលក្រុម <b>Dragon Town VIP 🎬</b> ម្តងទៀត និងបន្តទស្សនារឿងថ្មីៗ សូមចុចប៊ូតុងខាងក្រោមដើម្បីបង់ប្រាក់បន្តកញ្ចប់។</blockquote>`
    );
  }
  return (
    `⚠️ <b>សមាជិកភាព VIP របស់អ្នកបានផុតកំណត់ (${expiredDays} ថ្ងៃ) ហើយ!</b>\n\n` +
    `<blockquote>🎬 ដើម្បីរក្សាសិទ្ធិក្នុងក្រុម <b>Dragon Town VIP 🎬</b> និងបន្តទស្សនារឿងថ្មីៗ សូមចុចប៊ូតុងខាងក្រោមដើម្បីបង់ប្រាក់បន្តកញ្ចប់។</blockquote>`
  );
}

function buildAdminExpiryAlertCard({ user = {}, expiresAt, config = {} } = {}) {
  const defaultPlan = resolvePlan(DEFAULT_PLAN_ID, config);
  const displayName = user.name || 'គ្មានឈ្មោះ';
  const usernameHandle = user.username ? `@${String(user.username).replace(/^@+/, '')}` : 'គ្មាន';
  const planName = user.planName || defaultPlan.title;
  const expiredDays = user.planDays || user.durationDays || defaultPlan.days || 30;
  const expiryText = expiresAt ? formatDate(expiresAt) : 'ផុតកំណត់ហើយ';
  const userId = String(user.userId || '');

  const text =
    `⏰ <b>សមាជិក VIP ដល់ថ្ងៃផុតកំណត់ហើយ!</b>\n\n` +
    `<blockquote>👤 ឈ្មោះ៖ <b>${escapeHTML(displayName)}</b>\n` +
    `🔗 Username៖ ${escapeHTML(usernameHandle)}\n` +
    `🆔 User ID៖ <code>${escapeHTML(userId)}</code>\n` +
    `💎 កញ្ចប់៖ <b>${escapeHTML(planName)} (${expiredDays} ថ្ងៃ)</b>\n` +
    `📅 ផុតកំណត់៖ <b>${escapeHTML(expiryText)}</b></blockquote>\n\n` +
    `សូមជ្រើសរើសសកម្មភាពខាងក្រោមសម្រាប់សមាជិកនេះ៖`;

  const reply_markup = {
    inline_keyboard: [
      [{ text: '🚫 ដកចេញពីក្រុម (Kick)', callback_data: `exp_kick:${userId}` }],
      [
        { text: '📩 ទារបន្តម្តងទៀត', callback_data: `exp_remind:${userId}` },
        { text: '⏳ ពន្យារ 3 ថ្ងៃ', callback_data: `exp_grace3d:${userId}` }
      ]
    ]
  };

  return { text, reply_markup };
}

module.exports = {
  DEFAULT_PLAN_ID,
  DUPLICATE_RECEIPT_MESSAGE,
  escapeHTML,
  formatDate,
  normalizeAccountNumber,
  formatShortUsd,
  formatFullUsd,
  getPlans,
  resolvePlan,
  resolveAdminContactUrl,
  buildContactAdminKeyboard,
  buildRenewVipKeyboard,
  buildWelcomeCaption,
  buildWelcomeKeyboard,
  buildAdminApprovalKeyboard,
  getUserExpiresAt,
  computeStackedSubscription,
  buildVipStatusView,
  buildPaymentReceivedView,
  buildExpiredUserNoticeText,
  buildAdminExpiryAlertCard,
  classifyCallbackAction
};
