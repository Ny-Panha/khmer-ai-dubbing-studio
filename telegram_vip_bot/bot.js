require('dotenv').config();
const dns = require('dns');
const net = require('net');
if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}
if (typeof net.setDefaultAutoSelectFamily === 'function') {
  net.setDefaultAutoSelectFamily(false);
}
const TelegramBot = require('node-telegram-bot-api');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { seedLegacyVipsOnce } = require('./legacyVipSeed');
const {
  DEFAULT_PLAN_ID,
  DUPLICATE_RECEIPT_MESSAGE,
  WEBAPP_BUTTON_LABEL,
  ADMIN_KEYBOARD_BUTTONS,
  CUSTOMER_KEYBOARD_BUTTONS,
  DEFAULT_MENU_COMMANDS,
  ADMIN_MENU_COMMANDS,
  escapeHTML,
  formatDate,
  normalizeAccountNumber,
  getPlans,
  resolvePlan,
  resolveAdminContactUrl,
  resolveWebAppUrl,
  buildContactAdminKeyboard,
  buildAdminReplyKeyboard,
  buildCustomerReplyKeyboard,
  buildMiniAppInlineKeyboard,
  buildWelcomeCaption,
  buildWelcomeKeyboard,
  buildAdminApprovalKeyboard,
  buildAdminPaymentSubmitCaption,
  computeStackedSubscription,
  buildVipStatusView,
  buildPaymentReceivedView,
  buildAdminMembersPageView,
  buildExpiringSoonView,
  buildAddDaysPickerView,
  buildAddDaysPromptView,
  buildAddDaysConfirmView,
  buildAdminDramaRequestCard,
  getDramaRequestStatusLabel,
  classifyCallbackAction
} = require('./ui');
const {
  DEFAULT_WEBAPP_HOST,
  resolveWebAppPort,
  resolveWebAppUrlFromEnv,
  parseAdminIdSet,
  resolveAdminNotifyChatIds,
  notifyAdminsNewDramaRequest,
  notifyAdminsPaymentSubmitted,
  notifyAdminsPaymentApproved,
  updateAdminSubmittedPaymentMessages,
  notifyUserDramaRequestStatus,
  createWebAppServer
} = require('./webappServer');
const {
  DEFAULT_BAKONG_API_URL,
  sha256Buffer,
  extractTransactionIdFromText,
  verifyBakongPaidAmount,
  downloadTelegramPhotoBuffer,
  extractTransactionIdWithGemini,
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

const token = process.env.BOT_TOKEN;
if (!token) {
  console.error('❌ Error: BOT_TOKEN is missing in .env!');
  process.exit(1);
}

// Create Bot instance with polling and explicit IPv4 transport (prevents Node 20+/24 EFATAL AggregateError on Render)
const bot = new TelegramBot(token, {
  polling: true,
  request: {
    family: 4,
    agentOptions: {
      keepAlive: true,
      family: 4
    }
  }
});

// Configuration variables
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID ? String(process.env.ADMIN_CHAT_ID).trim() : null;
const ADMIN_ID = process.env.ADMIN_ID ? String(process.env.ADMIN_ID).trim() : null;
const ADMIN_IDS_RAW = process.env.ADMIN_IDS ? String(process.env.ADMIN_IDS).trim() : '';
const ADMIN_ID_SET = parseAdminIdSet({ adminChatId: ADMIN_CHAT_ID, adminId: ADMIN_ID, adminIds: ADMIN_IDS_RAW });
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'ny_panha').trim().replace(/^@/, '');
const WEBAPP_PORT = resolveWebAppPort(process.env);
const WEBAPP_URL = resolveWebAppUrlFromEnv(process.env);
let VIP_CHANNEL_ID = process.env.VIP_CHANNEL_ID ? String(process.env.VIP_CHANNEL_ID).trim() : null;
const BRAND_NAME = (process.env.BRAND_NAME || 'Dragon Town VIP').trim();
const PLAN_NAME = (process.env.PLAN_NAME || `${BRAND_NAME} — 1 ខែ`).trim();
const PRICE_USD = (process.env.SUBSCRIPTION_PRICE_USD || '1.00').trim();
const PRICE_3M_USD = (process.env.SUBSCRIPTION_PRICE_3M_USD || '2.50').trim();
const PRICE_6M_USD = (process.env.SUBSCRIPTION_PRICE_6M_USD || '4.50').trim();
const PRICE_KHR = (process.env.SUBSCRIPTION_PRICE_KHR || '').trim();
const DURATION_DAYS = parseInt(process.env.SUBSCRIPTION_DAYS || '30', 10);
const BANK_NAME = (process.env.BANK_NAME || 'ABA Bank').trim();
const ACCOUNT_NAME = (process.env.ACCOUNT_NAME || 'NY PANHA').trim();
const ACCOUNT_USD = normalizeAccountNumber(process.env.ACCOUNT_USD || '007830386');
const ACCOUNT_KHR = normalizeAccountNumber(process.env.ACCOUNT_KHR || '');
const KHQR_IMAGE_1M = (process.env.KHQR_IMAGE_1M || process.env.KHQR_IMAGE_PATH || '').trim() || 'assets/1$.png';
const KHQR_IMAGE_3M = (process.env.KHQR_IMAGE_3M || '').trim() || 'assets/2.5$.png';
const KHQR_IMAGE_6M = (process.env.KHQR_IMAGE_6M || '').trim() || 'assets/4.5$.png';

// Optional Bakong Open API & Receipt OCR configuration
const BAKONG_API_TOKEN = (process.env.BAKONG_API_TOKEN || '').trim();
const BAKONG_API_URL = (process.env.BAKONG_API_URL || DEFAULT_BAKONG_API_URL).trim();
const BAKONG_ACCOUNT_ID = (process.env.BAKONG_ACCOUNT_ID || '').trim();
const BAKONG_MERCHANT_CITY = (process.env.BAKONG_MERCHANT_CITY || 'Phnom Penh').trim();
const HAS_BAKONG_API = Boolean(BAKONG_API_TOKEN && BAKONG_ACCOUNT_ID);
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const AUTO_KICK_ON_EXPIRY = String(process.env.AUTO_KICK_ON_EXPIRY || '').trim().toLowerCase() === 'true';

const UI_CONFIG = {
  brandName: BRAND_NAME,
  planName: PLAN_NAME,
  priceUsd: PRICE_USD,
  price1m: PRICE_USD,
  price3m: PRICE_3M_USD,
  price6m: PRICE_6M_USD,
  priceKhr: PRICE_KHR,
  durationDays: DURATION_DAYS,
  bankName: BANK_NAME,
  accountName: ACCOUNT_NAME,
  accountUsd: ACCOUNT_USD,
  accountKhr: ACCOUNT_KHR,
  adminUsername: ADMIN_USERNAME,
  adminChatId: ADMIN_CHAT_ID,
  webAppUrl: WEBAPP_URL,
  khqrImage1m: KHQR_IMAGE_1M,
  khqrImage3m: KHQR_IMAGE_3M,
  khqrImage6m: KHQR_IMAGE_6M
};

// Cache Telegram file_id per QR file path so in-place plan switching is instant (<150ms)
const qrFileIdCache = new Map();
const activeBakongPollers = new Map();
const pendingAdminAddDays = new Map();
const pendingDramaRequestSessions = new Map();
const ADD_DAYS_SESSION_TTL_MS = 10 * 60 * 1000;
const DRAMA_REQUEST_SESSION_TTL_MS = 10 * 60 * 1000;
let isExpirySweepRunning = false;

function isAdminActor(from) {
  if (!from) return false;
  if (ADMIN_ID_SET.size > 0) {
    return ADMIN_ID_SET.has(String(from.id));
  }
  return Boolean(ADMIN_USERNAME && from.username && from.username.toLowerCase() === ADMIN_USERNAME.toLowerCase());
}

