(function () {
  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;

  if (tg) {
    tg.ready();
    tg.expand();
  }

  function extractInitData() {
    if (tg && tg.initData) return tg.initData;
    try {
      const hash = window.location.hash ? window.location.hash.slice(1) : '';
      const params = new URLSearchParams(hash);
      const fromHash = params.get('tgWebAppData');
      if (fromHash) return fromHash;
    } catch {
      // ignore
    }
    return '';
  }

  const state = {
    initData: extractInitData(),
    me: null,
    activeTab: 'admin', // 'admin' | 'user'
    filter: 'all',
    search: '',
    members: [],
    removeTarget: null,
    removeMode: 'revoke',
    searchTimer: null
  };

  // DOM helpers
  const $ = id => document.getElementById(id);

  function showToast(message) {
    const toast = $('toast');
    toast.textContent = message;
    toast.classList.remove('hidden');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
      toast.classList.add('hidden');
    }, 2800);
  }

  function haptic(type = 'light') {
    try {
      if (tg && tg.HapticFeedback) {
        if (type === 'success' || type === 'error') {
          tg.HapticFeedback.notificationOccurred(type);
        } else {
          tg.HapticFeedback.impactOccurred(type);
        }
      }
    } catch {
      // Ignore outside Telegram
    }
  }

  async function apiFetch(url, options = {}) {
    const headers = {
      'X-Telegram-Init-Data': state.initData,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    };
    const res = await fetch(url, { ...options, headers });
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok || data.ok === false) {
      const err = new Error(data.message || data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data.error || 'request_failed';
      throw err;
    }
    return data;
  }

  function formatDisplayDate(iso) {
    if (!iso) return 'មិនមាន';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return 'មិនមាន';
    return d.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    });
  }

  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
  }

  function switchTab(tab) {
    state.activeTab = tab;
    const isAdminTab = tab === 'admin' && state.me && state.me.isAdmin;
    $('tabAdminBtn').classList.toggle('active', isAdminTab);
    $('tabUserBtn').classList.toggle('active', !isAdminTab);
    $('adminView').classList.toggle('hidden', !isAdminTab);
    $('userView').classList.toggle('hidden', isAdminTab);
  }

  function renderUserView(me) {
    const vip = me.vip || {};
    const badge = $('userStatusBadge');
    const daysBadge = $('userDaysBadge');
    const title = $('userStatusTitle');
    const desc = $('userStatusDesc');
    const metaGrid = $('userStatusMeta');

    badge.className = 'badge';
    if (vip.isActive) {
      badge.classList.add(vip.isExpiringSoon ? 'badge-soon' : 'badge-active');
      badge.textContent = vip.isExpiringSoon ? '⏰ ជិតផុតកំណត់' : '✅ សមាជិក VIP សកម្ម';
      daysBadge.textContent = `នៅសល់ ${vip.daysLeft} ថ្ងៃ`;
      daysBadge.classList.remove('hidden');
      title.textContent = `សួស្តី ${me.user.first_name || 'សមាជិក VIP'}!`;
      desc.textContent = vip.isExpiringSoon
        ? 'កញ្ចប់ VIP របស់អ្នកជិតផុតកំណត់ហើយ។ សូមបន្តកញ្ចប់ជាមុន (ថ្ងៃថ្មីនឹងបូកបន្ថែមលើថ្ងៃចាស់)។'
        : 'សូមរីករាយទស្សនារឿងចិន & Anime Full HD ក្នុង VIP Group!';
      $('userPlanName').textContent = vip.planName || me.brandName || 'VIP';
      $('userExpiryDate').textContent = vip.expiresAtFormatted || formatDisplayDate(vip.expiresAt);
      metaGrid.classList.remove('hidden');
    } else if (vip.hasPendingPayment) {
      badge.classList.add('badge-soon');
      badge.textContent = '⏳ កំពុងត្រួតពិនិត្យ';
      daysBadge.classList.add('hidden');
      title.textContent = 'កំពុងត្រួតពិនិត្យវិក្កយបត្រ';
      desc.textContent = 'Admin កំពុងពិនិត្យការបង់ប្រាក់របស់អ្នក (១–៥ នាទី) ហើយនឹងផ្ញើ Link ចូលក្រុមភ្លាមៗ។';
      metaGrid.classList.add('hidden');
    } else {
      badge.classList.add('badge-expired');
      badge.textContent = '❌ មិនទាន់ជា VIP';
      daysBadge.classList.add('hidden');
      title.textContent = 'អ្នកមិនទាន់មានកញ្ចប់ VIP សកម្មទេ';
      desc.textContent = 'ជ្រើសកញ្ចប់ខាងក្រោម ហើយត្រឡប់ទៅ Bot ដើម្បីបង់ប្រាក់ និងទទួល Link ចូលក្រុម VIP ភ្លាមៗ!';
      metaGrid.classList.add('hidden');
    }

    // Plans
    const plansGrid = $('plansGrid');
    plansGrid.textContent = '';
    const plans = Array.isArray(me.plans) ? me.plans : [];
    for (const plan of plans) {
      const card = document.createElement('div');
      card.className = 'plan-card';

      const left = document.createElement('div');
      left.className = 'plan-left';

      const nameEl = document.createElement('div');
      nameEl.className = 'plan-name';
      nameEl.textContent = `${plan.emoji || '💎'} ${plan.label} (${plan.days} ថ្ងៃ)`;

      const subEl = document.createElement('div');
      subEl.className = 'plan-sub';
      subEl.textContent = plan.savingsText || 'មើលបានគ្រប់រឿង Full HD • គ្មានពាណិជ្ជកម្ម';

      left.appendChild(nameEl);
      left.appendChild(subEl);

      const priceEl = document.createElement('div');
      priceEl.className = 'plan-price';
      priceEl.textContent = plan.fullPrice || `$${plan.priceUsd}`;

      card.appendChild(left);
      card.appendChild(priceEl);
      plansGrid.appendChild(card);
    }

    // Bank info
    if (me.bankInfo && me.bankInfo.accountUsd) {
      $('bankNameText').textContent = me.bankInfo.bankName || 'ABA Bank';
      $('bankAccountNameText').textContent = me.bankInfo.accountName || '-';
      $('bankAccountUsdText').textContent = me.bankInfo.accountUsd;
      $('bankInfoBlock').classList.remove('hidden');
    } else {
      $('bankInfoBlock').classList.add('hidden');
    }

    // Admin contact button
    const contactLink = $('contactAdminLink');
    if (me.adminContactUrl) {
      contactLink.href = me.adminContactUrl;
      contactLink.classList.remove('hidden');
    } else {
      contactLink.classList.add('hidden');
    }
  }

  function renderAdminStats(stats) {
    if (!stats) return;
    $('statActive').textContent = String(stats.activeCount || 0);
    $('statSoon').textContent = String(stats.expiringSoonCount || 0);
    $('statExpired').textContent = String(stats.expiredCount || 0);
  }

  function renderMembers(members) {
    const list = $('membersList');
    list.textContent = '';
    $('memberCountLabel').textContent = `សមាជិក ${members.length} នាក់`;

    if (members.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'state-card';
      empty.textContent = 'មិនមានសមាជិកត្រូវនឹងការស្វែងរកទេ។';
      list.appendChild(empty);
      return;
    }

    for (const m of members) {
      const card = document.createElement('article');
      card.className = 'member-card';

      // Top row
      const top = document.createElement('div');
      top.className = 'member-top';

      const identity = document.createElement('div');
      identity.className = 'member-identity';

      const nameEl = document.createElement('h3');
      nameEl.className = 'member-name';
      nameEl.textContent = m.name || `User ${m.userId}`;

      const subEl = document.createElement('div');
      subEl.className = 'member-sub';

      if (m.username) {
        const handleSpan = document.createElement('span');
        handleSpan.textContent = `@${m.username}`;
        subEl.appendChild(handleSpan);
      }

      const idCode = document.createElement('span');
      idCode.className = 'member-id-code';
      idCode.textContent = `ID: ${m.userId}`;
      subEl.appendChild(idCode);

      identity.appendChild(nameEl);
      identity.appendChild(subEl);

      const badge = document.createElement('span');
      badge.className = 'badge';
      if (m.effectiveStatus === 'expiring_soon') {
        badge.classList.add('badge-soon');
        badge.textContent = `ជិតផុត (${m.daysLeft}ថ្ងៃ)`;
      } else if (m.isActive) {
        badge.classList.add('badge-active');
        badge.textContent = `សកម្ម (${m.daysLeft}ថ្ងៃ)`;
      } else {
        badge.classList.add('badge-expired');
        badge.textContent = 'ផុតកំណត់';
      }

      top.appendChild(identity);
      top.appendChild(badge);
      card.appendChild(top);

      // Dates bar
      const dates = document.createElement('div');
      dates.className = 'member-dates';

      const expSpan = document.createElement('span');
      expSpan.textContent = 'ផុតកំណត់៖ ';
      const expStrong = document.createElement('strong');
      expStrong.textContent = formatDisplayDate(m.expiresAt);
      expSpan.appendChild(expStrong);

      const remSpan = document.createElement('span');
      remSpan.textContent = m.isActive ? `សល់ ${m.daysLeft} ថ្ងៃ` : 'Expired';

      dates.appendChild(expSpan);
      dates.appendChild(remSpan);
      card.appendChild(dates);

      if (m.note) {
        const noteEl = document.createElement('div');
        noteEl.className = 'member-note';
        noteEl.textContent = `📝 ${m.note}`;
        card.appendChild(noteEl);
      }

      // Action buttons
      const actions = document.createElement('div');
      actions.className = 'member-actions';

      const quick30Btn = document.createElement('button');
      quick30Btn.type = 'button';
      quick30Btn.className = 'act-btn act-plus';
      quick30Btn.textContent = '+30 ថ្ងៃ';
      quick30Btn.addEventListener('click', () => {
        openAddModalForMember(m, 30);
      });

      const customDaysBtn = document.createElement('button');
      customDaysBtn.type = 'button';
      customDaysBtn.className = 'act-btn';
      customDaysBtn.textContent = '+ថ្ងៃផ្សេង';
      customDaysBtn.addEventListener('click', () => {
        openAddModalForMember(m, 7);
      });

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'act-btn act-danger';
      removeBtn.textContent = 'ដក VIP';
      removeBtn.addEventListener('click', () => {
        openRemoveModalForMember(m);
      });

      actions.appendChild(quick30Btn);
      actions.appendChild(customDaysBtn);
      actions.appendChild(removeBtn);
      card.appendChild(actions);

      list.appendChild(card);
    }
  }

  function setPresetSelection(days) {
    $('addDaysInput').value = String(days);
    document.querySelectorAll('#addDaysModal .preset-btn').forEach(btn => {
      btn.classList.toggle('active', Number(btn.dataset.days) === Number(days));
    });
  }

  function openAddModalNew() {
    $('addModalTitle').textContent = '＋ បន្ថែម VIP ថ្មី';
    $('addTargetInput').value = '';
    $('addTargetInput').readOnly = false;
    $('addNameInput').value = '';
    $('addNameFieldWrap').classList.remove('hidden');
    $('addNoteInput').value = '';
    $('addNotifyCheckbox').checked = true;
    setPresetSelection(30);
    openModal('addDaysModal');
  }

  function openAddModalForMember(member, defaultDays = 30) {
    $('addModalTitle').textContent = `➕ បន្ថែមថ្ងៃ — ${member.name || member.userId}`;
    $('addTargetInput').value = member.userId;
    $('addTargetInput').readOnly = true;
    $('addNameInput').value = member.name || '';
    $('addNameFieldWrap').classList.add('hidden');
    $('addNoteInput').value = member.note || '';
    $('addNotifyCheckbox').checked = true;
    setPresetSelection(defaultDays);
    openModal('addDaysModal');
  }

  function setRemoveMode(mode) {
    state.removeMode = mode;
    $('modeRevokeBtn').classList.toggle('active', mode === 'revoke');
    $('modeReduceBtn').classList.toggle('active', mode === 'reduce');
    $('reduceDaysWrap').classList.toggle('hidden', mode !== 'reduce');
    $('removeSubmitBtn').textContent = mode === 'reduce' ? '➖ បញ្ជាក់ដកថ្ងៃ' : '🚫 បញ្ជាក់ដក VIP ភ្លាម';
  }

  function openRemoveModalForMember(member) {
    state.removeTarget = member;
    $('removeModalTitle').textContent = `ដក VIP — ${member.name || member.userId}`;
    const handle = member.username ? ` (@${member.username})` : '';
    $('removeTargetSummary').textContent =
      `${member.name || 'User'}${handle} • ID: ${member.userId} • ${member.isActive ? `សល់ ${member.daysLeft} ថ្ងៃ` : 'ផុតកំណត់'}`;
    $('kickFromGroupCheckbox').checked = false;
    $('removeNotifyCheckbox').checked = false;
    $('reduceDaysInput').value = '7';
    setRemoveMode('revoke');
    openModal('removeModal');
  }

  async function loadAdminMembers() {
    const qs = new URLSearchParams({
      filter: state.filter,
      search: state.search
    });
    const data = await apiFetch(`/api/webapp/admin/members?${qs.toString()}`);
    state.members = data.members || [];
    renderAdminStats(data.stats);
    renderMembers(state.members);
  }

  async function bootstrap() {
    $('loadingState').classList.remove('hidden');
    $('authErrorState').classList.add('hidden');
    $('adminView').classList.add('hidden');
    $('userView').classList.add('hidden');

    if (!state.initData) {
      $('loadingState').classList.add('hidden');
      $('authErrorText').textContent = 'រកមិនឃើញ Telegram initData ទេ។ សូមបើក Mini App នេះពីក្នុង Telegram Bot។';
      $('authErrorState').classList.remove('hidden');
      $('userSubtitle').textContent = 'ត្រូវបើកក្នុង Telegram';
      return;
    }

    try {
      const me = await apiFetch('/api/webapp/me');
      state.me = me;

      $('brandTitle').textContent = me.brandName || 'Dragon Town VIP';
      const fullName = `${me.user.first_name || ''} ${me.user.last_name || ''}`.trim() || `User ${me.user.id}`;
      const roleTag = me.isAdmin ? 'Admin' : 'Member';
      $('userSubtitle').textContent = `${fullName} • ${roleTag}`;

      renderUserView(me);
      $('loadingState').classList.add('hidden');

      if (me.isAdmin) {
        $('viewSwitcher').classList.remove('hidden');
        switchTab('admin');
        await loadAdminMembers();
      } else {
        $('viewSwitcher').classList.add('hidden');
        switchTab('user');
      }
    } catch (err) {
      $('loadingState').classList.add('hidden');
      $('authErrorText').textContent = err.message || 'ការផ្ទៀងផ្ទាត់បរាជ័យ';
      $('authErrorState').classList.remove('hidden');
      $('userSubtitle').textContent = 'Auth Error';
    }
  }

  // Event listeners
  $('refreshBtn').addEventListener('click', async () => {
    haptic('light');
    if (state.me && state.me.isAdmin && state.activeTab === 'admin') {
      try {
        await loadAdminMembers();
        showToast('🔄 បានធ្វើបច្ចុប្បន្នភាពរួចរាល់');
      } catch (err) {
        showToast(`❌ ${err.message}`);
      }
    } else {
      await bootstrap();
    }
  });

  $('tabAdminBtn').addEventListener('click', () => {
    haptic('light');
    switchTab('admin');
  });

  $('tabUserBtn').addEventListener('click', () => {
    haptic('light');
    switchTab('user');
  });

  $('openAddVipBtn').addEventListener('click', () => {
    haptic('light');
    openAddModalNew();
  });

  // Quick stats cards also filter list
  document.querySelectorAll('.stat-card[data-quick-filter]').forEach(card => {
    card.addEventListener('click', () => {
      const nextFilter = card.dataset.quickFilter;
      state.filter = nextFilter;
      document.querySelectorAll('#filterPills .pill').forEach(p => {
        p.classList.toggle('active', p.dataset.filter === nextFilter);
      });
      haptic('light');
      loadAdminMembers().catch(err => showToast(`❌ ${err.message}`));
    });
  });

  // Filter pills
  $('filterPills').addEventListener('click', e => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    state.filter = btn.dataset.filter || 'all';
    document.querySelectorAll('#filterPills .pill').forEach(p => {
      p.classList.toggle('active', p === btn);
    });
    haptic('light');
    loadAdminMembers().catch(err => showToast(`❌ ${err.message}`));
  });

  // Search input
  $('searchInput').addEventListener('input', e => {
    const val = e.target.value;
    state.search = val;
    $('clearSearchBtn').classList.toggle('hidden', !val);
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      loadAdminMembers().catch(err => showToast(`❌ ${err.message}`));
    }, 180);
  });

  $('clearSearchBtn').addEventListener('click', () => {
    $('searchInput').value = '';
    state.search = '';
    $('clearSearchBtn').classList.add('hidden');
    loadAdminMembers().catch(err => showToast(`❌ ${err.message}`));
  });

  // Preset day pills in Add modal
  document.querySelectorAll('#addDaysModal .preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      haptic('light');
      setPresetSelection(Number(btn.dataset.days));
    });
  });

  $('addDaysInput').addEventListener('input', () => {
    const current = Number($('addDaysInput').value);
    document.querySelectorAll('#addDaysModal .preset-btn').forEach(btn => {
      btn.classList.toggle('active', Number(btn.dataset.days) === current);
    });
  });

  // Remove mode buttons
  $('modeRevokeBtn').addEventListener('click', () => {
    haptic('light');
    setRemoveMode('revoke');
  });
  $('modeReduceBtn').addEventListener('click', () => {
    haptic('light');
    setRemoveMode('reduce');
  });

  // Close modals
  document.querySelectorAll('[data-close-modal]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  // Submit Add/Extend VIP
  $('addDaysForm').addEventListener('submit', async e => {
    e.preventDefault();
    const submitBtn = $('addDaysSubmitBtn');
    const target = $('addTargetInput').value.trim();
    const days = Number.parseInt($('addDaysInput').value, 10);
    const name = $('addNameInput').value.trim();
    const note = $('addNoteInput').value.trim();
    const notifyUser = $('addNotifyCheckbox').checked;

    if (!target || !Number.isFinite(days) || days < 1) {
      showToast('⚠️ សូមបញ្ចូល User ID និងចំនួនថ្ងៃឲ្យត្រឹមត្រូវ');
      return;
    }

    submitBtn.disabled = true;
    try {
      const res = await apiFetch('/api/webapp/admin/vip/add-days', {
        method: 'POST',
        body: JSON.stringify({ target, days, name, note, notifyUser })
      });
      haptic('success');
      closeModal('addDaysModal');
      showToast(`✅ បានបន្ថែម +${res.daysAdded} ថ្ងៃរួចរាល់!`);
      await loadAdminMembers();
    } catch (err) {
      haptic('error');
      showToast(`❌ ${err.message}`);
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Submit Remove/Reduce VIP
  $('removeForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (!state.removeTarget) return;
    const submitBtn = $('removeSubmitBtn');
    const payload = {
      userId: state.removeTarget.userId,
      mode: state.removeMode,
      days: state.removeMode === 'reduce' ? Number.parseInt($('reduceDaysInput').value, 10) : undefined,
      kickFromGroup: $('kickFromGroupCheckbox').checked,
      notifyUser: $('removeNotifyCheckbox').checked
    };

    submitBtn.disabled = true;
    try {
      const res = await apiFetch('/api/webapp/admin/vip/remove', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      haptic('success');
      closeModal('removeModal');
      const msg = res.mode === 'reduce'
        ? `✅ បានដក ${res.daysReduced} ថ្ងៃរួចរាល់`
        : (res.kicked ? '✅ បានដក VIP & Kick ចេញពីក្រុមរួចរាល់' : '✅ បានដកសិទ្ធិ VIP រួចរាល់');
      showToast(msg);
      await loadAdminMembers();
    } catch (err) {
      haptic('error');
      showToast(`❌ ${err.message}`);
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Copy bank account
  $('copyAccountBtn').addEventListener('click', async () => {
    const text = $('bankAccountUsdText').textContent.trim();
    try {
      await navigator.clipboard.writeText(text);
      haptic('success');
      showToast('✅ បាន Copy លេខគណនីរួចរាល់!');
    } catch {
      showToast('⚠️ មិនអាច Copy បានទេ សូមចុចជ្រើសដោយដៃ');
    }
  });

  // Return to bot chat
  $('returnToBotBtn').addEventListener('click', () => {
    haptic('light');
    if (tg && typeof tg.close === 'function') {
      tg.close();
    } else {
      showToast('សូមត្រឡប់ទៅ Telegram Bot Chat ដើម្បីផ្ញើវិក្កយបត្រ');
    }
  });

  bootstrap();
})();
