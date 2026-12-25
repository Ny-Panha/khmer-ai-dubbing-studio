// Pure UI builders, VIP plan catalog, subscription stacking & callback routing helpers.
// Kept side-effect free so formatting, plan selection, keyboards, and expiry stacking can be unit-tested offline.

const DEFAULT_PLAN_ID = '1m';
const VALID_PLAN_IDS = new Set(['1m', '3m', '6m']);
const DUPLICATE_RECEIPT_MESSAGE =
  '❌ វិក្កយបត្រនេះត្រូវបានប្រើប្រាស់រួចហើយ! សូមផ្ញើវិក្កយបត្របង់ប្រាក់ថ្មី។';

const WEBAPP_BUTTON_LABEL = '📱 បើក VIP Mini App';

const ADMIN_KEYBOARD_BUTTONS = {
  MEMBERS: '👥 សមាជិក VIP',
  EXPIRING: '⏰ ជិតផុតកំណត់',
  ADD_DAYS: '➕ បន្ថែមថ្ងៃ VIP',
  DB_STATS: '💾 ស្ថានភាព DB',
  PERMISSIONS: '🛡️ ឆែកសិទ្ធិ Bot',
  CUSTOMER_UI: '🎬 មើល UI ភ្ញៀវ'
};

const CUSTOMER_KEYBOARD_BUTTONS = {
  BUY_RENEW: '💎 ទិញ / បន្ត VIP',
  MY_STATUS: '📊 ស្ថានភាព VIP របស់ខ្ញុំ'
};

const DEFAULT_MENU_COMMANDS = [
  { command: 'start', description: '🎬 មើលកញ្ចប់ & បង់ប្រាក់ VIP' },
  { command: 'status', description: '📊 ពិនិត្យស្ថានភាព VIP របស់ខ្ញុំ' },
  { command: 'request', description: '📝 សុំរឿងថ្មី / Request Drama' }
];

const ADMIN_MENU_COMMANDS = [
  { command: 'admin', description: '🎛 បើកផ្ទាំងគ្រប់គ្រង Admin' },
  { command: 'members', description: '👥 បញ្ជីសមាជិក VIP ទាំងអស់' },
  { command: 'add_days', description: '➕ បន្ថែមថ្ងៃ VIP ឲ្យសមាជិកម្នាក់' },
  { command: 'add_days_all', description: '🎁 បន្ថែមថ្ងៃ VIP ឲ្យសមាជិកទាំងអស់' },
  { command: 'db_stats', description: '💾 ស្ថានភាព Database & Disk' },
  { command: 'backup_db', description: '💾 ទាញយក Backup Database' },
  { command: 'restore_db', description: '♻️ Restore Database ពី File Backup' },
  { command: 'check_permissions', description: '🛡️ ឆែកសិទ្ធិ Bot ក្នុងក្រុម VIP' },
  { command: 'start', description: '🎬 មើល UI ភ្ញៀវ' }
];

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
    timeZone: 'Asia/Phnom_Penh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatDateShort(date) {
  const d = new Date(date);
  return d.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Phnom_Penh'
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

function resolveWebAppUrl(config = {}) {
  const raw = String(config?.webAppUrl || '').trim();
  if (!raw) return null;
  if (!/^https:\/\/[^\s]+$/i.test(raw)) return null;
  return raw;
}