function resolvePlanKhqrPath(plan) {
  const configured = path.resolve(__dirname, plan.imagePath);
  if (fs.existsSync(configured)) return configured;

  // Backward compatibility ONLY for the 1-month plan (never serve $1 QR for 3m/6m plans).
  if (plan.id === '1m') {
    const fallbacks = ['assets/1$.png', 'assets/khqr.png', 'assets/khqr.jpg'];
    for (const rel of fallbacks) {
      const candidate = path.resolve(__dirname, rel);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function cachePhotoFileId(filePath, message) {
  const photos = message && Array.isArray(message.photo) ? message.photo : null;
  if (photos && photos.length > 0) {
    qrFileIdCache.set(filePath, photos[photos.length - 1].file_id);
  }
}

console.log('🤖 Dragon Town Member Bot is running...');
console.log(`📌 DB Path: ${db.getDbPath()}`);
seedLegacyVipsOnce({ db, logger: console });
console.log(`📌 Admin Chat ID: ${ADMIN_CHAT_ID || 'NOT SET'}`);
console.log(`📌 Admin Notify Chat IDs: ${resolveAdminNotifyChatIds({ adminChatId: ADMIN_CHAT_ID, adminIdSet: ADMIN_ID_SET }).join(', ') || 'NOT SET'}`);
console.log(`📌 Admin Contact: ${resolveAdminContactUrl(UI_CONFIG) || 'NOT SET'}`);
console.log(`📌 VIP Channel ID: ${VIP_CHANNEL_ID || 'NOT SET'}`);
console.log(`📌 Bakong Auto-Verify: ${HAS_BAKONG_API ? 'ENABLED' : 'Manual Admin Approval Mode'}`);
console.log(`📌 Expiry Mode: ${AUTO_KICK_ON_EXPIRY ? 'AUTO-KICK (ban+unban)' : 'Admin-Controlled Alert (Manual Kick)'}`);
console.log(`📌 Mini App URL: ${WEBAPP_URL || 'NOT SET (set WEBAPP_URL=https://... in .env to enable web_app button)'}`);

if (String(process.env.WEBAPP_DISABLED || '').trim().toLowerCase() !== 'true') {
  const webAppServer = createWebAppServer({
    db,
    bot,
    botToken: token,
    uiConfig: UI_CONFIG,
    vipChannelId: VIP_CHANNEL_ID,
    adminChatId: ADMIN_CHAT_ID,
    adminId: ADMIN_ID,
    adminIds: ADMIN_IDS_RAW,
    adminUsername: ADMIN_USERNAME,
    logger: console
  });
  webAppServer.on('error', (err) => {
    console.error(`⚠️ [Mini App] Failed to start server on port ${WEBAPP_PORT}:`, err.message);
  });
  webAppServer.listen(WEBAPP_PORT, DEFAULT_WEBAPP_HOST, () => {
    console.log(`📱 [Mini App] WebApp server listening on http://${DEFAULT_WEBAPP_HOST}:${WEBAPP_PORT}`);
  });
}
for (const plan of getPlans(UI_CONFIG)) {
  const resolved = resolvePlanKhqrPath(plan);
  console.log(`[KHQR] ${plan.id} ($${plan.priceUsd}): ${resolved ? `ready (${path.relative(__dirname, resolved)})` : `MISSING (${plan.imagePath})`}`);
}

async function syncBotMenuCommands() {
  try {
    if (!UI_CONFIG.botUsername && typeof bot.getMe === 'function') {
      const meInfo = await bot.getMe().catch(() => null);
      if (meInfo?.username) UI_CONFIG.botUsername = meInfo.username;
    }
    await bot.setMyCommands(DEFAULT_MENU_COMMANDS, { scope: { type: 'default' } });
    const adminChatIds = new Set(
      [...ADMIN_ID_SET].filter(id => /^-?\d+$/.test(id))
    );
    if (ADMIN_CHAT_ID && /^-?\d+$/.test(ADMIN_CHAT_ID)) {
      adminChatIds.add(ADMIN_CHAT_ID);
    }
    await Promise.all(
      [...adminChatIds].map(chatId =>
        bot.setMyCommands(ADMIN_MENU_COMMANDS, { scope: { type: 'chat', chat_id: chatId } })
          .catch(err => console.warn(`[MENU] Failed to sync admin menu for chat ${chatId}:`, err.message))
      )
    );
    if (WEBAPP_URL && typeof bot.setChatMenuButton === 'function') {
      await bot.setChatMenuButton({
        menu_button: {
          type: 'web_app',
          text: 'VIP App',
          web_app: { url: WEBAPP_URL }
        }
      });
      console.log('📌 [MENU] Chat Menu Button wired to VIP Mini App (with signed initData)');
    }
    console.log('📌 [MENU] Telegram Menu Commands synced (default + admin)');
  } catch (err) {
    console.warn('[MENU] Failed to sync Telegram Menu Commands:', err.message);
  }
}
syncBotMenuCommands();

async function createOneTimeInviteLink(targetUserId) {
  const expireUnix = Math.floor(Date.now() / 1000) + 86400; // 24 hours
  try {
    return await bot.createChatInviteLink(VIP_CHANNEL_ID, {
      member_limit: 1,
      expire_date: expireUnix,
      name: `VIP-${targetUserId}`
    });
  } catch (err) {
    if (err.response?.body?.parameters?.migrate_to_chat_id) {
      VIP_CHANNEL_ID = String(err.response.body.parameters.migrate_to_chat_id);
      console.log(`[AUTO-MIGRATE] Upgraded to Supergroup ID: ${VIP_CHANNEL_ID}`);
      return await bot.createChatInviteLink(VIP_CHANNEL_ID, {
        member_limit: 1,
        expire_date: expireUnix,
        name: `VIP-${targetUserId}`
      });
    }
    throw err;
  }
}

async function activateVipSubscription({
  targetUserId,
  plan,
  paymentId = null,
  memberName = null,
  memberUsername = null,
  transactionId = null,
  imageHash = null,
  fileUniqueId = null,
  provider = 'manual'
} = {}) {
  if (!VIP_CHANNEL_ID) {
    throw new Error('VIP_CHANNEL_ID មិនទាន់ដាក់ក្នុង .env ទេ!');
  }

  // Ensure user is unbanned if previously auto-kicked on expiry
  try {
    await bot.unbanChatMember(VIP_CHANNEL_ID, targetUserId, { only_if_banned: true });
  } catch {
    // Ignore if user was not banned
  }

  const inviteLinkObj = await createOneTimeInviteLink(targetUserId);
  const existingUser = db.getUser(targetUserId);
  const stacked = computeStackedSubscription({ existingUser, plan, now: new Date() });

  db.saveUser({
    userId: targetUserId,
    name: memberName || existingUser?.name || undefined,
    username: memberUsername || existingUser?.username || undefined,
    planId: stacked.planId,
    planName: stacked.planName,
    planDays: stacked.planDays,
    durationDays: stacked.durationDays,
    joinedAt: stacked.joinedAt,
    expiresAt: stacked.expiresAt,
    expiryDate: stacked.expiryDate,
    status: 'active',
    inviteLink: inviteLinkObj.invite_link,
    warned3d: false,
    reminderSent: false,
    adminNotifiedExpired: false
  });

  if (paymentId) {
    db.updatePayment(paymentId, {
      status: 'approved',
      approvedPlanId: plan.id,
      approvedDays: plan.days,
      planPriceUsd: plan.priceUsd,
      transactionId: transactionId || undefined,
      imageHash: imageHash || undefined
    });
  }

  if (paymentId || transactionId || imageHash || fileUniqueId) {
    db.recordVerifiedTransaction({
      paymentId: paymentId || `auto_${Date.now()}`,
      userId: targetUserId,
      transactionId,
      imageHash,
      fileUniqueId,
      provider
    });
  }

  const expiryDateObj = new Date(stacked.expiresAt);

  // Reward referrer if this buyer arrived via referral link
  if (typeof db.rewardReferralIfPending === 'function') {
    const settings = typeof db.getSettings === 'function' ? db.getSettings() : {};
    const bonusDays = Number(settings.referralBonusDays ?? 3);
    const refRes = db.rewardReferralIfPending(targetUserId, bonusDays);
    if (refRes.rewarded && refRes.referrerId) {
      await addDaysToUser({
        db,
        bot,
        target: refRes.referrerId,
        days: refRes.bonusDays,
        uiConfig: UI_CONFIG,
        notifyUser: true,
        logger: console,
        reason: `រង្វាន់ណែនាំមិត្ត (+${refRes.bonusDays} ថ្ងៃ)`,
        source: 'referral'
      }).catch(() => {});
    }
  }
  const stackNotice = stacked.stackedFromExisting
    ? `\n➕ <i>ថ្ងៃថ្មី (${plan.days} ថ្ងៃ) ត្រូវបានបូកបន្ថែមលើសុពលភាពចាស់រួចរាល់!</i>`
    : '';

  const congratText = `🎉 <b>សូមស្វាគមន៍មកកាន់ ${escapeHTML(plan.title)}!</b>\n\n` +
    `<blockquote>🌟 <b>សូមអរគុណសម្រាប់ការជាវសមាជិក VIP របស់យើងខ្ញុំ</b>\n` +
    `⌛ <b>សុពលភាព៖ ${escapeHTML(plan.label)} (${plan.days} ថ្ងៃ)</b>\n` +
    `📅 <b>ផុតកំណត់៖ ${formatDate(expiryDateObj)}</b>${stackNotice}</blockquote>\n\n` +
    `🔗 <b>Link ចូលក្រុម VIP (ប្រើបាន 1 នាក់ / 24 ម៉ោង)៖</b>\n` +
    `${inviteLinkObj.invite_link}\n\n` +
    `⚠️ <b>ចំណាំ៖</b> Link នេះសម្រាប់ប្រើតែ <b>1 នាក់ប៉ុណ្ណោះ</b> ហើយនឹងផុតសុពលភាពភ្លាមៗពេលចុចចូលរួច!`;

  await bot.sendMessage(targetUserId, congratText, { parse_mode: 'HTML' });

  const displayName = memberName || existingUser?.name || 'សមាជិកថ្មី';
  const generalText = `🎉 <b>សូមស្វាគមន៍មកកាន់ ${escapeHTML(plan.title)}!</b>\n\n` +
    `👤 <b>សមាជិក៖</b> ${escapeHTML(displayName)}\n` +
    `⌛ <b>រយៈពេលសមាជិក៖</b> ${escapeHTML(plan.label)} (${plan.days} ថ្ងៃ)\n` +
    `📅 <b>ផុតកំណត់នៅ៖</b> ${formatDate(expiryDateObj)}\n\n` +
    `✨ <b>សូមរីករាយជាមួយការចែករំលែក និងអត្ថប្រយោជន៍ VIP!</b> ✨`;

  await postToGeneralTopic(VIP_CHANNEL_ID, generalText);

  return {
    inviteLink: inviteLinkObj.invite_link,
    expiresAt: expiryDateObj,
    stackedFromExisting: stacked.stackedFromExisting
  };
}

async function sendPaymentCard(chatId, planId = DEFAULT_PLAN_ID) {
  const plan = resolvePlan(planId, UI_CONFIG);
  const khqrPath = resolvePlanKhqrPath(plan);
  const keyboard = buildWelcomeKeyboard(UI_CONFIG, {
    selectedPlanId: plan.id,
    hasBakongPoll: HAS_BAKONG_API
  });

  if (khqrPath) {
    try {
      const mediaSource = qrFileIdCache.get(khqrPath) || khqrPath;
      const sent = await bot.sendPhoto(chatId, mediaSource, {
        caption: buildWelcomeCaption(UI_CONFIG, { planId: plan.id, withPhoto: true }),
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
      cachePhotoFileId(khqrPath, sent);
      return;
    } catch (err) {
      if (qrFileIdCache.has(khqrPath)) {
        qrFileIdCache.delete(khqrPath);
        try {
          const sent = await bot.sendPhoto(chatId, khqrPath, {
            caption: buildWelcomeCaption(UI_CONFIG, { planId: plan.id, withPhoto: true }),
            parse_mode: 'HTML',
            reply_markup: keyboard
          });
          cachePhotoFileId(khqrPath, sent);
          return;
        } catch (retryErr) {
          console.warn(`[KHQR] sendPhoto retry failed (${plan.id}):`, retryErr.code || retryErr.message || 'unknown');
        }
      } else {
        console.warn(`[KHQR] sendPhoto failed (${plan.id}):`, err.code || err.message || 'unknown');
      }
    }
  } else {
    console.warn(`[KHQR] Image not found for plan ${plan.id}: ${plan.imagePath}`);
  }
  await bot.sendMessage(chatId, buildWelcomeCaption(UI_CONFIG, { planId: plan.id, withPhoto: false }), {
    parse_mode: 'HTML',
    reply_markup: keyboard
  });
}

async function switchPaymentCardPlan(query, planId) {
  const chatId = query.message?.chat?.id || query.from.id;
  const messageId = query.message?.message_id;
  const plan = resolvePlan(planId, UI_CONFIG);

  db.setSelectedPlan(query.from.id, plan.id);
  await bot.answerCallbackQuery(query.id, { text: `✅ កញ្ចប់ ${plan.label} (${plan.fullPrice})` });

  const khqrPath = resolvePlanKhqrPath(plan);
  const canEditPhotoInPlace = Boolean(khqrPath && messageId && Array.isArray(query.message?.photo));

  if (canEditPhotoInPlace) {
    const caption = buildWelcomeCaption(UI_CONFIG, { planId: plan.id, withPhoto: true });
    const replyMarkup = buildWelcomeKeyboard(UI_CONFIG, {
      selectedPlanId: plan.id,
      hasBakongPoll: HAS_BAKONG_API
    });
    const cachedFileId = qrFileIdCache.get(khqrPath);
    try {
      const edited = await bot.editMessageMedia(
        {
          type: 'photo',
          media: cachedFileId || `attach://${khqrPath}`,
          caption,
          parse_mode: 'HTML'
        },
        {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: replyMarkup
        }
      );
      cachePhotoFileId(khqrPath, edited);
      return;
    } catch (err) {
      const errMsg = String(err.message || '');
      if (errMsg.includes('message is not modified')) {
        return;
      }
      qrFileIdCache.delete(khqrPath);
      console.warn(`[KHQR] editMessageMedia fallback (${plan.id}):`, err.code || errMsg || 'unknown');
    }
  }

  await sendPaymentCard(chatId, plan.id);
}

async function sendVipStatus(chatId, userId, firstName = '') {
  const user = db.getUser(userId);
  const view = buildVipStatusView({
    user,
    hasPendingPayment: db.hasPendingPayment(userId),
    firstName,
    config: UI_CONFIG
  });
  const options = { parse_mode: 'HTML' };
  if (view.reply_markup) options.reply_markup = view.reply_markup;
  await bot.sendMessage(chatId, view.text, options);
}

// Helper: Post announcement to General Topic in VIP Group
async function postToGeneralTopic(chatId, text) {
  try {
    await bot.sendMessage(chatId, text, { message_thread_id: 1, parse_mode: 'HTML' });
  } catch {
    try {
      await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
    } catch (e) {
      console.warn('Could not post announcement to group:', e.message);
    }
  }
}

async function executeExpirySweep(source = 'cron') {
  if (isExpirySweepRunning) {
    return { skipped: true, reason: 'already_running' };
  }
  isExpirySweepRunning = true;
  try {
    console.log(`⏰ [VIP Expiry] Running expiry sweep (${source})...`);
    const sweepRes = await runExpirySweep({
      bot,
      db,
      vipChannelId: VIP_CHANNEL_ID,
      adminChatId: ADMIN_CHAT_ID,
      uiConfig: UI_CONFIG,
      autoKickOnExpiry: AUTO_KICK_ON_EXPIRY,
      logger: console
    });
    const pruneRes = db.pruneOldData();
    if (pruneRes.totalPruned > 0) {
      console.log(`🧹 [DB Prune] Cleaned ${pruneRes.totalPruned} expired records (payments=${pruneRes.prunedPayments}, sessions=${pruneRes.prunedBakongSessions}, locks=${pruneRes.prunedPendingLocks})`);
    }
    return sweepRes;
  } catch (err) {
    console.error(`[VIP Expiry] Sweep error (${source}):`, err.message);
    return { skipped: false, error: err.message };
  } finally {
    isExpirySweepRunning = false;
  }
}

async function handleBakongVerifyClick(query, planId) {
  const userId = query.from.id;
  const chatId = query.message?.chat?.id || userId;
  if (!HAS_BAKONG_API) {
    await bot.answerCallbackQuery(query.id, {
      text: 'សូមផ្ញើរូបវិក្កយបត្រ (Screenshot) មកក្នុង Chat នេះ!',
      show_alert: true
    });
    return;
  }

  const plan = resolvePlan(planId, UI_CONFIG);
  let session = db.getBakongSession(userId);
  if (!session || session.planId !== plan.id || (Date.now() - new Date(session.createdAt || 0).getTime()) > 15 * 60 * 1000) {
    const khqr = buildBakongDynamicKhqr({
      bakongAccountId: BAKONG_ACCOUNT_ID,
      merchantName: ACCOUNT_NAME,
      merchantCity: BAKONG_MERCHANT_CITY,
      amountUsd: plan.priceUsd,
      billNumber: `DT${userId}`.slice(0, 20),
      storeLabel: BRAND_NAME
    });
    if (!khqr) {
      await bot.answerCallbackQuery(query.id, { text: '⚠️ មិនអាចបង្កើត Bakong KHQR បានទេ!', show_alert: true });
      return;
    }
    session = db.saveBakongSession(userId, {
      planId: plan.id,
      amountUsd: plan.priceUsd,
      md5: khqr.md5,
      qrString: khqr.qrString,
      createdAt: new Date().toISOString()
    });
  }

  await bot.answerCallbackQuery(query.id, { text: '⚡ កំពុងផ្ទៀងផ្ទាត់ការបង់ប្រាក់ Bakong...' });

  const result = await checkBakongTransactionByMd5({
    md5: session.md5,
    token: BAKONG_API_TOKEN,
    apiUrl: BAKONG_API_URL
  });

  if (result.paid) {
    const amountCheck = verifyBakongPaidAmount({
      paidAmount: result.amount,
      paidCurrency: result.currency,
      expectedUsd: plan.priceUsd
    });
    if (!amountCheck.valid) {
      await bot.sendMessage(
        chatId,
        `⚠️ <b>ទឹកប្រាក់ Bakong មិនគ្រប់តាមកញ្ចប់ ${escapeHTML(plan.label)} ($${escapeHTML(plan.priceUsd)}) ទេ!</b>\nសូមផ្ញើ Screenshot មក Admin ត្រួតពិនិត្យដោយផ្ទាល់។`,
        { parse_mode: 'HTML', reply_markup: buildContactAdminKeyboard(UI_CONFIG) }
      );
      return;
    }

    const dup = db.findDuplicateTransaction({ transactionId: result.transactionId });
    if (dup.duplicate) {
      await bot.sendMessage(chatId, DUPLICATE_RECEIPT_MESSAGE, { parse_mode: 'HTML' });
      return;
    }

    const paymentId = `bakong_${Date.now()}`;
    const fullName = `${query.from.first_name || ''} ${query.from.last_name || ''}`.trim();
    try {
      const activation = await activateVipSubscription({
        targetUserId: userId,
        plan,
        paymentId,
        memberName: fullName,
        memberUsername: query.from.username || null,
        transactionId: result.transactionId,
        provider: 'bakong_md5'
      });
      db.clearBakongSession(userId);
      await notifyAdminsPaymentApproved({
        bot,
        adminChatId: ADMIN_CHAT_ID,
        adminIdSet: ADMIN_ID_SET,
        payment: {
          id: paymentId,
          userId,
          name: fullName,
          username: query.from.username || null,
          planId: plan.id,
          planTitle: plan.title,
          planDays: plan.days,
          planPriceUsd: plan.priceUsd,
          transactionId: result.transactionId
        },
        plan,
        expiresAt: activation.expiresAt,
        source: 'bakong_md5',
        now: new Date(),
        logger: console
      });
    } catch (err) {
      console.error('[Bakong] Auto-activation error:', err.message);
      await bot.sendMessage(chatId, '❌ មានបញ្ហាក្នុងការបង្កើត Link សូមទាក់ទង Admin!', {
        reply_markup: buildContactAdminKeyboard(UI_CONFIG)
      });
    }
    return;
  }

  // Start short background poll (every 5s up to 2 minutes) so user doesn't have to keep clicking
  if (!activeBakongPollers.has(String(userId))) {
    await bot.sendMessage(
      chatId,
      `⏳ <b>កំពុងរង់ចាំទឹកប្រាក់ Bakong KHQR...</b>\n\n` +
      `<blockquote>💎 កញ្ចប់៖ <b>${escapeHTML(plan.title)} ($${escapeHTML(plan.priceUsd)})</b>\n` +
      `🔑 Ref MD5៖ <code>${escapeHTML(session.md5)}</code></blockquote>\n\n` +
      `ប្រព័ន្ធនឹងផ្ទៀងផ្ទាត់ស្វ័យប្រវត្តិ (២ នាទី) ឬអ្នកអាចផ្ញើ Screenshot មក Chat នេះបានភ្លាមៗ!`,
      { parse_mode: 'HTML' }
    );

    let attempts = 0;
    const poller = setInterval(async () => {
      attempts++;
      const latestSession = db.getBakongSession(userId);
      if (!latestSession || attempts > 24) {
        clearInterval(poller);
        activeBakongPollers.delete(String(userId));
        return;
      }

      const pollRes = await checkBakongTransactionByMd5({
        md5: latestSession.md5,
        token: BAKONG_API_TOKEN,
        apiUrl: BAKONG_API_URL
      });

      if (pollRes.paid) {
        const targetPlan = resolvePlan(latestSession.planId, UI_CONFIG);
        const amountCheck = verifyBakongPaidAmount({
          paidAmount: pollRes.amount,
          paidCurrency: pollRes.currency,
          expectedUsd: targetPlan.priceUsd
        });
        if (!amountCheck.valid) {
          clearInterval(poller);
          activeBakongPollers.delete(String(userId));
          return;
        }

        clearInterval(poller);
        activeBakongPollers.delete(String(userId));
        const dup = db.findDuplicateTransaction({ transactionId: pollRes.transactionId });
        if (dup.duplicate) return;

        const fullName = `${query.from.first_name || ''} ${query.from.last_name || ''}`.trim();
        const paymentId = `bakong_${Date.now()}`;
        try {
          const activation = await activateVipSubscription({
            targetUserId: userId,
            plan: targetPlan,
            paymentId,
            memberName: fullName,
            memberUsername: query.from.username || null,
            transactionId: pollRes.transactionId,
            provider: 'bakong_md5'
          });
          db.clearBakongSession(userId);
          await notifyAdminsPaymentApproved({
            bot,
            adminChatId: ADMIN_CHAT_ID,
            adminIdSet: ADMIN_ID_SET,
            payment: {
              id: paymentId,
              userId,
              name: fullName,
              username: query.from.username || null,
              planId: targetPlan.id,
              planTitle: targetPlan.title,
              planDays: targetPlan.days,
              planPriceUsd: targetPlan.priceUsd,
              transactionId: pollRes.transactionId
            },
            plan: targetPlan,
            expiresAt: activation.expiresAt,
            source: 'bakong_md5',
            now: new Date(),
            logger: console
          });
        } catch (err) {
          console.error('[Bakong Poller] Activation failed:', err.message);
        }
      }
    }, 5000);
    if (typeof poller.unref === 'function') poller.unref();
    activeBakongPollers.set(String(userId), poller);
  }
}

async function handlePaymentReceiptSubmission({ msg, fileId, fileUniqueId, mimeType = 'image/jpeg' }) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const user = msg.from;

  // Quick pre-check before downloading file
  if (db.isSlipUsed(fileUniqueId)) {
    console.log(`[FRAUD PREVENTED] Duplicate file_unique_id rejected for user ${userId}`);
    const opts = { parse_mode: 'HTML' };
    const contactKb = buildContactAdminKeyboard(UI_CONFIG);
    if (contactKb) opts.reply_markup = contactKb;
    return bot.sendMessage(chatId, DUPLICATE_RECEIPT_MESSAGE, opts);
  }

  // Prevent spamming while user already has a pending payment
  if (db.hasPendingPayment(userId)) {
    const pendingOpts = { parse_mode: 'HTML' };
    const contactKb = buildContactAdminKeyboard(UI_CONFIG);
    if (contactKb) pendingOpts.reply_markup = contactKb;
    return bot.sendMessage(
      chatId,
      `⏳ <b>អ្នកមានសំណើមួយកំពុងស្ថិតក្នុងការត្រួតពិនិត្យរួចហើយ!</b>\n\n` +
      `សូមមេត្តារង់ចាំ Admin ពិនិត្យ (១–៥ នាទី) ប្រព័ន្ធនឹងផ្ញើ Link ជូនភ្លាមៗនៅពេលបាន Approve។ មិនចាំបាច់ផ្ញើរូបភាពដដែលៗច្រើនដងទេ។`,
      pendingOpts
    );
  }

  // Download receipt image & compute SHA-256 hash + optional Trx. ID extraction
  let imageHash = null;
  let transactionId = extractTransactionIdFromText(msg.caption);

  try {
    const photoBuffer = await downloadTelegramPhotoBuffer({ bot, fileId });
    imageHash = sha256Buffer(photoBuffer);
    if (!transactionId && GEMINI_API_KEY && photoBuffer) {
      transactionId = await extractTransactionIdWithGemini({
        buffer: photoBuffer,
        mimeType,
        apiKey: GEMINI_API_KEY
      });
    }
  } catch (err) {
    console.warn(`[Receipt Hash] Could not download/hash photo for user ${userId}: ${err.message}`);
  }

  // Check unique constraints on BOTH image_hash and transaction_id
  const duplicateCheck = db.findDuplicateTransaction({
    transactionId,
    imageHash,
    fileUniqueId
  });
  if (duplicateCheck.duplicate) {
    console.log(`[FRAUD PREVENTED] Duplicate ${duplicateCheck.reason} rejected for user ${userId} (${user.first_name})`);
    const duplicateOpts = { parse_mode: 'HTML' };
    const contactKb = buildContactAdminKeyboard(UI_CONFIG);
    if (contactKb) duplicateOpts.reply_markup = contactKb;
    return bot.sendMessage(chatId, DUPLICATE_RECEIPT_MESSAGE, duplicateOpts);
  }

  const paymentId = `pay_${Date.now()}`;
  const nowDate = new Date();
  const selectedPlan = resolvePlan(db.getSelectedPlan(userId), UI_CONFIG);
  const fullName = `${user.first_name || ''} ${user.last_name || ''}`.trim();
  const adminCaption = buildAdminPaymentSubmitCaption({
    payment: {
      id: paymentId,
      userId,
      name: fullName,
      username: user.username || null,
      planId: selectedPlan.id,
      planTitle: selectedPlan.title,
      planDays: selectedPlan.days,
      planPriceUsd: selectedPlan.priceUsd,
      transactionId: transactionId || null,
      imageHash: imageHash || null,
      requestedAt: nowDate.toISOString()
    },
    plan: selectedPlan,
    source: 'bot',
    now: nowDate
  });

  // Persist payment record & duplicate locks BEFORE sending confirmation or forwarding to Admin
  const savedPayment = db.savePendingPayment({
    id: paymentId,
    userId: userId,
    name: fullName,
    username: user.username || null,
    planId: selectedPlan.id,
    planTitle: selectedPlan.title,
    planDays: selectedPlan.days,
    planPriceUsd: selectedPlan.priceUsd,
    transactionId: transactionId || null,
    imageHash: imageHash || null,
    photoFileId: fileId,
    fileUniqueId: fileUniqueId,
    adminMessageId: null,
    adminMessageType: null,
    adminMessageIds: {},
    adminCaption: adminCaption
  });

  // Notify User (non-fatal so Admin chat notification still delivers even on transient user DM failure)
  const receivedView = buildPaymentReceivedView(UI_CONFIG, {
    planId: selectedPlan.id,
    transactionId
  });
  try {
    await bot.sendMessage(chatId, receivedView.text, {
      parse_mode: 'HTML',
      reply_markup: receivedView.reply_markup
    });
  } catch (userNotifyErr) {
    console.warn(`[Receipt] Failed to send received confirmation to user ${userId}: ${userNotifyErr.message}`);
  }

  // Forward slip to Admin chat(s) with retry + text fallback for 1-Click Approval
  const notifyRes = await notifyAdminsPaymentSubmitted({
    bot,
    adminChatId: ADMIN_CHAT_ID,
    adminIdSet: ADMIN_ID_SET,
    payment: savedPayment,
    plan: selectedPlan,
    photoSource: fileId,
    uiConfig: UI_CONFIG,
    source: 'bot',
    now: nowDate,
    logger: console
  });
  if (notifyRes.primaryMessageId || Object.keys(notifyRes.adminMessageIds).length > 0) {
    db.updatePayment(paymentId, {
      adminMessageId: notifyRes.primaryMessageId || undefined,
      adminMessageType: notifyRes.primaryMessageType || undefined,
      adminMessageIds: Object.keys(notifyRes.adminMessageIds).length > 0 ? notifyRes.adminMessageIds : undefined
    });
  }
}

// Global polling error logger
bot.on('polling_error', (error) => {
  console.error('Polling error:', error.code, error.message);
});

// -------------------------------------------------------------
// 1. /myid and /getid command
// -------------------------------------------------------------
bot.onText(/\/(myid|getid|id)/i, async (msg) => {
  const chatId = msg.chat.id;
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup' || msg.chat.type === 'channel';

  try {
    if (isGroup) {
      const groupText = `📍 <b>Group / Channel Info:</b>\n\n` +
        `- Title: <b>${escapeHTML(msg.chat.title)}</b>\n` +
        `- <b>Chat ID:</b> <code>${chatId}</code>\n\n` +
        `👉 Copy Chat ID នេះយកទៅដាក់ក្នុង <code>VIP_CHANNEL_ID</code> នៃ file <code>.env</code>!`;

      await bot.sendMessage(chatId, groupText, { parse_mode: 'HTML' });
    } else {
      const userText = `👤 <b>ព័ត៌មានគណនីរបស់អ្នក:</b>\n\n` +
        `- Name: <b>${escapeHTML(msg.from.first_name || '')} ${escapeHTML(msg.from.last_name || '')}</b>\n` +
        `- Username: @${escapeHTML(msg.from.username || 'គ្មាន')}\n` +
        `- <b>User ID:</b> <code>${msg.from.id}</code>\n\n` +
        `👉 Copy User ID នេះយកទៅដាក់ក្នុង <code>ADMIN_CHAT_ID</code> នៃ file <code>.env</code>!`;

      await bot.sendMessage(chatId, userText, { parse_mode: 'HTML' });
    }
  } catch (err) {
    console.error('Error in /myid:', err.message);
  }
});

// -------------------------------------------------------------
// 2. /start command
// -------------------------------------------------------------
bot.onText(/\/start(?:\s+(.+))?/, async (msg, match) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const isAdmin = isAdminActor(msg.from);
  const startPayload = match?.[1] ? String(match[1]).trim() : '';
  if (startPayload.startsWith('ref_') && typeof db.recordReferral === 'function') {
    const referrerId = startPayload.slice(4).trim();
    db.recordReferral({ referrerId, referredUserId: userId });
  }
  const user = db.getUser(userId);
  const existingExpiry = user ? new Date(user.expiresAt || user.expiryDate || 0) : null;

  try {
    if (msg.chat.type !== 'private') {
      return;
    }

    const dockText = isAdmin
      ? `🎛 <b>Admin Menu Ready!</b> ប្រើប៊ូតុងខាងក្រោមសម្រាប់គ្រប់គ្រង និងមើល UI ភ្ញៀវ 👇`
      : `👋 <b>សូមស្វាគមន៍មកកាន់ ${escapeHTML(BRAND_NAME)}!</b>\nប្រើប៊ូតុងខាងក្រោមដើម្បីទិញ ឬពិនិត្យស្ថានភាព VIP បានគ្រប់ពេល 👇`;
    await bot.sendMessage(chatId, dockText, {
      parse_mode: 'HTML',
      reply_markup: isAdmin ? buildAdminReplyKeyboard(UI_CONFIG) : buildCustomerReplyKeyboard(UI_CONFIG)
    });

    if (user && user.status === 'active' && existingExpiry && existingExpiry > new Date()) {
      await sendVipStatus(chatId, userId, msg.from.first_name || '');
      return;
    }

    const selectedPlanId = db.getSelectedPlan(userId) || DEFAULT_PLAN_ID;
    await sendPaymentCard(chatId, selectedPlanId);
  } catch (err) {
    console.error('Error in /start:', err.message);
  }
});

// -------------------------------------------------------------
// 3. /status command
// -------------------------------------------------------------
bot.onText(/\/status/, async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  try {
    await sendVipStatus(chatId, userId, msg.from.first_name || '');
  } catch (err) {
    console.error('Error in /status:', err.message);
  }
});

// -------------------------------------------------------------
// 3b. /request command (Drama Request)
// -------------------------------------------------------------
function parseDramaRequestInput(rawText) {
  const cleaned = String(rawText || '').trim();
  if (!cleaned) return { title: '', link: '', note: '' };

  if (cleaned.includes('|')) {
    const parts = cleaned.split('|').map(p => p.trim());
    return {
      title: parts[0] || '',
      link: parts[1] || '',
      note: parts.slice(2).join(' | ').trim()
    };
  }

  const lines = cleaned.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length === 1) {
    return { title: lines[0], link: '', note: '' };
  }

  const title = lines[0];
  let link = '';
  const noteLines = [];
  for (let i = 1; i < lines.length; i++) {
    if (!link && /^https?:\/\/\S+$/i.test(lines[i])) {
      link = lines[i];
    } else {
      noteLines.push(lines[i]);
    }
  }
  return { title, link, note: noteLines.join('\n') };
}

async function submitDramaRequestFromBot(msg, rawInput) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const fullName = `${msg.from.first_name || ''} ${msg.from.last_name || ''}`.trim() || `User ${userId}`;
  const { title, link, note } = parseDramaRequestInput(rawInput);

  const created = db.createDramaRequest({
    userId,
    name: fullName,
    username: msg.from.username || '',
    title,
    link,
    note
  });

  if (!created.ok) {
    await bot.sendMessage(chatId, `⚠️ <b>${escapeHTML(created.message)}</b>`, { parse_mode: 'HTML' });
    return;
  }

  await notifyAdminsNewDramaRequest({
    bot,
    adminChatId: ADMIN_CHAT_ID,
    adminIdSet: ADMIN_ID_SET,
    request: created.request,
    logger: console
  });

  const linkLine = created.request.link ? `\n🔗 លីង៖ ${escapeHTML(created.request.link)}` : '';
  const noteLine = created.request.note ? `\n📝 កំណត់ចំណាំ៖ ${escapeHTML(created.request.note)}` : '';
  await bot.sendMessage(
    chatId,
    `✅ <b>បានផ្ញើសំណើសុំរឿងរួចរាល់!</b>\n\n` +
    `<blockquote>📺 ចំណងជើង៖ <b>${escapeHTML(created.request.title)}</b>${linkLine}${noteLine}\n` +
    `⏳ ស្ថានភាព៖ <b>${escapeHTML(getDramaRequestStatusLabel(created.request.status))}</b></blockquote>\n\n` +
    `Admin នឹងពិនិត្យសំណើរបស់អ្នក ហើយ Bot នឹងផ្ញើសារប្រាប់ភ្លាមៗពេលមានការផ្លាស់ប្តូរ!`,
    { parse_mode: 'HTML', disable_web_page_preview: true }
  );
}

