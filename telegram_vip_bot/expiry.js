const {
  escapeHTML,
  formatDate,
  buildRenewVipKeyboard,
  getUserExpiresAt
} = require('./ui');

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const DEFAULT_UNBAN_DELAY_MS = 1500;

function defaultSleep(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

function isIgnorableKickError(err) {
  const msg = String(err?.message || err?.response?.body?.description || '').toLowerCase();
  return (
    msg.includes('user_not_participant') ||
    msg.includes('participant_id_invalid') ||
    msg.includes('user is an administrator') ||
    msg.includes('chat_admin_required') ||
    msg.includes("can't remove chat owner")
  );
}

async function kickAndUnbanExpiredUser({
  bot,
  vipChannelId,
  userId,
  unbanDelayMs = DEFAULT_UNBAN_DELAY_MS,
  sleep = defaultSleep,
  logger = console
} = {}) {
  try {
    await bot.banChatMember(vipChannelId, userId);
    if (unbanDelayMs > 0) {
      await sleep(unbanDelayMs);
    }
    await bot.unbanChatMember(vipChannelId, userId, { only_if_banned: true });
    logger.log(`[VIP Expiry] Kicked & unbanned userId=${userId}`);
    return { kicked: true, unbanned: true, error: null };
  } catch (err) {
    const errMsg = err?.response?.body?.description || err?.message || 'unknown error';
    logger.warn(`[VIP Expiry] Kick/unban warning for userId=${userId}: ${errMsg}`);
    return {
      kicked: false,
      unbanned: false,
      ignorable: isIgnorableKickError(err),
      error: errMsg
    };
  }
}

async function runExpirySweep({
  bot,
  db,
  vipChannelId,
  adminChatId = null,
  uiConfig = {},
  now = new Date(),
  unbanDelayMs = DEFAULT_UNBAN_DELAY_MS,
  sleep = defaultSleep,
  logger = console
} = {}) {
  if (!vipChannelId) {
    return { skipped: true, kicked: 0, warned: 0, errors: 0 };
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const users = db.getAllUsers();
  let kicked = 0;
  let warned = 0;
  let errors = 0;

  for (const user of users) {
    if (user.status !== 'active') continue;

    const expiresAt = getUserExpiresAt(user);
    if (!expiresAt) continue;

    const msLeft = expiresAt.getTime() - nowDate.getTime();

    // Case A: Expired -> Ban, wait 1500ms, Unban (not permanently blacklisted), mark expired, DM user
    if (msLeft <= 0) {
      const kickResult = await kickAndUnbanExpiredUser({
        bot,
        vipChannelId,
        userId: user.userId,
        unbanDelayMs,
        sleep,
        logger
      });

      if (kickResult.kicked || kickResult.ignorable) {
        db.saveUser({ userId: user.userId, status: 'expired' });
      }
      if (kickResult.kicked) {
        kicked++;
      } else {
        errors++;
      }

      const expiredDays = user.planDays || user.durationDays || 30;
      const renewKb = buildRenewVipKeyboard(uiConfig, '🔄 បន្ត VIP ឥឡូវនេះ');

      try {
        await bot.sendMessage(
          user.userId,
          `⚠️ <b>សមាជិកភាព VIP របស់អ្នកបានផុតកំណត់ (${expiredDays} ថ្ងៃ) ហើយ!</b>\n\n` +
          `<blockquote>🎬 ដើម្បីចូលក្រុម <b>Dragon Town VIP 🎬</b> ម្តងទៀត និងបន្តទស្សនារឿងថ្មីៗ សូមចុចប៊ូតុងខាងក្រោមដើម្បីបង់ប្រាក់បន្តកញ្ចប់។</blockquote>`,
          { parse_mode: 'HTML', reply_markup: renewKb }
        );
      } catch (dmErr) {
        logger.warn(`[VIP Expiry] Could not DM expired userId=${user.userId}: ${dmErr.message}`);
      }

      if (adminChatId) {
        const statusNote = kickResult.kicked
          ? 'Bot បាន kick & unban ចេញពី VIP Group រួចរាល់ ✅'
          : `ចំណាំ៖ មិនអាច kick បាន (${escapeHTML(kickResult.error || 'unknown')})`;
        try {
          await bot.sendMessage(
            adminChatId,
            `ℹ️ <b>[VIP Expiry]</b> User ID <code>${user.userId}</code> (${escapeHTML(user.name || 'គ្មានឈ្មោះ')}) បានផុតកំណត់ (${expiredDays} ថ្ងៃ)។\n${statusNote}`,
            { parse_mode: 'HTML' }
          );
        } catch (adminErr) {
          logger.warn(`[VIP Expiry] Could not notify admin for userId=${user.userId}: ${adminErr.message}`);
        }
      }
      continue;
    }

    // Case B: 3-Day Reminder (expiresAt - now <= 3 days and !warned3d)
    const alreadyWarned = Boolean(user.warned3d || user.reminderSent);
    if (msLeft <= THREE_DAYS_MS && !alreadyWarned) {
      const daysRemaining = Math.max(1, Math.ceil(msLeft / (1000 * 60 * 60 * 24)));
      const renewKb = buildRenewVipKeyboard(uiConfig, '🔄 បន្ត VIP');

      try {
        await bot.sendMessage(
          user.userId,
          `⏰ <b>ជម្រាបសួរ ${escapeHTML(user.name || 'សមាជិក VIP')}!</b>\n\n` +
          `<blockquote>💎 កញ្ចប់ VIP របស់អ្នកនឹងផុតកំណត់នៅថ្ងៃ <b>${formatDate(expiresAt)}</b>\n` +
          `⏳ នៅសល់ប្រហែល <b>${daysRemaining} ថ្ងៃទៀត</b></blockquote>\n\n` +
          `ដើម្បីកុំឱ្យដាច់ការទស្សនា សូមចុចប៊ូតុងខាងក្រោមដើម្បីបន្តកញ្ចប់ជាមុន (ថ្ងៃថ្មីនឹងបូកបន្ថែមពីលើថ្ងៃចាស់ដោយស្វ័យប្រវត្តិ) ✅`,
          { parse_mode: 'HTML', reply_markup: renewKb }
        );
        db.saveUser({ userId: user.userId, warned3d: true, reminderSent: true });
        warned++;
        logger.log(`[VIP Expiry] Sent 3-day reminder to userId=${user.userId}`);
      } catch (err) {
        errors++;
        logger.warn(`[VIP Expiry] Failed to send 3-day reminder to userId=${user.userId}: ${err.message}`);
      }
    }
  }

  return { skipped: false, kicked, warned, errors };
}

async function checkBotGroupPermissions({ bot, vipChannelId } = {}) {
  if (!vipChannelId) {
    return {
      ok: false,
      error: 'VIP_CHANNEL_ID is not configured in .env'
    };
  }
  const me = await bot.getMe();
  const [chat, member] = await Promise.all([
    bot.getChat(vipChannelId).catch(() => null),
    bot.getChatMember(vipChannelId, me.id)
  ]);

  const isAdmin = member.status === 'administrator' || member.status === 'creator';
  const canInviteUsers = member.status === 'creator' ? true : Boolean(member.can_invite_users);
  const canRestrictMembers = member.status === 'creator' ? true : Boolean(member.can_restrict_members);

  return {
    ok: isAdmin && canInviteUsers && canRestrictMembers,
    botUsername: me.username,
    chatId: String(vipChannelId),
    chatTitle: chat?.title || String(vipChannelId),
    status: member.status,
    isAdmin,
    canInviteUsers,
    canRestrictMembers
  };
}

module.exports = {
  THREE_DAYS_MS,
  DEFAULT_UNBAN_DELAY_MS,
  isIgnorableKickError,
  kickAndUnbanExpiredUser,
  runExpirySweep,
  checkBotGroupPermissions
};