function buildAdminReplyKeyboard() {
  return {
    keyboard: [
      [{ text: ADMIN_KEYBOARD_BUTTONS.MEMBERS }, { text: ADMIN_KEYBOARD_BUTTONS.EXPIRING }],
      [{ text: ADMIN_KEYBOARD_BUTTONS.ADD_DAYS }, { text: ADMIN_KEYBOARD_BUTTONS.DB_STATS }],
      [{ text: ADMIN_KEYBOARD_BUTTONS.PERMISSIONS }, { text: ADMIN_KEYBOARD_BUTTONS.CUSTOMER_UI }]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}

function buildCustomerReplyKeyboard() {
  return {
    keyboard: [
      [{ text: CUSTOMER_KEYBOARD_BUTTONS.BUY_RENEW }, { text: CUSTOMER_KEYBOARD_BUTTONS.MY_STATUS }]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}

function buildMiniAppInlineKeyboard(config = {}) {
  const webAppUrl = resolveWebAppUrl(config);
  if (!webAppUrl) return undefined;
  return {
    inline_keyboard: [[{ text: WEBAPP_BUTTON_LABEL, web_app: { url: webAppUrl } }]]
  };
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

  const webAppUrl = resolveWebAppUrl(config);
  if (webAppUrl) {
    rows.push([{ text: WEBAPP_BUTTON_LABEL, web_app: { url: webAppUrl } }]);
  }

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
  if (action === 'members_page' && /^\d+$/.test(String(targetUserId || ''))) {
    const pageNum = Number.parseInt(targetUserId, 10);
    if (pageNum >= 1) {
      return { scope: 'admin', action: 'members_page', page: pageNum };
    }
  }
  if (action === 'add_days_page' && /^\d+$/.test(String(targetUserId || ''))) {
    const pageNum = Number.parseInt(targetUserId, 10);
    if (pageNum >= 1) {
      return { scope: 'admin', action: 'add_days_page', page: pageNum };
    }
  }
  if (action === 'add_days_pick' && targetUserId) {
    if (targetUserId === 'all') {
      return { scope: 'admin', action: 'add_days_pick', mode: 'all', targetUserId: 'all' };
    }
    if (/^\d+$/.test(targetUserId)) {
      return { scope: 'admin', action: 'add_days_pick', mode: 'user', targetUserId };
    }
  }
  if (action === 'add_days_set' && targetUserId && /^\d+$/.test(String(paymentId || ''))) {
    const days = Number.parseInt(paymentId, 10);
    if (days >= 1 && days <= 3650 && (targetUserId === 'all' || /^\d+$/.test(targetUserId))) {
      return {
        scope: 'admin',
        action: 'add_days_set',
        mode: targetUserId === 'all' ? 'all' : 'user',
        targetUserId,
        days
      };
    }
  }
  if (action === 'add_days_confirm' && /^\d+$/.test(String(targetUserId || '')) && /^\d+$/.test(String(paymentId || ''))) {
    const days = Number.parseInt(paymentId, 10);
    if (days >= 1 && days <= 3650) {
      return { scope: 'admin', action: 'add_days_confirm', targetUserId, days };
    }
  }
  if (action === 'add_days_all_confirm' && /^\d+$/.test(String(targetUserId || ''))) {
    const days = Number.parseInt(targetUserId, 10);
    if (days >= 1 && days <= 3650) {
      return { scope: 'admin', action: 'add_days_all_confirm', days };
    }
  }
  if (raw === 'add_days_all_cancel' || raw === 'add_days_cancel') {
    return { scope: 'admin', action: 'add_days_cancel' };
  }
  if (raw === 'cancel_drama_request') {
    return { scope: 'user', action: 'cancel_drama_request' };
  }
  if (action === 'dr_status' && targetUserId && paymentId) {
    const cleanStatus = String(paymentId).trim().toLowerCase();
    if (DRAMA_REQUEST_STATUS_LABELS[cleanStatus]) {
      return {
        scope: 'admin',
        action: 'drama_request_status',
        requestId: targetUserId,
        status: cleanStatus
      };
    }
  }
  return { scope: 'unknown', action: '' };
}

function formatMemberHandle(user) {
  if (user?.username) {
    const clean = String(user.username).replace(/^@+/, '').trim();
    if (clean) return `@${escapeHTML(clean)}`;
  }
  return `<code>${escapeHTML(String(user?.userId || ''))}</code>`;
}

function buildAdminMembersPageView({ users = [], page = 1, pageSize = 10, now = new Date() } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();

  const activeMembers = users
    .map(u => ({ user: u, expiresAt: getUserExpiresAt(u) }))
    .filter(item => item.user?.status === 'active' && item.expiresAt && item.expiresAt.getTime() > nowMs)
    .sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime());

  const total = activeMembers.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, Number.parseInt(page, 10) || 1), totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const pageItems = activeMembers.slice(startIdx, startIdx + pageSize);

  if (total === 0) {
    return {
      page: 1,
      totalPages: 1,
      total: 0,
      text: `👥 <b>បញ្ជីសមាជិក VIP សកម្ម (0 នាក់)</b>\n\n<blockquote>មិនទាន់មានសមាជិក VIP សកម្មនៅឡើយទេ។</blockquote>`,
      reply_markup: undefined
    };
  }

  const lines = pageItems.map((item, idx) => {
    const num = startIdx + idx + 1;
    const displayName = escapeHTML(item.user.name || `User ${item.user.userId}`);
    const handle = formatMemberHandle(item.user);
    const expiryDate = formatDateShort(item.expiresAt);
    const daysLeft = Math.max(1, Math.ceil((item.expiresAt.getTime() - nowMs) / 86400000));
    return `${num}. <b>${displayName}</b> (${handle}) — <code>${expiryDate}</code> (សល់ <b>${daysLeft} ថ្ងៃ</b>)`;
  });

  const navRow = [];
  if (safePage > 1) {
    navRow.push({ text: '⬅️ មុន', callback_data: `members_page:${safePage - 1}` });
  }
  if (safePage < totalPages) {
    navRow.push({ text: 'បន្ទាប់ ➡️', callback_data: `members_page:${safePage + 1}` });
  }

  return {
    page: safePage,
    totalPages,
    total,
    text:
      `👥 <b>បញ្ជីសមាជិក VIP សកម្ម (${total} នាក់)</b>\n` +
      `<i>ទំព័រ ${safePage}/${totalPages} • តម្រៀបតាមថ្ងៃជិតផុតកំណត់ជាងគេ</i>\n\n` +
      `<blockquote>${lines.join('\n')}</blockquote>`,
    reply_markup: navRow.length > 0 ? { inline_keyboard: [navRow] } : undefined
  };
}

function buildExpiringSoonView({ users = [], windowDays = 7, now = new Date(), maxDisplay = 25 } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const cutoffMs = nowMs + windowDays * 86400000;

  const expiredPending = [];
  const expiringSoon = [];

  for (const u of users) {
    const exp = getUserExpiresAt(u);
    if (!exp) continue;
    const expMs = exp.getTime();
    if (u.status === 'expired_pending_action' || (u.status === 'active' && expMs <= nowMs)) {
      expiredPending.push({ user: u, expiresAt: exp });
    } else if (u.status === 'active' && expMs > nowMs && expMs <= cutoffMs) {
      expiringSoon.push({ user: u, expiresAt: exp });
    }
  }

  expiredPending.sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime());
  expiringSoon.sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime());

  const total = expiredPending.length + expiringSoon.length;
  const header =
    `⏰ <b>សមាជិកជិតផុតកំណត់ (${windowDays} ថ្ងៃខាងមុខ)</b>\n\n` +
    `<blockquote>🔴 ផុតកំណត់រង់ចាំ Admin៖ <b>${expiredPending.length} នាក់</b>\n` +
    `🟡 ជិតផុតក្នុង ${windowDays} ថ្ងៃ៖ <b>${expiringSoon.length} នាក់</b></blockquote>`;

  if (total === 0) {
    return {
      expiredPendingCount: 0,
      expiringSoonCount: 0,
      total: 0,
      text: `${header}\n\n✅ មិនមានសមាជិកផុតកំណត់ ឬជិតផុតកំណត់ក្នុង ${windowDays} ថ្ងៃខាងមុខទេ។`
    };
  }

  const combined = [
    ...expiredPending.map(item => ({ ...item, expired: true })),
    ...expiringSoon.map(item => ({ ...item, expired: false }))
  ];
  const shown = combined.slice(0, maxDisplay).map((item, idx) => {
    const displayName = escapeHTML(item.user.name || `User ${item.user.userId}`);
    const handle = formatMemberHandle(item.user);
    const expiryDate = formatDateShort(item.expiresAt);
    const badge = item.expired
      ? '🔴 ផុតកំណត់ហើយ'
      : `🟡 សល់ <b>${Math.max(1, Math.ceil((item.expiresAt.getTime() - nowMs) / 86400000))} ថ្ងៃ</b>`;
    return `${idx + 1}. <b>${displayName}</b> (${handle}) — <code>${expiryDate}</code> (${badge})`;
  });
  const overflowNote = combined.length > maxDisplay
    ? `\n<i>... និង ${combined.length - maxDisplay} នាក់ទៀត</i>`
    : '';

  return {
    expiredPendingCount: expiredPending.length,
    expiringSoonCount: expiringSoon.length,
    total,
    text: `${header}\n\n<blockquote>${shown.join('\n')}${overflowNote}</blockquote>`
  };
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

function buildAddDaysPickerView({ users = [], page = 1, pageSize = 8, now = new Date() } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();

  const entries = users
    .filter(u => u && u.userId)
    .map(u => {
      const expiresAt = getUserExpiresAt(u);
      const isActive = Boolean(u.status === 'active' && expiresAt && expiresAt.getTime() > nowMs);
      return { user: u, expiresAt, isActive };
    })
    .sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      const aMs = a.expiresAt ? a.expiresAt.getTime() : 0;
      const bMs = b.expiresAt ? b.expiresAt.getTime() : 0;
      return a.isActive ? aMs - bMs : bMs - aMs;
    });

  const activeCount = entries.filter(e => e.isActive).length;
  const total = entries.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, Number.parseInt(page, 10) || 1), totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const pageItems = entries.slice(startIdx, startIdx + pageSize);

  const rows = [];
  if (activeCount > 0) {
    rows.push([{
      text: `🎁 បន្ថែមឲ្យ VIP ទាំងអស់ (${activeCount} នាក់)`,
      callback_data: 'add_days_pick:all'
    }]);
  }

  for (const item of pageItems) {
    const u = item.user;
    const rawName = String(u.name || `User ${u.userId}`).replace(/\s+/g, ' ').trim();
    const shortName = rawName.length > 18 ? `${rawName.slice(0, 17)}…` : rawName;
    const handle = u.username ? ` @${String(u.username).replace(/^@+/, '').slice(0, 12)}` : '';
    const statusIcon = item.isActive ? '🟢' : '🔴';
    const daysTag = item.isActive && item.expiresAt
      ? `${Math.max(1, Math.ceil((item.expiresAt.getTime() - nowMs) / 86400000))}d`
      : 'Exp';
    rows.push([{
      text: `${statusIcon} ${shortName}${handle} (${daysTag})`,
      callback_data: `add_days_pick:${u.userId}`
    }]);
  }

  const navRow = [];
  if (safePage > 1) {
    navRow.push({ text: '⬅️ មុន', callback_data: `add_days_page:${safePage - 1}` });
  }
  if (safePage < totalPages) {
    navRow.push({ text: 'បន្ទាប់ ➡️', callback_data: `add_days_page:${safePage + 1}` });
  }
  if (navRow.length > 0) rows.push(navRow);

  rows.push([{ text: '❌ បិទ', callback_data: 'add_days_cancel' }]);

  const text = total === 0
    ? `➕ <b>បន្ថែមថ្ងៃ VIP</b>\n\n<blockquote>មិនទាន់មានសមាជិកក្នុង Database នៅឡើយទេ។</blockquote>`
    : `➕ <b>បន្ថែមថ្ងៃ VIP — ជ្រើសរើសសមាជិក</b>\n` +
      `<i>ទំព័រ ${safePage}/${totalPages} • Active: ${activeCount} នាក់ / សរុប: ${total} នាក់</i>\n\n` +
      `👇 ចុចជ្រើស <b>សមាជិកម្នាក់</b> ឬ <b>VIP ទាំងអស់</b> ខាងក្រោម៖`;

  return {
    page: safePage,
    totalPages,
    total,
    activeCount,
    text,
    reply_markup: { inline_keyboard: rows }
  };
}

