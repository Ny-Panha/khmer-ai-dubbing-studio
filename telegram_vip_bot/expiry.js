const {
  escapeHTML,
  formatDate,
  buildRenewVipKeyboard,
  buildExpiredUserNoticeText,
  buildAdminExpiryAlertCard,
  getUserExpiresAt
} = require('./ui');

const DAY_MS = 24 * 60 * 60 * 1000;
const THREE_DAYS_MS = 3 * DAY_MS;
const MAX_ADD_DAYS = 3650;
const DEFAULT_UNBAN_DELAY_MS = 1500;

function defaultSleep(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

function isUserActiveAt(user, nowDate) {
  if (!user || user.status !== 'active') return false;
  const expiresAt = getUserExpiresAt(user);
  return Boolean(expiresAt && expiresAt.getTime() > nowDate.getTime());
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
  } catch (err) {
    const errMsg = err?.response?.body?.description || err?.message || 'unknown error';
    logger.warn(`[VIP Expiry] Kick warning for userId=${userId}: ${errMsg}`);
    return {
      kicked: false,
      unbanned: false,
      ignorable: isIgnorableKickError(err),
      error: errMsg
    };
  }

  try {
    if (unbanDelayMs > 0) {
      await sleep(unbanDelayMs);
    }
    await bot.unbanChatMember(vipChannelId, userId, { only_if_banned: true });
    logger.log(`[VIP Expiry] Kicked & unbanned userId=${userId}`);
    return { kicked: true, unbanned: true, error: null };
  } catch (unbanErr) {
    const unbanErrMsg = unbanErr?.response?.body?.description || unbanErr?.message || 'unknown error';
    logger.warn(`[VIP Expiry] Kicked userId=${userId}, but unban failed: ${unbanErrMsg}`);
    return {
      kicked: true,
      unbanned: false,
      ignorable: isIgnorableKickError(unbanErr),
      error: unbanErrMsg
    };
  }
}

async function notifyExpiredUser({ bot, userId, expiredDays = 30, removedFromGroup = false, uiConfig = {}, logger = console }) {
  const renewKb = buildRenewVipKeyboard(uiConfig, '🔄 បន្ត VIP ឥឡូវនេះ');
  try {
    await bot.sendMessage(
      userId,
      buildExpiredUserNoticeText({ expiredDays, removedFromGroup }),
      { parse_mode: 'HTML', reply_markup: renewKb }
    );
    return true;
  } catch (dmErr) {
    logger.warn(`[VIP Expiry] Could not DM expired userId=${userId}: ${dmErr.message}`);
    return false;
  }
}