bot.onText(/^\/request(?:@\w+)?(?:\s+([\s\S]+))?$/i, async (msg, match) => {
  if (msg.chat.type !== 'private') return;
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  const inlineArgs = match?.[1] ? String(match[1]).trim() : '';

  try {
    if (inlineArgs) {
      pendingDramaRequestSessions.delete(userId);
      await submitDramaRequestFromBot(msg, inlineArgs);
      return;
    }

    pendingDramaRequestSessions.set(userId, { createdAt: Date.now() });
    const inlineRows = [];
    if (WEBAPP_URL) {
      inlineRows.push([{ text: '📱 សុំរឿងតាម Mini App', web_app: { url: WEBAPP_URL } }]);
    }
    inlineRows.push([{ text: '❌ បោះបង់', callback_data: 'cancel_drama_request' }]);

    await bot.sendMessage(
      chatId,
      `🎬 <b>សុំរឿងថ្មី / Request Drama</b>\n\n` +
      `សូមផ្ញើ <b>ឈ្មោះរឿង</b> មក Chat នេះឥឡូវនេះ (អាចភ្ជាប់លីង TikTok/Facebook/YouTube និងកំណត់ចំណាំផងដែរ)៖\n\n` +
      `<blockquote>ឧទាហរណ៍ ១៖ <code>ស្នេហាឆ្លងភព</code>\n` +
      `ឧទាហរណ៍ ២៖ <code>ស្នេហាឆ្លងភព | https://vt.tiktok.com/... | សុំភាគពេញ</code></blockquote>\n\n` +
      `ឬចុចប៊ូតុង Mini App ខាងក្រោមដើម្បីបំពេញទម្រង់ងាយស្រួល 👇`,
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: inlineRows }
      }
    );
  } catch (err) {
    console.error('Error in /request:', err.message);
  }
});