function buildAddDaysPromptView({ mode = 'user', user = null, activeCount = 0, now = new Date() } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const targetKey = mode === 'all' ? 'all' : String(user?.userId || '');

  const quickRow = [
    { text: '+7 ថ្ងៃ', callback_data: `add_days_set:${targetKey}:7` },
    { text: '+15 ថ្ងៃ', callback_data: `add_days_set:${targetKey}:15` },
    { text: '+30 ថ្ងៃ', callback_data: `add_days_set:${targetKey}:30` }
  ];
  const controlRow = [
    { text: '⬅️ ជ្រើសម្តងទៀត', callback_data: 'add_days_page:1' },
    { text: '❌ បោះបង់', callback_data: 'add_days_cancel' }
  ];

  if (mode === 'all') {
    return {
      text:
        `🎁 <b>បន្ថែមថ្ងៃ VIP ឲ្យសមាជិកទាំងអស់</b>\n\n` +
        `<blockquote>👥 សមាជិក VIP សកម្ម៖ <b>${activeCount} នាក់</b></blockquote>\n\n` +
        `⌨️ <b>សូមវាយចំនួនថ្ងៃដែលចង់បន្ថែម</b> (ឧ. <code>15</code>) រួចផ្ញើមក Chat នេះ\n` +
        `ឬចុចប៊ូតុងរហ័សខាងក្រោម 👇`,
      reply_markup: { inline_keyboard: [quickRow, controlRow] }
    };
  }

  const displayName = escapeHTML(user?.name || `User ${targetKey}`);
  const handle = formatMemberHandle(user || { userId: targetKey });
  const exp = getUserExpiresAt(user);
  const isActive = Boolean(user?.status === 'active' && exp && exp.getTime() > nowDate.getTime());
  const expiryLine = exp
    ? `📅 ផុតកំណត់បច្ចុប្បន្ន៖ <code>${escapeHTML(formatDate(exp))}</code> ${isActive ? '(🟢 Active)' : '(🔴 Expired)'}`
    : `📅 ស្ថានភាព៖ <i>មិនទាន់មានថ្ងៃផុតកំណត់</i>`;

  return {
    text:
      `➕ <b>បន្ថែមថ្ងៃ VIP ឲ្យសមាជិក</b>\n\n` +
      `<blockquote>👤 សមាជិក៖ <b>${displayName}</b> (${handle})\n` +
      `🆔 User ID៖ <code>${escapeHTML(targetKey)}</code>\n` +
      `${expiryLine}</blockquote>\n\n` +
      `⌨️ <b>សូមវាយចំនួនថ្ងៃដែលចង់បន្ថែម</b> (ឧ. <code>15</code>) រួចផ្ញើមក Chat នេះ\n` +
      `ឬចុចប៊ូតុងរហ័សខាងក្រោម 👇`,
    reply_markup: { inline_keyboard: [quickRow, controlRow] }
  };
}

