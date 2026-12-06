const LEGACY_VIP_SEED_FLAG = 'legacyVipsSeeded_2026_12_06';

const LEGACY_APPROVED_VIPS = [
  { userId: '5879648522', name: '🤝', username: 'nnbbnnnnnj', expiresAt: '2026-12-24T15:55:00Z' },
  { userId: '5889530629', name: 'Vanny Sokleap', username: 'Denial_Yago', expiresAt: '2026-12-26T04:30:00Z' },
  { userId: '1718259359', name: 'Ling', username: 'sthikgi', expiresAt: '2026-12-27T04:25:00Z' },
  { userId: '2038551206', name: 'KOLYAN NY', username: 'kolyanny11', expiresAt: '2026-12-27T11:48:00Z' },
  { userId: '6911393437', name: '🍁Mey', username: 'Mey_Fish_Acessory', expiresAt: '2026-12-27T13:47:00Z' },
  { userId: '8664259965', name: 'Reak Smey', username: '', expiresAt: '2026-12-29T01:42:00Z' },
  { userId: '6480983700', name: 'ហឿន លីហុង ( 賢彦 )', username: '', expiresAt: '2026-12-30T12:26:00Z' },
  { userId: '6644644476', name: 'ជា គីមសាន', username: '', expiresAt: '2026-12-30T13:05:00Z' },
  { userId: '6261286552', name: '𝐋𝐈𝐙𝐀⁵⁷ (JinHa⁷)', username: 'licer07', expiresAt: '2027-01-01T12:08:00Z' },
  { userId: '7929971373', name: 'Reak Smey', username: 'smeytame', expiresAt: '2027-01-02T00:41:00Z' },
  { userId: '5138171988', name: 'Si lean', username: '', expiresAt: '2027-01-02T09:42:00Z' },
  { userId: '8937424484', name: 'Panha', username: '', expiresAt: '2027-01-02T12:04:00Z' },
  { userId: '6584729204', name: 'Xi Ng', username: '', expiresAt: '2027-01-02T12:19:00Z' },
  { userId: '6830433019', name: 'Thou', username: '', expiresAt: '2027-01-02T13:33:00Z' },
  { userId: '6411570057', name: 'Sky Ben', username: '', expiresAt: '2027-01-02T14:20:00Z' },
  { userId: '1855676606', name: 'ŌÜ ÐØM', username: 'Thuy_oudom', expiresAt: '2027-01-02T14:58:00Z' },
  { userId: '6122941559', name: 'Pitou pitou', username: '', expiresAt: '2027-01-02T16:55:00Z' },
  { userId: '1530569738', name: 'Nhaa', username: 'nhax1', expiresAt: '2027-01-02T21:19:00Z' },
  { userId: '6995937895', name: 'Va Vichea', username: '', expiresAt: '2027-01-03T02:22:00Z' },
  { userId: '5106541305', name: 'Unknow', username: 'Byebyek7777', expiresAt: '2027-01-03T02:23:00Z' },
  { userId: '8901587402', name: 'W-T2-DE-WD Houy Highsun ID: 27148', username: '', expiresAt: '2027-01-03T03:15:00Z' },
  { userId: '8832631378', name: 'Ra Koam', username: '', expiresAt: '2027-01-03T07:15:00Z' },
  { userId: '1733312450', name: 'Horn Chivorn (ហ៊ន ជីវន្ត័)🪡', username: 'Horn_Chivorn', expiresAt: '2027-01-03T22:28:00Z' },
  { userId: '2083021733', name: 'Leap ♉️', username: 'Chea_Pholleap', expiresAt: '2027-01-03T22:28:00Z' },
  { userId: '1122094942', name: 'នាង ប៉ោទ្រី - NEANG PORTRY', username: 'neangportry', expiresAt: '2027-01-03T22:36:00Z' },
  { userId: '5105414917', name: 'ផាន់ ចាន់តូ (潘宇轩)', username: 'P_Chanto', expiresAt: '2027-01-04T02:24:00Z' },
  { userId: '8968147718', name: 'Virak', username: 'pawpaw1279', expiresAt: '2027-01-04T13:57:00Z' },
  { userId: '7963030821', name: 'Thorn', username: '', expiresAt: '2027-01-04T17:00:00Z' },
  { userId: '1039983705', name: 'virayuth hong', username: 'Arowanahouse168', expiresAt: '2027-01-04T17:44:00Z' },
  { userId: '6099467913', name: 'Rob Sarith', username: 'Robsarithofficial', expiresAt: '2027-01-05T00:43:00Z' },
  { userId: '1887870846', name: 'R NR', username: '', expiresAt: '2027-01-05T11:50:00Z' }
];

/**
 * Idempotently restore all 31 previously approved VIP members into the active DB once.
 * Uses a persistent meta flag so later renewals, expirations, or kicks are never overwritten.
 */
function seedLegacyVipsOnce({ db, logger = console } = {}) {
  const data = db.readDB();
  if (!data.meta || typeof data.meta !== 'object') {
    data.meta = {};
  }

  if (data.meta[LEGACY_VIP_SEED_FLAG] === true) {
    return {
      skipped: true,
      restored: 0,
      skippedNewer: 0,
      total: LEGACY_APPROVED_VIPS.length
    };
  }

  let restored = 0;
  let skippedNewer = 0;
  const nowIso = new Date().toISOString();

  for (const member of LEGACY_APPROVED_VIPS) {
    const userId = String(member.userId);
    const seedExpiryMs = Date.parse(member.expiresAt);
    const seedExpiryIso = new Date(seedExpiryMs).toISOString();
    const existing = data.users[userId];
    const existingExpiryMs = existing
      ? new Date(existing.expiresAt || existing.expiryDate || 0).getTime()
      : NaN;

    if (existing && Number.isFinite(existingExpiryMs) && existingExpiryMs >= seedExpiryMs) {
      skippedNewer++;
      continue;
    }

    const joinedIso = new Date(seedExpiryMs - 30 * 86400000).toISOString();
    data.users[userId] = {
      ...existing,
      userId,
      name: member.name,
      username: member.username || existing?.username || '',
      plan: '1m',
      planId: '1m',
      planName: 'Dragon Town VIP 1 Month',
      planDays: 30,
      durationDays: 30,
      joinedAt: existing?.joinedAt || joinedIso,
      expiresAt: seedExpiryIso,
      expiryDate: seedExpiryIso,
      status: 'active',
      ...(existing?.inviteLink ? { inviteLink: existing.inviteLink } : {}),
      warned3d: false,
      reminderSent: false,
      adminNotifiedExpired: false,
      seededFromLegacy: true,
      updatedAt: nowIso
    };
    restored++;
  }

  data.meta[LEGACY_VIP_SEED_FLAG] = true;
  db.writeDB(data);

  logger.log(`[SEED] Restored ${restored} legacy VIP members into ${db.getDbPath()}`);

  return {
    skipped: false,
    restored,
    skippedNewer,
    total: LEGACY_APPROVED_VIPS.length
  };
}

module.exports = {
  LEGACY_VIP_SEED_FLAG,
  LEGACY_APPROVED_VIPS,
  seedLegacyVipsOnce
};