// -------------------------------------------------------------
// 4. Handle Payment Slip (Photo or Image Document upload from User)
// -------------------------------------------------------------
bot.on('photo', async (msg) => {
  if (msg.chat.type !== 'private') return;
  const photo = msg.photo[msg.photo.length - 1];
  try {
    await handlePaymentReceiptSubmission({
      msg,
      fileId: photo.file_id,
      fileUniqueId: photo.file_unique_id,
      mimeType: 'image/jpeg'
    });
  } catch (err) {
    console.error('Error handling photo payment receipt:', err.message);
  }
});

bot.on('document', async (msg) => {
  if (msg.chat.type !== 'private') return;
  const doc = msg.document;
  if (!doc || !String(doc.mime_type || '').startsWith('image/')) return;
  try {
    await handlePaymentReceiptSubmission({
      msg,
      fileId: doc.file_id,
      fileUniqueId: doc.file_unique_id,
      mimeType: doc.mime_type || 'image/jpeg'
    });
  } catch (err) {
    console.error('Error handling document payment receipt:', err.message);
  }
});

// -------------------------------------------------------------
// 5. Handle Inline Button Callbacks (User Actions + Admin Approve/Reject)
// -------------------------------------------------------------
bot.on('callback_query', async (query) => {
  const parsed = classifyCallbackAction(query.data);

  // User-facing callbacks (scoped strictly to the clicking user)
  if (parsed.scope === 'user') {
    const chatId = query.message?.chat?.id || query.from.id;
    try {
      if (parsed.action === 'select_plan') {
        await switchPaymentCardPlan(query, parsed.planId);
      } else if (parsed.action === 'verify_bakong') {
        await handleBakongVerifyClick(query, parsed.planId);
      } else if (parsed.action === 'check_vip_status') {
        await bot.answerCallbackQuery(query.id);
        await sendVipStatus(chatId, query.from.id, query.from.first_name || '');
      } else if (parsed.action === 'resend_qr' || parsed.action === 'renew_vip') {
        const selectedPlanId = db.getSelectedPlan(query.from.id) || DEFAULT_PLAN_ID;
        const ackText = parsed.action === 'renew_vip'
          ? '💎 សូមជ្រើសកញ្ចប់ VIP ដើម្បីបន្ត!'
          : '🔄 កំពុងផ្ញើ KHQR ម្តងទៀត...';
        await bot.answerCallbackQuery(query.id, { text: ackText });
        await sendPaymentCard(chatId, selectedPlanId);
      } else if (parsed.action === 'cancel_drama_request') {
        pendingDramaRequestSessions.delete(String(query.from.id));
        await bot.answerCallbackQuery(query.id, { text: '❌ បានបោះបង់ការសុំរឿង' });
        if (query.message?.message_id) {
          await bot.editMessageText('❌ <b>បានបោះបង់ការសុំរឿង។</b>', {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [] }
          }).catch(() => {});
        }
      }
    } catch (err) {
      console.error(`Error handling user callback ${parsed.action}:`, err.message);
      bot.answerCallbackQuery(query.id, { text: '⚠️ មានបញ្ហាបន្តិច សូមព្យាយាមម្តងទៀត!' }).catch(() => {});
    }
    return;
  }

  if (parsed.scope !== 'admin') {
    return bot.answerCallbackQuery(query.id).catch(() => {});
  }

  // Security check: Only Admin can click Approve / Reject
  if (!isAdminActor(query.from)) {
    return bot.answerCallbackQuery(query.id, { text: '⛔ អ្នកគ្មានសិទ្ធិអនុម័តទេ!', show_alert: true });
  }

  const { action, targetUserId, paymentId, planId: requestedPlanId } = parsed;

  if (action === 'approve') {
    if (!VIP_CHANNEL_ID) {
      return bot.answerCallbackQuery(query.id, { text: '❌ Error: VIP_CHANNEL_ID មិនទាន់ដាក់ក្នុង .env ទេ!', show_alert: true });
    }

    let claimedPayment = null;
    if (paymentId && typeof db.claimPendingPayment === 'function') {
      const claim = db.claimPendingPayment(paymentId, { targetStatus: 'approving', approvedBy: query.from.id });
      if (!claim.ok) {
        const msg = claim.reason === 'not_found'
          ? '⚠️ រកមិនឃើញវិក្កយបត្រនេះក្នុង Database ទេ!'
          : '⚠️ វិក្កយបត្រនេះត្រូវបានចាត់ចែងរួចហើយ!';
        return bot.answerCallbackQuery(query.id, { text: msg, show_alert: true });
      }
      claimedPayment = claim.payment;
    }

    try {
      const paymentInfo = claimedPayment || db.getPayment(paymentId);
      const approvedPlan = resolvePlan(requestedPlanId || paymentInfo?.planId || DEFAULT_PLAN_ID, UI_CONFIG);
      const activation = await activateVipSubscription({
        targetUserId,
        plan: approvedPlan,
        paymentId,
        memberName: paymentInfo?.name || null,
        memberUsername: paymentInfo?.username || null,
        transactionId: paymentInfo?.transactionId || null,
        imageHash: paymentInfo?.imageHash || null,
        fileUniqueId: paymentInfo?.fileUniqueId || null,
        provider: 'manual'
      });

      const approvedFooter = `✅ <b>APPROVED (${escapeHTML(approvedPlan.label)} • ${approvedPlan.days} ថ្ងៃ)</b>\n🔗 Link: ${activation.inviteLink}\n📅 ផុតកំណត់: ${formatDate(activation.expiresAt)}`;
      const isPhotoMsg = Array.isArray(query.message?.photo) && query.message.photo.length > 0;
      const baseText = paymentInfo?.adminCaption || escapeHTML((isPhotoMsg ? query.message?.caption : query.message?.text) || '');
      if (query.message?.message_id) {
        if (isPhotoMsg) {
          await bot.editMessageCaption(`${baseText}\n\n${approvedFooter}`, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            parse_mode: 'HTML'
          }).catch(editErr => console.warn('[Approve] editMessageCaption warning:', editErr.message));
        } else {
          await bot.editMessageText(`${baseText}\n\n${approvedFooter}`, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard: [] }
          }).catch(editErr => console.warn('[Approve] editMessageText warning:', editErr.message));
        }
      }

      if (paymentInfo) {
        await updateAdminSubmittedPaymentMessages({
          bot,
          payment: paymentInfo,
          adminChatId: ADMIN_CHAT_ID,
          baseCaption: baseText,
          footerHtml: approvedFooter,
          skipChatId: query.message?.chat?.id ?? null,
          skipMessageId: query.message?.message_id ?? null,
          logger: console
        });
      }

      const approverName = `${query.from?.first_name || ''} ${query.from?.last_name || ''}`.trim() || query.from?.username || 'Admin';
      const approvedPayment = db.getPayment(paymentId) || paymentInfo || { id: paymentId, userId: targetUserId };
      const savedMember = db.getUser(targetUserId);
      await notifyAdminsPaymentApproved({
        bot,
        adminChatId: ADMIN_CHAT_ID,
        adminIdSet: ADMIN_ID_SET,
        payment: {
          ...approvedPayment,
          name: approvedPayment.name || savedMember?.name || '',
          username: approvedPayment.username || savedMember?.username || ''
        },
        plan: approvedPlan,
        expiresAt: activation.expiresAt,
        source: 'bot_admin',
        approvedByName: approverName,
        now: new Date(),
        logger: console
      });

      bot.answerCallbackQuery(query.id, { text: `✅ បាន Approve កញ្ចប់ ${approvedPlan.label} និងផ្ញើ Link រួចរាល់!` }).catch(() => {});
    } catch (err) {
      if (paymentId && typeof db.releasePendingPaymentClaim === 'function') {
        db.releasePendingPaymentClaim(paymentId);
      }
      console.error('Error creating invite link or sending to user:', err.message);
      bot.answerCallbackQuery(query.id, { text: `❌ Error: ${err.message}`, show_alert: true }).catch(() => {});
    }
  } else if (action === 'reject') {
    let rejectedPayment = null;
    if (paymentId && typeof db.claimPendingPayment === 'function') {
      const claim = db.claimPendingPayment(paymentId, { targetStatus: 'rejected', rejectedBy: query.from.id });
      if (!claim.ok) {
        const msg = claim.reason === 'already_approved'
          ? '⛔ វិក្កយបត្រនេះបាន Approve រួចហើយ មិនអាច Reject បានទេ!'
          : '⚠️ វិក្កយបត្រនេះត្រូវបានចាត់ចែងរួចហើយ!';
        return bot.answerCallbackQuery(query.id, { text: msg, show_alert: true }).catch(() => {});
      }
      rejectedPayment = claim.payment;
    } else {
      rejectedPayment = db.updatePayment(paymentId, { status: 'rejected' });
    }

    const rejectOpts = { parse_mode: 'HTML' };
    const contactKb = buildContactAdminKeyboard(UI_CONFIG);
    if (contactKb) rejectOpts.reply_markup = contactKb;
    bot.sendMessage(
      targetUserId,
      `⚠️ <b>ការជូនដំណឹង៖</b>\n\nវិក្កយបត្ររបស់អ្នកមិនត្រូវបានអនុម័តទេ (អាចមកពីផ្ទេរមិនគ្រប់ ឬមិនឃើញទឹកប្រាក់ចូល)។\nសូមពិនិត្យឡើងវិញ ឬទាក់ទងមក Admin ដោយផ្ទាល់!`,
      rejectOpts
    ).catch(() => {});

    const rejectFooter = '❌ <b>REJECTED ដោយ Admin</b>';
    const isPhotoMsg = Array.isArray(query.message?.photo) && query.message.photo.length > 0;
    const rejectBase = rejectedPayment?.adminCaption || escapeHTML((isPhotoMsg ? query.message?.caption : query.message?.text) || '');
    if (query.message?.message_id) {
      if (isPhotoMsg) {
        bot.editMessageCaption(`${rejectBase}\n\n${rejectFooter}`, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML'
        }).catch(() => {});
      } else {
        bot.editMessageText(`${rejectBase}\n\n${rejectFooter}`, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: { inline_keyboard: [] }
        }).catch(() => {});
      }
    }

    if (rejectedPayment) {
      await updateAdminSubmittedPaymentMessages({
        bot,
        payment: rejectedPayment,
        adminChatId: ADMIN_CHAT_ID,
        baseCaption: rejectBase,
        footerHtml: rejectFooter,
        skipChatId: query.message?.chat?.id ?? null,
        skipMessageId: query.message?.message_id ?? null,
        logger: console
      });
    }

    bot.answerCallbackQuery(query.id, { text: '❌ បាន Reject សំណើនេះ' }).catch(() => {});
  } else if (action === 'members_page') {
    try {
      const view = buildAdminMembersPageView({
        users: db.getAllUsers(),
        page: parsed.page || 1
      });
      await bot.answerCallbackQuery(query.id);
      if (query.message?.message_id) {
        await bot.editMessageText(view.text, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          ...(view.reply_markup ? { reply_markup: view.reply_markup } : {})
        }).catch(() => {});
      }
    } catch (err) {
      console.error('Error in members_page callback:', err.message);
      bot.answerCallbackQuery(query.id, { text: '⚠️ មិនអាចបើកទំព័របានទេ' }).catch(() => {});
    }
  } else if (action === 'exp_kick' || action === 'exp_remind' || action === 'exp_grace3d') {
    try {
      const res = await handleAdminExpiryAction({
        action,
        targetUserId,
        bot,
        db,
        vipChannelId: VIP_CHANNEL_ID,
        uiConfig: UI_CONFIG,
        logger: console
      });

      await bot.answerCallbackQuery(query.id, {
        text: res.toastText || '✅ រួចរាល់',
        show_alert: Boolean(res.showAlert)
      });

      if (res.cardFooter && query.message?.message_id) {
        const editOpts = {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML'
        };
        if (res.clearMarkup) {
          editOpts.reply_markup = { inline_keyboard: [] };
        }
        const currentText = escapeHTML(query.message.text || '');
        await bot.editMessageText(`${currentText}\n\n${res.cardFooter}`, editOpts).catch(() => {});
      }
    } catch (err) {
      console.error(`Error handling ${action} for userId=${targetUserId}:`, err.message);
      bot.answerCallbackQuery(query.id, { text: `❌ Error: ${err.message}`, show_alert: true }).catch(() => {});
    }
  } else if (action === 'add_days_page') {
    pendingAdminAddDays.delete(String(query.from.id));
    try {
      const view = buildAddDaysPickerView({
        users: db.getAllUsers(),
        page: parsed.page || 1
      });
      await bot.answerCallbackQuery(query.id);
      if (query.message?.message_id) {
        await bot.editMessageText(view.text, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: view.reply_markup
        }).catch(() => {});
      }
    } catch (err) {
      console.error('Error in add_days_page callback:', err.message);
      bot.answerCallbackQuery(query.id, { text: '⚠️ មិនអាចបើកទំព័របានទេ' }).catch(() => {});
    }
  } else if (action === 'add_days_pick') {
    try {
      const mode = parsed.mode === 'all' ? 'all' : 'user';
      if (mode === 'all') {
        const activeCount = getActiveVipCount();
        if (activeCount === 0) {
          return bot.answerCallbackQuery(query.id, { text: '⚠️ មិនមានសមាជិក VIP សកម្មទេ (0 នាក់)', show_alert: true });
        }
        pendingAdminAddDays.set(String(query.from.id), {
          mode: 'all',
          targetUserId: 'all',
          createdAt: Date.now()
        });
        const view = buildAddDaysPromptView({ mode: 'all', activeCount });
        await bot.answerCallbackQuery(query.id, { text: '⌨️ សូមវាយចំនួនថ្ងៃ ឬចុចប៊ូតុងខាងក្រោម' });
        if (query.message?.message_id) {
          await bot.editMessageText(view.text, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            reply_markup: view.reply_markup
          }).catch(() => {});
        }
      } else {
        const pickedUser = db.getUser(parsed.targetUserId) || { userId: parsed.targetUserId };
        pendingAdminAddDays.set(String(query.from.id), {
          mode: 'user',
          targetUserId: parsed.targetUserId,
          createdAt: Date.now()
        });
        const view = buildAddDaysPromptView({ mode: 'user', user: pickedUser });
        await bot.answerCallbackQuery(query.id, { text: '⌨️ សូមវាយចំនួនថ្ងៃ ឬចុចប៊ូតុងខាងក្រោម' });
        if (query.message?.message_id) {
          await bot.editMessageText(view.text, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            reply_markup: view.reply_markup
          }).catch(() => {});
        }
      }
    } catch (err) {
      console.error('Error in add_days_pick callback:', err.message);
      bot.answerCallbackQuery(query.id, { text: `❌ Error: ${err.message}`, show_alert: true }).catch(() => {});
    }
  } else if (action === 'add_days_set') {
    pendingAdminAddDays.delete(String(query.from.id));
    try {
      const mode = parsed.mode === 'all' ? 'all' : 'user';
      const activeCount = mode === 'all' ? getActiveVipCount() : 0;
      if (mode === 'all' && activeCount === 0) {
        return bot.answerCallbackQuery(query.id, { text: '⚠️ មិនមានសមាជិក VIP សកម្មទេ (0 នាក់)', show_alert: true });
      }
      const pickedUser = mode === 'user' ? (db.getUser(parsed.targetUserId) || { userId: parsed.targetUserId }) : null;
      const confirmView = buildAddDaysConfirmView({
        mode,
        user: pickedUser,
        days: parsed.days,
        activeCount
      });
      await bot.answerCallbackQuery(query.id);
      if (query.message?.message_id) {
        await bot.editMessageText(confirmView.text, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: confirmView.reply_markup
        }).catch(() => {});
      }
    } catch (err) {
      console.error('Error in add_days_set callback:', err.message);
      bot.answerCallbackQuery(query.id, { text: `❌ Error: ${err.message}`, show_alert: true }).catch(() => {});
    }
  } else if (action === 'add_days_confirm') {
    pendingAdminAddDays.delete(String(query.from.id));
    try {
      const botActorName = `${query.from?.first_name || ''} ${query.from?.last_name || ''}`.trim() || query.from?.username || 'Admin';
      const res = await addDaysToUser({
        db,
        bot,
        target: parsed.targetUserId,
        days: parsed.days,
        uiConfig: UI_CONFIG,
        notifyUser: true,
        logger: console,
        reason: 'Admin បន្ថែមថ្ងៃតាម Bot',
        source: 'admin_bot',
        actorId: query.from?.id,
        actorName: botActorName
      });

      if (!res.ok) {
        await bot.answerCallbackQuery(query.id, { text: `❌ បរាជ័យ (${res.error})`, show_alert: true });
        return;
      }

      await bot.answerCallbackQuery(query.id, { text: `✅ បានបន្ថែម +${res.daysAdded} ថ្ងៃរួចរាល់!` });

      const displayName = escapeHTML(res.user?.name || `User ${res.userId}`);
      const usernameLine = res.user?.username ? ` (@${escapeHTML(res.user.username)})` : '';
      const prevExpiryLine = res.previousExpiresAt
        ? `📆 ផុតកំណត់ចាស់៖ <code>${escapeHTML(formatDate(res.previousExpiresAt))}</code>\n`
        : '';
      const notifyLine = res.notified
        ? '📩 បានផ្ញើសារជូនដំណឹងទៅភ្ញៀវរួចរាល់ ✅'
        : '⚠️ មិនអាចផ្ញើ DM ទៅភ្ញៀវបានទេ (គាត់អាច Block Bot ឬមិនទាន់ /start)';

      const resultText =
        `✅ <b>បានបន្ថែម +${res.daysAdded} ថ្ងៃ ជូនសមាជិករួចរាល់!</b>\n\n` +
        `<blockquote>👤 សមាជិក៖ <b>${displayName}</b>${usernameLine}\n` +
        `🆔 User ID៖ <code>${escapeHTML(res.userId)}</code>\n` +
        `${prevExpiryLine}` +
        `📅 ផុតកំណត់ថ្មី៖ <b>${escapeHTML(formatDate(res.newExpiresAt))}</b></blockquote>\n\n` +
        notifyLine;

      if (query.message?.message_id) {
        await bot.editMessageText(resultText, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] }
        }).catch(() => {});
      }
    } catch (err) {
      console.error('Error in add_days_confirm callback:', err.message);
      bot.answerCallbackQuery(query.id, { text: `❌ Error: ${err.message}`, show_alert: true }).catch(() => {});
    }
  } else if (action === 'add_days_all_confirm') {
    pendingAdminAddDays.delete(String(query.from.id));
    try {
      const days = parsed.days;
      const botActorName = `${query.from?.first_name || ''} ${query.from?.last_name || ''}`.trim() || query.from?.username || 'Admin';
      await bot.answerCallbackQuery(query.id, { text: `⏳ កំពុងបន្ថែម +${days} ថ្ងៃឲ្យសមាជិក VIP ទាំងអស់...` });

      const res = await addDaysToAllActiveUsers({
        db,
        bot,
        days,
        uiConfig: UI_CONFIG,
        notifyUsers: true,
        logger: console,
        reason: 'Admin បន្ថែមថ្ងៃជូន VIP ទាំងអស់ (Bot)',
        source: 'admin_bot_all',
        actorId: query.from?.id,
        actorName: botActorName
      });

      if (!res.ok) {
        if (query.message?.message_id) {
          await bot.editMessageText(`❌ បរាជ័យ៖ ចំនួនថ្ងៃមិនត្រឹមត្រូវ។`, {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [] }
          }).catch(() => {});
        }
        return;
      }

      const summaryText =
        `✅ <b>បានបន្ថែម +${res.daysAdded} ថ្ងៃ ជូនសមាជិក VIP សកម្មទាំងអស់រួចរាល់!</b>\n\n` +
        `<blockquote>👥 បាន Update៖ <b>${res.updatedCount} នាក់</b>\n` +
        `📩 ផ្ញើសារជូនដំណឹងជោគជ័យ៖ <b>${res.notifiedCount} នាក់</b>\n` +
        `⚠️ ផ្ញើសារមិនបាន (Block Bot / មិនទាន់ /start)៖ <b>${res.failedNotifyCount} នាក់</b></blockquote>`;

      if (query.message?.message_id) {
        await bot.editMessageText(summaryText, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] }
        }).catch(() => {});
      }
    } catch (err) {
      console.error('Error in add_days_all_confirm callback:', err.message);
      bot.answerCallbackQuery(query.id, { text: `❌ Error: ${err.message}`, show_alert: true }).catch(() => {});
    }
  } else if (action === 'add_days_cancel') {
    pendingAdminAddDays.delete(String(query.from.id));
    await bot.answerCallbackQuery(query.id, { text: '❌ បានបោះបង់' }).catch(() => {});
    if (query.message?.message_id) {
      await bot.editMessageText('❌ <b>បានបោះបង់ការបន្ថែមថ្ងៃ VIP។</b>', {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [] }
      }).catch(() => {});
    }
  } else if (action === 'drama_request_status') {
    try {
      const actorName = `${query.from?.first_name || ''} ${query.from?.last_name || ''}`.trim() || query.from?.username || 'Admin';
      const updated = db.updateDramaRequestStatus(parsed.requestId, parsed.status, {
        reviewedBy: query.from?.id,
        reviewedByName: actorName
      });
      if (!updated.ok) {
        await bot.answerCallbackQuery(query.id, {
          text: updated.error === 'not_found' ? '⚠️ រកមិនឃើញសំណើរឿងនេះទេ!' : '⚠️ ស្ថានភាពមិនត្រឹមត្រូវ!',
          show_alert: true
        });
        return;
      }

      const notified = await notifyUserDramaRequestStatus({
        bot,
        request: updated.request,
        logger: console
      });

      const statusLabel = getDramaRequestStatusLabel(updated.request.status);
      await bot.answerCallbackQuery(query.id, {
        text: notified
          ? `✅ បានប្តូរទៅ "${statusLabel}" និងជូនដំណឹងដល់អ្នកសុំរួចរាល់!`
          : `✅ បានប្តូរទៅ "${statusLabel}" រួចរាល់!`
      });

      if (query.message?.message_id) {
        const card = buildAdminDramaRequestCard(updated.request);
        await bot.editMessageText(card.text, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: card.reply_markup
        }).catch(() => {});
      }
    } catch (err) {
      console.error('Error in drama_request_status callback:', err.message);
      bot.answerCallbackQuery(query.id, { text: `❌ Error: ${err.message}`, show_alert: true }).catch(() => {});
    }
  }
});