function buildAddDaysConfirmView({ mode = 'user', user = null, days = 15, activeCount = 0, now = new Date() } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const safeDays = Number.parseInt(String(days), 10);

  if (mode === 'all') {
    return {
      text:
        `🎁 <b>បញ្ជាក់ការបន្ថែមថ្ងៃ VIP ឲ្យសមាជិកទាំងអស់</b>\n\n` +
        `<blockquote>➕ ចំនួនថ្ងៃបន្ថែម៖ <b>+${safeDays} ថ្ងៃ</b>\n` +
        `👥 សមាជិក VIP សកម្ម៖ <b>${activeCount} នាក់</b>\n` +
        `📩 Bot នឹងផ្ញើសារជូនដំណឹងទៅសមាជិកម្នាក់ៗផងដែរ</blockquote>\n\n` +
        `តើអ្នកពិតជាចង់បន្ថែម <b>+${safeDays} ថ្ងៃ</b> ឲ្យសមាជិកទាំង <b>${activeCount} នាក់</b> មែនទេ?`,
      reply_markup: {
        inline_keyboard: [[
          { text: `✅ បញ្ជាក់ +${safeDays} ថ្ងៃ (${activeCount} នាក់)`, callback_data: `add_days_all_confirm:${safeDays}` },
          { text: '❌ បោះបង់', callback_data: 'add_days_cancel' }
        ]]
      }
    };
  }

  const userId = String(user?.userId || '');
  const displayName = escapeHTML(user?.name || `User ${userId}`);
  const handle = formatMemberHandle(user || { userId });
  const exp = getUserExpiresAt(user);
  const isActive = Boolean(user?.status === 'active' && exp && exp.getTime() > nowDate.getTime());
  const baseMs = isActive && exp ? exp.getTime() : nowDate.getTime();
  const previewNewExpiry = new Date(baseMs + safeDays * 86400000);
  const oldExpiryLine = exp
    ? `📆 ផុតកំណត់ចាស់៖ <code>${escapeHTML(formatDate(exp))}</code>\n`
    : '';

  return {
    text:
      `⚠️ <b>បញ្ជាក់ការបន្ថែមថ្ងៃ VIP</b>\n\n` +
      `<blockquote>👤 សមាជិក៖ <b>${displayName}</b> (${handle})\n` +
      `🆔 User ID៖ <code>${escapeHTML(userId)}</code>\n` +
      `➕ ចំនួនថ្ងៃបន្ថែម៖ <b>+${safeDays} ថ្ងៃ</b>\n` +
      `${oldExpiryLine}` +
      `📅 ផុតកំណត់ថ្មី៖ <b>${escapeHTML(formatDate(previewNewExpiry))}</b></blockquote>\n\n` +
      `សូមចុច <b>✅ បញ្ជាក់</b> ដើម្បីអនុវត្ត ឬ <b>❌ បោះបង់</b>៖`,
    reply_markup: {
      inline_keyboard: [[
        { text: `✅ បញ្ជាក់ +${safeDays} ថ្ងៃ`, callback_data: `add_days_confirm:${userId}:${safeDays}` },
        { text: '❌ បោះបង់', callback_data: 'add_days_cancel' }
      ]]
    }
  };
}