async function runExpirySweep({
  bot,
  db,
  vipChannelId,
  adminChatId = null,
  uiConfig = {},
  autoKickOnExpiry = false,
  now = new Date(),
  unbanDelayMs = DEFAULT_UNBAN_DELAY_MS,
  sleep = defaultSleep,
  logger = console
} = {}) {
  if (!vipChannelId && autoKickOnExpiry) {
    return { skipped: true, kicked: 0, alertedAdmin: 0, warned: 0, errors: 0 };
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const users = db.getAllUsers();
  let kicked = 0;
  let alertedAdmin = 0;
  let warned = 0;
  let errors = 0;

  for (const user of users) {
    const eligibleForExpiry =
      user.status === 'active' ||
      (autoKickOnExpiry && user.status === 'expired_pending_action');
    if (!eligibleForExpiry) continue;

    const expiresAt = getUserExpiresAt(user);
    if (!expiresAt) continue;

    const msLeft = expiresAt.getTime() - nowDate.getTime();
    const expiredDays = user.planDays || user.durationDays || 30;

    // Case A: Expired (expiresAt <= now)
    if (msLeft <= 0) {
      if (autoKickOnExpiry) {
        const kickResult = await kickAndUnbanExpiredUser({
          bot,
          vipChannelId,
          userId: user.userId,
          unbanDelayMs,
          sleep,
          logger
        });

        if (kickResult.kicked || kickResult.ignorable) {
          db.saveUser({ userId: user.userId, status: 'expired', adminNotifiedExpired: true });
        }
        if (kickResult.kicked) {
          kicked++;
        } else {
          errors++;
        }

        await notifyExpiredUser({
          bot,
          userId: user.userId,
          expiredDays,
          removedFromGroup: true,
          uiConfig,
          logger
        });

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

      // Admin-Controlled Mode (AUTO_KICK_ON_EXPIRY === false): alert once per expiry cycle, no auto-kick
      if (user.adminNotifiedExpired) continue;

      await notifyExpiredUser({
        bot,
        userId: user.userId,
        expiredDays,
        removedFromGroup: false,
        uiConfig,
        logger
      });

      let adminAlertSent = !adminChatId;
      if (adminChatId) {
        const card = buildAdminExpiryAlertCard({ user, expiresAt, config: uiConfig });
        try {
          await bot.sendMessage(adminChatId, card.text, {
            parse_mode: 'HTML',
            reply_markup: card.reply_markup
          });
          adminAlertSent = true;
          alertedAdmin++;
          logger.log(`[VIP Expiry] Sent Admin expiry alert for userId=${user.userId}`);
        } catch (adminErr) {
          errors++;
          logger.warn(`[VIP Expiry] Could not send Admin expiry alert for userId=${user.userId}: ${adminErr.message}`);
        }
      }

      if (adminAlertSent) {
        db.saveUser({
          userId: user.userId,
          status: 'expired_pending_action',
          adminNotifiedExpired: true
        });
      }
      continue;
    }

    // Case B: 3-Day Reminder (expiresAt - now <= 3 days and !warned3d)
    if (user.status !== 'active') continue;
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

  return { skipped: false, kicked, alertedAdmin, warned, errors };
}

async function handleAdminExpiryAction({
  action,
  targetUserId,
  bot,
  db,
  vipChannelId,
  uiConfig = {},
  now = new Date(),
  unbanDelayMs = DEFAULT_UNBAN_DELAY_MS,
  sleep = defaultSleep,
  logger = console
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const userId = String(targetUserId || '').trim();
  const latestUser = db.getUser(userId);
  const expiredDays = latestUser?.planDays || latestUser?.durationDays || 30;

  if (action === 'exp_kick') {
    if (isUserActiveAt(latestUser, nowDate)) {
      const activeExpiry = getUserExpiresAt(latestUser);
      return {
        ok: true,
        preventedKick: true,
        showAlert: true,
        toastText: '✅ ភ្ញៀវនេះបានបន្ត VIP រួចហើយ!',
        cardFooter: `✅ <b>មិនបានដកចេញទេ៖ ភ្ញៀវបានបន្ត VIP រួចហើយ</b> (ដល់ ${escapeHTML(formatDate(activeExpiry))})`,
        clearMarkup: true
      };
    }

    if (!vipChannelId) {
      return {
        ok: false,
        showAlert: true,
        toastText: '❌ Error: VIP_CHANNEL_ID មិនទាន់ដាក់ក្នុង .env ទេ!',
        cardFooter: null,
        clearMarkup: false
      };
    }

    const kickResult = await kickAndUnbanExpiredUser({
      bot,
      vipChannelId,
      userId,
      unbanDelayMs,
      sleep,
      logger
    });

    if (!kickResult.kicked && !kickResult.ignorable) {
      return {
        ok: false,
        showAlert: true,
        toastText: `❌ មិនអាចដកចេញបាន៖ ${kickResult.error || 'unknown error'}`,
        cardFooter: null,
        clearMarkup: false
      };
    }

    if (latestUser) {
      db.saveUser({
        userId,
        status: 'expired',
        adminNotifiedExpired: true
      });
    }

    try {
      await bot.sendMessage(
        userId,
        buildExpiredUserNoticeText({ expiredDays, removedFromGroup: true }),
        { parse_mode: 'HTML', reply_markup: buildRenewVipKeyboard(uiConfig, '🔄 បន្ត VIP') }
      );
    } catch (dmErr) {
      logger.warn(`[VIP Expiry] Could not DM kicked userId=${userId}: ${dmErr.message}`);
    }

    const footer = kickResult.kicked
      ? '✅ <b>បានដកចេញពីក្រុមរួចរាល់</b>'
      : '✅ <b>បានប្តូរស្ថានភាពជា Expired</b> (សមាជិកមិននៅក្នុងក្រុមស្រាប់)';

    return {
      ok: true,
      kicked: kickResult.kicked,
      ignorable: Boolean(kickResult.ignorable),
      showAlert: false,
      toastText: '✅ បានដកចេញពីក្រុមរួចរាល់',
      cardFooter: footer,
      clearMarkup: true
    };
  }

  if (action === 'exp_remind') {
    if (isUserActiveAt(latestUser, nowDate)) {
      const activeExpiry = getUserExpiresAt(latestUser);
      return {
        ok: true,
        preventedRemind: true,
        showAlert: true,
        toastText: '✅ ភ្ញៀវនេះបានបន្ត VIP រួចហើយ!',
        cardFooter: `✅ <b>ភ្ញៀវបានបន្ត VIP រួចហើយ</b> (ដល់ ${escapeHTML(formatDate(activeExpiry))})`,
        clearMarkup: true
      };
    }

    try {
      await bot.sendMessage(
        userId,
        buildExpiredUserNoticeText({ expiredDays, removedFromGroup: false }),
        { parse_mode: 'HTML', reply_markup: buildRenewVipKeyboard(uiConfig, '🔄 បន្ត VIP ឥឡូវនេះ') }
      );
      return {
        ok: true,
        reminded: true,
        showAlert: false,
        toastText: '📩 បានផ្ញើសាររំលឹកទៅភ្ញៀវហើយ',
        cardFooter: null,
        clearMarkup: false
      };
    } catch (dmErr) {
      logger.warn(`[VIP Expiry] Could not DM reminder to userId=${userId}: ${dmErr.message}`);
      return {
        ok: false,
        showAlert: true,
        toastText: '⚠️ មិនអាចផ្ញើសារទៅភ្ញៀវបានទេ (គាត់អាច Block Bot)',
        cardFooter: null,
        clearMarkup: false
      };
    }
  }

  if (action === 'exp_grace3d') {
    const existingExpiry = getUserExpiresAt(latestUser);
    const existingExpiryMs = existingExpiry?.getTime() || 0;
    const newExpiresAt = new Date(Math.max(nowDate.getTime(), existingExpiryMs) + THREE_DAYS_MS);
    const nextIso = newExpiresAt.toISOString();

    db.saveUser({
      userId,
      name: latestUser?.name || undefined,
      username: latestUser?.username || undefined,
      planId: latestUser?.planId || '1m',
      planName: latestUser?.planName || undefined,
      planDays: expiredDays,
      durationDays: expiredDays,
      joinedAt: latestUser?.joinedAt || nowDate.toISOString(),
      expiresAt: nextIso,
      expiryDate: nextIso,
      status: 'active',
      warned3d: true,
      reminderSent: true,
      adminNotifiedExpired: false
    });

    if (typeof db.appendDayHistory === 'function') {
      db.appendDayHistory({
        userId,
        days: 3,
        action: 'add',
        source: 'admin_grace',
        reason: 'Admin ពន្យារពេលបន្ថែម 3 ថ្ងៃ',
        previousExpiresAt: existingExpiry ? existingExpiry.toISOString() : null,
        newExpiresAt: nextIso,
        createdAt: nowDate.toISOString()
      });
    }

    try {
      await bot.sendMessage(
        userId,
        `⏳ <b>Admin បានពន្យារសមាជិកភាព VIP របស់អ្នកចំនួន 3 ថ្ងៃបន្ថែម!</b>\n\n` +
        `<blockquote>📅 ផុតកំណត់ថ្មី៖ <b>${escapeHTML(formatDate(newExpiresAt))}</b></blockquote>\n\n` +
        `សូមចុចប៊ូតុងខាងក្រោមដើម្បីបន្តកញ្ចប់ VIP នៅពេលរួចរាល់ ✅`,
        { parse_mode: 'HTML', reply_markup: buildRenewVipKeyboard(uiConfig, '🔄 បន្ត VIP') }
      );
    } catch (dmErr) {
      logger.warn(`[VIP Expiry] Could not DM 3-day grace notice to userId=${userId}: ${dmErr.message}`);
    }

    return {
      ok: true,
      graced: true,
      expiresAt: newExpiresAt,
      showAlert: false,
      toastText: '⏳ បានពន្យារ 3 ថ្ងៃរួចរាល់',
      cardFooter: `⏳ <b>បានពន្យារ 3 ថ្ងៃ</b> (ផុតកំណត់ថ្មី៖ ${escapeHTML(formatDate(newExpiresAt))})`,
      clearMarkup: true
    };
  }

  return {
    ok: false,
    showAlert: false,
    toastText: '⚠️ Unknown expiry action',
    cardFooter: null,
    clearMarkup: false
  };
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

function resolveTargetUserRecord(db, target) {
  const raw = String(target || '').trim();
  if (!raw) return { userId: null, user: null, error: 'invalid_target' };

  if (/^\d+$/.test(raw)) {
    return { userId: raw, user: db.getUser(raw), error: null };
  }

  const handle = raw.replace(/^@+/, '').trim().toLowerCase();
  if (!handle) return { userId: null, user: null, error: 'invalid_target' };

  const found = db.getAllUsers().find(
    u => u && u.username && String(u.username).replace(/^@+/, '').trim().toLowerCase() === handle
  );
  if (!found) {
    return { userId: null, user: null, error: 'user_not_found' };
  }
  return { userId: String(found.userId), user: found, error: null };
}

function resolveDefaultDayReason(source = 'admin') {
  switch (source) {
    case 'referral':
      return 'រង្វាន់ណែនាំមិត្ត';
    case 'admin_all':
      return 'Admin បន្ថែមថ្ងៃជូន VIP ទាំងអស់';
    case 'admin_bot_all':
      return 'Admin បន្ថែមថ្ងៃជូន VIP ទាំងអស់ (Bot)';
    case 'admin_batch':
      return 'Admin បន្ថែមថ្ងៃជាក្រុម';
    case 'admin_grace':
      return 'Admin ពន្យារពេលបន្ថែម 3 ថ្ងៃ';
    case 'admin_bot':
      return 'Admin បន្ថែមថ្ងៃតាម Bot';
    default:
      return 'Admin បន្ថែមថ្ងៃ VIP';
  }
}

function buildBonusDaysNoticeText({ days, newExpiresAt, nowDate, brandName = 'Dragon Town VIP', reason = '' }) {
  const daysLeft = Math.max(1, Math.ceil((newExpiresAt.getTime() - nowDate.getTime()) / DAY_MS));
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  const reasonLine = cleanReason ? `\n📝 មូលហេតុ៖ <b>${escapeHTML(cleanReason)}</b>` : '';
  return (
    `🎁 <b>Admin បានបន្ថែមសុពលភាព VIP ជូនអ្នកចំនួន ${days} ថ្ងៃ!</b>\n\n` +
    `<blockquote>📅 ផុតកំណត់ថ្មី៖ <b>${escapeHTML(formatDate(newExpiresAt))}</b>\n` +
    `⏳ នៅសល់សរុប៖ <b>${daysLeft} ថ្ងៃ</b>${reasonLine}</blockquote>\n\n` +
    `🙏 សូមអរគុណសម្រាប់ការគាំទ្រ <b>${escapeHTML(brandName)}</b>!`
  );
}

async function addDaysToUser({
  db,
  bot = null,
  target,
  days,
  uiConfig = {},
  notifyUser = true,
  now = new Date(),
  logger = console,
  reason = '',
  source = 'admin',
  actorId = null,
  actorName = '',
  recordHistory = true
} = {}) {
  const parsedDays = Number.parseInt(String(days), 10);
  if (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > MAX_ADD_DAYS) {
    return { ok: false, error: 'invalid_days' };
  }

  const resolved = resolveTargetUserRecord(db, target);
  if (resolved.error || !resolved.userId) {
    return { ok: false, error: resolved.error || 'invalid_target' };
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const existing = resolved.user;
  const userId = resolved.userId;
  const existingExpiry = getUserExpiresAt(existing);
  const wasActive = isUserActiveAt(existing, nowDate);
  const baseMs = wasActive && existingExpiry ? existingExpiry.getTime() : nowDate.getTime();
  const newExpiresAt = new Date(baseMs + parsedDays * DAY_MS);
  const nextIso = newExpiresAt.toISOString();
  const shouldResetWarning = (newExpiresAt.getTime() - nowDate.getTime()) > THREE_DAYS_MS;
  const brandName = (uiConfig.brandName || 'Dragon Town VIP').trim();

  const savedUser = db.saveUser({
    userId,
    name: existing?.name || undefined,
    username: existing?.username || undefined,
    planId: existing?.planId || '1m',
    planName: existing?.planName || `${brandName} — Bonus`,
    planDays: existing?.planDays || existing?.durationDays || parsedDays,
    durationDays: existing?.durationDays || existing?.planDays || parsedDays,
    joinedAt: existing?.joinedAt || nowDate.toISOString(),
    expiresAt: nextIso,
    expiryDate: nextIso,
    status: 'active',
    warned3d: shouldResetWarning ? false : Boolean(existing?.warned3d),
    reminderSent: shouldResetWarning ? false : Boolean(existing?.reminderSent),
    adminNotifiedExpired: false
  });

  const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 240) : '';
  const effectiveReason = cleanReason || resolveDefaultDayReason(source);

  if (recordHistory !== false && typeof db.appendDayHistory === 'function') {
    db.appendDayHistory({
      userId,
      days: parsedDays,
      action: 'add',
      source,
      reason: effectiveReason,
      caption: effectiveReason,
      type: 'admin_grant',
      admin: actorName || actorId || 'Admin',
      addedAt: nowDate.toISOString(),
      oldExpiry: existingExpiry ? existingExpiry.toISOString() : null,
      newExpiry: nextIso,
      actorId,
      actorName,
      previousExpiresAt: existingExpiry ? existingExpiry.toISOString() : null,
      newExpiresAt: nextIso,
      createdAt: nowDate.toISOString()
    });
  }

  let notified = false;
  if (notifyUser && bot && typeof bot.sendMessage === 'function') {
    try {
      await bot.sendMessage(
        userId,
        buildBonusDaysNoticeText({ days: parsedDays, newExpiresAt, nowDate, brandName, reason: cleanReason }),
        { parse_mode: 'HTML' }
      );
      notified = true;
    } catch (dmErr) {
      logger.warn(`[VIP Bonus] Could not DM userId=${userId}: ${dmErr.message}`);
    }
  }

  return {
    ok: true,
    userId,
    user: savedUser,
    daysAdded: parsedDays,
    wasActive,
    previousExpiresAt: existingExpiry,
    newExpiresAt,
    notified
  };
}

async function addDaysToAllActiveUsers({
  db,
  bot = null,
  days,
  uiConfig = {},
  notifyUsers = true,
  now = new Date(),
  logger = console,
  reason = '',
  source = 'admin_all',
  actorId = null,
  actorName = '',
  recordHistory = true
} = {}) {
  const parsedDays = Number.parseInt(String(days), 10);
  if (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > MAX_ADD_DAYS) {
    return { ok: false, error: 'invalid_days' };
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const activeUsers = db.getAllUsers().filter(u => isUserActiveAt(u, nowDate));

  let updatedCount = 0;
  let notifiedCount = 0;
  let failedNotifyCount = 0;
  const updatedUsers = [];

  for (const u of activeUsers) {
    const res = await addDaysToUser({
      db,
      bot,
      target: u.userId,
      days: parsedDays,
      uiConfig,
      notifyUser: notifyUsers,
      now: nowDate,
      logger,
      reason,
      source,
      actorId,
      actorName,
      recordHistory
    });
    if (res.ok) {
      updatedCount++;
      updatedUsers.push(res);
      if (notifyUsers) {
        if (res.notified) notifiedCount++;
        else failedNotifyCount++;
      }
    }
  }

  return {
    ok: true,
    daysAdded: parsedDays,
    updatedCount,
    notifiedCount,
    failedNotifyCount,
    updatedUsers
  };
}

module.exports = {
  DAY_MS,
  THREE_DAYS_MS,
  MAX_ADD_DAYS,
  DEFAULT_UNBAN_DELAY_MS,
  isIgnorableKickError,
  kickAndUnbanExpiredUser,
  runExpirySweep,
  handleAdminExpiryAction,
  checkBotGroupPermissions,
  addDaysToUser,
  addDaysToAllActiveUsers
};