// -------------------------------------------------------------
// 6. Automated Expiry Cron Job (Every 10 minutes + once on startup)
// -------------------------------------------------------------
cron.schedule('*/10 * * * *', () => {
  executeExpirySweep('cron-10m');
});

const startupSweepTimer = setTimeout(() => {
  executeExpirySweep('startup');
}, 1500);
if (typeof startupSweepTimer.unref === 'function') startupSweepTimer.unref();

// -------------------------------------------------------------
// 7. Admin Helpers & Commands (/admin, /members, /stats, /db_stats, /invite, /check_permissions, /test_expire)
// -------------------------------------------------------------
async function sendAdminPanel(chatId) {
  const users = db.getAllUsers();
  const soonView = buildExpiringSoonView({ users });
  const now = new Date();
  const activeCount = users.filter(u => u.status === 'active' && new Date(u.expiresAt || u.expiryDate || 0) > now).length;
  const stats = db.getDbStats();
  const webAppStatusLine = WEBAPP_URL
    ? `📱 Mini App៖ <b>រួចរាល់ ✅</b>`
    : `📱 Mini App៖ <i>មិនទាន់ដាក់ WEBAPP_URL ក្នុង .env ទេ (រត់ <code>cloudflared tunnel --url http://localhost:${WEBAPP_PORT}</code>)</i>`;

  const miniAppInlineKb = buildMiniAppInlineKeyboard(UI_CONFIG);
  await bot.sendMessage(
    chatId,
    `🎛 <b>ផ្ទាំងគ្រប់គ្រង Admin — ${escapeHTML(BRAND_NAME)}</b>\n\n` +
    `<blockquote>👥 សមាជិក VIP សកម្ម៖ <b>${activeCount} នាក់</b>\n` +
    `⏰ ផុតកំណត់ / ជិតផុត ៧ ថ្ងៃ៖ <b>${soonView.total} នាក់</b>\n` +
    `💾 DB Path៖ <code>${escapeHTML(stats.dbPath)}</code>\n` +
    `${webAppStatusLine}</blockquote>\n\n` +
    `➕ បន្ថែមថ្ងៃ VIP៖ <code>/add_days &lt;userId/@user&gt; &lt;ថ្ងៃ&gt;</code> ឬ <code>/add_days_all &lt;ថ្ងៃ&gt;</code>\n` +
    (miniAppInlineKb
      ? `ចុចប៊ូតុង <b>📱 បើក VIP Mini App</b> ខាងក្រោមដើម្បីគ្រប់គ្រងភ្លាមៗ 👇`
      : `ចុចប៊ូតុងខាងក្រោមដើម្បីគ្រប់គ្រងភ្លាមៗ ដោយមិនបាច់វាយ <code>/</code> 👇`),
    {
      parse_mode: 'HTML',
      reply_markup: miniAppInlineKb || buildAdminReplyKeyboard()
    }
  );
}