const DRAMA_REQUEST_STATUS_LABELS = {
  pending: 'កំពុងរង់ចាំ',
  approved: 'អនុម័ត',
  done: 'រួចរាល់',
  rejected: 'បដិសេធ'
};

const DRAMA_REQUEST_STATUS_EMOJI = {
  pending: '⏳',
  approved: '✅',
  done: '🎬',
  rejected: '❌'
};

function getDramaRequestStatusLabel(status) {
  const key = String(status || 'pending').trim().toLowerCase();
  return DRAMA_REQUEST_STATUS_LABELS[key] || DRAMA_REQUEST_STATUS_LABELS.pending;
}

function buildAdminDramaRequestKeyboard(requestId) {
  const cleanId = String(requestId || '').trim();
  return {
    inline_keyboard: [
      [
        { text: '✅ អនុម័ត', callback_data: `dr_status:${cleanId}:approved` },
        { text: '🎬 រួចរាល់', callback_data: `dr_status:${cleanId}:done` },
        { text: '❌ បដិសេធ', callback_data: `dr_status:${cleanId}:rejected` }
      ]
    ]
  };
}

function buildAdminDramaRequestCard(request = {}) {
  const displayName = escapeHTML(request.name || `User ${request.userId || ''}`);
  const usernameText = request.username
    ? `@${escapeHTML(String(request.username).replace(/^@+/, ''))}`
    : 'គ្មាន';
  const userIdText = escapeHTML(String(request.userId || ''));
  const titleText = escapeHTML(request.title || '');
  const linkLine = request.link ? `\n🔗 លីង៖ ${escapeHTML(request.link)}` : '';
  const noteLine = request.note ? `\n📝 កំណត់ចំណាំ៖ ${escapeHTML(request.note)}` : '';
  const statusKey = String(request.status || 'pending').toLowerCase();
  const statusEmoji = DRAMA_REQUEST_STATUS_EMOJI[statusKey] || '⏳';
  const statusLabel = getDramaRequestStatusLabel(statusKey);
  const timeLine = request.createdAt ? `\n📅 ម៉ោង៖ <b>${escapeHTML(formatDate(request.createdAt))}</b>` : '';

  const text =
    `🎬 <b>សំណើសុំរឿងថ្មី!</b>\n\n` +
    `<blockquote>👤 អ្នកសុំ៖ <b>${displayName}</b> (${usernameText})\n` +
    `🆔 User ID៖ <code>${userIdText}</code>\n` +
    `📺 ចំណងជើង៖ <b>${titleText}</b>${linkLine}${noteLine}${timeLine}\n` +
    `${statusEmoji} ស្ថានភាព៖ <b>${escapeHTML(statusLabel)}</b></blockquote>`;

  return {
    text,
    reply_markup: buildAdminDramaRequestKeyboard(request.id)
  };
}

