require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const {
  DEFAULT_PLAN_ID,
  escapeHTML,
  formatDate,
  normalizeAccountNumber,
  getPlans,
  resolvePlan,
  resolveAdminContactUrl,
  buildContactAdminKeyboard,
  buildWelcomeCaption,
  buildWelcomeKeyboard,
  buildAdminApprovalKeyboard,
  buildVipStatusView,
  buildPaymentReceivedView,
  classifyCallbackAction
} = require('./ui');

const token = process.env.BOT_TOKEN;
if (!token) {
  console.error('❌ Error: BOT_TOKEN is missing in .env!');
  process.exit(1);
}

// Create Bot instance with polling
const bot = new TelegramBot(token, { polling: true });

// Configuration variables
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID ? String(process.env.ADMIN_CHAT_ID).trim() : null;
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'ny_panha').trim().replace(/^@/, '');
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
  khqrImage1m: KHQR_IMAGE_1M,
  khqrImage3m: KHQR_IMAGE_3M,
  khqrImage6m: KHQR_IMAGE_6M
};

// Cache Telegram file_id per QR file path so in-place plan switching is instant (<150ms)
const qrFileIdCache = new Map();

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
console.log(`📌 Admin Chat ID: ${ADMIN_CHAT_ID || 'NOT SET'}`);
console.log(`📌 Admin Contact: ${resolveAdminContactUrl(UI_CONFIG) || 'NOT SET'}`);
console.log(`📌 VIP Channel ID: ${VIP_CHANNEL_ID || 'NOT SET'}`);
for (const plan of getPlans(UI_CONFIG)) {
  const resolved = resolvePlanKhqrPath(plan);
  console.log(`[KHQR] ${plan.id} ($${plan.priceUsd}): ${resolved ? `ready (${path.relative(__dirname, resolved)})` : `MISSING (${plan.imagePath})`}`);
}