bot.onText(/\/webapp/i, async (msg) => {
  const chatId = msg.chat.id;
  if (!WEBAPP_URL) {
    const hint = isAdminActor(msg.from)
      ? `\n\nℹ️ <b>របៀបបើកប្រើ៖</b> រត់ <code>cloudflared tunnel --url http://localhost:${WEBAPP_PORT}</code> រួចដាក់ <code>WEBAPP_URL=https://...</code> ក្នុង <code>.env</code> ហើយ Restart Bot។`
      : '';
    await bot.sendMessage(
      chatId,
      `📱 <b>VIP Mini App មិនទាន់បានកំណត់ WEBAPP_URL ទេ។</b>${hint}`,
      { parse_mode: 'HTML' }
    );
    return;
  }
  await bot.sendMessage(
    chatId,
    `📱 <b>បើក ${escapeHTML(BRAND_NAME)} Mini App</b>\nចុចប៊ូតុងខាងក្រោមដើម្បីបើកផ្ទាំងគ្រប់គ្រង VIP 👇`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: WEBAPP_BUTTON_LABEL, web_app: { url: WEBAPP_URL } }]]
      }
    }
  );
});

async function sendMembersPage(chatId, page = 1) {
  const view = buildAdminMembersPageView({
    users: db.getAllUsers(),
    page
  });
  await bot.sendMessage(chatId, view.text, {
    parse_mode: 'HTML',
    ...(view.reply_markup ? { reply_markup: view.reply_markup } : {})
  });
}