function buildUserDramaRequestStatusMessage(request = {}) {
  const statusKey = String(request.status || 'pending').toLowerCase();
  const statusEmoji = DRAMA_REQUEST_STATUS_EMOJI[statusKey] || '⏳';
  const statusLabel = getDramaRequestStatusLabel(statusKey);
  const titleText = escapeHTML(request.title || '');

  let detailLine = 'សំណើរឿងរបស់អ្នកត្រូវបានធ្វើបច្ចុប្បន្នភាព។';
  if (statusKey === 'approved') {
    detailLine = 'Admin បានអនុម័តសំណើរឿងរបស់អ្នកហើយ យើងនឹងរៀបចំបង្ហោះជូនក្នុងពេលឆាប់ៗនេះ!';
  } else if (statusKey === 'done') {
    detailLine = 'រឿងដែលអ្នកបានសុំបានរួចរាល់ហើយ! សូមចូលទស្សនាក្នុងក្រុម VIP 🎬';
  } else if (statusKey === 'rejected') {
    detailLine = 'សុំអភ័យទោស សំណើរឿងនេះមិនត្រូវបានអនុម័តទេ។ អ្នកអាចសាកសុំរឿងផ្សេងទៀតបាន!';
  }

  return (
    `${statusEmoji} <b>បច្ចុប្បន្នភាពសំណើសុំរឿង</b>\n\n` +
    `<blockquote>📺 រឿង៖ <b>${titleText}</b>\n` +
    `📌 ស្ថានភាព៖ <b>${escapeHTML(statusLabel)}</b></blockquote>\n\n` +
    `${detailLine}`
  );
}