async function sendPaymentCard(chatId, planId = DEFAULT_PLAN_ID) {
  const plan = resolvePlan(planId, UI_CONFIG);
  const khqrPath = resolvePlanKhqrPath(plan);
  if (khqrPath) {
    try {
      const mediaSource = qrFileIdCache.get(khqrPath) || khqrPath;
      const sent = await bot.sendPhoto(chatId, mediaSource, {
        caption: buildWelcomeCaption(UI_CONFIG, { planId: plan.id, withPhoto: true }),
        parse_mode: 'HTML',
        reply_markup: buildWelcomeKeyboard(UI_CONFIG, { selectedPlanId: plan.id })
      });
      cachePhotoFileId(khqrPath, sent);
      return;
    } catch (err) {
      // Clear cached file_id in case it expired and retry once from disk if needed
      if (qrFileIdCache.has(khqrPath)) {
        qrFileIdCache.delete(khqrPath);
        try {
          const sent = await bot.sendPhoto(chatId, khqrPath, {
            caption: buildWelcomeCaption(UI_CONFIG, { planId: plan.id, withPhoto: true }),
            parse_mode: 'HTML',
            reply_markup: buildWelcomeKeyboard(UI_CONFIG, { selectedPlanId: plan.id })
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
  // Keep payment instructions usable if the image cannot be sent.
  await bot.sendMessage(chatId, buildWelcomeCaption(UI_CONFIG, { planId: plan.id, withPhoto: false }), {
    parse_mode: 'HTML',
    reply_markup: buildWelcomeKeyboard(UI_CONFIG, { selectedPlanId: plan.id })
  });
}

async function switchPaymentCardPlan(query, planId) {
  const chatId = query.message?.chat?.id || query.from.id;
  const messageId = query.message?.message_id;
  const plan = resolvePlan(planId, UI_CONFIG);

  db.setSelectedPlan(query.from.id, plan.id);
  await bot.answerCallbackQuery(query.id, { text: `✅ កញ្ចប់ ${plan.label} (${plan.shortPrice})` });

  const khqrPath = resolvePlanKhqrPath(plan);
  const canEditPhotoInPlace = Boolean(khqrPath && messageId && Array.isArray(query.message?.photo));

  if (canEditPhotoInPlace) {
    const caption = buildWelcomeCaption(UI_CONFIG, { planId: plan.id, withPhoto: true });
    const replyMarkup = buildWelcomeKeyboard(UI_CONFIG, { selectedPlanId: plan.id });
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
  } catch (err) {
    try {
      await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
    } catch (e) {
      console.warn('Could not post announcement to group:', e.message);
    }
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
bot.onText(/\/start/, async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const user = db.getUser(userId);

  try {
    // Check if user is already an active VIP
    if (user && user.status === 'active' && new Date(user.expiryDate) > new Date()) {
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
// 4. Handle Payment Slip (Photo upload from User)
// -------------------------------------------------------------
bot.on('photo', async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const user = msg.from;

  // Ignore photos sent in groups
  if (msg.chat.type !== 'private') return;

  const photo = msg.photo[msg.photo.length - 1]; // Highest resolution
  const fileUniqueId = photo.file_unique_id;

  // 1. Anti-Fraud: Check if this exact slip image was already submitted/used before!
  if (db.isSlipUsed(fileUniqueId)) {
    console.log(`[FRAUD PREVENTED] Duplicate slip rejected for user ${userId} (${user.first_name})`);
    const duplicateOpts = { parse_mode: 'HTML' };
    const contactKb = buildContactAdminKeyboard(UI_CONFIG);
    if (contactKb) duplicateOpts.reply_markup = contactKb;
    return bot.sendMessage(
      chatId,
      `⚠️ <b>វិក្កយបត្រនេះធ្លាប់ត្រូវបានប្រើប្រាស់រួចហើយ!</b>\n\n` +
      `ប្រព័ន្ធបានរកឃើញថារូបភាពវិក្កយបត្រនេះ ធ្លាប់បានប្រើប្រាស់រួចមកហើយ។ សូមកុំផ្ញើវិក្កយបត្រចាស់ ឬដដែល។\n\n` +
      `ប្រសិនបើមានបញ្ហា ឬការយល់ច្រឡំ សូមទាក់ទងមក Admin ដោយផ្ទាល់!`,
      duplicateOpts
    );
  }

  // 2. Prevent spamming: Check if user already has a pending payment waiting for approval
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

  const paymentId = `pay_${Date.now()}`;
  const selectedPlan = resolvePlan(db.getSelectedPlan(userId), UI_CONFIG);

  // Notify User
  const receivedView = buildPaymentReceivedView(UI_CONFIG, { planId: selectedPlan.id });
  await bot.sendMessage(chatId, receivedView.text, {
    parse_mode: 'HTML',
    reply_markup: receivedView.reply_markup
  });

  // If Admin is configured, forward slip for 1-Click Approval
  if (ADMIN_CHAT_ID) {
    const adminCaption = `📩 <b>សំណើសុំចូល VIP ថ្មី!</b>\n\n` +
      `👤 ឈ្មោះ: <b>${escapeHTML(user.first_name || '')} ${escapeHTML(user.last_name || '')}</b>\n` +
      `🔗 Username: @${escapeHTML(user.username || 'គ្មាន')}\n` +
      `🆔 User ID: <code>${userId}</code>\n` +
      `💰 កញ្ចប់ជ្រើសរើស: <b>${escapeHTML(selectedPlan.title)} ($${escapeHTML(selectedPlan.priceUsd)} / ${selectedPlan.days} ថ្ងៃ)</b>\n` +
      `📅 ម៉ោង: <b>${formatDate(new Date())}</b>`;

    const inlineKeyboard = buildAdminApprovalKeyboard({
      userId,
      paymentId,
      selectedPlanId: selectedPlan.id,
      config: UI_CONFIG
    });

    try {
      const sentMsg = await bot.sendPhoto(ADMIN_CHAT_ID, photo.file_id, {
        caption: adminCaption,
        parse_mode: 'HTML',
        reply_markup: inlineKeyboard
      });

      db.savePendingPayment({
        id: paymentId,
        userId: userId,
        name: `${user.first_name || ''} ${user.last_name || ''}`.trim(),
        username: user.username || null,
        planId: selectedPlan.id,
        planTitle: selectedPlan.title,
        planDays: selectedPlan.days,
        planPriceUsd: selectedPlan.priceUsd,
        photoFileId: photo.file_id,
        fileUniqueId: fileUniqueId,
        adminMessageId: sentMsg.message_id
      });
    } catch (err) {
      console.error('Error sending slip to admin:', err.message);
    }
  } else {
    console.warn('⚠️ Warning: ADMIN_CHAT_ID is not configured in .env! Cannot forward slip to Admin.');
  }
});

// -------------------------------------------------------------
// 5. Handle Inline Button Callbacks (User Actions + Admin Approve/Reject)
// -------------------------------------------------------------
bot.on('callback_query', async (query) => {
  const actorId = String(query.from.id);
  const parsed = classifyCallbackAction(query.data);

  // User-facing callbacks (scoped strictly to the clicking user)
  if (parsed.scope === 'user') {
    const chatId = query.message?.chat?.id || query.from.id;
    try {
      if (parsed.action === 'select_plan') {
        await switchPaymentCardPlan(query, parsed.planId);
      } else if (parsed.action === 'check_vip_status') {
        await bot.answerCallbackQuery(query.id);
        await sendVipStatus(chatId, query.from.id, query.from.first_name || '');
      } else if (parsed.action === 'resend_qr') {
        const selectedPlanId = db.getSelectedPlan(query.from.id) || DEFAULT_PLAN_ID;
        await bot.answerCallbackQuery(query.id, { text: '🔄 កំពុងផ្ញើ KHQR ម្តងទៀត...' });
        await sendPaymentCard(chatId, selectedPlanId);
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
  if (ADMIN_CHAT_ID && actorId !== ADMIN_CHAT_ID) {
    return bot.answerCallbackQuery(query.id, { text: '⛔ អ្នកគ្មានសិទ្ធិអនុម័តទេ!', show_alert: true });
  }

  const { action, targetUserId, paymentId, planId: requestedPlanId } = parsed;

  if (action === 'approve') {
    if (!VIP_CHANNEL_ID) {
      return bot.answerCallbackQuery(query.id, { text: '❌ Error: VIP_CHANNEL_ID មិនទាន់ដាក់ក្នុង .env ទេ!', show_alert: true });
    }

    try {
      // 0. Ensure user is unbanned if they were previously removed or expired
      try {
        await bot.unbanChatMember(VIP_CHANNEL_ID, targetUserId, { only_if_banned: true });
      } catch (e) {
        // Ignore if user was not banned
      }

      // 1. Create a SINGLE-USE invite link (member_limit: 1, expire in 48h if unused)
      const expireUnix = Math.floor(Date.now() / 1000) + (48 * 3600);
      let inviteLinkObj;
      try {
        inviteLinkObj = await bot.createChatInviteLink(VIP_CHANNEL_ID, {
          member_limit: 1,
          expire_date: expireUnix,
          name: `VIP-${targetUserId}`
        });
      } catch (err) {
        if (err.response?.body?.parameters?.migrate_to_chat_id) {
          VIP_CHANNEL_ID = String(err.response.body.parameters.migrate_to_chat_id);
          console.log(`[AUTO-MIGRATE] Upgraded to Supergroup ID: ${VIP_CHANNEL_ID}`);
          inviteLinkObj = await bot.createChatInviteLink(VIP_CHANNEL_ID, {
            member_limit: 1,
            expire_date: expireUnix,
            name: `VIP-${targetUserId}`
          });
        } else {
          throw err;
        }
      }

      // 2. Calculate Expiry Date based on approved plan (30 / 90 / 180 days)
      const paymentInfo = db.getPayment(paymentId);
      const approvedPlan = resolvePlan(requestedPlanId || paymentInfo?.planId || DEFAULT_PLAN_ID, UI_CONFIG);
      const expiryDate = new Date(Date.now() + approvedPlan.days * 24 * 60 * 60 * 1000);

      // 3. Save to Database
      db.saveUser({
        userId: targetUserId,
        name: paymentInfo?.name || undefined,
        planId: approvedPlan.id,
        planName: approvedPlan.title,
        durationDays: approvedPlan.days,
        joinedAt: new Date().toISOString(),
        expiryDate: expiryDate.toISOString(),
        status: 'active',
        inviteLink: inviteLinkObj.invite_link,
        reminderSent: false
      });

      db.updatePayment(paymentId, {
        status: 'approved',
        approvedPlanId: approvedPlan.id,
        approvedDays: approvedPlan.days
      });

      // 4. Send the exclusive single-use link to user
      const congratText = `🎉 <b>សូមស្វាគមន៍មកកាន់ ${escapeHTML(approvedPlan.title)}!</b>\n\n` +
        `🌟 <b>សូមអរគុណសម្រាប់ការជាវសមាជិក VIP របស់យើងខ្ញុំ</b>\n` +
        `⌛ <b>សុពលភាព: ${escapeHTML(approvedPlan.label)} (${approvedPlan.days} ថ្ងៃ)</b> (ផុតកំណត់: ${formatDate(expiryDate)})\n` +
        `🔗 <b>Link ចូលក្រុម:</b>\n` +
        `${inviteLinkObj.invite_link}\n\n` +
        `⚠️ <b>ចំណាំ: Link នេះសម្រាប់ប្រើតែ 1 នាក់ប៉ុណ្ណោះ</b>\n` +
        `<b>ហើយនឹងផុតសុពលភាពភ្លាមៗពេលចុចចូលរួច!</b>`;

      await bot.sendMessage(targetUserId, congratText, { parse_mode: 'HTML' });

      // 5. Post Announcement in # General Topic
      const memberName = paymentInfo?.name || 'សមាជិកថ្មី';
      const generalText = `🎉 <b>សូមស្វាគមន៍មកកាន់ ${escapeHTML(approvedPlan.title)}!</b>\n\n` +
        `👤 <b>សមាជិក:</b> ${escapeHTML(memberName)}\n` +
        `⌛ <b>រយៈពេលសមាជិក:</b> ${escapeHTML(approvedPlan.label)}\n` +
        `📅 <b>ផុតកំណត់នៅ:</b> ${formatDate(expiryDate)}\n\n` +
        `✨ <b>សូមរីករាយជាមួយការចែករំលែក និងអត្ថប្រយោជន៍ VIP!</b> ✨`;

      await postToGeneralTopic(VIP_CHANNEL_ID, generalText);

      // 6. Update Admin message
      await bot.editMessageCaption(
        `${query.message.caption}\n\n✅ <b>APPROVED (${escapeHTML(approvedPlan.label)} • ${approvedPlan.days} ថ្ងៃ)</b>\n🔗 Link: ${inviteLinkObj.invite_link}\n📅 ផុតកំណត់: ${formatDate(expiryDate)}`,
        {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML'
        }
      );

      bot.answerCallbackQuery(query.id, { text: `✅ បាន Approve កញ្ចប់ ${approvedPlan.label} និងផ្ញើ Link រួចរាល់!` });
    } catch (err) {
      console.error('Error creating invite link or sending to user:', err.message);
      bot.answerCallbackQuery(query.id, { text: `❌ Error: ${err.message}`, show_alert: true });
    }
  } else if (action === 'reject') {
    db.updatePayment(paymentId, { status: 'rejected' });

    // Inform user
    const rejectOpts = { parse_mode: 'HTML' };
    const contactKb = buildContactAdminKeyboard(UI_CONFIG);
    if (contactKb) rejectOpts.reply_markup = contactKb;
    bot.sendMessage(
      targetUserId,
      `⚠️ <b>ការជូនដំណឹង៖</b>\n\nវិក្កយបត្ររបស់អ្នកមិនត្រូវបានអនុម័តទេ (អាចមកពីផ្ទេរមិនគ្រប់ ឬមិនឃើញទឹកប្រាក់ចូល)។\nសូមពិនិត្យឡើងវិញ ឬទាក់ទងមក Admin ដោយផ្ទាល់!`,
      rejectOpts
    );

    // Update Admin message
    bot.editMessageCaption(
      `${query.message.caption}\n\n❌ <b>REJECTED ដោយ Admin</b>`,
      {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        parse_mode: 'HTML'
      }
    );

    bot.answerCallbackQuery(query.id, { text: '❌ បាន Reject សំណើនេះ' });
  }
});

// -------------------------------------------------------------
// 6. Scheduled Cron Job (Runs every hour to check expiry & auto-kick)
// -------------------------------------------------------------
cron.schedule('0 * * * *', async () => {
  console.log('⏰ Running VIP membership expiry check...');
  if (!VIP_CHANNEL_ID) return;

  const users = db.getAllUsers();
  const now = new Date();

  for (const user of users) {
    if (user.status !== 'active') continue;

    const expiry = new Date(user.expiryDate);

    // Case A: Expired -> AUTO KICK!
    if (now >= expiry) {
      console.log(`🚫 User ${user.userId} has expired. Kicking from VIP...`);
      try {
        await bot.banChatMember(VIP_CHANNEL_ID, user.userId);
        await bot.unbanChatMember(VIP_CHANNEL_ID, user.userId);

        db.saveUser({ userId: user.userId, status: 'expired' });

        const expiredDays = user.durationDays || DURATION_DAYS;
        // Inform User
        bot.sendMessage(
          user.userId,
          `⚠️ <b>VIP Membership របស់អ្នកបានផុតកំណត់ ${expiredDays} ថ្ងៃហើយ!</b>\n\n` +
          `ដើម្បីបន្តទស្សនារឿងភាគថ្មីៗ សូមចុច /start ដើម្បីបង់ប្រាក់បន្តកញ្ចប់ VIP ថ្មី។ សូមអរគុណ!`,
          { parse_mode: 'HTML' }
        );

        // Notify Admin
        if (ADMIN_CHAT_ID) {
          bot.sendMessage(
            ADMIN_CHAT_ID,
            `ℹ️ <b>Auto-Kick:</b> User ID <code>${user.userId}</code> (${escapeHTML(user.name || '')}) បានផុតកំណត់ ${expiredDays} ថ្ងៃ ហើយ Bot បាន kick ចេញពី VIP Group រួចរាល់។`,
            { parse_mode: 'HTML' }
          );
        }
      } catch (err) {
        console.error(`Failed to kick user ${user.userId}:`, err.message);
      }
    }
    // Case B: Reminder (Within 2 days of expiry)
    else {
      const hoursLeft = (expiry - now) / (1000 * 60 * 60);
      if (hoursLeft <= 48 && !user.reminderSent) {
        console.log(`📩 Sending 48h reminder to User ${user.userId}...`);
        try {
          await bot.sendMessage(
            user.userId,
            `⏰ <b>ជម្រាបសួរ ${escapeHTML(user.name || '')}!</b>\n\n` +
            `កញ្ចប់ VIP របស់អ្នកនឹងផុតកំណត់នៅថ្ងៃ <b>${formatDate(expiry)}</b> (សល់ ២ ថ្ងៃទៀត)។\n\n` +
            `ដើម្បីកុំឱ្យដាច់ការទស្សនា សូមចុច /start ដើម្បីបង់ប្រាក់បន្តកញ្ចប់ជាមុន!`,
            { parse_mode: 'HTML' }
          );
          db.saveUser({ userId: user.userId, reminderSent: true });
        } catch (err) {
          console.error(`Failed to send reminder to user ${user.userId}:`, err.message);
        }
      }
    }
  }
});

// -------------------------------------------------------------
// 7. /stats command (Admin Only)
// -------------------------------------------------------------
bot.onText(/\/stats/, (msg) => {
  const userId = String(msg.from.id);
  if (ADMIN_CHAT_ID && userId !== ADMIN_CHAT_ID) return;

  const users = db.getAllUsers();
  const active = users.filter(u => u.status === 'active' && new Date(u.expiryDate) > new Date()).length;
  const expired = users.filter(u => u.status === 'expired' || new Date(u.expiryDate) <= new Date()).length;

  bot.sendMessage(
    msg.chat.id,
    `📊 <b>ស្ថិតិ VIP Membership:</b>\n\n` +
    `- សមាជិកសកម្ម (Active): <b>${active} នាក់</b>\n` +
    `- ផុតកំណត់ (Expired): <b>${expired} នាក់</b>\n` +
    `- សរុបទាំងអស់: <b>${users.length} នាក់</b>`,
    { parse_mode: 'HTML' }
  );
});

// -------------------------------------------------------------
// 8. /invite or /link command (Admin Only - Manual Invite Link Generator)
// -------------------------------------------------------------
bot.onText(/\/(invite|link)/i, async (msg) => {
  const userId = String(msg.from.id);
  if (ADMIN_CHAT_ID && userId !== ADMIN_CHAT_ID) return;

  try {
    const expireUnix = Math.floor(Date.now() / 1000) + 86400 * 7; // 7 days
    const linkObj = await bot.createChatInviteLink(VIP_CHANNEL_ID, {
      member_limit: 1,
      expire_date: expireUnix,
      name: `Admin-Gen-${Date.now()}`
    });

    await bot.sendMessage(
      msg.chat.id,
      `🔗 <b>Link ចូលក្រុម VIP (បង្កើតដោយ Dragon Town VIP Access):</b>\n\n` +
      `${linkObj.invite_link}\n\n` +
      `⚠️ <b>ចំណាំ:</b> Link នេះប្រើបានតែ 1 នាក់ប៉ុណ្ណោះ និងមានសុពលភាព 7 ថ្ងៃ។ ពេលផ្ញើទៅនរណាម្នាក់ Telegram នឹងបង្ហាញថា:\n` +
      `<i>«Dragon Town VIP Access invites you to join this group on Telegram.»</i>`,
      { parse_mode: 'HTML' }
    );
  } catch (err) {
    console.error('Error generating invite link:', err.message);
    bot.sendMessage(msg.chat.id, `❌ បរាជ័យក្នុងការបង្កើត Link: ${err.message}`);
  }
});

console.log('✅ Bot is initialized and listening for messages!');