async function sendExpiringSoon(chatId) {
  const view = buildExpiringSoonView({
    users: db.getAllUsers()
  });
  await bot.sendMessage(chatId, view.text, { parse_mode: 'HTML' });
}

async function sendCheckPermissions(chatId) {
  try {
    const perm = await checkBotGroupPermissions({ bot, vipChannelId: VIP_CHANNEL_ID });
    if (perm.error) {
      return bot.sendMessage(chatId, `❌ <b>${escapeHTML(perm.error)}</b>`, { parse_mode: 'HTML' });
    }

    const report =
      `🛡️ <b>Bot Group Permissions Check</b>\n\n` +
      `<blockquote>📌 Group: <b>${escapeHTML(perm.chatTitle)}</b> (<code>${escapeHTML(perm.chatId)}</code>)\n` +
      `🤖 Bot: @${escapeHTML(perm.botUsername || 'bot')} (<code>${escapeHTML(perm.status)}</code>)\n` +
      `${perm.canInviteUsers ? '✅' : '❌'} <b>can_invite_users</b> (បង្កើត Link 1-Time)\n` +
      `${perm.canRestrictMembers ? '✅' : '❌'} <b>can_restrict_members</b> (Auto-Kick &amp; Unban)</blockquote>\n\n` +
      (perm.ok
        ? '✅ <b>សិទ្ធិគ្រប់គ្រាន់ 100% សម្រាប់ដំណើរការ Auto-Invite &amp; Auto-Expiry!</b>'
        : '⚠️ <b>សូមបើកសិទ្ធិ Admin ទាំង ២ ខាងលើឱ្យ Bot ក្នុង VIP Group!</b>');

    await bot.sendMessage(chatId, report, { parse_mode: 'HTML' });
  } catch (err) {
    console.error('Error in /check_permissions:', err.message);
    await bot.sendMessage(chatId, `❌ បរាជ័យក្នុងការពិនិត្យសិទ្ធិ: ${escapeHTML(err.message)}`, { parse_mode: 'HTML' });
  }
}

function sendDbStats(chatId) {
  const s = db.getDbStats();
  const sizeKb = (s.fileSizeBytes / 1024).toFixed(2);
  const storageLabel = s.isPersistentDisk
    ? '✅ Persistent Disk (/var/data)'
    : s.usingCustomDbPath
      ? '✅ Custom DB_PATH'
      : '⚠️ Local Container Storage (Ephemeral)';

  return bot.sendMessage(
    chatId,
    `🗄️ <b>Database Storage &amp; Stats</b>\n\n` +
    `<blockquote>📂 Path: <code>${escapeHTML(s.dbPath)}</code>\n` +
    `💾 Storage: <b>${storageLabel}</b>\n` +
    `📦 Size: <b>${sizeKb} KB</b> (${s.fileSizeBytes} bytes)\n\n` +
    `👥 Users: <b>${s.usersTotal}</b> (Active: <b>${s.activeUsers}</b> • Expired: <b>${s.expiredUsers}</b>)\n` +
    `🧾 Payments: <b>${s.paymentsTotal}</b> (Pending: <b>${s.pendingPayments}</b> • Approved: <b>${s.approvedPayments}</b> • Rejected: <b>${s.rejectedPayments}</b>)\n` +
    `🛡️ Fraud Locks: <b>${s.usedTransactionIds}</b> Trx IDs • <b>${s.usedImageHashes}</b> Hashes • <b>${s.usedSlips}</b> File IDs\n` +
    `📌 Selected Plans: <b>${s.selectedPlans}</b> • Bakong Sessions: <b>${s.bakongSessions}</b></blockquote>`,
    { parse_mode: 'HTML' }
  );
}

bot.onText(/\/admin/, async (msg) => {
  if (!isAdminActor(msg.from)) return;
  try {
    await sendAdminPanel(msg.chat.id);
  } catch (err) {
    console.error('Error in /admin:', err.message);
  }
});

bot.onText(/\/members(?:\s+(\d+))?/i, async (msg, match) => {
  if (!isAdminActor(msg.from)) return;
  const page = match?.[1] ? Number.parseInt(match[1], 10) : 1;
  try {
    await sendMembersPage(msg.chat.id, page);
  } catch (err) {
    console.error('Error in /members:', err.message);
  }
});

bot.onText(/\/stats/, (msg) => {
  if (!isAdminActor(msg.from)) return;

  const users = db.getAllUsers();
  const now = new Date();
  const active = users.filter(u => u.status === 'active' && new Date(u.expiresAt || u.expiryDate || 0) > now).length;
  const expired = users.filter(u => u.status === 'expired' || new Date(u.expiresAt || u.expiryDate || 0) <= now).length;

  bot.sendMessage(
    msg.chat.id,
    `📊 <b>ស្ថិតិ VIP Membership:</b>\n\n` +
    `- សមាជិកសកម្ម (Active): <b>${active} នាក់</b>\n` +
    `- ផុតកំណត់ (Expired): <b>${expired} នាក់</b>\n` +
    `- សរុបទាំងអស់: <b>${users.length} នាក់</b>`,
    { parse_mode: 'HTML' }
  );
});

bot.onText(/\/(invite|link)/i, async (msg) => {
  if (!isAdminActor(msg.from)) return;

  try {
    const linkObj = await createOneTimeInviteLink(`admin-${Date.now()}`);
    await bot.sendMessage(
      msg.chat.id,
      `🔗 <b>Link ចូលក្រុម VIP (បង្កើតដោយ Dragon Town VIP Access):</b>\n\n` +
      `${linkObj.invite_link}\n\n` +
      `⚠️ <b>ចំណាំ:</b> Link នេះប្រើបានតែ <b>1 នាក់ប៉ុណ្ណោះ</b> និងមានសុពលភាព <b>24 ម៉ោង</b>។`,
      { parse_mode: 'HTML' }
    );
  } catch (err) {
    console.error('Error generating invite link:', err.message);
    bot.sendMessage(msg.chat.id, `❌ បរាជ័យក្នុងការបង្កើត Link: ${err.message}`);
  }
});

bot.onText(/\/check_permissions/, async (msg) => {
  if (!isAdminActor(msg.from)) return;
  await sendCheckPermissions(msg.chat.id);
});

bot.onText(/\/test_expire(?:\s+(\S+))?(?:\s+(\d+))?/i, async (msg, match) => {
  if (!isAdminActor(msg.from)) return;

  const targetUserId = match?.[1] ? String(match[1]).trim() : '';
  const seconds = match?.[2] ? Number.parseInt(match[2], 10) : 60;

  if (!/^\d+$/.test(targetUserId) || !Number.isFinite(seconds) || seconds < 1 || seconds > 86400) {
    return bot.sendMessage(
      msg.chat.id,
      `ℹ️ <b>របៀបប្រើ៖</b> <code>/test_expire &lt;userId&gt; &lt;seconds&gt;</code>\nឧទាហរណ៍៖ <code>/test_expire 123456789 60</code>`,
      { parse_mode: 'HTML' }
    );
  }

  if (ADMIN_CHAT_ID && targetUserId === ADMIN_CHAT_ID) {
    return bot.sendMessage(
      msg.chat.id,
      `⚠️ មិនអាចដាក់ <code>/test_expire</code> លើគណនី Admin ផ្ទាល់បានទេ សូមប្រើគណនី test ទី ២!`,
      { parse_mode: 'HTML' }
    );
  }

  const existing = db.getUser(targetUserId);
  const testExpiresAt = new Date(Date.now() + seconds * 1000);
  db.saveUser({
    userId: targetUserId,
    name: existing?.name || `TestUser-${targetUserId}`,
    username: existing?.username || undefined,
    planId: existing?.planId || '1m',
    planName: existing?.planName || `${BRAND_NAME} — Test`,
    planDays: existing?.planDays || 30,
    durationDays: existing?.durationDays || 30,
    joinedAt: existing?.joinedAt || new Date().toISOString(),
    expiresAt: testExpiresAt.toISOString(),
    expiryDate: testExpiresAt.toISOString(),
    status: 'active',
    warned3d: true,
    reminderSent: true,
    adminNotifiedExpired: false
  });

  const modeNote = AUTO_KICK_ON_EXPIRY
    ? 'Bot នឹងធ្វើ <b>banChatMember → 1500ms → unbanChatMember</b> ដោយស្វ័យប្រវត្តិពេលដល់ម៉ោង!'
    : 'Bot នឹងផ្ញើសារជូនដំណឹងមក Admin ជាមួយប៊ូតុង <b>🚫 ដកចេញពីក្រុម (Kick)</b> ពេលដល់ម៉ោង!';

  await bot.sendMessage(
    msg.chat.id,
    `🧪 <b>Test Expiry Scheduled!</b>\n\n` +
    `<blockquote>👤 User ID: <code>${escapeHTML(targetUserId)}</code>\n` +
    `⏱ នឹងផុតកំណត់ក្នុង៖ <b>${seconds} វិនាទី</b> (${formatDate(testExpiresAt)})</blockquote>\n\n` +
    modeNote,
    { parse_mode: 'HTML' }
  );

  const timer = setTimeout(() => {
    executeExpirySweep(`test_expire:${targetUserId}`);
  }, seconds * 1000 + 250);
  if (typeof timer.unref === 'function') timer.unref();
});

bot.onText(/\/db_stats/, (msg) => {
  if (!isAdminActor(msg.from)) return;
  sendDbStats(msg.chat.id);
});

bot.onText(/\/backup_db/i, async (msg) => {
  if (!isAdminActor(msg.from)) return;
  const chatId = msg.chat.id;
  try {
    const dbPath = db.getDbPath();
    if (!fs.existsSync(dbPath)) {
      return bot.sendMessage(chatId, `❌ រកមិនឃើញ file DB នៅ <code>${escapeHTML(dbPath)}</code> ទេ!`, { parse_mode: 'HTML' });
    }
    const stats = db.getDbStats();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `vip-db-backup-${stamp}.json`;
    const fileBuffer = fs.readFileSync(dbPath);
    await bot.sendDocument(
      chatId,
      fileBuffer,
      {
        caption:
          `💾 <b>VIP Database Backup</b>\n` +
          `👥 Users: <b>${stats.usersTotal}</b> (Active: <b>${stats.activeUsers}</b>)\n` +
          `🧾 Payments: <b>${stats.paymentsTotal}</b>\n` +
          `📂 Source: <code>${escapeHTML(dbPath)}</code>\n\n` +
          `ℹ️ ដើម្បី Restore លើ Server ថ្មី៖ Reply លើ file នេះដោយវាយ <code>/restore_db</code>`,
        parse_mode: 'HTML'
      },
      { filename, contentType: 'application/json' }
    );
  } catch (err) {
    console.error('Error in /backup_db:', err.message);
    await bot.sendMessage(chatId, `❌ បរាជ័យក្នុងការ Backup DB: ${escapeHTML(err.message)}`, { parse_mode: 'HTML' });
  }
});