function buildAdminPaymentSubmitCaption({
  payment = {},
  plan = {},
  source = 'bot',
  now = new Date()
} = {}) {
  const userId = String(payment.userId || '').trim();
  const displayName = String(payment.name || '').trim() || (userId ? `User ${userId}` : 'សមាជិកថ្មី');
  const cleanUsername = String(payment.username || '').trim().replace(/^@+/, '');
  const usernameDisplay = cleanUsername ? `@${escapeHTML(cleanUsername)}` : 'គ្មាន';
  const planTitle = String(plan.title || payment.planTitle || 'Dragon Town VIP').trim();
  const planDays = Number(plan.days || payment.planDays || 30);
  const amountUsd = String(plan.priceUsd || payment.planPriceUsd || '1.00').trim().replace(/^\$/, '');
  const timestamp = payment.requestedAt || payment.createdAt || now;
  const header = source === 'webapp'
    ? '📩 <b>សំណើបង់ប្រាក់ VIP ថ្មី (Mini App)!</b>'
    : '📩 <b>សំណើបង់ប្រាក់ VIP ថ្មី!</b>';
  const trxLine = payment.transactionId
    ? `\n🧾 Trx. ID៖ <code>${escapeHTML(String(payment.transactionId).trim())}</code>`
    : '';
  const hashLine = payment.imageHash
    ? `\n🔐 SHA-256៖ <code>${escapeHTML(String(payment.imageHash).slice(0, 12))}...</code>`
    : '';

  return (
    `${header}\n\n` +
    `👤 ឈ្មោះ៖ <b>${escapeHTML(displayName)}</b>\n` +
    `🔗 Username៖ ${usernameDisplay}\n` +
    `🆔 User ID៖ <code>${escapeHTML(userId)}</code>\n` +
    `💎 កញ្ចប់៖ <b>${escapeHTML(planTitle)} (${planDays} ថ្ងៃ)</b>\n` +
    `💵 ចំនួនទឹកប្រាក់៖ <b>$${escapeHTML(amountUsd)}</b>\n` +
    `📅 ម៉ោង៖ <b>${escapeHTML(formatDate(timestamp))}</b>\n` +
    `📌 ស្ថានភាព៖ <b>⏳ កំពុងរង់ចាំ (Pending)</b>` +
    `${trxLine}${hashLine}`
  );
}

function buildAdminPaymentApprovedMessage({
  payment = {},
  plan = {},
  expiresAt = null,
  source = 'manual',
  approvedByName = '',
  now = new Date()
} = {}) {
  const userId = String(payment.userId || '').trim();
  const displayName = String(payment.name || '').trim() || (userId ? `User ${userId}` : 'សមាជិក VIP');
  const cleanUsername = String(payment.username || '').trim().replace(/^@+/, '');
  const usernameDisplay = cleanUsername ? `@${escapeHTML(cleanUsername)}` : 'គ្មាន';
  const planTitle = String(plan.title || payment.planTitle || 'Dragon Town VIP').trim();
  const planDays = Number(plan.days || payment.approvedDays || payment.planDays || 30);
  const amountUsd = String(plan.priceUsd || payment.planPriceUsd || '1.00').trim().replace(/^\$/, '');
  const timestamp = now || payment.reviewedAt || payment.approvedAt || new Date();
  const statusText = source === 'bakong_md5'
    ? '✅ អនុម័តស្វ័យប្រវត្តិ Bakong (Approved)'
    : '✅ អនុម័តរួចរាល់ (Approved)';
  const expiryLine = expiresAt
    ? `\n⏳ ផុតកំណត់៖ <b>${escapeHTML(formatDate(expiresAt))}</b>`
    : '';
  const trxLine = payment.transactionId
    ? `\n🧾 Trx. ID៖ <code>${escapeHTML(String(payment.transactionId).trim())}</code>`
    : '';
  const approverClean = String(approvedByName || '').trim();
  const approverLine = approverClean
    ? `\n🛡️ អនុម័តដោយ៖ <b>${escapeHTML(approverClean)}</b>`
    : '';

  return (
    `✅ <b>ការបង់ប្រាក់ VIP ត្រូវបានអនុម័ត!</b>\n\n` +
    `<blockquote>👤 ឈ្មោះ៖ <b>${escapeHTML(displayName)}</b>\n` +
    `🔗 Username៖ ${usernameDisplay}\n` +
    `🆔 User ID៖ <code>${escapeHTML(userId)}</code>\n` +
    `💎 កញ្ចប់៖ <b>${escapeHTML(planTitle)} (${planDays} ថ្ងៃ)</b>\n` +
    `💵 ចំនួនទឹកប្រាក់៖ <b>$${escapeHTML(amountUsd)}</b>\n` +
    `📅 ម៉ោង៖ <b>${escapeHTML(formatDate(timestamp))}</b>\n` +
    `📌 ស្ថានភាព៖ <b>${statusText}</b>${expiryLine}${trxLine}${approverLine}</blockquote>`
  );
}

module.exports = {
  DEFAULT_PLAN_ID,
  DUPLICATE_RECEIPT_MESSAGE,
  WEBAPP_BUTTON_LABEL,
  ADMIN_KEYBOARD_BUTTONS,
  CUSTOMER_KEYBOARD_BUTTONS,
  DEFAULT_MENU_COMMANDS,
  ADMIN_MENU_COMMANDS,
  escapeHTML,
  formatDate,
  formatDateShort,
  normalizeAccountNumber,
  formatShortUsd,
  formatFullUsd,
  getPlans,
  resolvePlan,
  resolveAdminContactUrl,
  resolveWebAppUrl,
  buildContactAdminKeyboard,
  buildRenewVipKeyboard,
  buildAdminReplyKeyboard,
  buildCustomerReplyKeyboard,
  buildMiniAppInlineKeyboard,
  buildWelcomeCaption,
  buildWelcomeKeyboard,
  buildAdminApprovalKeyboard,
  buildAdminPaymentSubmitCaption,
  buildAdminPaymentApprovedMessage,
  getUserExpiresAt,
  computeStackedSubscription,
  buildVipStatusView,
  buildPaymentReceivedView,
  buildExpiredUserNoticeText,
  buildAdminExpiryAlertCard,
  buildAdminMembersPageView,
  buildExpiringSoonView,
  buildAddDaysPickerView,
  buildAddDaysPromptView,
  buildAddDaysConfirmView,
  DRAMA_REQUEST_STATUS_LABELS,
  getDramaRequestStatusLabel,
  buildAdminDramaRequestKeyboard,
  buildAdminDramaRequestCard,
  buildUserDramaRequestStatusMessage,
  classifyCallbackAction
};