bot.onText(/\/restore_db/i, async (msg) => {
  if (!isAdminActor(msg.from)) return;
  const chatId = msg.chat.id;
  const doc = msg.reply_to_message?.document || msg.document;
  if (!doc || !doc.file_id) {
    return bot.sendMessage(
      chatId,
      `ℹ️ <b>របៀប Restore Database៖</b>\nReply លើ file <code>.json</code> ដែលបាន backup រួចវាយ <code>/restore_db</code>`,
      { parse_mode: 'HTML' }
    );
  }
  if (doc.file_size && doc.file_size > 10 * 1024 * 1024) {
    return bot.sendMessage(chatId, `❌ File ធំពេក (> 10MB)។`, { parse_mode: 'HTML' });
  }
  try {
    const fileBuf = await downloadTelegramPhotoBuffer({ bot, fileId: doc.file_id });
    const res = db.validateAndRestoreDB(fileBuf.toString('utf8'));
    if (!res.ok) {
      return bot.sendMessage(chatId, `❌ File JSON មិនត្រឹមត្រូវ (<code>${escapeHTML(res.error)}</code>)។`, { parse_mode: 'HTML' });
    }
    await bot.sendMessage(
      chatId,
      `✅ <b>Restore Database ជោគជ័យ 100%!</b>\n\n` +
      `<blockquote>👥 Users: <b>${res.usersCount} នាក់</b>\n` +
      `🧾 Payments: <b>${res.paymentsCount}</b>\n` +
      `📂 Saved to: <code>${escapeHTML(db.getDbPath())}</code></blockquote>`,
      { parse_mode: 'HTML' }
    );
  } catch (err) {
    console.error('Error in /restore_db:', err.message);
    await bot.sendMessage(chatId, `❌ បរាជ័យក្នុងការ Restore DB: ${escapeHTML(err.message)}`, { parse_mode: 'HTML' });
  }
});

function getActiveVipCount() {
  const now = new Date();
  return db.getAllUsers().filter(
    u => u && u.status === 'active' && new Date(u.expiresAt || u.expiryDate || 0) > now
  ).length;
}

async function sendAddDaysPicker(chatId, page = 1) {
  const view = buildAddDaysPickerView({
    users: db.getAllUsers(),
    page
  });
  await bot.sendMessage(chatId, view.text, {
    parse_mode: 'HTML',
    reply_markup: view.reply_markup
  });
}

function parseDaysInput(rawText) {
  const clean = String(rawText || '').trim().replace(/^\+/, '').replace(/\s*(?:d|day|days|ថ្ងៃ)$/i, '').trim();
  if (!/^\d+$/.test(clean)) return NaN;
  const num = Number.parseInt(clean, 10);
  return num >= 1 && num <= 3650 ? num : NaN;
}

bot.onText(/^\/(?:add_days|adddays)(?:@\w+)?(?:\s+(\S+))?(?:\s+(\S+))?$/i, async (msg, match) => {
  if (!isAdminActor(msg.from)) return;

  const target = match?.[1] ? String(match[1]).trim() : '';
  const daysRaw = match?.[2] ? String(match[2]).trim() : '';

  // No arguments -> open interactive User Picker UI
  if (!target) {
    pendingAdminAddDays.delete(String(msg.from.id));
    return sendAddDaysPicker(msg.chat.id, 1);
  }

  const days = parseDaysInput(daysRaw);
  if (!Number.isFinite(days)) {
    return bot.sendMessage(
      msg.chat.id,
      `ℹ️ <b>របៀបប្រើ Command បន្ថែមថ្ងៃ VIP៖</b>\n\n` +
      `• បើក UI ជ្រើសរើសសមាជិក៖ <code>/add_days</code>\n` +
      `• បន្ថែមឲ្យ User ម្នាក់៖ <code>/add_days &lt;userId ឬ @username&gt; &lt;ចំនួនថ្ងៃ&gt;</code>\n` +
      `ឧទាហរណ៍៖ <code>/add_days 8293490463 15</code>\n\n` +
      `• បន្ថែមឲ្យ VIP សកម្មទាំងអស់៖ <code>/add_days_all &lt;ចំនួនថ្ងៃ&gt;</code>`,
      { parse_mode: 'HTML' }
    );
  }

  // Resolve target user (by numeric userId or @username) and show Confirmation Card first
  let resolvedUser = null;
  if (/^\d+$/.test(target)) {
    resolvedUser = db.getUser(target) || { userId: target };
  } else {
    const handle = target.replace(/^@+/, '').trim().toLowerCase();
    resolvedUser = db.getAllUsers().find(
      u => u && u.username && String(u.username).replace(/^@+/, '').trim().toLowerCase() === handle
    ) || null;
  }

  if (!resolvedUser) {
    return bot.sendMessage(
      msg.chat.id,
      `❌ រកមិនឃើញសមាជិក <code>${escapeHTML(target)}</code> ក្នុង Database ទេ!\nសូមពិនិត្យ Username ឬចុចប៊ូតុង <b>➕ បន្ថែមថ្ងៃ VIP</b> ដើម្បីជ្រើសពីបញ្ជី។`,
      { parse_mode: 'HTML' }
    );
  }

  const confirmView = buildAddDaysConfirmView({
    mode: 'user',
    user: resolvedUser,
    days
  });
  await bot.sendMessage(msg.chat.id, confirmView.text, {
    parse_mode: 'HTML',
    reply_markup: confirmView.reply_markup
  });
});

bot.onText(/^\/(?:add_days_all|adddays_all)(?:@\w+)?(?:\s+(\S+))?$/i, async (msg, match) => {
  if (!isAdminActor(msg.from)) return;

  const activeCount = getActiveVipCount();
  if (activeCount === 0) {
    return bot.sendMessage(
      msg.chat.id,
      `⚠️ មិនមានសមាជិក VIP សកម្មនៅក្នុង Database ទេ (0 នាក់)។`,
      { parse_mode: 'HTML' }
    );
  }

  const daysRaw = match?.[1] ? String(match[1]).trim() : '';
  if (!daysRaw) {
    pendingAdminAddDays.set(String(msg.from.id), {
      mode: 'all',
      targetUserId: 'all',
      createdAt: Date.now()
    });
    const promptView = buildAddDaysPromptView({ mode: 'all', activeCount });
    return bot.sendMessage(msg.chat.id, promptView.text, {
      parse_mode: 'HTML',
      reply_markup: promptView.reply_markup
    });
  }

  const days = parseDaysInput(daysRaw);
  if (!Number.isFinite(days)) {
    return bot.sendMessage(
      msg.chat.id,
      `ℹ️ <b>របៀបប្រើ៖</b> <code>/add_days_all &lt;ចំនួនថ្ងៃ&gt;</code>\nឧទាហរណ៍៖ <code>/add_days_all 15</code>`,
      { parse_mode: 'HTML' }
    );
  }

  const confirmView = buildAddDaysConfirmView({ mode: 'all', days, activeCount });
  await bot.sendMessage(msg.chat.id, confirmView.text, {
    parse_mode: 'HTML',
    reply_markup: confirmView.reply_markup
  });
});

// -------------------------------------------------------------
// 8. Persistent Bottom Reply Keyboard Tap Handlers
// -------------------------------------------------------------
bot.on('message', async (msg) => {
  if (msg.chat.type !== 'private') return;
  const text = String(msg.text || '').trim();
  if (!text || text.startsWith('/')) return;

  const chatId = msg.chat.id;
  const userId = msg.from.id;

  try {
    if (text === CUSTOMER_KEYBOARD_BUTTONS.BUY_RENEW) {
      pendingDramaRequestSessions.delete(String(userId));
      const selectedPlanId = db.getSelectedPlan(userId) || DEFAULT_PLAN_ID;
      await sendPaymentCard(chatId, selectedPlanId);
      return;
    }

    if (text === CUSTOMER_KEYBOARD_BUTTONS.MY_STATUS) {
      pendingDramaRequestSessions.delete(String(userId));
      await sendVipStatus(chatId, userId, msg.from.first_name || '');
      return;
    }

    // All Admin reply-keyboard actions enforce strict isAdminActor()
    if (text === ADMIN_KEYBOARD_BUTTONS.MEMBERS) {
      if (!isAdminActor(msg.from)) return;
      pendingAdminAddDays.delete(String(userId));
      await sendMembersPage(chatId, 1);
      return;
    }
    if (text === ADMIN_KEYBOARD_BUTTONS.EXPIRING) {
      if (!isAdminActor(msg.from)) return;
      pendingAdminAddDays.delete(String(userId));
      await sendExpiringSoon(chatId);
      return;
    }
    if (text === ADMIN_KEYBOARD_BUTTONS.ADD_DAYS) {
      if (!isAdminActor(msg.from)) return;
      pendingAdminAddDays.delete(String(userId));
      await sendAddDaysPicker(chatId, 1);
      return;
    }
    if (text === ADMIN_KEYBOARD_BUTTONS.DB_STATS) {
      if (!isAdminActor(msg.from)) return;
      pendingAdminAddDays.delete(String(userId));
      await sendDbStats(chatId);
      return;
    }
    if (text === ADMIN_KEYBOARD_BUTTONS.PERMISSIONS) {
      if (!isAdminActor(msg.from)) return;
      pendingAdminAddDays.delete(String(userId));
      await sendCheckPermissions(chatId);
      return;
    }
    if (text === ADMIN_KEYBOARD_BUTTONS.CUSTOMER_UI) {
      if (!isAdminActor(msg.from)) return;
      pendingAdminAddDays.delete(String(userId));
      const selectedPlanId = db.getSelectedPlan(userId) || DEFAULT_PLAN_ID;
      await sendPaymentCard(chatId, selectedPlanId);
      return;
    }

    // Handle typed number of days when Admin is in interactive Add Days flow
    if (isAdminActor(msg.from) && pendingAdminAddDays.has(String(userId))) {
      const session = pendingAdminAddDays.get(String(userId));
      if (!session || (Date.now() - session.createdAt) > ADD_DAYS_SESSION_TTL_MS) {
        pendingAdminAddDays.delete(String(userId));
        return;
      }

      const days = parseDaysInput(text);
      if (!Number.isFinite(days)) {
        await bot.sendMessage(
          chatId,
          `⚠️ សូមវាយតែលេខចំនួនថ្ងៃ (1 ដល់ 3650) ឧទាហរណ៍៖ <code>15</code>`,
          {
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [[{ text: '❌ បោះបង់', callback_data: 'add_days_cancel' }]]
            }
          }
        );
        return;
      }

      pendingAdminAddDays.delete(String(userId));
      if (session.mode === 'all') {
        const activeCount = getActiveVipCount();
        if (activeCount === 0) {
          await bot.sendMessage(chatId, `⚠️ មិនមានសមាជិក VIP សកម្មនៅក្នុង Database ទេ (0 នាក់)។`, { parse_mode: 'HTML' });
          return;
        }
        const confirmView = buildAddDaysConfirmView({ mode: 'all', days, activeCount });
        await bot.sendMessage(chatId, confirmView.text, {
          parse_mode: 'HTML',
          reply_markup: confirmView.reply_markup
        });
      } else {
        const pickedUser = db.getUser(session.targetUserId) || { userId: session.targetUserId };
        const confirmView = buildAddDaysConfirmView({ mode: 'user', user: pickedUser, days });
        await bot.sendMessage(chatId, confirmView.text, {
          parse_mode: 'HTML',
          reply_markup: confirmView.reply_markup
        });
      }
      return;
    }

    // Handle typed drama request when user is in interactive /request flow
    if (pendingDramaRequestSessions.has(String(userId))) {
      const reqSession = pendingDramaRequestSessions.get(String(userId));
      pendingDramaRequestSessions.delete(String(userId));
      if (!reqSession || (Date.now() - reqSession.createdAt) > DRAMA_REQUEST_SESSION_TTL_MS) {
        return;
      }
      await submitDramaRequestFromBot(msg, text);
    }
  } catch (err) {
    console.error('Error handling reply keyboard button:', err.message);
  }
});

console.log('✅ Bot is initialized and listening for messages!');
