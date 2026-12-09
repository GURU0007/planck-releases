// =========================================================================
// PLANCK.AI: Client-Side Auth & Minute Ledger Manager
// Pure HttpOnly Cookie-Based Security (100% Protected from XSS Script Injection)
// Free Trial: 15 Free Minutes (10m Live Interview + 5m Phone Recruiter)
// Paid Subscribers: Unrestricted Usage Across All Categories!
// =========================================================================

(function(window) {
  'use strict';

  // -------------------------------------------------------------------------
  // ZERO-NATIVE-DIALOG STEALTH GUARD:
  // Native OS window.alert / confirm / prompt dialogs in Electron spawn outside
  // WDA_EXCLUDEFROMCAPTURE and leak a visible OS popup onto screen shares!
  // Route ALL notifications strictly into an in-DOM toast inside the protected window.
  // -------------------------------------------------------------------------
  let _stealthToastTimer = null;
  function showStealthToast(message, level = 'info', durationMs = 3600) {
    try {
      const text = String(message || '').trim();
      if (!text || typeof document === 'undefined') return;
      const render = () => {
        if (!document.body) return;
        let el = document.getElementById('planckStealthToast');
        if (!el) {
          el = document.createElement('div');
          el.id = 'planckStealthToast';
          el.setAttribute('role', 'status');
          el.style.cssText = [
            'position:fixed', 'top:12px', 'left:50%', 'transform:translateX(-50%)',
            'z-index:2147483647', 'max-width:min(92vw,440px)', 'padding:8px 14px',
            'border-radius:10px', 'font-size:12px', 'font-weight:600', 'line-height:1.35',
            'box-shadow:0 8px 24px rgba(0,0,0,0.45)', 'display:flex', 'align-items:center',
            'gap:10px', 'backdrop-filter:blur(10px)', 'transition:opacity 0.2s ease',
            'cursor:pointer', 'white-space:pre-line'
          ].join(';');
          el.addEventListener('click', () => {
            el.style.opacity = '0';
            setTimeout(() => { if (el.parentNode) el.style.display = 'none'; }, 180);
          });
          document.body.appendChild(el);
        }

        const styles = {
          warn:    { bg: 'rgba(120,53,15,0.95)', border: '1px solid rgba(251,191,36,0.55)', color: '#fef3c7' },
          error:   { bg: 'rgba(127,29,29,0.95)', border: '1px solid rgba(248,113,113,0.55)', color: '#fee2e2' },
          success: { bg: 'rgba(6,78,59,0.95)',   border: '1px solid rgba(52,211,153,0.55)', color: '#d1fae5' },
          info:    { bg: 'rgba(15,23,42,0.96)',  border: '1px solid rgba(129,140,248,0.5)', color: '#e2e8f0' }
        };
        const palette = styles[level] || styles.info;
        el.style.background = palette.bg;
        el.style.border = palette.border;
        el.style.color = palette.color;
        el.textContent = text;
        el.style.display = 'flex';
        el.style.opacity = '1';

        if (_stealthToastTimer) clearTimeout(_stealthToastTimer);
        _stealthToastTimer = setTimeout(() => {
          el.style.opacity = '0';
          setTimeout(() => { el.style.display = 'none'; }, 200);
        }, Math.max(1500, Number(durationMs) || 3600));
      };

      if (document.body) {
        render();
      } else {
        document.addEventListener('DOMContentLoaded', render, { once: true });
      }
    } catch (e) {}
  }
  window.showStealthToast = showStealthToast;

  // Hard-block native OS dialogs so Electron/browsers never pop a screen-share-visible MessageBox
  try {
    window.alert = function(msg) {
      showStealthToast(msg, 'warn', 4200);
    };
    const isStealthOrLivePage = Boolean(
      window._isElectronStealthApp ||
      (window.navigator && window.navigator.userAgent && window.navigator.userAgent.toLowerCase().includes('electron')) ||
      (window.location && (window.location.pathname.includes('/live') || window.location.pathname.includes('/recruiter') || window.location.search.includes('stealth')))
    );
    if (isStealthOrLivePage) {
      window.confirm = function(msg) {
        showStealthToast(msg, 'warn', 4000);
        return false;
      };
      window.prompt = function(msg) {
        showStealthToast(msg, 'info', 4000);
        return null;
      };
    }
  } catch (e) {}

  // -------------------------------------------------------------------------
  // Zero-Leakage URL Sanitizer: Read handoff tokens from URL fragment (#...) or
  // legacy query params, persist locally, and immediately scrub from address bar
  // -------------------------------------------------------------------------
  try {
    if (typeof window !== 'undefined' && window.location && window.history) {
      const currentUrl = new URL(window.location.href);
      let changed = false;

      // 1. Preferred zero-leakage URL fragment (#authToken=...&refreshToken=...)
      let hashAuthToken = null;
      let hashRefreshToken = null;
      let cleanHash = currentUrl.hash || '';
      if (cleanHash && (cleanHash.includes('authToken=') || cleanHash.includes('refreshToken='))) {
        const hashParams = new URLSearchParams(cleanHash.replace(/^#/, ''));
        hashAuthToken = hashParams.get('authToken');
        hashRefreshToken = hashParams.get('refreshToken');
        if (hashAuthToken) {
          hashParams.delete('authToken');
          changed = true;
        }
        if (hashRefreshToken) {
          hashParams.delete('refreshToken');
          changed = true;
        }
        const remainingHash = hashParams.toString();
        cleanHash = remainingHash ? `#${remainingHash}` : '';
      }

      // 2. Legacy query-string cleanup (in case an older launcher script is opened)
      const queryAuthToken = currentUrl.searchParams.get('authToken');
      const queryRefreshToken = currentUrl.searchParams.get('refreshToken');
      if (queryAuthToken) {
        currentUrl.searchParams.delete('authToken');
        changed = true;
      }
      if (queryRefreshToken) {
        currentUrl.searchParams.delete('refreshToken');
        changed = true;
      }

      // Scrub any legacy tokens from URL fragment/query without storing them in JS-readable storage
      if (changed) {
        const cleanSearch = currentUrl.searchParams.toString() ? `?${currentUrl.searchParams.toString()}` : '';
        const cleanUrl = `${currentUrl.pathname}${cleanSearch}${cleanHash}`;
        window.history.replaceState({}, document.title, cleanUrl);
      }
    }
  } catch (e) {
    console.warn('[URL Sanitizer]', e);
  }

  // -------------------------------------------------------------------------
  // HttpOnly Cookie Migration: Purge any legacy JWT / refresh tokens from localStorage
  // -------------------------------------------------------------------------
  try {
    localStorage.removeItem('planck_auth_token');
    localStorage.removeItem('planck_refresh_token');
  } catch (e) {}

  function escapeHtml(str) {
    if (!str || typeof str !== 'string') return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  let currentUser = null;
  let currentSubscription = null;
  let authListeners = [];

  // Detect current feature mode from URL
  function getCurrentCategory() {
    const path = window.location.pathname;
    const params = new URLSearchParams(window.location.search);
    if (path.includes('recruiter') || params.get('mode') === 'recruiter') return 'recruiter';
    if (params.get('mode') === 'practice') return 'practice';
    return 'interview';
  }

  function getCategoryName(cat) {
    if (cat === 'recruiter') return 'Recruiter Screen';
    if (cat === 'practice') return 'Practice Mode';
    return 'Interview Copilot';
  }

  // Register state change listener
  function onAuthStateChanged(callback) {
    if (typeof callback === 'function') {
      authListeners.push(callback);
      if (currentUser !== null) {
        callback(currentUser, currentSubscription);
      }
    }
  }

  function notifyListeners() {
    authListeners.forEach(cb => {
      try { cb(currentUser, currentSubscription); } catch (e) { console.error(e); }
    });
  }

  // Clean up any lingering logged_out query params from the browser address bar immediately
  if (typeof window !== 'undefined' && window.location && window.location.search.includes('logged_out')) {
    try {
      const cleanSearch = window.location.search.replace(/[?&]logged_out=[^&]*/g, '').replace(/^&/, '?');
      window.history.replaceState({}, document.title, window.location.pathname + (cleanSearch && cleanSearch !== '?' ? cleanSearch : ''));
    } catch (e) {}
  }

  // 1. Check current authentication session via secure HttpOnly cookie + Bearer token with silent auto-refresh
  let isLoggingOut = false;
  let inFlightCheckSession = null;
  let lastSubSyncTime = 0;
  const SUB_SYNC_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes across all tabs (Dodo webhooks handle real-time updates)

  function shouldRunSubscriptionSync(forceSync = false) {
    if (forceSync) return true;
    const now = Date.now();
    let sharedLast = lastSubSyncTime;
    try {
      const stored = parseInt(localStorage.getItem('planck_last_sub_sync_ts') || '0', 10);
      if (!isNaN(stored) && stored > sharedLast) sharedLast = stored;
    } catch (e) {}
    return (now - sharedLast) >= SUB_SYNC_INTERVAL_MS;
  }

  function markSubscriptionSynced() {
    const now = Date.now();
    lastSubSyncTime = now;
    try { localStorage.setItem('planck_last_sub_sync_ts', String(now)); } catch (e) {}
  }

  async function checkSession(opts = {}) {
    if (isLoggingOut) {
      return { user: null, subscription: null };
    }
    const forceSync = Boolean(opts && opts.forceSync);
    if (inFlightCheckSession && !forceSync) {
      return inFlightCheckSession;
    }
    const runPromise = _runCheckSession({ forceSync });
    inFlightCheckSession = runPromise;
    try {
      return await runPromise;
    } finally {
      if (inFlightCheckSession === runPromise) {
        inFlightCheckSession = null;
      }
    }
  }

  async function _runCheckSession(opts = {}) {
    if (isLoggingOut) {
      return { user: null, subscription: null };
    }
    const forceSync = Boolean(opts && opts.forceSync);
    try {
      const res = await fetch(`/api/auth/me?t=${Date.now()}`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin'
      });

      // If server returned non-200 (502, 503, 504 reverse proxy timeout, etc.), retain existing session!
      if (!res.ok) {
        console.warn('[Auth Check] Server responded with status', res.status, '- retaining session');
        return { user: currentUser || getUser(), subscription: currentSubscription || getSubscription() };
      }

      const data = await res.json();
      if (data.authenticated) {
        // Anti-Downgrade Circuit Breaker:
        // If client was previously on a verified paid plan (Pro/Elite with >20 mins)
        // and server unexpectedly returns 'free' with exactly 20 mins and isPersisted === false, reject the downgrade!
        const prevSub = currentSubscription || getSubscription();
        const prevTier = (prevSub?.planTier || '').toLowerCase();
        const prevBal = prevSub?.minutesBalance || 0;
        const incomingTier = (data.subscription?.planTier || '').toLowerCase();
        const incomingBal = data.subscription?.minutesBalance || 0;

        if (prevTier !== 'free' && prevBal > 20 && incomingTier === 'free' && incomingBal === 20 && data.subscription?.isPersisted === false) {
          console.warn('[PlanckAuth Protection] Blocked anomalous transient server downgrade from', prevTier, `${prevBal}m`, 'to free 20m');
          data.subscription = prevSub;
        }

        // Active Session Monotonic Guard:
        // If client is currently in an active audio session and has deducted minutes live,
        // never let a stale asynchronous DB read overwrite the live deducted balance with an older higher number!
        const isSessionActive = Boolean(
          window.isCapturingAudio ||
          window.isHostCapturing ||
          window._planck_audio ||
          window.isCallActive ||
          window.activeCallControlId ||
          (typeof isRecording !== 'undefined' && isRecording)
        );
        if (isSessionActive && prevBal > 0 && incomingBal > prevBal) {
          console.log(`[PlanckAuth Monotonic Guard] Preserving active in-session balance (${prevBal}m) against stale server read (${incomingBal}m)`);
          data.subscription.minutesBalance = prevBal;
          if (data.subscription.minutesInterview !== undefined) data.subscription.minutesInterview = prevBal;
          if (data.subscription.minutesRecruiter !== undefined) data.subscription.minutesRecruiter = prevBal;
        }

        currentUser = data.user;
        currentSubscription = data.subscription;
        if (data.user) {
          localStorage.setItem('planck_user', JSON.stringify(data.user));
          if (data.user.accountRoomId) {
            localStorage.setItem('planck_room_id', data.user.accountRoomId);
          }
          if (data.user.candidatePhone) {
            localStorage.setItem('planck_candidate_phone', data.user.candidatePhone);
          }
        }
        if (data.subscription && data.user) {
          const subToSave = { ...data.subscription, userId: data.user.id };
          localStorage.setItem(`planck_subscription_${data.user.id}`, JSON.stringify(subToSave));
          localStorage.setItem('planck_subscription', JSON.stringify(subToSave));
        } else if (data.subscription) {
          localStorage.setItem('planck_subscription', JSON.stringify(data.subscription));
        }
        renderNavAuthUI(true);

        // Background processor synchronization (throttled to once every 15m across tabs, or immediately on payment return)
        if (
          currentUser &&
          currentUser.id &&
          currentSubscription &&
          (currentSubscription.planTier !== 'free' || currentSubscription.hasPaymentProfile) &&
          shouldRunSubscriptionSync(forceSync)
        ) {
          markSubscriptionSynced();
          fetch('/api/subscription/sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({})
          })
            .then(r => r.json())
            .then(syncData => {
              if (syncData.ok && syncData.reconciled && syncData.subscription) {
                console.log('[PlanckAuth] Reconciled subscription on background sync');
                const s = syncData.subscription;
                currentSubscription = {
                  ...s,
                  userId: currentUser.id
                };
                localStorage.setItem(`planck_subscription_${currentUser.id}`, JSON.stringify(currentSubscription));
                localStorage.setItem('planck_subscription', JSON.stringify(currentSubscription));
                renderNavAuthUI(true);
              }
            })
            .catch(() => {});
        }

        // Auto-dismiss the live auth gate modal if user is logged in
        const gate = document.getElementById('liveAuthGateModal');
        if (gate) gate.classList.add('hidden');
      } else {
        // Server /api/auth/me already attempted silent HttpOnly cookie refresh; clear local display cache on unauthenticated
        const oldUserId = currentUser?.id;
        currentUser = null;
        currentSubscription = null;
        localStorage.removeItem('planck_auth_token');
        localStorage.removeItem('planck_refresh_token');
        localStorage.removeItem('planck_user');
        localStorage.removeItem('planck_subscription');
        if (oldUserId) localStorage.removeItem(`planck_subscription_${oldUserId}`);
        localStorage.removeItem('planck_candidate_phone');
        localStorage.removeItem('planck_room_id');
        try {
          for (let i = localStorage.length - 1; i >= 0; i--) {
            const k = localStorage.key(i);
            if (k && k.startsWith('planck_subscription_')) localStorage.removeItem(k);
          }
        } catch (e) {}
        renderNavAuthUI(false);
      }
      notifyListeners();
      return { user: currentUser, subscription: currentSubscription };
    } catch (err) {
      console.warn('[Auth Check Network Error]:', err.message, '- retaining existing session');
      // On network errors or fetch failure, DO NOT destroy user state or log them out!
      return { user: currentUser || getUser(), subscription: currentSubscription || getSubscription() };
    }
  }

  // 2. Sign In
  async function login(email, password) {
    isLoggingOut = false;
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(data.error || 'Failed to sign in');
    }
    // Purge any previous user's cached subscription to prevent cross-account contamination
    currentSubscription = null;
    localStorage.removeItem('planck_subscription');
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith('planck_subscription_')) localStorage.removeItem(k);
      }
    } catch (e) {}
    if (data.user) {
      localStorage.setItem('planck_user', JSON.stringify(data.user));
    }
    await checkSession();
    closeAuthModal();

    // Auto-dismiss the live auth gate modal if open
    const gate = document.getElementById('liveAuthGateModal');
    if (gate) gate.classList.add('hidden');

    const pendingPlan = sessionStorage.getItem('planck_pending_upgrade_plan');
    if (pendingPlan) {
      sessionStorage.removeItem('planck_pending_upgrade_plan');
      setTimeout(() => upgradePlan(pendingPlan), 300);
    }

    return data;
  }

  // 3. Sign Up (Auto-grants 20 Free Trial Minutes across all services!)
  async function signup(email, password, fullName) {
    isLoggingOut = false;
    const res = await fetch('/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ email, password, fullName })
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(data.error || 'Failed to create account');
    }
    currentSubscription = null;
    localStorage.removeItem('planck_subscription');
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith('planck_subscription_')) localStorage.removeItem(k);
      }
    } catch (e) {}
    if (data.user) {
      localStorage.setItem('planck_user', JSON.stringify(data.user));
    }
    await checkSession();
    closeAuthModal();

    // Auto-dismiss the live auth gate modal if open
    const gate = document.getElementById('liveAuthGateModal');
    if (gate) gate.classList.add('hidden');

    const pendingPlan = sessionStorage.getItem('planck_pending_upgrade_plan');
    if (pendingPlan) {
      sessionStorage.removeItem('planck_pending_upgrade_plan');
      setTimeout(() => upgradePlan(pendingPlan), 300);
    }

    return data;
  }

  // 4. Sign Out - Immediately Stops All Phone Calls, Media Capture, and Sessions
  async function logout(e) {
    if (e && typeof e.stopPropagation === 'function') {
      try {
        e.preventDefault();
        e.stopPropagation();
      } catch (err) {}
    }
    if (isLoggingOut) return;
    isLoggingOut = true;
    console.log('[PlanckAuth] Signing out user: terminating active calls, audio recording, screen captures, and WebSockets...');

    // Visual feedback: disable sign out button and display spinner immediately
    try {
      const signOutBtns = document.querySelectorAll('#navSignOutBtn');
      signOutBtns.forEach(btn => {
        btn.disabled = true;
        btn.innerHTML = '<span class="w-3 h-3 border-2 border-rose-400 border-t-transparent rounded-full animate-spin shrink-0"></span><span>Signing Out...</span>';
      });
      const menus = document.querySelectorAll('#planckUserDropdownMenu');
      menus.forEach(menu => menu.classList.add('!block'));
    } catch (err) {}

    // 1. Synchronously purge all client authentication tokens & cookies immediately
    const oldUserId = currentUser?.id;
    currentUser = null;
    currentSubscription = null;
    try {
      localStorage.removeItem('planck_auth_token');
      localStorage.removeItem('planck_refresh_token');
      localStorage.removeItem('planck_user');
      localStorage.removeItem('planck_subscription');
      if (oldUserId) localStorage.removeItem(`planck_subscription_${oldUserId}`);
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith('planck_subscription_')) localStorage.removeItem(k);
      }
      localStorage.removeItem('planck_candidate_phone');
      localStorage.removeItem('planck_room_id');
      sessionStorage.clear();
      document.cookie = 'auth_token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax';
      document.cookie = 'refresh_token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax';
    } catch (e) {}

    // 2. Immediately stop any active telecom phone calls in the browser (skip session check)
    if (typeof window.hangupActiveCall === 'function') {
      try { window.hangupActiveCall(true); } catch (e) {}
    }
    try {
      fetch('/api/telecom/hangup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'all' })
      }).catch(() => {});
    } catch (e) {}

    // 3. Immediately stop any live screen capture & audio recording
    if (typeof window.stopLiveCapture === 'function') {
      try { window.stopLiveCapture(); } catch (e) {}
    }
    if (typeof window.stopRecording === 'function') {
      try { window.stopRecording(); } catch (e) {}
    }
    if (window.PlanckCodeSnapper && typeof window.PlanckCodeSnapper.close === 'function') {
      try { window.PlanckCodeSnapper.close(); } catch (e) {}
    }

    // 4. Force stop any lingering MediaStream tracks (microphone, tab audio, display media)
    try {
      if (window.liveAudioStream && typeof window.liveAudioStream.getTracks === 'function') {
        window.liveAudioStream.getTracks().forEach(t => { try { t.stop(); } catch(e){} });
      }
      if (window.audioStream && typeof window.audioStream.getTracks === 'function') {
        window.audioStream.getTracks().forEach(t => { try { t.stop(); } catch(e){} });
      }
    } catch (e) {}

    // 5. Force disconnect any open WebSockets immediately
    try {
      if (window.socket && window.socket.readyState === WebSocket.OPEN) {
        window.socket.close();
      }
      if (window.liveHostWs && window.liveHostWs.readyState === WebSocket.OPEN) {
        window.liveHostWs.close();
      }
      if (window.specWs && window.specWs.readyState === WebSocket.OPEN) {
        window.specWs.close();
      }
    } catch (e) {}

    // 6. Send server logout request to cut carrier calls, meters & clear cookies
    try {
      await Promise.race([
        fetch('/api/auth/logout', {
          method: 'POST',
          credentials: 'same-origin',
          keepalive: true
        }),
        new Promise(r => setTimeout(r, 1000))
      ]);
    } catch (e) {
      console.warn('[PlanckAuth] Logout network error:', e);
    }

    renderNavAuthUI(false);
    notifyListeners();

    // 7. Hard redirect to landing page with clean signed out state (guarantees full reload across all browsers)
    window.location.href = '/?logged_out=' + Date.now();
  }

  // 5. Update UI Navigation Controls
  function renderNavAuthUI(isAuthenticated) {
    const authContainer = document.getElementById('navbarAuthContainer');
    if (!authContainer) return;

    const activeUser = currentUser || getUser();
    const activeSub = currentSubscription || getSubscription();
    const isAuthed = (isAuthenticated === true) || (isAuthenticated !== false && Boolean(activeUser));

    // Standalone Pricing Button (Compact on mobile so profile avatar never clips off-screen)
    const pricingBtnHtml = `
      <button onclick="window.PlanckAuth.openPricingModal()" class="flex items-center gap-1 sm:gap-1.5 px-2 sm:px-3 py-1 sm:py-1.5 rounded-xl bg-slate-900/90 hover:bg-slate-800 text-white border border-slate-700/80 hover:border-slate-500 font-semibold text-[11px] sm:text-xs shadow-sm transition active:scale-95 cursor-pointer shrink-0" title="View Pricing & Plans">
        <i data-lucide="zap" class="w-3 h-3 sm:w-3.5 sm:h-3.5 text-cyan-400 shrink-0"></i>
        <span class="text-white font-semibold">Pricing</span>
      </button>
    `;

    if (isAuthed && activeUser) {
      currentUser = activeUser;
      if (!currentSubscription && activeSub) currentSubscription = activeSub;
      const isRecruiterPage = window.location.pathname.includes('recruiter');
      const hasSubData = Boolean(activeSub && activeSub.minutesBalance !== undefined);
      const tier = activeSub?.planTier || 'free';
      const isFree = tier === 'free';
      const rawBalance = hasSubData ? Math.max(0, activeSub.minutesBalance) : null;
      const interviewMins = isFree ? Math.min(rawBalance ?? 0, activeSub?.minutesInterview ?? Math.min(10, rawBalance ?? 0)) : (rawBalance ?? 0);
      const recruiterMins = isFree ? Math.min(Math.max(0, (rawBalance ?? 0) - interviewMins), activeSub?.minutesRecruiter ?? Math.min(10, Math.max(0, (rawBalance ?? 0) - interviewMins))) : (rawBalance ?? 0);
      const combinedMins = rawBalance ?? 0;

      // On recruiter page, show only recruiter minutes; on live/home/landing, show remaining balance
      const pageMins = isRecruiterPage ? recruiterMins : combinedMins;
      const isLow = rawBalance !== null && pageMins <= 5;
      const isDepleted = rawBalance !== null && pageMins <= 0;

      // Auto-hide any stale "Sign In Required" banner when user is logged in with positive balance
      if (rawBalance !== null && !isDepleted) {
        const noticeBanner = document.getElementById('pricingNoticeBanner');
        if (noticeBanner) noticeBanner.classList.add('hidden');
        if (window.location.search.includes('reason=') || window.location.hash.includes('reason=')) {
          const cleanUrl = window.location.pathname + (window.location.hash ? window.location.hash.split('?')[0] : '');
          window.history.replaceState({}, document.title, cleanUrl);
        }
      }

      let pillColor = 'bg-indigo-950/80 border-indigo-500/40 text-indigo-300';
      if (isLow) pillColor = 'bg-amber-950/80 border-amber-500/40 text-amber-300 animate-pulse';
      if (isDepleted) pillColor = 'bg-rose-950/80 border-rose-500/50 text-rose-300';

      const rawEmail = activeUser.email || 'User';
      const shortEmail = escapeHtml(rawEmail.split('@')[0]);
      const safeEmail = escapeHtml(rawEmail);

      // Compute dynamic next upgrade tier label
      const rawTier = (tier || 'free').toLowerCase();
      let upgradeLabel = 'Choose a Plan (from $19.99)';
      if (rawTier === 'starter') {
        upgradeLabel = 'Upgrade to Pro ($29.99)';
      } else if (rawTier === 'pro') {
        upgradeLabel = 'Upgrade to Elite ($39.99)';
      } else if (rawTier === 'elite') {
        upgradeLabel = 'Top Up Minutes ($19.99)';
      }

      let pillHtml = '';
      const displayMinsText = `${pageMins} mins`;
      const responsiveMinsHtml = `<span id="navMinutesDisplay"><span class="sm:hidden">${pageMins}m</span><span class="hidden sm:inline">${displayMinsText}</span></span>`;

      if (!hasSubData) {
        pillHtml = `
          <button class="flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 sm:py-1.5 rounded-xl border text-[11px] sm:text-xs font-semibold bg-slate-900/80 border-slate-700/60 text-slate-400 cursor-default shrink-0" title="Syncing plan status...">
            <i data-lucide="loader-2" class="w-3 h-3 sm:w-3.5 sm:h-3.5 text-indigo-400 animate-spin"></i>
            <span id="navMinutesDisplay">Syncing...</span>
          </button>
        `;
      } else if (isFree) {
        const needsPhoneClaim = Boolean(activeUser && activeUser.requiresPhoneVerification && pageMins <= 0);
        if (pageMins > 0) {
          pillHtml = `
            <button onclick="window.PlanckAuth.openSubscriptionDetailsModal()" class="flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 sm:py-1.5 rounded-xl border text-[11px] sm:text-xs font-bold shadow-xs hover:border-emerald-400 transition cursor-pointer bg-emerald-950/80 border-emerald-500/50 text-emerald-300 shrink-0" title="${isRecruiterPage ? 'Recruiter Copilot' : 'Free Trial'}: ${displayMinsText} Remaining • Click to View Plan Details">
              <i data-lucide="clock" class="w-3 h-3 sm:w-3.5 sm:h-3.5 text-emerald-400 shrink-0"></i>
              ${responsiveMinsHtml}
            </button>
          `;
        } else if (needsPhoneClaim) {
          pillHtml = `
            <button id="navClaimFreeTrialBtn" onclick="window.PlanckAuth.openGooglePhoneVerifyModal()" class="flex items-center gap-1 sm:gap-1.5 px-2.5 sm:px-3 py-1 sm:py-1.5 rounded-xl border text-[11px] sm:text-xs font-bold shadow-xs hover:border-cyan-300 transition cursor-pointer bg-cyan-950/90 border-cyan-400/60 text-cyan-200 shrink-0" title="Verify US phone once to claim your 15 free trial minutes">
              <i data-lucide="smartphone" class="w-3 h-3 sm:w-3.5 sm:h-3.5 text-cyan-300 shrink-0"></i>
              <span id="navMinutesDisplay"><span class="sm:hidden">Claim 15m</span><span class="hidden sm:inline">Claim 15 Free Mins</span></span>
            </button>
          `;
        } else {
          pillHtml = `
            <button onclick="window.PlanckAuth.openSubscriptionDetailsModal()" class="flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 sm:py-1.5 rounded-xl border text-[11px] sm:text-xs font-bold shadow-xs hover:border-amber-400 transition cursor-pointer bg-amber-950/80 border-amber-500/50 text-amber-300 shrink-0" title="Trial Expired • Click to View Plan Details">
              <i data-lucide="clock" class="w-3 h-3 sm:w-3.5 sm:h-3.5 text-amber-400 shrink-0"></i>
              <span id="navMinutesDisplay"><span class="sm:hidden">0m</span><span class="hidden sm:inline">0 mins</span></span>
              <span class="hidden sm:inline ml-0.5 text-[9px] bg-indigo-600 text-white font-black px-1.5 py-0.5 rounded-md uppercase tracking-tight">Upgrade</span>
            </button>
          `;
        }
      } else {
        // Paid subscriber
        pillHtml = `
          <button onclick="window.PlanckAuth.openSubscriptionDetailsModal()" class="flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 sm:py-1.5 rounded-xl border text-[11px] sm:text-xs font-bold shadow-xs hover:border-indigo-400 transition cursor-pointer shrink-0 ${pillColor}" title="Paid Plan: ${displayMinsText} Remaining • Click to View Plan &amp; Usage Details">
            <i data-lucide="clock" class="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0"></i>
            ${responsiveMinsHtml}
          </button>
        `;
      }

      authContainer.innerHTML = `
        <div class="flex items-center gap-1 sm:gap-2">
          ${pricingBtnHtml}

          <!-- Minutes Balance Pill -->
          ${pillHtml}

          <!-- User Profile & Sign Out Dropdown -->
          <div class="relative group shrink-0">
            <button type="button" onclick="window.PlanckAuth.toggleUserDropdown(event)" class="flex items-center gap-1 sm:gap-1.5 bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-200 p-1 sm:px-2 sm:py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer" title="${safeEmail}">
              <div class="w-6 h-6 rounded-full bg-gradient-to-tr from-indigo-500 to-purple-500 flex items-center justify-center text-xs text-white font-bold uppercase shadow-sm">
                ${shortEmail.charAt(0)}
              </div>
              <i data-lucide="chevron-down" class="hidden sm:inline w-3 h-3 text-slate-400"></i>
            </button>

            <!-- Dropdown Menu (Contiguous top-full pt-1 bridge prevents hover gaps & dismissal flicker) -->
            <div id="planckUserDropdownMenu" class="absolute right-0 top-full pt-1 w-64 max-w-[calc(100vw-1rem)] hidden group-hover:block hover:block z-50">
              <div class="bg-slate-900 border border-slate-800 rounded-xl shadow-2xl py-1.5 backdrop-blur-md overflow-y-auto overscroll-contain max-h-[calc(100dvh-4.5rem)]">
                <div class="px-3 py-1.5 border-b border-slate-800 text-[11px] text-slate-400 truncate">
                  ${safeEmail}
                  <div class="text-[10px] font-bold text-indigo-400 uppercase mt-0.5">
                    ${isFree ? (combinedMins > 0 ? `Free Trial: ${interviewMins}m Interview / ${recruiterMins}m Recruiter` : (activeUser.requiresPhoneVerification ? 'Verify Phone to Claim 15 Free Mins' : 'Free Trial (0m remaining)')) : `${tier.toUpperCase()} Plan (${rawBalance}m remaining)`}
                  </div>
                </div>

                <!-- Registered Phone Section (1 update per 30-day billing cycle) -->
                <div class="px-3 py-2 border-b border-slate-800 text-[11px] text-slate-300">
                  <div class="flex items-center justify-between text-[10px] text-slate-400 font-semibold uppercase tracking-wider mb-1">
                    <span class="flex items-center gap-1"><i data-lucide="phone" class="w-3 h-3 text-cyan-400"></i> Registered Phone</span>
                    <span class="text-emerald-400 font-mono text-[9px] flex items-center gap-0.5"><i data-lucide="shield-check" class="w-2.5 h-2.5"></i> ${activeUser.requiresPhoneVerification ? 'Unlocks 15m' : '1/month'}</span>
                  </div>
                  <div class="flex items-center justify-between gap-1.5 mt-0.5">
                    <span class="font-mono text-white text-xs font-semibold truncate" id="navRegisteredPhoneText">${escapeHtml(activeUser.candidatePhone || localStorage.getItem('planck_candidate_phone') || 'Not Set')}</span>
                    <button type="button" onclick="event.stopPropagation(); ${activeUser.requiresPhoneVerification ? 'window.PlanckAuth.openGooglePhoneVerifyModal()' : 'window.PlanckAuth.openPhoneUpdateModal()'}" class="text-[10px] ${activeUser.requiresPhoneVerification ? 'text-cyan-200 bg-cyan-950/90 border-cyan-500/60 hover:bg-cyan-900' : 'text-indigo-400 hover:text-indigo-300 bg-indigo-950/80 border-indigo-700/50 hover:bg-indigo-900'} font-bold px-2 py-0.5 rounded-md border transition shrink-0 cursor-pointer">
                      ${activeUser.requiresPhoneVerification ? 'Verify &amp; Claim 15m' : 'Update'}
                    </button>
                  </div>
                </div>

                <button type="button" onclick="event.stopPropagation(); window.PlanckAuth.openSubscriptionDetailsModal()" class="w-full text-left px-3 py-2 text-xs text-slate-200 hover:text-white hover:bg-slate-800/80 flex items-center gap-2 transition font-medium border-b border-slate-800/60 cursor-pointer">
                  <i data-lucide="gauge" class="w-3.5 h-3.5 text-emerald-400"></i>
                  <span>Plan &amp; Minutes Usage</span>
                </button>

                <button type="button" onclick="event.stopPropagation(); window.PlanckAuth.openPricingModal()" class="w-full text-left px-3 py-2 text-xs text-indigo-300 hover:text-white hover:bg-slate-800/80 flex items-center gap-2 transition font-bold border-b border-slate-800/60 cursor-pointer">
                  <i data-lucide="zap" class="w-3.5 h-3.5 text-indigo-400"></i>
                  <span id="navDropdownUpgradeLabel">${upgradeLabel}</span>
                </button>
                <button type="button" id="navSignOutBtn" onclick="window.PlanckAuth.logout(event)" class="w-full text-left px-3 py-2 text-xs text-rose-400 hover:bg-slate-800/80 flex items-center gap-2 transition cursor-pointer">
                  <i data-lucide="log-out" class="w-3.5 h-3.5"></i>
                  <span>Sign Out</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      `;
    } else {
      authContainer.innerHTML = `
        <div class="flex items-center gap-1.5 sm:gap-2">
          ${pricingBtnHtml}
          <button onclick="window.PlanckAuth.openAuthModal('signin')" class="btn-planck-cta active:scale-95 text-white font-bold px-3.5 py-1.5 rounded-[20px] text-xs flex items-center gap-1.5 transition shrink-0 cursor-pointer" style="background-image: linear-gradient(30deg, #0400ff, #4ce3f7); border: none;">
            <i data-lucide="log-in" class="w-3.5 h-3.5"></i>
            <span>Sign In</span>
          </button>
        </div>
      `;
    }

    // Refresh dynamic pricing cards and hero banner button on landing page or modal
    updatePricingCardsUI();
    const heroBtn = document.getElementById('heroBannerBtnText');
    const heroBtnMobile = document.getElementById('heroBannerBtnTextMobile');
    const heroHeading = document.getElementById('heroBannerHeading');
    const heroSubBadge = document.getElementById('heroBannerSubBadge');
    const heroDesc = document.getElementById('heroBannerDesc');

    if (isAuthenticated && currentUser) {
      const activeSub = currentSubscription || getSubscription();
      // Guard: only render authenticated plan banner if subscription data is verified loaded
      if (activeSub && activeSub.minutesBalance !== undefined) {
        const tier = String(activeSub.planTier || activeSub.tier || 'free').toLowerCase();
        const isPaid = tier !== 'free';
        const bal = Math.max(0, activeSub.minutesBalance);
        const recBal = activeSub.minutesRecruiter !== undefined ? Math.max(0, activeSub.minutesRecruiter) : (isPaid ? bal : Math.min(10, bal));

        if (isPaid) {
          const tierName = tier.charAt(0).toUpperCase() + tier.slice(1);
          if (heroBtn) heroBtn.textContent = 'Launch Copilot';
          if (heroBtnMobile) heroBtnMobile.textContent = 'Launch Copilot';
          if (heroSubBadge) heroSubBadge.classList.add('hidden');
          if (heroHeading) heroHeading.innerHTML = `${tierName} Plan Active &mdash; <span class="bg-gradient-to-r from-emerald-300 via-teal-200 to-indigo-300 bg-clip-text text-transparent">${bal} Mins Ready</span>`;
          if (heroDesc) heroDesc.textContent = `Your ${tierName} plan is active with ${bal} minutes remaining. Select your copilot workspace below to launch immediately.`;
        } else {
          if (bal > 0) {
            if (heroBtn) heroBtn.textContent = 'Launch Copilot';
            if (heroBtnMobile) heroBtnMobile.textContent = 'Launch Copilot';
            if (heroSubBadge) heroSubBadge.classList.add('hidden');
            if (heroHeading) heroHeading.innerHTML = `Free Trial Active &mdash; <span class="bg-gradient-to-r from-emerald-300 via-teal-200 to-indigo-300 bg-clip-text text-transparent">${bal} Mins Ready</span>`;
            if (heroDesc) heroDesc.textContent = `Your free trial is active with ${bal} minutes available (${Math.max(0, bal - recBal)}m Live Interview / ${recBal}m Phone Recruiter). Select your copilot workspace below to launch immediately.`;
          } else if (currentUser.requiresPhoneVerification) {
            if (heroBtn) heroBtn.textContent = 'Claim 15 Free Minutes';
            if (heroBtnMobile) heroBtnMobile.textContent = 'Claim 15 Free Minutes';
            if (heroSubBadge) heroSubBadge.classList.add('hidden');
            if (heroHeading) heroHeading.innerHTML = 'Unlock Your <span class="bg-gradient-to-r from-cyan-300 via-emerald-200 to-indigo-300 bg-clip-text text-transparent">15 Free Trial Minutes</span>';
            if (heroDesc) heroDesc.textContent = 'Verify your US (+1) phone number once to claim 10m Live Interview + 5m Phone Recruiter free — or pick a one-time 30-day pass below.';
          } else {
            if (heroBtn) heroBtn.textContent = 'Get 30-Day Pass';
            if (heroBtnMobile) heroBtnMobile.textContent = 'Get 30-Day Pass';
            if (heroSubBadge) heroSubBadge.classList.add('hidden');
            if (heroHeading) heroHeading.innerHTML = 'Free Trial Ended &mdash; <span class="bg-gradient-to-r from-rose-300 via-amber-200 to-indigo-300 bg-clip-text text-transparent">Top Up a 30-Day Pass</span>';
            if (heroDesc) heroDesc.textContent = 'Your 15-minute free trial (10m Live + 5m Phone) has ended. Pick a one-time 30-day pass below—no auto-renewal.';
          }
        }
      }
    } else {
      if (heroBtn) heroBtn.textContent = 'Claim 15 Free Minutes';
      if (heroBtnMobile) heroBtnMobile.textContent = 'Claim 15 Free Minutes';
      if (heroSubBadge) {
        heroSubBadge.classList.remove('hidden');
        heroSubBadge.textContent = 'No card required';
      }
      if (heroHeading) heroHeading.innerHTML = 'Get <span class="bg-gradient-to-r from-emerald-300 via-teal-200 to-indigo-300 bg-clip-text text-transparent">15 Mins Free Trial</span><span class="hidden sm:inline"> &mdash; 10m Live + 5m Phone</span>';
      if (heroDesc) heroDesc.textContent = 'Experience real-time AI spoken reference, low-distraction desktop HUD, and 1-click coding problem solving with zero commitment.';
    }

    const mobileAuthContainer = document.getElementById('mobileNavbarAuthContainer');
    if (mobileAuthContainer && authContainer) {
      mobileAuthContainer.innerHTML = authContainer.innerHTML;
    }

    if (window.lucide) {
      window.lucide.createIcons();
    }
  }

  function toggleUserDropdown(e) {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    const menus = document.querySelectorAll('#planckUserDropdownMenu');
    menus.forEach(menu => {
      menu.classList.toggle('!block');
    });
  }

  if (!window.__planckDropdownListenerAttached) {
    window.__planckDropdownListenerAttached = true;
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.group')) {
        const menus = document.querySelectorAll('#planckUserDropdownMenu');
        menus.forEach(menu => menu.classList.remove('!block'));
      }
    });
  }

  // 6. Auth Modal (Pure JavaScript, Zero Native Form Navigations)
  function ensureAuthModal() {
    let modal = document.getElementById('planckAuthModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'planckAuthModal';
    modal.className = 'fixed inset-0 z-[9999] hidden flex items-start justify-center bg-black/80 backdrop-blur-sm p-2 sm:p-4 overflow-y-auto';
    modal.innerHTML = `
      <div class="relative w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl sm:rounded-3xl shadow-2xl overflow-hidden font-sans flex flex-col max-h-[calc(100dvh-1rem)] sm:max-h-[92dvh] my-auto">
        <!-- Ambient Glow -->
        <div class="absolute inset-0 pointer-events-none overflow-hidden rounded-2xl sm:rounded-3xl">
          <div class="absolute -top-20 -right-20 w-48 h-48 bg-indigo-500/20 rounded-full blur-3xl"></div>
          <div class="absolute -bottom-20 -left-20 w-48 h-48 bg-purple-500/20 rounded-full blur-3xl"></div>
        </div>

        <!-- Close Button (Pinned) -->
        <button id="authModalCloseBtn" type="button" onclick="window.PlanckAuth.closeAuthModal()" aria-label="Close authentication modal" class="absolute top-3 right-3 sm:top-4 sm:right-4 p-2 text-slate-400 hover:text-white rounded-xl hover:bg-slate-800 transition z-20 cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>

        <!-- Scrollable Modal Content -->
        <div id="authModalScrollBody" class="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-7 relative z-10">

        <!-- Brand Header -->
        <div class="text-center mb-4 sm:mb-6">
          <div class="inline-flex w-10 h-10 sm:w-12 sm:h-12 rounded-2xl bg-gradient-to-tr from-indigo-600 via-indigo-500 to-purple-500 items-center justify-center text-white shadow-lg shadow-indigo-600/30 mb-2.5 sm:mb-3">
            <i data-lucide="zap" class="w-5 h-5 sm:w-6 sm:h-6 fill-white"></i>
          </div>
          <h2 class="text-lg sm:text-xl font-black text-white tracking-tight">planck<span class="text-indigo-400">.ai</span></h2>
          <p id="authModalSubtitle" class="text-xs text-slate-400 mt-1">Sign in or create an account to access Planck Copilot</p>
        </div>

        <!-- Tab Switcher -->
        <div class="flex bg-slate-950/80 p-1 rounded-xl border border-slate-800 mb-4 sm:mb-5 text-xs font-bold">
          <button id="authTabSignUp" type="button" class="flex-1 py-2 rounded-lg bg-indigo-600 text-white shadow-sm transition">Create Account</button>
          <button id="authTabSignIn" type="button" class="flex-1 py-2 rounded-lg text-slate-400 hover:text-white transition">Sign In</button>
        </div>

        <!-- Error Alert Banner -->
        <div id="authErrorBanner" class="hidden mb-3 sm:mb-4 p-3 bg-rose-950/80 border border-rose-800/80 rounded-xl text-xs text-rose-300 flex items-center gap-2">
          <i data-lucide="alert-circle" class="w-4 h-4 shrink-0 text-rose-400"></i>
          <span id="authErrorText"></span>
        </div>

        <!-- Google OAuth Section (Hidden inside embedded Electron where Google blocks WebView OAuth) -->
        <div id="authGoogleSection" class="mb-3 sm:mb-4">
          <button id="authGoogleBtn" type="button" style="background:#ffffff;color:#0f172a;border:1px solid rgba(255,255,255,0.28);" class="w-full py-2.5 px-4 bg-white hover:bg-slate-100 active:scale-[0.99] text-slate-900 font-bold rounded-xl text-xs shadow-sm transition flex items-center justify-center gap-2.5 cursor-pointer">
            <svg class="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65z"/>
              <path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.44 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.95H1.28v3.1A12 12 0 0 0 12 24z"/>
              <path fill="#FBBC05" d="M5.28 14.29A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.38-2.29v-3.1H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.39l4-3.1z"/>
              <path fill="#EA4335" d="M12 4.76c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.94 1.19 15.23 0 12 0 7.31 0 3.25 2.69 1.28 6.61l4 3.1C6.23 6.87 8.88 4.76 12 4.76z"/>
            </svg>
            <span id="authGoogleBtnText" style="color:#0f172a;font-weight:700;">Continue with Google</span>
          </button>
          <div id="authDesktopGoogleStatus" class="hidden mt-2.5 p-2.5 rounded-xl bg-slate-950/90 border border-cyan-700/50 text-center text-[11px] text-slate-300 leading-relaxed">
            <div>Finish signing in with Google in your browser, then confirm this code:</div>
            <div id="authDesktopGoogleCode" class="font-mono text-lg font-black tracking-[0.2em] text-cyan-300 my-1"></div>
            <div class="flex items-center justify-center gap-1.5 text-slate-400"><span class="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-pulse"></span><span>Waiting for browser&hellip; this window signs in automatically</span></div>
          </div>
          <div style="display:flex;align-items:center;gap:12px;margin:14px 0 12px;">
            <div style="flex:1;height:1px;background:rgba(255,255,255,0.16);"></div>
            <span style="font-size:10px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#94a3b8;white-space:nowrap;">or with email</span>
            <div style="flex:1;height:1px;background:rgba(255,255,255,0.16);"></div>
          </div>
        </div>

        <!-- Auth Inputs Container (Step 1: Credentials & American Phone) -->
        <div id="planckAuthForm" class="space-y-2.5 sm:space-y-3.5">
          <div id="authNameField">
            <label class="block text-xs font-semibold text-slate-300 mb-1">Full Name</label>
            <input id="authNameInput" type="text" placeholder="John Doe" class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition">
          </div>

          <div>
            <label class="block text-xs font-semibold text-slate-300 mb-1">Email Address</label>
            <input id="authEmailInput" type="email" placeholder="you@example.com" class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition">
          </div>

          <!-- Mobile Number for Twilio SMS OTP (Strict US +1 Nanp) -->
          <div id="authPhoneField">
            <label class="block text-xs font-semibold text-slate-300 mb-1">Mobile Number</label>
            <div class="relative">
              <div class="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400 text-xs font-bold">
                🇺🇸 +1
              </div>
              <input id="authPhoneInput" type="tel" placeholder="(555) 000-0000" class="w-full bg-slate-950 border border-slate-800 rounded-xl pl-16 pr-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition">
            </div>
            <p class="text-[10px] text-slate-400 mt-1">A 6-digit SMS verification code will be sent.</p>
          </div>

          <div>
            <div class="flex items-center justify-between mb-1">
              <label class="block text-xs font-semibold text-slate-300">Password</label>
              <button id="authForgotPasswordLink" type="button" class="hidden text-[11px] font-semibold text-cyan-400 hover:text-cyan-300 transition cursor-pointer">
                Forgot password?
              </button>
            </div>
            <div class="relative">
              <input id="authPasswordInput" type="password" placeholder="••••••••" class="w-full bg-slate-950 border border-slate-800 rounded-xl pl-3.5 pr-10 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition">
              <button id="authTogglePasswordBtn" type="button" class="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-200 transition cursor-pointer" title="Toggle password visibility">
                <i id="authPasswordEyeIcon" data-lucide="eye" class="w-4 h-4"></i>
              </button>
            </div>
          </div>

          <!-- Professional AI Teleprompter & Coaching Disclaimer -->
          <div id="authDisclaimerField" class="pt-1">
            <div class="text-[11px] text-slate-400 leading-tight">
              <label class="flex items-start gap-2 cursor-pointer">
                <input id="authTermsCheckbox" type="checkbox" class="mt-0.5 rounded border-slate-700 text-indigo-600 focus:ring-indigo-500 bg-slate-950 cursor-pointer">
                <span>I accept Planck's <button type="button" onclick="window.PlanckAuth.openTermsModal()" class="text-indigo-400 hover:text-indigo-300 underline font-semibold cursor-pointer">Terms &amp; Zero-Liability Policy</button> (Mock &amp; Practice use only).</span>
              </label>
            </div>
          </div>

          <button id="authSubmitBtn" type="button" class="w-full mt-2 py-3 bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white font-bold rounded-xl text-xs shadow-lg shadow-indigo-600/30 transition flex items-center justify-center gap-2 cursor-pointer">
            <span id="authSubmitText">Send SMS Verification Code</span>
            <i data-lucide="arrow-right" class="w-4 h-4"></i>
          </button>
        </div>

        <!-- Step 2: OTP Verification Container (Twilio SMS Active) -->
        <div id="planckOtpContainer" class="hidden space-y-4">
          <div class="p-3.5 bg-emerald-950/40 border border-emerald-500/30 rounded-2xl flex items-center gap-3">
            <div class="w-10 h-10 rounded-xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center shrink-0">
              <i data-lucide="smartphone" class="w-5 h-5"></i>
            </div>
            <div class="text-xs">
              <div class="font-bold text-white">SMS Verification Code Sent</div>
              <div class="text-slate-400">Enter the 6-digit code sent to <span id="otpTargetPhoneDisplay" class="font-mono font-bold text-emerald-300"></span></div>
            </div>
          </div>

          <div>
            <label class="block text-xs font-semibold text-slate-300 mb-1.5 text-center">Enter 6-Digit SMS Code</label>
            <input id="authOtpCodeInput" type="text" maxlength="6" inputmode="numeric" placeholder="••••••" class="w-full text-center text-3xl font-mono tracking-[0.4em] font-black bg-slate-950 border border-indigo-500/50 rounded-2xl py-3.5 text-emerald-400 placeholder-slate-700 focus:outline-none focus:border-emerald-400 focus:ring-2 focus:ring-emerald-400/20 transition">
          </div>

          <button id="authVerifyOtpBtn" type="button" class="w-full py-3 bg-emerald-500 hover:bg-emerald-400 active:scale-95 text-slate-950 font-black rounded-xl text-xs shadow-lg shadow-emerald-500/25 transition flex items-center justify-center gap-2 cursor-pointer">
            <span id="authVerifyOtpText">Verify &amp; Create Account</span>
            <i data-lucide="check" class="w-4 h-4 stroke-[3]"></i>
          </button>

          <div class="flex items-center justify-between text-xs pt-1 px-1">
            <button id="authResendOtpBtn" type="button" class="text-indigo-400 hover:text-indigo-300 font-semibold transition cursor-pointer disabled:text-slate-600 disabled:cursor-not-allowed">
              Resend Code (<span id="authResendTimer">60</span>s)
            </button>
            <button id="authBackToFormBtn" type="button" class="text-slate-400 hover:text-white transition cursor-pointer">
              ← Change Details
            </button>
          </div>
        </div>

        <!-- Step 3: Forgot Password Email Recovery Container -->
        <div id="planckForgotContainer" class="hidden space-y-4">
          <div class="space-y-1">
            <label class="block text-xs font-semibold text-slate-300">Account Email Address</label>
            <input id="authForgotEmailInput" type="email" placeholder="you@example.com" class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500 transition">
            <p class="text-[10px] text-slate-400">We'll email you a secure password reset link.</p>
          </div>

          <div id="authForgotSuccessBanner" class="hidden p-3 bg-emerald-950/70 border border-emerald-700/70 rounded-xl text-xs text-emerald-200 leading-relaxed"></div>

          <button id="authSendResetBtn" type="button" class="w-full py-3 btn-planck-cta text-white font-bold rounded-xl text-xs transition flex items-center justify-center gap-2 cursor-pointer">
            <span id="authSendResetText">Send Reset Link</span>
            <i data-lucide="mail" class="w-4 h-4"></i>
          </button>

          <button id="authBackFromForgotBtn" type="button" class="w-full py-2 text-xs font-semibold text-slate-400 hover:text-white transition cursor-pointer">
            ← Back to Sign In
          </button>
        </div>

        <!-- Security Note -->
        <div class="mt-3 sm:mt-4 pt-3 sm:pt-4 border-t border-slate-800/80 text-center text-[11px] text-slate-500 flex items-center justify-center gap-1.5">
          <i data-lucide="shield-check" class="w-3.5 h-3.5 text-emerald-400"></i>
          <span>Protected with HttpOnly Secure Cookie Encryption</span>
        </div>

        </div><!-- /#authModalScrollBody -->
      </div>
    `;

    document.body.appendChild(modal);

    const tabSignIn = modal.querySelector('#authTabSignIn');
    const tabSignUp = modal.querySelector('#authTabSignUp');
    const nameField = modal.querySelector('#authNameField');
    const phoneField = modal.querySelector('#authPhoneField');
    const disclaimerField = modal.querySelector('#authDisclaimerField');
    const authForm = modal.querySelector('#planckAuthForm');
    const otpContainer = modal.querySelector('#planckOtpContainer');
    const forgotContainer = modal.querySelector('#planckForgotContainer');
    const googleSection = modal.querySelector('#authGoogleSection');
    const googleBtn = modal.querySelector('#authGoogleBtn');
    const forgotLink = modal.querySelector('#authForgotPasswordLink');
    const tabSwitcher = tabSignIn?.parentElement;
    const submitText = modal.querySelector('#authSubmitText');
    const subtitle = modal.querySelector('#authModalSubtitle');

    const isEmbeddedElectron = Boolean(
      window._isElectronStealthApp ||
      (window.navigator && window.navigator.userAgent && window.navigator.userAgent.toLowerCase().includes('electron'))
    );
    // Embedded Electron: Google blocks OAuth inside webviews, so Google sign-in runs in the user's
    // regular browser. This window shows a code, then polls until the browser confirms and signs in.
    const googleLabel = modal.querySelector('#authGoogleBtnText');
    const desktopGoogleStatus = modal.querySelector('#authDesktopGoogleStatus');
    const desktopGoogleCode = modal.querySelector('#authDesktopGoogleCode');
    let desktopGooglePollRun = 0;

    function resetGoogleBtn() {
      if (googleBtn) googleBtn.disabled = false;
      if (googleLabel) googleLabel.textContent = 'Continue with Google';
      if (desktopGoogleStatus) desktopGoogleStatus.classList.add('hidden');
    }

    async function finishDesktopGoogleSignIn(data) {
      isLoggingOut = false;
      await checkSession({ forceSync: true });
      closeAuthModal();
      const gate = document.getElementById('liveAuthGateModal');
      if (gate) gate.classList.add('hidden');
      resetGoogleBtn();
      showStealthToast('Signed in with Google', 'success', 2500);
      if (data.requiresPhoneVerification) setTimeout(() => openGooglePhoneVerifyModal(), 250);
    }

    async function pollDesktopGoogleSignIn(secret, runId, deadline) {
      while (runId === desktopGooglePollRun && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 1500));
        if (runId !== desktopGooglePollRun) return;
        let res;
        let data = {};
        try {
          res = await fetch('/api/auth/desktop/google/poll', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ secret })
          });
          data = await res.json().catch(() => ({}));
        } catch (e) {
          continue; // transient network blip: keep waiting
        }
        if (runId !== desktopGooglePollRun) return;
        if (res.status === 202 || data.pending) continue;
        desktopGooglePollRun++;
        if (res.ok && data.ok) {
          await finishDesktopGoogleSignIn(data);
        } else {
          resetGoogleBtn();
          modal.classList.remove('hidden');
          showAuthError(data.error || 'Google sign-in failed. Please try again.');
        }
        return;
      }
      if (runId === desktopGooglePollRun) {
        desktopGooglePollRun++;
        resetGoogleBtn();
        showAuthError('Google sign-in timed out. Click Continue with Google to try again.');
      }
    }

    async function startDesktopGoogleSignIn() {
      hideAuthError();
      const runId = ++desktopGooglePollRun; // cancels any earlier attempt
      googleBtn.disabled = true;
      if (googleLabel) googleLabel.textContent = 'Opening browser...';
      try {
        const res = await fetch('/api/auth/desktop/google/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: '{}'
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.url || !data.secret) throw new Error(data.error || 'Could not start Google sign-in');
        if (runId !== desktopGooglePollRun) return;
        if (window.planckElectron && typeof window.planckElectron.openExternal === 'function') {
          window.planckElectron.openExternal(data.url);
        } else {
          window.open(data.url, '_blank');
        }
        if (desktopGoogleCode) desktopGoogleCode.textContent = data.code || '';
        if (desktopGoogleStatus) desktopGoogleStatus.classList.remove('hidden');
        if (googleLabel) googleLabel.textContent = 'Reopen Google sign-in';
        googleBtn.disabled = false;
        pollDesktopGoogleSignIn(data.secret, runId, Date.now() + (Number(data.expiresInMs) || 600000));
      } catch (err) {
        if (runId === desktopGooglePollRun) desktopGooglePollRun++;
        resetGoogleBtn();
        showAuthError(err.message || 'Could not start Google sign-in');
      }
    }

    let pendingSignupPayload = null;
    let resendTimerInterval = null;

    function resetOtpState() {
      if (resendTimerInterval) clearInterval(resendTimerInterval);
      resendTimerInterval = null;
      otpContainer.classList.add('hidden');
      if (forgotContainer) forgotContainer.classList.add('hidden');
      authForm.classList.remove('hidden');
      if (tabSwitcher) tabSwitcher.classList.remove('hidden');
      if (googleSection) googleSection.classList.remove('hidden');
      const forgotSuccess = modal.querySelector('#authForgotSuccessBanner');
      if (forgotSuccess) forgotSuccess.classList.add('hidden');
      pendingSignupPayload = null;
    }

    function startResendCountdown() {
      const resendBtn = modal.querySelector('#authResendOtpBtn');
      const timerSpan = modal.querySelector('#authResendTimer');
      if (!resendBtn || !timerSpan) return;

      resendBtn.disabled = true;
      let seconds = 60;
      timerSpan.textContent = seconds;

      if (resendTimerInterval) clearInterval(resendTimerInterval);
      resendTimerInterval = setInterval(() => {
        seconds--;
        timerSpan.textContent = seconds;
        if (seconds <= 0) {
          clearInterval(resendTimerInterval);
          resendTimerInterval = null;
          resendBtn.disabled = false;
          resendBtn.textContent = 'Resend Code Now';
        }
      }, 1000);
    }

    tabSignIn.onclick = () => {
      tabSignIn.className = 'flex-1 py-2 rounded-lg bg-indigo-600 text-white shadow-sm transition';
      tabSignUp.className = 'flex-1 py-2 rounded-lg text-slate-400 hover:text-white transition';
      nameField.classList.add('hidden');
      phoneField.classList.add('hidden');
      disclaimerField.classList.add('hidden');
      if (forgotLink) forgotLink.classList.remove('hidden');
      resetOtpState();
      submitText.textContent = 'Sign In';
      subtitle.textContent = 'Welcome back! Enter your credentials to continue';
      hideAuthError();
      const scrollBody = modal.querySelector('#authModalScrollBody');
      if (scrollBody) scrollBody.scrollTop = 0;
    };

    tabSignUp.onclick = () => {
      tabSignUp.className = 'flex-1 py-2 rounded-lg bg-indigo-600 text-white shadow-sm transition';
      tabSignIn.className = 'flex-1 py-2 rounded-lg text-slate-400 hover:text-white transition';
      nameField.classList.remove('hidden');
      phoneField.classList.remove('hidden');
      disclaimerField.classList.remove('hidden');
      if (forgotLink) forgotLink.classList.add('hidden');
      resetOtpState();
      submitText.textContent = 'Send SMS Verification Code';
      subtitle.textContent = 'Create an account to activate your 15-minute free trial';
      hideAuthError();
      const scrollBody = modal.querySelector('#authModalScrollBody');
      if (scrollBody) scrollBody.scrollTop = 0;
    };

    if (googleBtn) {
      googleBtn.onclick = () => {
        if (isEmbeddedElectron) {
          startDesktopGoogleSignIn();
          return;
        }
        const nextPath = `${window.location.pathname || '/'}${window.location.search || ''}${window.location.hash || ''}`;
        const safeNext = nextPath.startsWith('/') && !nextPath.startsWith('//') ? nextPath : '/';
        googleBtn.disabled = true;
        const label = modal.querySelector('#authGoogleBtnText');
        if (label) label.textContent = 'Redirecting to Google...';
        window.location.href = `/api/auth/google?next=${encodeURIComponent(safeNext)}`;
      };
    }

    if (forgotLink && forgotContainer) {
      forgotLink.onclick = () => {
        hideAuthError();
        authForm.classList.add('hidden');
        otpContainer.classList.add('hidden');
        if (googleSection) googleSection.classList.add('hidden');
        if (tabSwitcher) tabSwitcher.classList.add('hidden');
        forgotContainer.classList.remove('hidden');
        subtitle.textContent = 'Reset your Planck password via email';
        const curEmail = modal.querySelector('#authEmailInput')?.value?.trim() || '';
        const forgotEmailInput = modal.querySelector('#authForgotEmailInput');
        if (forgotEmailInput) {
          if (curEmail) forgotEmailInput.value = curEmail;
          forgotEmailInput.focus();
        }
        const forgotSuccess = modal.querySelector('#authForgotSuccessBanner');
        if (forgotSuccess) forgotSuccess.classList.add('hidden');
        if (window.lucide) window.lucide.createIcons();
      };
    }

    const backFromForgotBtn = modal.querySelector('#authBackFromForgotBtn');
    if (backFromForgotBtn) {
      backFromForgotBtn.onclick = () => {
        tabSignIn.click();
      };
    }

    async function handleForgotPasswordSubmit() {
      const emailInput = modal.querySelector('#authForgotEmailInput');
      const email = (emailInput?.value || '').trim();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        showAuthError('Please enter a valid email address.');
        return;
      }
      const btn = modal.querySelector('#authSendResetBtn');
      const txt = modal.querySelector('#authSendResetText');
      const successBanner = modal.querySelector('#authForgotSuccessBanner');
      btn.disabled = true;
      btn.classList.add('opacity-70');
      const origTxt = txt.textContent;
      txt.textContent = 'Sending Reset Link...';
      try {
        hideAuthError();
        const res = await fetch('/api/auth/forgot-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ email })
        });
        const data = await res.json();
        if (!res.ok || data.error) {
          throw new Error(data.error || 'Could not send reset link');
        }
        if (successBanner) {
          successBanner.textContent = data.message || 'If an account exists for that email, a password reset link has been sent.';
          successBanner.classList.remove('hidden');
        }
      } catch (err) {
        showAuthError(err.message || 'Failed to send password reset email.');
      } finally {
        btn.disabled = false;
        btn.classList.remove('opacity-70');
        txt.textContent = origTxt;
      }
    }

    modal.querySelector('#authSendResetBtn')?.addEventListener('click', handleForgotPasswordSubmit);
    modal.querySelector('#authForgotEmailInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleForgotPasswordSubmit();
      }
    });

    // Step 1: Form submission (Sign In or Send SMS OTP)
    async function handleAuthSubmit(e) {
      if (e) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
      }

      const email = modal.querySelector('#authEmailInput').value.trim();
      const password = modal.querySelector('#authPasswordInput').value;
      const fullName = modal.querySelector('#authNameInput').value.trim();
      const phone = modal.querySelector('#authPhoneInput').value.trim();
      const isSignUp = !nameField.classList.contains('hidden');

      if (!email) {
        showAuthError('Please enter your email address.');
        return;
      }
      if (!password) {
        showAuthError('Please enter your password.');
        return;
      }

      if (isSignUp) {
        if (!fullName) {
          showAuthError('Please enter your full name.');
          return;
        }
        if (!phone) {
          showAuthError('Please enter a valid mobile number for SMS verification.');
          return;
        }
        const termsCheck = modal.querySelector('#authTermsCheckbox');
        if (termsCheck && !termsCheck.checked) {
          showAuthError('Please accept the Terms & Zero-Liability Policy to create an account.');
          return;
        }
      }

      const submitBtn = modal.querySelector('#authSubmitBtn');
      const submitTextEl = modal.querySelector('#authSubmitText');
      submitBtn.disabled = true;
      submitBtn.classList.add('opacity-70');
      const originalText = submitTextEl.textContent;

      try {
        hideAuthError();
        if (isSignUp) {
          submitTextEl.textContent = 'Sending SMS Code...';
          const res = await fetch('/api/auth/send-signup-otp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ email, password, fullName, phone })
          });
          const data = await res.json();
          if (!res.ok || data.error) {
            throw new Error(data.error || 'Failed to dispatch verification code');
          }

          // Transition to Step 2: OTP Entry
          pendingSignupPayload = { email, password, fullName, phone: data.phone };
          modal.querySelector('#otpTargetPhoneDisplay').textContent = data.phone;
          authForm.classList.add('hidden');
          if (googleSection) googleSection.classList.add('hidden');
          otpContainer.classList.remove('hidden');
          modal.querySelector('#authOtpCodeInput').value = '';
          modal.querySelector('#authOtpCodeInput').focus();
          startResendCountdown();
          if (window.lucide) window.lucide.createIcons();
        } else {
          submitTextEl.textContent = 'Signing in...';
          await login(email, password);
        }
      } catch (err) {
        showAuthError(err.message || 'Authentication failed. Please check your credentials.');
      } finally {
        submitBtn.disabled = false;
        submitBtn.classList.remove('opacity-70');
        submitTextEl.textContent = originalText;
      }
    }

    // Step 2: Verify OTP and finalize signup
    async function handleVerifyOtp(e) {
      if (e) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
      }

      const otp = modal.querySelector('#authOtpCodeInput').value.trim();
      if (!otp || otp.length !== 6) {
        showAuthError('Please enter the 6-digit verification code sent via SMS.');
        return;
      }

      if (!pendingSignupPayload) {
        showAuthError('Session expired. Please re-enter your details.');
        resetOtpState();
        return;
      }

      const verifyBtn = modal.querySelector('#authVerifyOtpBtn');
      const verifyTextEl = modal.querySelector('#authVerifyOtpText');
      verifyBtn.disabled = true;
      verifyBtn.classList.add('opacity-70');
      const originalText = verifyTextEl.textContent;
      verifyTextEl.textContent = 'Verifying & Creating Account...';

      try {
        hideAuthError();
        const res = await fetch('/api/auth/signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({
            email: pendingSignupPayload.email,
            password: pendingSignupPayload.password,
            fullName: pendingSignupPayload.fullName,
            phone: pendingSignupPayload.phone,
            otp
          })
        });

        const data = await res.json();
        if (!res.ok || data.error) {
          throw new Error(data.error || 'Verification failed');
        }

        if (data.user) localStorage.setItem('planck_user', JSON.stringify(data.user));

        resetOtpState();
        closeAuthModal();
        await checkSession();
      } catch (err) {
        showAuthError(err.message || 'Invalid verification code. Please try again.');
      } finally {
        verifyBtn.disabled = false;
        verifyBtn.classList.remove('opacity-70');
        verifyTextEl.textContent = originalText;
      }
    }

    const submitBtn = modal.querySelector('#authSubmitBtn');
    submitBtn.onclick = handleAuthSubmit;

    const verifyOtpBtn = modal.querySelector('#authVerifyOtpBtn');
    if (verifyOtpBtn) verifyOtpBtn.onclick = handleVerifyOtp;

    const backToFormBtn = modal.querySelector('#authBackToFormBtn');
    if (backToFormBtn) {
      backToFormBtn.onclick = () => {
        resetOtpState();
        hideAuthError();
      };
    }

    const resendOtpBtn = modal.querySelector('#authResendOtpBtn');
    if (resendOtpBtn) {
      resendOtpBtn.onclick = async () => {
        if (!pendingSignupPayload) return;
        try {
          hideAuthError();
          const res = await fetch('/api/auth/send-signup-otp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(pendingSignupPayload)
          });
          const data = await res.json();
          if (!res.ok || data.error) throw new Error(data.error || 'Failed to resend code');
          startResendCountdown();
        } catch (e) {
          showAuthError(e.message);
        }
      };
    }

    // Toggle Password Visibility Eye Button
    const togglePasswordBtn = modal.querySelector('#authTogglePasswordBtn');
    const passwordInput = modal.querySelector('#authPasswordInput');
    const passwordEyeIcon = modal.querySelector('#authPasswordEyeIcon');
    if (togglePasswordBtn && passwordInput && passwordEyeIcon) {
      togglePasswordBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const isPassword = passwordInput.type === 'password';
        passwordInput.type = isPassword ? 'text' : 'password';
        passwordEyeIcon.setAttribute('data-lucide', isPassword ? 'eye-off' : 'eye');
        if (window.lucide) window.lucide.createIcons();
      };
    }

    // Phone Number Formatter: formats 10-digit US numbers as (XXX) XXX-XXXX
    const phoneInput = modal.querySelector('#authPhoneInput');
    if (phoneInput) {
      phoneInput.addEventListener('input', (e) => {
        const input = e.target;
        let numbers = input.value.replace(/\D/g, '');
        if (numbers.length === 11 && numbers.startsWith('1')) {
          numbers = numbers.substring(1);
        }
        numbers = numbers.substring(0, 10);

        let formatted = '';
        if (numbers.length === 0) {
          formatted = '';
        } else if (numbers.length <= 3) {
          formatted = `(${numbers}`;
        } else if (numbers.length <= 6) {
          formatted = `(${numbers.substring(0, 3)}) ${numbers.substring(3)}`;
        } else {
          formatted = `(${numbers.substring(0, 3)}) ${numbers.substring(3, 6)}-${numbers.substring(6, 10)}`;
        }

        input.value = formatted;
      });
    }

    modal.querySelectorAll('#authEmailInput, #authPasswordInput, #authNameInput, #authPhoneInput').forEach(input => {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleAuthSubmit(e);
        }
      });
    });

    modal.querySelector('#authOtpCodeInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleVerifyOtp(e);
      }
    });

    if (window.lucide) {
      window.lucide.createIcons();
    }

    return modal;
  }

  function showAuthError(msg) {
    const banner = document.getElementById('authErrorBanner');
    const text = document.getElementById('authErrorText');
    if (banner && text) {
      text.textContent = msg;
      banner.classList.remove('hidden');
    }
  }

  function hideAuthError() {
    const banner = document.getElementById('authErrorBanner');
    if (banner) banner.classList.add('hidden');
  }

  function openAuthModal(mode = 'signup') {
    isLoggingOut = false;
    const modal = ensureAuthModal();
    hideAuthError(); // Clean slate, never show error on opening
    modal.classList.remove('hidden');
    if (mode === 'signin' || mode === 'login') {
      modal.querySelector('#authTabSignIn')?.click();
    } else {
      modal.querySelector('#authTabSignUp')?.click();
    }
  }

  function closeAuthModal() {
    const modal = document.getElementById('planckAuthModal');
    if (modal) modal.classList.add('hidden');
  }

  // ========================================================
  // 7. Dynamic Subscription Pricing Modal (Strike-Through 67% OFF)
  // ========================================================
  function ensurePricingModal() {
    let modal = document.getElementById('planckPricingModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'planckPricingModal';
    modal.className = 'fixed inset-0 z-[9999] hidden flex items-start justify-center bg-black/85 backdrop-blur-md p-2 sm:p-5 overflow-y-auto';
    modal.innerHTML = `
      <div class="relative w-full max-w-4xl bg-slate-950 border border-slate-800 rounded-3xl p-5 sm:p-8 shadow-2xl my-auto overflow-hidden font-sans">
        <!-- Ambient Glows -->
        <div class="absolute -top-24 -right-24 w-72 h-72 bg-indigo-600/20 rounded-full blur-3xl pointer-events-none"></div>
        <div class="absolute -bottom-24 -left-24 w-72 h-72 bg-purple-600/20 rounded-full blur-3xl pointer-events-none"></div>

        <!-- Close Button -->
        <button id="pricingModalCloseBtn" type="button" onclick="window.PlanckAuth.closePricingModal()" class="absolute top-4 right-4 p-2 text-slate-400 hover:text-white rounded-xl hover:bg-slate-800/80 transition cursor-pointer z-10">
          <i data-lucide="x" class="w-5 h-5"></i>
        </button>

        <!-- Header -->
        <div id="pricingModalClaimTrialBanner" class="hidden mb-5 p-3.5 rounded-2xl bg-cyan-950/60 border border-cyan-500/40 flex flex-col sm:flex-row items-center justify-between gap-3">
          <div class="text-xs text-cyan-100 text-center sm:text-left">
            <strong class="text-cyan-300">Haven't claimed your 15 free minutes yet?</strong> Verify your US (+1) phone once to unlock 10m Live Interview + 5m Phone Recruiter free.
          </div>
          <button type="button" onclick="window.PlanckAuth.closePricingModal(); window.PlanckAuth.openGooglePhoneVerifyModal();" class="shrink-0 px-4 py-2 rounded-xl btn-planck-cta text-white font-bold text-xs cursor-pointer">
            Claim 15 Free Mins
          </button>
        </div>

        <div class="text-center max-w-xl mx-auto mb-6 sm:mb-8">
          <div class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-indigo-950/80 border border-indigo-500/30 text-indigo-300 text-xs font-bold tracking-wide uppercase mb-3">
            <i data-lucide="sparkles" class="w-3.5 h-3.5 text-indigo-400"></i>
            <span>Limited-Time Launch Special • Save 67%</span>
          </div>
          <h2 class="text-2xl sm:text-3xl font-black text-white tracking-tight">
            Supercharge Your Interview Success
          </h2>
          <p class="text-xs sm:text-sm text-slate-400 mt-2">
            Choose the plan tailored to your interview volume. Real-time sub-150ms voice answers, screen capture &amp; code snapper. Cancel anytime.
          </p>
        </div>

        <!-- Alert / Feedback Banner -->
        <div id="pricingAlertBanner" class="hidden mb-6 p-3.5 rounded-2xl text-xs font-semibold flex items-center gap-2.5 transition">
          <span id="pricingAlertText"></span>
        </div>

        <!-- Mobile Plan Selector Tabs (Single-card view on mobile) -->
        <div class="md:hidden flex items-center justify-center mb-4">
          <div class="inline-flex p-1 bg-slate-950 border border-slate-800 rounded-xl shadow-lg w-full max-w-xs">
            <button type="button" onclick="window.PlanckAuth.switchModalMobilePlan('starter')" id="modalPlanTab_starter" class="flex-1 py-1.5 px-2 text-center rounded-lg text-xs font-bold transition-colors duration-200 text-slate-400 hover:text-white cursor-pointer">
              Starter
            </button>
            <button type="button" onclick="window.PlanckAuth.switchModalMobilePlan('pro')" id="modalPlanTab_pro" class="planck-tab-active flex-1 py-1.5 px-2 text-center rounded-lg text-xs font-bold transition-colors duration-200 text-white shadow cursor-pointer" style="background-image: linear-gradient(30deg, #0400ff, #4ce3f7);">
              Pro
            </button>
            <button type="button" onclick="window.PlanckAuth.switchModalMobilePlan('elite')" id="modalPlanTab_elite" class="flex-1 py-1.5 px-2 text-center rounded-lg text-xs font-bold transition-colors duration-200 text-slate-400 hover:text-white cursor-pointer">
              Elite
            </button>
          </div>
        </div>

        <!-- 3-Tier Grid -->
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4 sm:gap-5">
          
          <!-- TIER 1: STARTER PASS -->
          <div id="modalCard_starter" class="hidden md:flex bg-slate-900/90 border border-slate-800 hover:border-slate-700 rounded-2xl p-5 flex-col justify-between transition hover:shadow-lg">
            <div>
              <div class="flex items-center justify-between mb-2">
                <span class="text-xs font-extrabold uppercase tracking-wider text-slate-400">Starter Pass</span>
                <span class="text-[10px] font-black uppercase px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700">30-Day Pass</span>
              </div>
              <div class="mt-2 mb-1 flex items-baseline gap-2">
                <span class="text-3xl font-black text-white">$19.99</span>
                <span class="text-xs font-medium text-slate-400">one-time</span>
              </div>
              <div class="inline-flex items-center gap-1 text-xs font-bold text-indigo-400 mb-4">
                <i data-lucide="clock" class="w-3.5 h-3.5"></i>
                <span>120 Mins Live &bull; No Phone</span>
              </div>
              <p class="text-xs text-slate-400 leading-relaxed mb-4">
                For 2–3 live technical or coding interviews. Valid 30 days, zero auto-renewal.
              </p>

              <div class="space-y-2 border-t border-slate-800/80 pt-4 text-xs text-slate-300">
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-emerald-400 shrink-0 mt-0.5"></i>
                  <span>120 Mins Live Interview Copilot</span>
                </div>
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-emerald-400 shrink-0 mt-0.5"></i>
                  <span>1-Click Code Snapper &amp; OCR (Brute Force + Optimal)</span>
                </div>
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-emerald-400 shrink-0 mt-0.5"></i>
                  <span>Desktop &amp; Meeting Audio Capture + HUD</span>
                </div>
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-emerald-400 shrink-0 mt-0.5"></i>
                  <span>No Auto-Renewal &bull; Valid 30 Days &bull; Top Up Anytime</span>
                </div>
              </div>
            </div>

            <button id="pricingBtn_starter" onclick="window.PlanckAuth.upgradePlan('starter')" class="btn-planck-cta mt-6 w-full py-2.5 px-4 rounded-[20px] text-white font-bold text-xs transition shadow cursor-pointer flex items-center justify-center gap-1.5" style="background-image: linear-gradient(30deg, #0400ff, #4ce3f7); border: none;">
              <span>Choose Starter ($19.99)</span>
              <i data-lucide="arrow-right" class="w-3.5 h-3.5"></i>
            </button>
          </div>

          <!-- TIER 2: PRO PASS (MOST POPULAR) -->
          <div id="modalCard_pro" class="flex bg-gradient-to-b from-indigo-950/60 to-slate-900/90 border-2 border-indigo-500 shadow-xl shadow-indigo-600/20 rounded-2xl p-5 flex-col justify-between relative transform md:-translate-y-1 transition">
            <div class="absolute -top-3 left-1/2 -translate-x-1/2 text-white text-[10px] font-black uppercase tracking-wider px-3 py-0.5 rounded-full shadow-md whitespace-nowrap" style="background-image: linear-gradient(30deg, #0400ff, #4ce3f7);">
              Most Popular &bull; One-Time
            </div>

            <div>
              <div class="flex items-center justify-between mb-2 mt-1">
                <span class="text-xs font-extrabold uppercase tracking-wider text-indigo-300">Pro Pass</span>
                <span class="text-[10px] font-black uppercase px-2 py-0.5 rounded-full bg-indigo-900/80 text-indigo-200 border border-indigo-700">30-Day Pass</span>
              </div>
              <div class="mt-2 mb-1 flex items-baseline gap-2">
                <span class="text-3xl font-black text-white">$29.99</span>
                <span class="text-xs font-medium text-slate-400">one-time</span>
              </div>
              <div class="inline-flex items-center gap-1 text-xs font-bold text-indigo-300 mb-4">
                <i data-lucide="clock" class="w-3.5 h-3.5"></i>
                <span>240 Mins Live + 30 Mins Phone</span>
              </div>
              <p class="text-xs text-slate-300 leading-relaxed mb-4">
                Recommended for active job hunts across live technical rounds and phone screens.
              </p>

              <div class="space-y-2 border-t border-indigo-900/60 pt-4 text-xs text-slate-200">
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-indigo-400 shrink-0 mt-0.5"></i>
                  <span class="font-bold text-white">240 Mins Live Interview Copilot</span>
                </div>
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-indigo-400 shrink-0 mt-0.5"></i>
                  <span class="font-bold text-white">30 Mins Recruiter Phone Copilot</span>
                </div>
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-indigo-400 shrink-0 mt-0.5"></i>
                  <span>1-Click Code Snapper &amp; OCR (Brute Force + Optimal)</span>
                </div>
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-indigo-400 shrink-0 mt-0.5"></i>
                  <span>Priority Inference Pool &amp; Multi-Turn Memory</span>
                </div>
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-indigo-400 shrink-0 mt-0.5"></i>
                  <span>No Auto-Renewal &bull; Valid 30 Days &bull; Top Up Anytime</span>
                </div>
              </div>
            </div>

            <button id="pricingBtn_pro" onclick="window.PlanckAuth.upgradePlan('pro')" class="btn-planck-cta mt-6 w-full py-3 px-4 rounded-[20px] text-white font-extrabold text-xs transition shadow-lg cursor-pointer flex items-center justify-center gap-1.5 active:scale-95" style="background-image: linear-gradient(30deg, #0400ff, #4ce3f7); border: none;">
              <span>Get Pro Pass ($29.99)</span>
              <i data-lucide="zap" class="w-3.5 h-3.5 fill-white"></i>
            </button>
          </div>

          <!-- TIER 3: ELITE PASS -->
          <div id="modalCard_elite" class="hidden md:flex bg-slate-900/90 border border-slate-800 hover:border-slate-700 rounded-2xl p-5 flex-col justify-between transition hover:shadow-lg">
            <div>
              <div class="flex items-center justify-between mb-2">
                <span class="text-xs font-extrabold uppercase tracking-wider text-purple-400">Elite Pass</span>
                <span class="text-[10px] font-black uppercase px-2 py-0.5 rounded-full bg-purple-950 text-purple-300 border border-purple-800">Best Value</span>
              </div>
              <div class="mt-2 mb-1 flex items-baseline gap-2">
                <span class="text-3xl font-black text-white">$39.99</span>
                <span class="text-xs font-medium text-slate-400">one-time</span>
              </div>
              <div class="inline-flex items-center gap-1 text-xs font-bold text-purple-300 mb-4">
                <i data-lucide="clock" class="w-3.5 h-3.5"></i>
                <span>360 Mins Live + 60 Mins Phone</span>
              </div>
              <p class="text-xs text-slate-400 leading-relaxed mb-4">
                For Senior/Staff candidates navigating intensive multi-stage technical loops.
              </p>

              <div class="space-y-2 border-t border-slate-800/80 pt-4 text-xs text-slate-300">
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-purple-400 shrink-0 mt-0.5"></i>
                  <span class="font-bold text-white">360 Mins Live Interview Copilot</span>
                </div>
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-purple-400 shrink-0 mt-0.5"></i>
                  <span class="font-bold text-white">60 Mins Recruiter Phone Copilot</span>
                </div>
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-purple-400 shrink-0 mt-0.5"></i>
                  <span>Unlimited Code Snapper &amp; Diagram OCR Solves</span>
                </div>
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-purple-400 shrink-0 mt-0.5"></i>
                  <span>Dedicated LLM Inference &amp; Deep Mode Answers</span>
                </div>
                <div class="flex items-start gap-2">
                  <i data-lucide="check" class="w-4 h-4 text-purple-400 shrink-0 mt-0.5"></i>
                  <span>No Auto-Renewal &bull; Valid 30 Days &bull; Top Up Anytime</span>
                </div>
              </div>
            </div>

            <button id="pricingBtn_elite" onclick="window.PlanckAuth.upgradePlan('elite')" class="btn-planck-cta mt-6 w-full py-2.5 px-4 rounded-[20px] text-white font-bold text-xs transition shadow cursor-pointer flex items-center justify-center gap-1.5" style="background-image: linear-gradient(30deg, #0400ff, #4ce3f7); border: none;">
              <span>Choose Elite ($39.99)</span>
              <i data-lucide="arrow-right" class="w-3.5 h-3.5"></i>
            </button>
          </div>

        </div>

        <!-- Trust Badges & Guarantee Footer -->
        <div class="mt-6 pt-5 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-3 text-[11px] text-slate-500">
          <div class="flex items-center gap-2">
            <i data-lucide="shield-check" class="w-4 h-4 text-emerald-400"></i>
            <span>One-time payment • Valid 30 days • Zero auto-renewal • Top up anytime</span>
          </div>
          <div class="flex items-center gap-4">
            <span class="flex items-center gap-1"><i data-lucide="zap" class="w-3.5 h-3.5 text-amber-400"></i> Instant Credit</span>
            <span class="flex items-center gap-1"><i data-lucide="lock" class="w-3.5 h-3.5 text-indigo-400"></i> Secure Checkout</span>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    if (window.lucide) {
      window.lucide.createIcons();
    }

    return modal;
  }

  function showPricingBanner(msg, type = 'success') {
    const banner = document.getElementById('pricingAlertBanner');
    const text = document.getElementById('pricingAlertText');
    if (!banner || !text) return;

    text.textContent = msg;
    banner.classList.remove('hidden', 'bg-emerald-950/90', 'border-emerald-600', 'text-emerald-200', 'bg-rose-950/90', 'border-rose-600', 'text-rose-200');

    if (type === 'success') {
      banner.classList.add('bg-emerald-950/90', 'border', 'border-emerald-600', 'text-emerald-200');
    } else {
      banner.classList.add('bg-rose-950/90', 'border', 'border-rose-600', 'text-rose-200');
    }
  }

  function hidePricingBanner() {
    const banner = document.getElementById('pricingAlertBanner');
    if (banner) banner.classList.add('hidden');
  }

  function updatePricingCardsUI() {
    const rawTier = (currentSubscription?.planTier || 'free').toLowerCase();
    const isFree = rawTier === 'free' || !currentSubscription?.active;

    // Pricing Modal Buttons
    const mStarter = document.getElementById('pricingBtn_starter');
    const mPro = document.getElementById('pricingBtn_pro');
    const mElite = document.getElementById('pricingBtn_elite');

    // Landing Page Buttons
    const lStarter = document.getElementById('landingPricingBtn_starter');
    const lPro = document.getElementById('landingPricingBtn_pro');
    const lElite = document.getElementById('landingPricingBtn_elite');

    if (isFree) {
      if (mStarter) mStarter.innerHTML = `<span>Get Starter Pass ($19.99)</span><i data-lucide="arrow-right" class="w-3.5 h-3.5"></i>`;
      if (mPro) mPro.innerHTML = `<span>Get Pro Pass ($29.99)</span><i data-lucide="zap" class="w-3.5 h-3.5 fill-current"></i>`;
      if (mElite) mElite.innerHTML = `<span>Get Elite Pass ($39.99)</span><i data-lucide="arrow-right" class="w-3.5 h-3.5"></i>`;

      if (lStarter) lStarter.innerHTML = `<span>Get Starter Pass ($19.99)</span><i data-lucide="arrow-right" class="w-3.5 h-3.5"></i>`;
      if (lPro) lPro.innerHTML = `<span>Get Pro Pass ($29.99)</span><i data-lucide="zap" class="w-3.5 h-3.5 fill-current"></i>`;
      if (lElite) lElite.innerHTML = `<span>Get Elite Pass ($39.99)</span><i data-lucide="arrow-right" class="w-3.5 h-3.5"></i>`;
    } else if (rawTier === 'starter') {
      if (mStarter) mStarter.innerHTML = `<span>Top Up +120m Live ($19.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;
      if (mPro) mPro.innerHTML = `<span>Top Up Pro: +240m / +30m ($29.99)</span><i data-lucide="zap" class="w-3.5 h-3.5 fill-current"></i>`;
      if (mElite) mElite.innerHTML = `<span>Top Up Elite: +360m / +60m ($39.99)</span><i data-lucide="arrow-right" class="w-3.5 h-3.5"></i>`;

      if (lStarter) lStarter.innerHTML = `<span>Top Up +120m Live ($19.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;
      if (lPro) lPro.innerHTML = `<span>Get Pro Pass ($29.99)</span><i data-lucide="zap" class="w-3.5 h-3.5 fill-current"></i>`;
      if (lElite) lElite.innerHTML = `<span>Get Elite Pass ($39.99)</span><i data-lucide="arrow-right" class="w-3.5 h-3.5"></i>`;
    } else if (rawTier === 'pro') {
      if (mStarter) mStarter.innerHTML = `<span>Top Up +120m Live ($19.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;
      if (mPro) mPro.innerHTML = `<span>Top Up +240m Live / +30m Phone ($29.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;
      if (mElite) mElite.innerHTML = `<span>Top Up Elite ($39.99)</span><i data-lucide="zap" class="w-3.5 h-3.5 fill-current"></i>`;

      if (lStarter) lStarter.innerHTML = `<span>Top Up +120m Live ($19.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;
      if (lPro) lPro.innerHTML = `<span>Top Up Pro ($29.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;
      if (lElite) lElite.innerHTML = `<span>Top Up Elite ($39.99)</span><i data-lucide="zap" class="w-3.5 h-3.5 fill-current"></i>`;
    } else if (rawTier === 'elite') {
      if (mStarter) mStarter.innerHTML = `<span>Top Up +120m Live ($19.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;
      if (mPro) mPro.innerHTML = `<span>Top Up Pro ($29.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;
      if (mElite) mElite.innerHTML = `<span>Top Up +360m Live / +60m Phone ($39.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;

      if (lStarter) lStarter.innerHTML = `<span>Top Up +120m Live ($19.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;
      if (lPro) lPro.innerHTML = `<span>Top Up Pro ($29.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;
      if (lElite) lElite.innerHTML = `<span>Top Up Elite ($39.99)</span><i data-lucide="plus" class="w-3.5 h-3.5"></i>`;
    }

    if (window.lucide) window.lucide.createIcons();
  }

  function openPricingModal() {
    const pricingSection = document.getElementById('pricing');
    if (pricingSection && (window.location.pathname === '/' || window.location.pathname === '/landing' || window.location.pathname === '/landing.html')) {
      pricingSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const modal = ensurePricingModal();
    hidePricingBanner();
    updatePricingCardsUI();
    const claimBanner = modal.querySelector('#pricingModalClaimTrialBanner');
    if (claimBanner) {
      const u = currentUser || getUser();
      claimBanner.classList.toggle('hidden', !Boolean(u && u.requiresPhoneVerification));
    }
    modal.classList.remove('hidden');
    if (window.lucide) window.lucide.createIcons();
  }

  function closePricingModal() {
    const modal = document.getElementById('planckPricingModal');
    if (modal) modal.classList.add('hidden');
  }

  // Temporary maintenance dialogue displayed until Stripe automated checkout is integrated
  function showMaintenanceModal() {
    let modal = document.getElementById('planckMaintenanceModal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'planckMaintenanceModal';
      modal.className = 'fixed inset-0 z-[100] flex items-start justify-center p-2 sm:p-4 bg-slate-950/80 backdrop-blur-md transition-opacity duration-200 overflow-y-auto';
      modal.innerHTML = `
        <div class="relative w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl sm:rounded-3xl p-5 sm:p-8 shadow-2xl text-center transform transition-all my-auto max-h-[calc(100dvh-1rem)] overflow-y-auto overscroll-contain">
          <button onclick="document.getElementById('planckMaintenanceModal').classList.add('hidden')" class="absolute top-4 right-4 text-slate-400 hover:text-white p-1.5 rounded-xl hover:bg-slate-800/80 transition cursor-pointer">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
          </button>
          <div class="w-14 h-14 mx-auto mb-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
            <svg class="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/></svg>
          </div>
          <h3 class="text-lg sm:text-xl font-bold text-white mb-2">Checkout Under Construction</h3>
          <p class="text-sm text-slate-400 leading-relaxed mb-6">
            Online purchases are currently under scheduled maintenance as we finalize our automated payment processing integration. We will update shortly!
          </p>
          <div class="bg-slate-950/60 border border-slate-800 rounded-2xl p-3.5 mb-6 text-xs text-indigo-300 flex items-center justify-center gap-2">
            <span>🎁</span>
            <span>Your <strong>20-Minute Free Trial</strong> is active and available to use right now.</span>
          </div>
          <button onclick="document.getElementById('planckMaintenanceModal').classList.add('hidden')" class="w-full py-3 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white font-bold text-sm transition shadow-lg shadow-indigo-600/30 cursor-pointer">
            Got it, thanks!
          </button>
        </div>
      `;
      document.body.appendChild(modal);
    }
    modal.classList.remove('hidden');
  }

  // -------------------------------------------------------------------------
  // Terms of Service & User Liability Agreement Modal (Compact Mock-Only Disclaimer)
  // -------------------------------------------------------------------------
  function ensureTermsModal() {
    let modal = document.getElementById('planckTermsModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'planckTermsModal';
    modal.className = 'fixed inset-0 z-[110] hidden flex items-start justify-center p-2 sm:p-4 bg-slate-950/85 backdrop-blur-md transition-opacity duration-200 overflow-y-auto font-sans';
    modal.innerHTML = `
      <div class="relative w-full max-w-sm sm:max-w-lg bg-slate-900 border border-slate-700/80 rounded-2xl sm:rounded-3xl p-4 sm:p-6 shadow-2xl flex flex-col max-h-[calc(100dvh-1rem)] sm:max-h-[92dvh] overflow-hidden text-left my-auto">
        <!-- Close Button -->
        <button type="button" onclick="window.PlanckAuth.closeTermsModal()" class="absolute top-3.5 right-3.5 text-slate-400 hover:text-white p-1.5 rounded-xl hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>

        <!-- Header -->
        <div class="flex items-center gap-3 mb-3 shrink-0">
          <div class="w-9 h-9 sm:w-10 sm:h-10 rounded-xl sm:rounded-2xl bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
            <i data-lucide="shield-alert" class="w-5 h-5"></i>
          </div>
          <div>
            <h3 class="text-sm sm:text-base font-extrabold text-white tracking-tight leading-snug">Terms of Service &amp; User Liability</h3>
            <p class="text-[10px] sm:text-[11px] text-slate-400">Strictly for Mock Interviews &amp; Practice Preparation</p>
          </div>
        </div>

        <!-- Scrollable Terms Container (Small Crisp Font with Easy Scrolling) -->
        <div class="overflow-y-auto max-h-48 sm:max-h-60 pr-1.5 sm:pr-2 space-y-2.5 text-[11px] leading-relaxed text-slate-300 bg-slate-950/70 p-3 sm:p-4 rounded-xl border border-slate-800/90 select-text">
          <div class="p-2 rounded-lg bg-indigo-950/50 border border-indigo-500/30 text-indigo-200 text-[10.5px] sm:text-[11px] font-medium">
            <strong>Notice:</strong> Planck.ai is an educational mock preparation coach. You use it entirely at your own risk. Planck.ai bears zero liability for your interview or employment outcomes.
          </div>

          <div>
            <span class="font-bold text-white block text-[11px]">1. Mock &amp; Practice Use Only</span>
            <p class="text-slate-400 text-[10.5px] mt-0.5">Planck.ai is engineered solely as a real-time conversational training tool, speech teleprompter, and mock interview simulator. It is not an unauthorized cheating mechanism. You explicitly agree <strong>not</strong> to use Planck.ai during proctored exams, certification evaluations, or live employer interviews where external aids or anti-assistance policies are prohibited.</p>
          </div>

          <div>
            <span class="font-bold text-white block text-[11px]">2. 100% Personal User Risk</span>
            <p class="text-slate-400 text-[10.5px] mt-0.5">You assume sole, unshared responsibility for how and where you deploy the software. Any employment decisions, application outcomes, technical assessments, or candidate disqualifications are solely between you and the respective third-party employer.</p>
          </div>

          <div>
            <span class="font-bold text-white block text-[11px]">3. Complete Zero-Liability Shield</span>
            <p class="text-slate-400 text-[10.5px] mt-0.5">Under no legal theory shall Planck.ai, its founders, operators, or affiliates be liable for damages, lost opportunities, rescinded offers, disciplinary action, employer disputes, or breach of any third-party confidentiality agreements arising from software usage.</p>
          </div>

          <div>
            <span class="font-bold text-white block text-[11px]">4. AI Accuracy &amp; Hallucinations</span>
            <p class="text-slate-400 text-[10.5px] mt-0.5">All responses are generated in real-time by statistical neural networks and are provided "as-is" without warranty. Planck.ai does not guarantee factual correctness, and you are solely responsible for verifying any technical syntax or claims spoken.</p>
          </div>

          <div>
            <span class="font-bold text-white block text-[11px]">5. Wiretapping &amp; Telephony Audio Consent</span>
            <p class="text-slate-400 text-[10.5px] mt-0.5">When connecting calls or processing live voice audio, you certify full compliance with all applicable state, federal, and international wiretapping and recording consent regulations (including two-party consent laws).</p>
          </div>
        </div>

        <!-- Action Area (View Only - Acceptance is on Sign Up Form) -->
        <div class="mt-3.5 pt-3 border-t border-slate-800/80 shrink-0 flex items-center justify-end">
          <button type="button" onclick="window.PlanckAuth.closeTermsModal()" class="w-full sm:w-auto py-2.5 px-6 rounded-xl bg-slate-800 hover:bg-slate-700 active:scale-98 text-white font-bold text-xs transition cursor-pointer">
            Close
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);
    return modal;
  }

  function openTermsModal() {
    const modal = ensureTermsModal();
    modal.classList.remove('hidden');
    if (window.lucide) window.lucide.createIcons();
  }

  function closeTermsModal() {
    const modal = document.getElementById('planckTermsModal');
    if (modal) modal.classList.add('hidden');
  }

  // ========================================================
  // 9. Registered Phone Update Modal (1 Update per 30 Days Cooldown)
  // ========================================================
  function ensurePhoneUpdateModal() {
    let modal = document.getElementById('planckPhoneUpdateModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'planckPhoneUpdateModal';
    modal.className = 'fixed inset-0 z-50 hidden flex items-start justify-center bg-black/85 backdrop-blur-md p-2 sm:p-4 overflow-y-auto';
    modal.innerHTML = `
      <div class="relative w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl sm:rounded-3xl p-4 sm:p-7 shadow-2xl overflow-y-auto overscroll-contain max-h-[calc(100dvh-1rem)] sm:max-h-[92dvh] my-auto font-sans">
        <!-- Ambient Glow -->
        <div class="absolute -top-20 -right-20 w-48 h-48 bg-cyan-500/20 rounded-full blur-3xl pointer-events-none"></div>
        <div class="absolute -bottom-20 -left-20 w-48 h-48 bg-indigo-500/20 rounded-full blur-3xl pointer-events-none"></div>

        <!-- Close Button -->
        <button type="button" onclick="window.PlanckAuth.closePhoneUpdateModal()" class="absolute top-4 right-4 p-2 text-slate-400 hover:text-white rounded-xl hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>

        <!-- Brand Header -->
        <div class="text-center mb-5">
          <div class="inline-flex w-12 h-12 rounded-2xl bg-gradient-to-tr from-cyan-500 via-sky-500 to-indigo-600 items-center justify-center text-white shadow-lg shadow-cyan-500/30 mb-3">
            <i data-lucide="phone-call" class="w-6 h-6"></i>
          </div>
          <h2 class="text-xl font-black text-white tracking-tight">Registered Mobile Phone</h2>
          <p class="text-xs text-slate-400 mt-1">Planck enforces 1 phone update per 30-day billing cycle to protect account security.</p>
        </div>

        <!-- Current Phone & Cooldown Status Card -->
        <div id="phoneStatusCard" class="mb-4 p-3.5 bg-slate-950/80 border border-slate-800 rounded-2xl text-xs space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-slate-400">Current Phone:</span>
            <span id="phoneStatusCurrentVal" class="font-mono font-bold text-white text-sm">--</span>
          </div>
          <div class="flex items-center justify-between border-t border-slate-800/80 pt-2">
            <span class="text-slate-400">Monthly Update Status:</span>
            <span id="phoneStatusEligibilityBadge" class="font-bold text-[11px] px-2 py-0.5 rounded-md bg-slate-800 text-slate-300">Checking...</span>
          </div>
          <p id="phoneStatusReasonText" class="text-[11px] text-slate-400 leading-relaxed"></p>
        </div>

        <!-- Alert / Error Banner -->
        <div id="phoneUpdateAlertBanner" class="hidden mb-4 p-3 bg-rose-950/80 border border-rose-800/80 rounded-xl text-xs text-rose-300 flex items-center gap-2">
          <i data-lucide="alert-circle" class="w-4 h-4 shrink-0 text-rose-400"></i>
          <span id="phoneUpdateAlertText"></span>
        </div>

        <!-- Step 1: Input New Phone Form -->
        <form id="phoneUpdateStep1Form" class="space-y-4">
          <div>
            <label class="text-xs font-semibold text-slate-300 block mb-1.5">New US Mobile Phone Number</label>
            <div class="relative">
              <div class="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <span class="text-slate-400 font-bold text-xs">🇺🇸 +1</span>
              </div>
              <input id="newPhoneInput" type="tel" placeholder="(555) 000-0000" class="w-full bg-slate-950 border border-slate-800 rounded-xl pl-16 pr-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500 transition font-mono">
            </div>
            <p class="text-[10px] text-slate-400 mt-1">A 6-digit SMS verification code will be sent to confirm ownership.</p>
          </div>

          <button id="sendPhoneOtpBtn" type="submit" class="w-full py-2.5 px-4 bg-gradient-to-r from-cyan-500 to-indigo-600 hover:from-cyan-400 hover:to-indigo-500 active:scale-98 text-white font-bold text-xs rounded-xl shadow-lg shadow-cyan-500/25 transition cursor-pointer flex items-center justify-center gap-2">
            <i data-lucide="send" class="w-3.5 h-3.5"></i>
            <span id="sendPhoneOtpBtnText">Send SMS Verification Code</span>
          </button>
        </form>

        <!-- Step 2: OTP Verification Container (Hidden by default) -->
        <div id="phoneUpdateOtpContainer" class="hidden space-y-4">
          <div class="p-3 bg-cyan-950/40 border border-cyan-800/50 rounded-xl text-center">
            <p class="text-xs text-cyan-300 font-medium">Enter 6-digit SMS code dispatched to:</p>
            <p id="phoneUpdateTargetDisplay" class="font-mono font-bold text-white text-sm mt-0.5">--</p>
          </div>

          <div>
            <input id="phoneUpdateOtpCodeInput" type="text" maxlength="6" placeholder="• • • • • •" class="w-full bg-slate-950 border border-slate-800 rounded-xl px-4 py-3 text-center text-lg tracking-[0.5em] font-mono text-white focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500 transition">
          </div>

          <button id="verifyPhoneOtpBtn" type="button" class="w-full py-2.5 px-4 bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-400 hover:to-teal-500 active:scale-98 text-white font-bold text-xs rounded-xl shadow-lg shadow-emerald-500/25 transition cursor-pointer flex items-center justify-center gap-2">
            <i data-lucide="shield-check" class="w-3.5 h-3.5"></i>
            <span id="verifyPhoneOtpBtnText">Verify &amp; Lock for 30 Days</span>
          </button>

          <button id="phoneUpdateBackBtn" type="button" class="w-full text-center text-[11px] text-slate-400 hover:text-white transition py-1 cursor-pointer">
            ← Change phone number
          </button>
        </div>

      </div>
    `;

    document.body.appendChild(modal);

    // Format (XXX) XXX-XXXX on input
    const pInput = modal.querySelector('#newPhoneInput');
    if (pInput) {
      pInput.addEventListener('input', (e) => {
        let numbers = e.target.value.replace(/\D/g, '');
        if (numbers.length === 11 && numbers.startsWith('1')) numbers = numbers.substring(1);
        numbers = numbers.substring(0, 10);
        let formatted = '';
        if (numbers.length > 0) formatted += '(' + numbers.substring(0, 3);
        if (numbers.length >= 4) formatted += ') ' + numbers.substring(3, 6);
        if (numbers.length >= 7) formatted += '-' + numbers.substring(6, 10);
        e.target.value = formatted || numbers;
      });
    }

    let pendingTargetPhone = '';

    const step1Form = modal.querySelector('#phoneUpdateStep1Form');
    const otpContainer = modal.querySelector('#phoneUpdateOtpContainer');
    const alertBanner = modal.querySelector('#phoneUpdateAlertBanner');
    const alertText = modal.querySelector('#phoneUpdateAlertText');
    const sendOtpBtn = modal.querySelector('#sendPhoneOtpBtn');
    const sendOtpBtnText = modal.querySelector('#sendPhoneOtpBtnText');
    const verifyBtn = modal.querySelector('#verifyPhoneOtpBtn');
    const verifyBtnText = modal.querySelector('#verifyPhoneOtpBtnText');
    const otpInput = modal.querySelector('#phoneUpdateOtpCodeInput');
    const backBtn = modal.querySelector('#phoneUpdateBackBtn');

    function showError(msg) {
      alertText.textContent = msg;
      alertBanner.classList.remove('hidden');
    }
    function hideError() {
      alertBanner.classList.add('hidden');
    }

    backBtn.addEventListener('click', () => {
      hideError();
      otpContainer.classList.add('hidden');
      step1Form.classList.remove('hidden');
      pendingTargetPhone = '';
    });

    step1Form.addEventListener('submit', async (e) => {
      e.preventDefault();
      hideError();
      const raw = pInput.value.trim();
      if (!raw) return showError('Please enter your new 10-digit mobile phone number.');

      sendOtpBtn.disabled = true;
      sendOtpBtnText.textContent = 'Dispatching SMS Code...';

      try {
        const token = getToken();
        const res = await fetch('/api/user/request-phone-update-otp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': token ? `Bearer ${token}` : ''
          },
          credentials: 'same-origin',
          body: JSON.stringify({ newPhone: raw })
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || 'Failed to dispatch verification code.');

        pendingTargetPhone = data.phone;
        modal.querySelector('#phoneUpdateTargetDisplay').textContent = data.phone;
        step1Form.classList.add('hidden');
        otpContainer.classList.remove('hidden');
        otpInput.value = '';
        otpInput.focus();
        if (window.lucide) window.lucide.createIcons();
      } catch (err) {
        showError(err.message);
      } finally {
        sendOtpBtn.disabled = false;
        sendOtpBtnText.textContent = 'Send SMS Verification Code';
      }
    });

    verifyBtn.addEventListener('click', async () => {
      hideError();
      const code = otpInput.value.trim();
      if (!code || code.length !== 6) return showError('Please enter the 6-digit code received via SMS.');

      verifyBtn.disabled = true;
      verifyBtnText.textContent = 'Verifying & Updating...';

      try {
        const token = getToken();
        const res = await fetch('/api/user/verify-phone-update-otp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': token ? `Bearer ${token}` : ''
          },
          credentials: 'same-origin',
          body: JSON.stringify({ otp: code })
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || 'Verification failed.');

        localStorage.setItem('planck_candidate_phone', data.phone);
        if (currentUser) currentUser.candidatePhone = data.phone;

        // Sync UI across navbar and recruiter page
        const navPhoneEl = document.getElementById('navRegisteredPhoneText');
        if (navPhoneEl) navPhoneEl.textContent = data.phone;
        const candInput = document.getElementById('candidatePhoneInput');
        if (candInput) candInput.value = data.phone;

        showStealthToast(`Phone updated to ${data.phone} (locked for 30 days).`, 'success', 4500);
        closePhoneUpdateModal();
        await checkSession();
      } catch (err) {
        showError(err.message);
      } finally {
        verifyBtn.disabled = false;
        verifyBtnText.textContent = 'Verify & Lock for 30 Days';
      }
    });

    return modal;
  }

  async function openPhoneUpdateModal() {
    const modal = ensurePhoneUpdateModal();
    const alertBanner = modal.querySelector('#phoneUpdateAlertBanner');
    if (alertBanner) alertBanner.classList.add('hidden');

    const step1Form = modal.querySelector('#phoneUpdateStep1Form');
    const otpContainer = modal.querySelector('#phoneUpdateOtpContainer');
    if (step1Form) step1Form.classList.remove('hidden');
    if (otpContainer) otpContainer.classList.add('hidden');

    modal.classList.remove('hidden');
    if (window.lucide) window.lucide.createIcons();

    // Query live phone status from backend
    try {
      const token = getToken();
      const res = await fetch('/api/user/phone-status', {
        headers: { 'Authorization': token ? `Bearer ${token}` : '' },
        credentials: 'same-origin'
      });
      if (res.ok) {
        const data = await res.json();
        const phoneVal = modal.querySelector('#phoneStatusCurrentVal');
        const badge = modal.querySelector('#phoneStatusEligibilityBadge');
        const reason = modal.querySelector('#phoneStatusReasonText');
        const sendBtn = modal.querySelector('#sendPhoneOtpBtn');
        const newPhoneInp = modal.querySelector('#newPhoneInput');

        if (phoneVal) phoneVal.textContent = data.currentPhone || 'Not Registered';
        if (reason) reason.textContent = data.reason || '';

        if (data.canUpdate) {
          if (badge) {
            badge.className = 'font-bold text-[11px] px-2 py-0.5 rounded-md bg-emerald-950 border border-emerald-700/60 text-emerald-300';
            badge.textContent = 'Eligible (1 Available)';
          }
          if (sendBtn) sendBtn.disabled = false;
          if (newPhoneInp) newPhoneInp.disabled = false;
        } else {
          if (badge) {
            badge.className = 'font-bold text-[11px] px-2 py-0.5 rounded-md bg-rose-950 border border-rose-800/60 text-rose-300';
            badge.textContent = data.isFreeTrial ? 'Locked (Free Trial)' : `Locked (${data.daysLeft}d left)`;
          }
          if (sendBtn) sendBtn.disabled = true;
          if (newPhoneInp) newPhoneInp.disabled = true;
        }
      }
    } catch (e) {
      console.warn('[Phone Status Fetch Error]:', e);
    }
  }

  function closePhoneUpdateModal() {
    const modal = document.getElementById('planckPhoneUpdateModal');
    if (modal) modal.classList.add('hidden');
  }

  // -------------------------------------------------------------------------
  // Subscription Plan Details & Minutes Usage Panel / Modal
  // -------------------------------------------------------------------------
  function ensureSubscriptionDetailsModal() {
    let modal = document.getElementById('planckSubscriptionDetailsModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'planckSubscriptionDetailsModal';
    modal.className = 'fixed inset-0 z-[105] hidden flex items-start justify-center p-2 sm:p-4 bg-slate-950/85 backdrop-blur-md transition-opacity duration-200 overflow-y-auto font-sans';
    modal.innerHTML = `
      <div class="relative w-full max-w-lg bg-slate-900 border border-slate-700/80 rounded-2xl sm:rounded-3xl p-4 sm:p-7 shadow-2xl flex flex-col max-h-[calc(100dvh-1rem)] sm:max-h-[92dvh] overflow-y-auto overscroll-contain text-left my-auto">
        <!-- Close Button -->
        <button type="button" onclick="window.PlanckAuth.closeSubscriptionDetailsModal()" class="absolute top-4 right-4 text-slate-400 hover:text-white p-1.5 rounded-xl hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>

        <!-- Header -->
        <div class="flex items-center gap-3 mb-5 shrink-0">
          <div class="w-10 h-10 rounded-2xl bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
            <i data-lucide="gauge" class="w-5 h-5"></i>
          </div>
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2">
              <h3 class="text-base sm:text-lg font-extrabold text-white tracking-tight leading-snug">Plan &amp; Minutes Usage</h3>
              <span id="subModalActiveBadge" class="text-[10px] font-black px-2 py-0.5 rounded-full bg-emerald-950 border border-emerald-600/50 text-emerald-400 uppercase tracking-wider flex items-center gap-1">
                <span class="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span> Active
              </span>
            </div>
            <p id="subModalEmail" class="text-xs text-slate-400 truncate mt-0.5">user@domain.com</p>
          </div>
        </div>

        <!-- Plan Tier Overview Card -->
        <div class="bg-gradient-to-br from-slate-950/90 to-indigo-950/30 border border-slate-800 rounded-2xl p-4 sm:p-5 mb-4 relative overflow-hidden">
          <div class="flex items-start justify-between gap-3 relative z-10">
            <div>
              <div class="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Current Pass</div>
              <div id="subModalPlanName" class="text-xl sm:text-2xl font-black text-white mt-0.5 tracking-tight flex items-center gap-2">
                Pro Pass
              </div>
              <div id="subModalPriceRate" class="text-xs font-semibold text-indigo-300 mt-1 flex items-center gap-1.5">
                <i data-lucide="credit-card" class="w-3.5 h-3.5 text-indigo-400"></i>
                <span id="subModalPriceText">$29.99 one-time • No Auto-Renewal</span>
              </div>
            </div>
            <div class="text-right shrink-0">
              <div class="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Pass Valid Until</div>
              <div id="subModalRenewalDate" class="text-xs font-mono font-bold text-white mt-1 bg-slate-900/90 px-2.5 py-1 rounded-lg border border-slate-800 inline-block">
                30 Days
              </div>
            </div>
          </div>

          <!-- Total Balance Visual -->
          <div class="mt-4 pt-4 border-t border-slate-800/80">
            <div class="flex items-end justify-between mb-1.5">
              <span class="text-xs font-semibold text-slate-300">Remaining Balance</span>
              <span id="subModalBalanceHeader" class="text-base sm:text-lg font-black text-emerald-400 font-mono">520 mins</span>
            </div>
            <div class="w-full bg-slate-800/80 h-2.5 rounded-full overflow-hidden p-0.5 border border-slate-700/50">
              <div id="subModalProgressBar" class="bg-gradient-to-r from-indigo-500 to-emerald-400 h-full rounded-full transition-all duration-500" style="width: 100%;"></div>
            </div>
            <div class="flex items-center justify-between mt-1 text-[10px] text-slate-400">
              <span id="subModalGrantedText">520 mins granted</span>
              <span id="subModalPercentText">100% available</span>
            </div>
          </div>
        </div>

        <!-- Minute Breakdown Cards (Interview vs Recruiter) -->
        <div class="grid grid-cols-2 gap-3 mb-4">
          <!-- Technical Copilot -->
          <div class="bg-slate-950/70 border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between">
            <div class="flex items-center gap-2 text-indigo-400 mb-2">
              <i data-lucide="monitor" class="w-4 h-4"></i>
              <span class="text-xs font-bold text-slate-200">Interview Copilot</span>
            </div>
            <div id="subModalInterviewMins" class="text-xl font-black text-white font-mono">520 <span class="text-xs font-normal text-slate-400">mins</span></div>
            <div class="text-[10px] text-slate-400 mt-1">Screen share, mic &amp; live answers</div>
          </div>

          <!-- Recruiter Copilot -->
          <div class="bg-slate-950/70 border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between">
            <div class="flex items-center gap-2 text-cyan-400 mb-2">
              <i data-lucide="phone-call" class="w-4 h-4"></i>
              <span class="text-xs font-bold text-slate-200">Recruiter Copilot</span>
            </div>
            <div id="subModalRecruiterMins" class="text-xl font-black text-white font-mono">520 <span class="text-xs font-normal text-slate-400">mins</span></div>
            <div class="text-[10px] text-slate-400 mt-1">Direct carrier phone line</div>
          </div>
        </div>

        <!-- No Auto-Renewal Transparency Notice -->
        <div class="bg-indigo-950/40 border border-indigo-500/20 rounded-xl p-3.5 mb-4 text-[11px] leading-relaxed text-indigo-200/90 flex items-start gap-2.5">
          <i data-lucide="shield-check" class="w-4 h-4 text-emerald-400 shrink-0 mt-0.5"></i>
          <div>
            <strong class="text-white block mb-0.5">Zero Auto-Renewal • 30-Day Pass</strong>
            <span id="subModalAutoDebitExplainer">
              One-time pass with no automatic charges. Your credits stay active for 30 days, and you can top up anytime—new top-ups stack on remaining active minutes and extend validity by 30 days.
            </span>
          </div>
        </div>

        <!-- Self-Serve Auto-Renewal Cancellation (No Self-Serve Refunds) -->
        <div id="subModalCancelContainer" class="mb-5 flex flex-col items-center justify-center text-center">
          <button type="button" id="subModalCancelAutoRenewBtn" onclick="window.PlanckAuth.openCancelAutoRenewalModal()" class="text-[11.5px] text-slate-400 hover:text-rose-400 transition cursor-pointer underline flex items-center gap-1.5 py-1">
            <i data-lucide="calendar-x" class="w-3.5 h-3.5"></i>
            <span>Cancel Auto-Renewal for Next Month</span>
          </button>
          <div id="subModalCanceledNotice" class="hidden w-full text-[11px] font-semibold text-amber-300 bg-amber-950/70 border border-amber-600/40 p-2.5 rounded-xl flex items-center justify-center gap-2">
            <i data-lucide="info" class="w-4 h-4 text-amber-400 shrink-0"></i>
            <span id="subModalCanceledNoticeText">Auto-renewal is canceled. Card will not be charged next month.</span>
          </div>
        </div>

        <!-- Action Buttons -->
        <div class="flex flex-col sm:flex-row items-center gap-2.5 pt-3 border-t border-slate-800 shrink-0">
          <button type="button" onclick="window.PlanckAuth.openPricingModal(); window.PlanckAuth.closeSubscriptionDetailsModal();" class="w-full sm:flex-1 py-2.5 px-4 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500 active:scale-98 text-white font-bold text-xs transition shadow-lg shadow-indigo-600/30 flex items-center justify-center gap-2 cursor-pointer">
            <i data-lucide="zap" class="w-3.5 h-3.5 fill-white"></i>
            <span id="subModalUpgradeBtnText">Upgrade Plan / Top Up</span>
          </button>
          <button type="button" onclick="window.PlanckAuth.closeSubscriptionDetailsModal()" class="w-full sm:w-auto py-2.5 px-5 rounded-xl bg-slate-800 hover:bg-slate-700 active:scale-98 text-slate-300 hover:text-white font-bold text-xs transition cursor-pointer">
            Close
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);
    return modal;
  }

  async function openSubscriptionDetailsModal() {
    const activeUser = currentUser || getUser();
    if (!activeUser) {
      openAuthModal('signin');
      return;
    }

    const modal = ensureSubscriptionDetailsModal();

    // Render immediate view from cached state
    renderSubscriptionModalContent(modal, activeUser, currentSubscription || getSubscription());
    modal.classList.remove('hidden');
    if (window.lucide) window.lucide.createIcons();

    // Silently re-sync with latest server state
    try {
      const token = getToken();
      const res = await fetch('/api/auth/me', {
        headers: {
          'Authorization': token ? `Bearer ${token}` : '',
          'x-refresh-token': getRefreshToken() || ''
        },
        credentials: 'same-origin'
      });
      if (res.ok) {
        const freshData = await res.json();
        if (freshData && freshData.authenticated && freshData.subscription) {
          currentSubscription = freshData.subscription;
          try {
            localStorage.setItem('planck_subscription', JSON.stringify(freshData.subscription));
          } catch (e) {}
          renderSubscriptionModalContent(modal, freshData.user || activeUser, freshData.subscription);
          if (window.lucide) window.lucide.createIcons();
        }
      }
    } catch (err) {
      console.warn('[Sub Modal Sync Warning]:', err);
    }
  }

  function renderSubscriptionModalContent(modal, user, sub) {
    if (!modal) return;
    const emailEl = modal.querySelector('#subModalEmail');
    const badgeEl = modal.querySelector('#subModalActiveBadge');
    const planNameEl = modal.querySelector('#subModalPlanName');
    const priceTextEl = modal.querySelector('#subModalPriceText');
    const renewalDateEl = modal.querySelector('#subModalRenewalDate');
    const balHeaderEl = modal.querySelector('#subModalBalanceHeader');
    const progressBarEl = modal.querySelector('#subModalProgressBar');
    const grantedTextEl = modal.querySelector('#subModalGrantedText');
    const percentTextEl = modal.querySelector('#subModalPercentText');
    const interviewMinsEl = modal.querySelector('#subModalInterviewMins');
    const recruiterMinsEl = modal.querySelector('#subModalRecruiterMins');
    const autoDebitEl = modal.querySelector('#subModalAutoDebitExplainer');
    const upgradeBtnTextEl = modal.querySelector('#subModalUpgradeBtnText');

    const email = user?.email || 'Candidate';
    if (emailEl) emailEl.textContent = email;

    const s = sub || {};
    const tier = (s.planTier || 'free').toLowerCase();
    const isFree = tier === 'free';
    const isExpired = Boolean(s.isExpired) || (!isFree && s.expiresAt && Date.parse(s.expiresAt) <= Date.now());
    const bal = isExpired ? 0 : Math.max(0, s.minutesBalance !== undefined ? s.minutesBalance : (isFree ? 15 : 0));
    const granted = Math.max(bal, s.totalMinutesGranted || (isFree ? 15 : 120));
    const percent = granted > 0 ? Math.min(100, Math.round((bal / granted) * 100)) : 0;

    let interviewMins = isExpired ? 0 : (
      s.minutesInterview !== undefined
        ? Math.max(0, s.minutesInterview)
        : (isFree ? Math.min(10, bal) : bal)
    );
    let recruiterMins = isExpired ? 0 : (
      s.minutesRecruiter !== undefined
        ? Math.max(0, s.minutesRecruiter)
        : (isFree ? Math.min(5, Math.max(0, bal - interviewMins)) : 0)
    );

    let planDisplayName = 'Pro Pass';
    let priceRate = '$29.99 one-time • No Auto-Renewal';
    let upgradeBtnText = 'Top Up Minutes';

    if (isFree) {
      planDisplayName = 'Free Trial';
      priceRate = 'Free Trial • 10m Live + 5m Phone';
      upgradeBtnText = 'Get a 30-Day Pass';
      if (badgeEl) {
        badgeEl.className = 'text-[10px] font-black px-2 py-0.5 rounded-full bg-amber-950 border border-amber-600/50 text-amber-400 uppercase tracking-wider flex items-center gap-1';
        badgeEl.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span> Free Trial';
      }
      if (renewalDateEl) renewalDateEl.textContent = 'Trial';
      if (autoDebitEl) {
        autoDebitEl.textContent = 'You are on the 15-minute Free Trial (10m Live Interview + 5m Phone Recruiter). Pick any one-time 30-day pass to unlock 120 to 360 Live minutes with zero auto-renewal.';
      }
    } else {
      if (badgeEl) {
        if (isExpired) {
          badgeEl.className = 'text-[10px] font-black px-2 py-0.5 rounded-full bg-rose-950 border border-rose-600/50 text-rose-400 uppercase tracking-wider flex items-center gap-1';
          badgeEl.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-rose-400"></span> Expired';
        } else {
          badgeEl.className = 'text-[10px] font-black px-2 py-0.5 rounded-full bg-emerald-950 border border-emerald-600/50 text-emerald-400 uppercase tracking-wider flex items-center gap-1';
          badgeEl.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span> Active';
        }
      }
      if (tier === 'starter') {
        planDisplayName = 'Starter Pass';
        priceRate = '$19.99 one-time • No Auto-Renewal';
        upgradeBtnText = 'Top Up / Upgrade to Pro';
      } else if (tier === 'pro') {
        planDisplayName = 'Pro Pass';
        priceRate = '$29.99 one-time • No Auto-Renewal';
        upgradeBtnText = 'Top Up / Upgrade to Elite';
      } else if (tier === 'elite') {
        planDisplayName = 'Elite Pass';
        priceRate = '$39.99 one-time • No Auto-Renewal';
        upgradeBtnText = 'Top Up Minutes';
      }

      if (s.expiresAt) {
        try {
          const exp = new Date(s.expiresAt);
          const formatted = exp.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
          if (renewalDateEl) renewalDateEl.textContent = isExpired ? `Expired (${formatted})` : formatted;
        } catch (e) {
          if (renewalDateEl) renewalDateEl.textContent = '30 Days';
        }
      } else {
        if (renewalDateEl) renewalDateEl.textContent = '30 Days';
      }

      if (autoDebitEl) {
        autoDebitEl.textContent = isExpired
          ? 'Your 30-day pass has expired—your card was NOT auto-charged. Top up any pass anytime to unlock fresh minutes for another 30 days.'
          : 'One-time 30-day pass with zero auto-renewal. Top up anytime—new minutes stack onto active balances and extend validity by 30 days.';
      }
    }

    const cancelContainer = modal.querySelector('#subModalCancelContainer');
    const cancelBtn = modal.querySelector('#subModalCancelAutoRenewBtn');
    const canceledNotice = modal.querySelector('#subModalCanceledNotice');
    const canceledNoticeText = modal.querySelector('#subModalCanceledNoticeText');

    // Only show legacy cancel button if server flags an active legacy recurring subscription
    const isLegacyRecurringSub = !isFree && Boolean(s.isLegacyRecurringSub);
    if (cancelContainer) {
      if (!isLegacyRecurringSub) {
        cancelContainer.classList.add('hidden');
      } else {
        cancelContainer.classList.remove('hidden');
        if (s.cancelAtPeriodEnd) {
          if (cancelBtn) cancelBtn.classList.add('hidden');
          if (canceledNotice) {
            canceledNotice.classList.remove('hidden');
            if (canceledNoticeText && renewalDateEl) {
              canceledNoticeText.textContent = `Auto-renewal canceled. Card will not be charged again. Minutes active through ${renewalDateEl.textContent}.`;
            }
          }
        } else {
          if (cancelBtn) cancelBtn.classList.remove('hidden');
          if (canceledNotice) canceledNotice.classList.add('hidden');
        }
      }
    }

    if (planNameEl) planNameEl.textContent = planDisplayName;
    if (priceTextEl) priceTextEl.textContent = priceRate;
    if (balHeaderEl) balHeaderEl.textContent = `${bal} mins`;
    if (grantedTextEl) grantedTextEl.textContent = `${granted} mins granted`;
    if (percentTextEl) percentTextEl.textContent = `${percent}% remaining`;
    if (progressBarEl) progressBarEl.style.width = `${percent}%`;
    if (interviewMinsEl) interviewMinsEl.innerHTML = `${interviewMins} <span class="text-xs font-normal text-slate-400">mins</span>`;
    if (recruiterMinsEl) recruiterMinsEl.innerHTML = `${recruiterMins} <span class="text-xs font-normal text-slate-400">mins</span>`;
    if (upgradeBtnTextEl) upgradeBtnTextEl.textContent = upgradeBtnText;
  }

  function closeSubscriptionDetailsModal() {
    const modal = document.getElementById('planckSubscriptionDetailsModal');
    if (modal) modal.classList.add('hidden');
  }

  // -------------------------------------------------------------------------
  // Confirmation Modal for Canceling Auto-Renewal (No Self-Serve Refunds)
  // -------------------------------------------------------------------------
  function ensureCancelAutoRenewalModal() {
    let modal = document.getElementById('planckCancelAutoRenewalModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'planckCancelAutoRenewalModal';
    modal.className = 'fixed inset-0 z-[110] hidden flex items-start justify-center p-2 sm:p-4 bg-slate-950/85 backdrop-blur-md transition-opacity duration-200 overflow-y-auto font-sans';
    modal.innerHTML = `
      <div class="relative w-full max-w-md bg-slate-900 border border-slate-700/80 rounded-2xl sm:rounded-3xl p-4 sm:p-6 shadow-2xl flex flex-col text-left max-h-[calc(100dvh-1rem)] sm:max-h-[92dvh] overflow-y-auto overscroll-contain my-auto">
        <!-- Close Button -->
        <button type="button" onclick="window.PlanckAuth.closeCancelAutoRenewalModal()" class="absolute top-4 right-4 text-slate-400 hover:text-white p-1.5 rounded-xl hover:bg-slate-800 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>

        <!-- Header -->
        <div class="flex items-center gap-3 mb-4">
          <div class="w-10 h-10 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
            <i data-lucide="calendar-x" class="w-5 h-5"></i>
          </div>
          <div>
            <h3 class="text-base font-extrabold text-white tracking-tight">Cancel Next Month's Auto-Renewal?</h3>
            <p class="text-xs text-slate-400">Stop recurring card deductions</p>
          </div>
        </div>

        <!-- Explainer 1: Retain remaining minutes -->
        <div class="bg-slate-950/70 border border-slate-800 rounded-xl p-3.5 mb-3 text-xs text-slate-300 space-y-1.5">
          <div class="flex items-center gap-2 text-emerald-400 font-bold">
            <i data-lucide="check-circle" class="w-4 h-4"></i>
            <span>Keep All Remaining Minutes</span>
          </div>
          <p class="text-slate-400 text-[11.5px] leading-relaxed">
            You will retain 100% of your remaining minutes (<strong class="text-white" id="cancelModalMinutesBal">-- mins</strong>) to use through your renewal date on <strong class="text-white" id="cancelModalRenewalDate">--</strong>.
          </p>
        </div>

        <!-- Explainer 2: Explicit No Self-Serve Refund Policy -->
        <div class="bg-rose-950/30 border border-rose-500/30 rounded-xl p-3.5 mb-4 text-xs text-rose-200/90 space-y-1">
          <div class="flex items-center gap-1.5 font-bold text-rose-300">
            <i data-lucide="shield-alert" class="w-4 h-4 text-rose-400 shrink-0"></i>
            <span>Strict No-Refund Policy</span>
          </div>
          <p class="text-[11px] leading-relaxed text-rose-200/80">
            Canceling auto-renewal stops <strong>future monthly billing cycles only</strong>. The current month’s fee is non-refundable. For refund requests, billing disputes, or extenuating circumstances, you must contact customer support directly at <a href="mailto:support@planck.ai" class="text-rose-300 underline font-semibold">support@planck.ai</a>.
          </p>
        </div>

        <div id="cancelAutoRenewAlert" class="hidden mb-3 p-2.5 rounded-xl text-xs font-semibold"></div>

        <!-- Action Buttons -->
        <div class="flex flex-col gap-2">
          <button type="button" id="confirmCancelAutoRenewBtn" onclick="window.PlanckAuth.confirmCancelAutoRenewal()" class="w-full py-2.5 px-4 rounded-xl bg-rose-600 hover:bg-rose-500 active:scale-98 text-white font-bold text-xs transition shadow-md shadow-rose-600/30 flex items-center justify-center gap-2 cursor-pointer">
            <i data-lucide="calendar-x" class="w-4 h-4"></i>
            <span id="confirmCancelAutoRenewBtnText">Confirm: Stop Next Month's Renewal</span>
          </button>
          <button type="button" onclick="window.PlanckAuth.closeCancelAutoRenewalModal()" class="w-full py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white font-bold text-xs transition cursor-pointer">
            Keep Subscription Active
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);
    return modal;
  }

  function openCancelAutoRenewalModal() {
    const modal = ensureCancelAutoRenewalModal();
    const sub = currentSubscription || getSubscription() || {};
    const balEl = modal.querySelector('#cancelModalMinutesBal');
    const dateEl = modal.querySelector('#cancelModalRenewalDate');
    const alertEl = modal.querySelector('#cancelAutoRenewAlert');
    const btn = modal.querySelector('#confirmCancelAutoRenewBtn');
    const btnText = modal.querySelector('#confirmCancelAutoRenewBtnText');

    if (alertEl) alertEl.classList.add('hidden');
    if (btn) btn.disabled = false;
    if (btnText) btnText.textContent = "Confirm: Stop Next Month's Renewal";

    if (balEl) balEl.textContent = `${sub.minutesBalance || 0} mins`;
    if (dateEl) {
      if (sub.expiresAt) {
        try {
          const exp = new Date(sub.expiresAt);
          dateEl.textContent = exp.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        } catch (e) {
          dateEl.textContent = 'cycle end';
        }
      } else {
        dateEl.textContent = 'cycle end';
      }
    }

    modal.classList.remove('hidden');
    if (window.lucide) window.lucide.createIcons();
  }

  function closeCancelAutoRenewalModal() {
    const modal = document.getElementById('planckCancelAutoRenewalModal');
    if (modal) modal.classList.add('hidden');
  }

  async function confirmCancelAutoRenewal() {
    const modal = document.getElementById('planckCancelAutoRenewalModal');
    const btn = modal ? modal.querySelector('#confirmCancelAutoRenewBtn') : null;
    const btnText = modal ? modal.querySelector('#confirmCancelAutoRenewBtnText') : null;
    const alertEl = modal ? modal.querySelector('#cancelAutoRenewAlert') : null;

    if (btn) btn.disabled = true;
    if (btnText) btnText.innerHTML = '<svg class="animate-spin -ml-1 mr-2 h-4 w-4 text-white inline-block" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg> Canceling Auto-Renewal...';

    try {
      const token = getToken();
      const res = await fetch('/api/subscription/cancel-auto-renewal', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': token ? `Bearer ${token}` : ''
        },
        credentials: 'same-origin'
      });

      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Failed to cancel auto-renewal. Please contact support@planck.ai.');
      }

      // Update in-memory state
      if (!currentSubscription) currentSubscription = {};
      currentSubscription.cancelAtPeriodEnd = true;
      try {
        localStorage.setItem('planck_subscription', JSON.stringify(currentSubscription));
      } catch (e) {}

      if (alertEl) {
        alertEl.className = 'mb-3 p-3 rounded-xl text-xs font-semibold bg-emerald-950/90 border border-emerald-600 text-emerald-200';
        alertEl.textContent = 'Auto-renewal successfully canceled! Your card will NOT be debited next month. Remaining minutes stay active until your renewal date.';
        alertEl.classList.remove('hidden');
      }

      setTimeout(() => {
        closeCancelAutoRenewalModal();
        const subModal = document.getElementById('planckSubscriptionDetailsModal');
        if (subModal) {
          renderSubscriptionModalContent(subModal, currentUser || getUser(), currentSubscription);
          if (window.lucide) window.lucide.createIcons();
        }
      }, 1500);
    } catch (err) {
      if (alertEl) {
        alertEl.className = 'mb-3 p-3 rounded-xl text-xs font-semibold bg-rose-950/90 border border-rose-600 text-rose-200';
        alertEl.textContent = err.message || 'Error occurred. Please contact support@planck.ai.';
        alertEl.classList.remove('hidden');
      }
      if (btn) btn.disabled = false;
      if (btnText) btnText.textContent = "Confirm: Stop Next Month's Renewal";
    }
  }

  async function upgradePlan(planId) {
    const user = currentUser || getUser();
    if (!user) {
      sessionStorage.setItem('planck_pending_upgrade_plan', planId || 'pro');
      openAuthModal('signin');
      return;
    }

    const planKey = (planId || 'pro').toLowerCase();
    const btnIds = [`pricingBtn_${planKey}`, `landingPricingBtn_${planKey}`];
    const buttons = btnIds.map(id => document.getElementById(id)).filter(Boolean);
    const originalContents = buttons.map(b => b.innerHTML);

    buttons.forEach(b => {
      b.disabled = true;
      b.innerHTML = `<svg class="animate-spin -ml-1 mr-2 h-4 w-4 text-white inline-block" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg> Launching Checkout...`;
    });

    try {
      const res = await fetch('/api/subscription/upgrade', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        credentials: 'same-origin',
        body: JSON.stringify({ planId: planKey })
      });

      const data = await res.json();
      if (!res.ok || !data.ok || !data.checkout_url) {
        throw new Error(data.error || 'Failed to initialize secure checkout session.');
      }

      // Seamless redirect to Dodo Payments checkout
      window.location.href = data.checkout_url;
    } catch (err) {
      console.error('[Planck Upgrade Error]:', err);
      showStealthToast('Checkout error: ' + (err.message || 'Unable to connect to payment gateway. Please try again.'), 'error', 4500);
      buttons.forEach((b, i) => {
        b.disabled = false;
        b.innerHTML = originalContents[i];
      });
    }
  }

  function switchModalMobilePlan(plan) {
    const plans = ['starter', 'pro', 'elite'];
    plans.forEach(p => {
      const card = document.getElementById(`modalCard_${p}`);
      const tab = document.getElementById(`modalPlanTab_${p}`);
      if (!card || !tab) return;
      if (p === plan) {
        card.classList.remove('hidden', 'tab-panel-enter');
        card.classList.add('flex');
        void card.offsetWidth;
        card.classList.add('tab-panel-enter');
        tab.className = 'planck-tab-active flex-1 py-1.5 px-2 text-center rounded-lg text-xs font-bold transition-colors duration-200 text-white shadow cursor-pointer';
        tab.style.backgroundImage = 'linear-gradient(30deg, #0400ff, #4ce3f7)';
      } else {
        card.classList.add('hidden');
        card.classList.remove('flex', 'tab-panel-enter');
        tab.className = 'flex-1 py-1.5 px-2 text-center rounded-lg text-xs font-bold transition-colors duration-200 text-slate-400 hover:text-white cursor-pointer';
        tab.style.backgroundImage = '';
      }
    });
  }

  // Update minute counter in real-time when WebSocket emits quota_update or quota_tick
  function updateMinutesBalance(payload) {
    if (!payload) return;
    const user = currentUser || getUser();
    if (payload.userId && user && payload.userId !== user.id) {
      console.warn('[Quota Update] Ignored payload intended for different user:', payload.userId);
      return;
    }
    if (!currentSubscription) {
      currentSubscription = getSubscription();
    }
    if (!currentSubscription) return; // Do not synthesize dummy subscription

    if (typeof payload === 'number') {
      currentSubscription.minutesBalance = payload;
    } else if (payload && typeof payload === 'object') {
      if (payload.minutesBalance !== undefined) currentSubscription.minutesBalance = payload.minutesBalance;
      if (payload.remainingSeconds !== undefined) currentSubscription.remainingSeconds = payload.remainingSeconds;
      if (payload.remainingFormatted && !payload.remainingFormatted.includes(':')) {
        currentSubscription.remainingFormatted = payload.remainingFormatted;
      }
      if (payload.categoryBalance !== undefined && payload.category) {
        const isFree = (currentSubscription.planTier || 'free') === 'free';
        const val = isFree ? Math.min(10, payload.categoryBalance) : payload.categoryBalance;
        if (payload.category === 'recruiter') currentSubscription.minutesRecruiter = val;
        if (payload.category === 'practice') currentSubscription.minutesPractice = val;
        if (payload.category === 'interview') currentSubscription.minutesInterview = val;
      }
    }

    try {
      if (user && user.id) {
        currentSubscription.userId = user.id;
        localStorage.setItem(`planck_subscription_${user.id}`, JSON.stringify(currentSubscription));
      }
      localStorage.setItem('planck_subscription', JSON.stringify(currentSubscription));
    } catch (e) {}

    const pills = document.querySelectorAll('#navMinutesDisplay');
    pills.forEach(pill => {
      const isRecruiterPage = window.location.pathname.includes('recruiter');
      const isFree = (currentSubscription.planTier || 'free') === 'free';
      const bal = currentSubscription.minutesBalance !== undefined ? Math.max(0, currentSubscription.minutesBalance) : (isFree ? 20 : 0);
      const displayCount = isRecruiterPage
        ? (isFree ? Math.min(bal, currentSubscription.minutesRecruiter ?? Math.min(10, bal)) : bal)
        : bal;
      pill.innerHTML = `<span class="sm:hidden">${displayCount}m</span><span class="hidden sm:inline">${displayCount} mins</span>`;
      pill.classList.add('text-emerald-300', 'font-black');
      setTimeout(() => pill.classList.remove('text-emerald-300', 'font-black'), 1500);
    });

    // If call ended or stopped, query authoritative database to sync minutes
    if (payload && (payload.isStopped || payload.type === 'telecom_call_ended')) {
      checkSession();
    }
  }

  function getUser() {
    if (currentUser) return currentUser;
    try {
      const cached = localStorage.getItem('planck_user');
      if (cached) return JSON.parse(cached);
    } catch (e) {}
    return null;
  }

  function getToken() {
    return '';
  }

  function getRefreshToken() {
    return '';
  }

  function getSubscription() {
    const user = currentUser || getUser();
    if (!user || !user.id) return null;
    if (currentSubscription && (currentSubscription.userId === user.id || !currentSubscription.userId)) {
      return currentSubscription;
    }
    try {
      const userCached = localStorage.getItem(`planck_subscription_${user.id}`);
      if (userCached) {
        const parsed = JSON.parse(userCached);
        if (parsed) return parsed;
      }
      const cached = localStorage.getItem('planck_subscription');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && (parsed.userId === user.id || !parsed.userId)) {
          return parsed;
        }
      }
    } catch (e) {}
    return null;
  }

  // Helper: check if current user is eligible (signed in + has active minutes > 0)
  function isEligible(category = null) {
    const user = currentUser || getUser();
    if (!user) {
      return { eligible: false, reason: 'auth_required' };
    }
    const sub = currentSubscription || getSubscription();
    const tier = sub?.planTier || 'free';
    const totalMins = sub?.minutesBalance ?? 0;

    if (totalMins <= 0) {
      if (tier === 'free' && user.requiresPhoneVerification) {
        return { eligible: false, reason: 'phone_verification_required' };
      }
      return { eligible: false, reason: tier === 'free' ? 'trial_expired' : 'quota_depleted' };
    }

    // Free Trial per-category 10m caps
    if (tier === 'free') {
      const activeCat = category || (window.location.pathname.includes('recruiter') ? 'recruiter' : 'interview');
      if (activeCat === 'recruiter') {
        const recMins = sub?.minutesRecruiter ?? 10;
        if (recMins <= 0) {
          return { eligible: false, reason: 'recruiter_trial_depleted' };
        }
      } else if (activeCat === 'interview') {
        const intMins = sub?.minutesInterview ?? 10;
        if (intMins <= 0) {
          return { eligible: false, reason: 'interview_trial_depleted' };
        }
      }
    }

    return { eligible: true, reason: null };
  }

  // Guard: enforce eligibility, redirecting to /#pricing only if minutes are depleted
  async function requireEligibility(options = {}) {
    if (!currentUser) {
      await checkSession();
    }
    const category = options.category || (window.location.pathname.includes('recruiter') ? 'recruiter' : 'interview');
    const check = isEligible(category);
    if (!check.eligible) {
      if (check.reason === 'phone_verification_required' && typeof options.onIneligible !== 'function') {
        openGooglePhoneVerifyModal();
        return false;
      }
      const redirectUrl = `/#pricing?reason=${encodeURIComponent(check.reason)}`;
      if (typeof options.onIneligible === 'function') {
        options.onIneligible(check.reason, redirectUrl);
      } else {
        window.location.replace(redirectUrl);
      }
      return false;
    }
    return true;
  }

  // Show global toast notification (e.g. for checkout success)
  // Show global toast notification (supports success, error, info)
  function showToastNotification(message, type = 'success') {
    let toast = document.getElementById('planckGlobalToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'planckGlobalToast';
      document.body.appendChild(toast);
    }

    let colorClasses = 'bg-emerald-950/95 border-emerald-500/80 text-emerald-200';
    let iconSvg = '<svg class="w-5 h-5 flex-shrink-0 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg>';

    if (type === 'error') {
      colorClasses = 'bg-rose-950/95 border-rose-500/80 text-rose-200';
      iconSvg = '<svg class="w-5 h-5 flex-shrink-0 text-rose-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>';
    } else if (type === 'info') {
      colorClasses = 'bg-slate-900/95 border-slate-700 text-slate-200';
      iconSvg = '<svg class="w-5 h-5 flex-shrink-0 text-indigo-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>';
    }

    toast.className = `fixed top-5 right-5 z-[9999] flex items-center gap-3 px-5 py-3.5 rounded-2xl shadow-2xl border text-sm font-semibold transition-all duration-300 transform translate-y-0 opacity-100 ${colorClasses}`;
    toast.innerHTML = `${iconSvg}<span>${message}</span>`;
    setTimeout(() => {
      if (toast) {
        toast.classList.add('opacity-0', '-translate-y-2');
        setTimeout(() => toast.remove(), 400);
      }
    }, 6000);
  }

  // Handle return redirect from Dodo Payments checkout
  async function checkPaymentReturn() {
    try {
      const params = new URLSearchParams(window.location.search);
      const status = (params.get('status') || params.get('payment') || params.get('checkout') || '').toLowerCase();
      const planName = (params.get('plan') || 'pro').toUpperCase();
      const paymentId = params.get('payment_id');
      const subscriptionId = params.get('subscription_id');

      if (!status && !paymentId && !subscriptionId) return;

      if (status === 'succeeded' || status === 'active' || status === 'success' || paymentId || subscriptionId) {
        showToastNotification(`🎉 Payment Successful! Activating your ${planName} plan minutes...`, 'success');

        // Immediately update navbar pills to show activating state so it never displays stale pre-checkout balance
        const pills = document.querySelectorAll('#navMinutesDisplay');
        pills.forEach(pill => {
          pill.textContent = 'Activating...';
          pill.classList.add('text-indigo-400', 'font-bold', 'animate-pulse');
        });

        // Immediately purge any stale pre-checkout subscription cache
        localStorage.removeItem('planck_subscription');
        const activeU = currentUser || getUser();
        if (activeU?.id) localStorage.removeItem(`planck_subscription_${activeU.id}`);
        currentSubscription = null;

        // Immediately verify checkout and credit account synchronously via backend
        try {
          const verifyRes = await fetch('/api/subscription/verify-checkout', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json'
            },
            credentials: 'same-origin',
            body: JSON.stringify({
              paymentId,
              subscriptionId
            })
          });

          if (verifyRes.ok) {
            const verifyData = await verifyRes.json();
            if (verifyData.ok && verifyData.subscription) {
              const vs = verifyData.subscription;
              const subObj = {
                ...vs,
                planTier: vs.planTier || verifyData.planTier,
                minutesBalance: vs.minutesBalance !== undefined ? vs.minutesBalance : verifyData.minutesGranted,
                totalMinutesGranted: vs.totalMinutesGranted || verifyData.minutesGranted,
                isActive: true
              };
              currentSubscription = subObj;
              if (currentUser && currentUser.id) {
                localStorage.setItem('planck_subscription_' + currentUser.id, JSON.stringify(subObj));
                localStorage.setItem('planck_subscription', JSON.stringify(subObj));
              }
              renderNavAuthUI(currentUser, currentSubscription);
            }
          }
        } catch (verifyErr) {
          console.warn('[PlanckAuth] Direct checkout verification exception:', verifyErr);
        }

        // Clean URL params so refreshing doesn't re-trigger
        const cleanUrl = window.location.pathname + window.location.hash;
        window.history.replaceState({}, document.title, cleanUrl);

        // Fetch fresh subscription session immediately (forceSync reconciles Dodo checkout)
        const sessionData = await checkSession({ forceSync: true });
        const currentTier = (sessionData?.subscription?.planTier || '').toLowerCase();
        const currentBal = sessionData?.subscription?.minutesBalance || 0;
        if (currentTier === planName.toLowerCase() || currentBal > 20) {
          showToastNotification(`✨ ${planName} Plan is Active! ${currentBal} minutes are ready to use.`, 'success');
        } else {
          // Fallback poll: in case webhook or verification was slightly delayed
          let pollAttempts = 0;
          const pollForUpgradedPlan = async () => {
            pollAttempts++;
            const sData = await checkSession();
            const t = (sData?.subscription?.planTier || '').toLowerCase();
            if (t === planName.toLowerCase() || (sData?.subscription?.minutesBalance || 0) > 20) {
              showToastNotification(`✨ ${planName} Plan is Active! Loaded minutes are ready to use.`, 'success');
            } else if (pollAttempts < 4) {
              setTimeout(pollForUpgradedPlan, 2000);
            }
          };
          setTimeout(pollForUpgradedPlan, 2000);
        }
      } else if (status === 'failed' || status === 'error') {
        showToastNotification(`Payment was not completed. Your card was not charged.`, 'error');
        const cleanUrl = window.location.pathname + window.location.hash;
        window.history.replaceState({}, document.title, cleanUrl);
      } else if (status === 'cancelled') {
        showToastNotification(`Checkout was cancelled. No charges were made.`, 'info');
        const cleanUrl = window.location.pathname + window.location.hash;
        window.history.replaceState({}, document.title, cleanUrl);
      }
    } catch (e) {
      console.warn('[Payment Return Check Error]:', e);
    }
  }

  // 1-Time US +1 SMS Verification Modal for Brand-New Google Signups (Unlocks 15 Free Trial Mins)
  function ensureGooglePhoneVerifyModal() {
    let modal = document.getElementById('planckGooglePhoneVerifyModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'planckGooglePhoneVerifyModal';
    modal.className = 'fixed inset-0 z-[9999] hidden flex items-start justify-center bg-black/85 backdrop-blur-sm p-2 sm:p-4 overflow-y-auto';
    modal.innerHTML = `
      <div class="relative w-full max-w-md bg-black border border-white/20 rounded-2xl sm:rounded-3xl p-4 sm:p-7 shadow-2xl font-sans max-h-[calc(100dvh-1rem)] sm:max-h-[92dvh] overflow-y-auto overscroll-contain my-auto">
        <button id="googlePhoneCloseBtn" type="button" class="absolute top-4 right-4 p-2 text-slate-400 hover:text-white rounded-xl hover:bg-white/10 transition cursor-pointer">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>

        <div class="text-center mb-5">
          <div class="inline-flex w-11 h-11 rounded-2xl bg-cyan-500/15 border border-cyan-400/30 items-center justify-center text-cyan-300 mb-3">
            <i data-lucide="smartphone" class="w-5 h-5"></i>
          </div>
          <h3 class="text-lg font-black text-white tracking-tight">Unlock Your 15 Free Trial Minutes</h3>
          <p class="text-xs text-slate-400 mt-1">Verify a unique US (+1) mobile number once to activate 10m Live Interview + 5m Phone Recruiter.</p>
        </div>

        <div id="googlePhoneErrorBanner" class="hidden mb-4 p-3 bg-rose-950/80 border border-rose-800/80 rounded-xl text-xs text-rose-300"></div>

        <div id="googlePhoneStep1" class="space-y-3.5">
          <div>
            <label class="block text-xs font-semibold text-slate-300 mb-1">US Mobile Number</label>
            <div class="relative">
              <div class="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400 text-xs font-bold">🇺🇸 +1</div>
              <input id="googlePhoneInput" type="tel" placeholder="(555) 000-0000" class="w-full bg-slate-950 border border-white/20 rounded-xl pl-16 pr-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400 transition">
            </div>
          </div>
          <button id="googlePhoneSendBtn" type="button" class="w-full py-3 btn-planck-cta text-white font-bold rounded-xl text-xs transition flex items-center justify-center gap-2 cursor-pointer">
            <span id="googlePhoneSendText">Send 6-Digit SMS Code</span>
          </button>
        </div>

        <div id="googlePhoneStep2" class="hidden space-y-3.5">
          <p class="text-xs text-slate-300 text-center">Enter the 6-digit code sent to <span id="googlePhoneTargetDisplay" class="font-mono font-bold text-cyan-300"></span></p>
          <input id="googlePhoneOtpInput" type="text" maxlength="6" inputmode="numeric" placeholder="••••••" class="w-full text-center text-2xl font-mono tracking-[0.4em] font-black bg-slate-950 border border-cyan-500/50 rounded-2xl py-3 text-emerald-400 placeholder-slate-700 focus:outline-none focus:border-emerald-400 transition">
          <button id="googlePhoneVerifyBtn" type="button" class="w-full py-3 btn-planck-cta text-white font-bold rounded-xl text-xs transition flex items-center justify-center gap-2 cursor-pointer">
            <span id="googlePhoneVerifyText">Verify &amp; Activate 15 Free Mins</span>
          </button>
          <button id="googlePhoneBackBtn" type="button" class="w-full py-1.5 text-xs text-slate-400 hover:text-white transition cursor-pointer">← Change Number</button>
        </div>

        <div class="mt-4 pt-3.5 border-t border-white/10 text-center">
          <button id="googlePhoneSkipToPaidBtn" type="button" class="text-[11px] font-semibold text-slate-400 hover:text-cyan-300 transition cursor-pointer">
            Skip phone verification &amp; choose a paid plan →
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    let pendingGooglePhone = '';
    const errEl = modal.querySelector('#googlePhoneErrorBanner');
    const step1 = modal.querySelector('#googlePhoneStep1');
    const step2 = modal.querySelector('#googlePhoneStep2');
    const phoneInput = modal.querySelector('#googlePhoneInput');
    const otpInput = modal.querySelector('#googlePhoneOtpInput');

    const showErr = (msg) => { errEl.textContent = msg; errEl.classList.remove('hidden'); };
    const hideErr = () => { errEl.classList.add('hidden'); };

    if (phoneInput) {
      phoneInput.addEventListener('input', (e) => {
        let nums = e.target.value.replace(/\D/g, '');
        if (nums.length === 11 && nums.startsWith('1')) nums = nums.slice(1);
        nums = nums.slice(0, 10);
        if (nums.length === 0) e.target.value = '';
        else if (nums.length <= 3) e.target.value = `(${nums}`;
        else if (nums.length <= 6) e.target.value = `(${nums.slice(0, 3)}) ${nums.slice(3)}`;
        else e.target.value = `(${nums.slice(0, 3)}) ${nums.slice(3, 6)}-${nums.slice(6, 10)}`;
      });
    }

    modal.querySelector('#googlePhoneCloseBtn').onclick = () => closeGooglePhoneVerifyModal();
    modal.querySelector('#googlePhoneBackBtn').onclick = () => {
      hideErr();
      step2.classList.add('hidden');
      step1.classList.remove('hidden');
    };
    modal.querySelector('#googlePhoneSkipToPaidBtn').onclick = () => {
      closeGooglePhoneVerifyModal();
      openPricingModal();
    };

    modal.querySelector('#googlePhoneSendBtn').onclick = async () => {
      const rawPhone = (phoneInput.value || '').trim();
      if (!rawPhone) return showErr('Please enter your 10-digit US mobile number.');
      const btn = modal.querySelector('#googlePhoneSendBtn');
      const txt = modal.querySelector('#googlePhoneSendText');
      btn.disabled = true;
      const orig = txt.textContent;
      txt.textContent = 'Sending SMS...';
      try {
        hideErr();
        const headers = { 'Content-Type': 'application/json' };
        const tok = getToken();
        const ref = getRefreshToken();
        if (tok) headers['Authorization'] = `Bearer ${tok}`;
        if (ref) headers['x-refresh-token'] = ref;
        const res = await fetch('/api/auth/google/send-phone-otp', {
          method: 'POST',
          headers,
          credentials: 'same-origin',
          body: JSON.stringify({ phone: rawPhone })
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || 'Failed to send code');
        pendingGooglePhone = data.phone;
        modal.querySelector('#googlePhoneTargetDisplay').textContent = data.phone;
        step1.classList.add('hidden');
        step2.classList.remove('hidden');
        otpInput.value = '';
        otpInput.focus();
      } catch (err) {
        showErr(err.message || 'Could not dispatch SMS code.');
      } finally {
        btn.disabled = false;
        txt.textContent = orig;
      }
    };

    modal.querySelector('#googlePhoneVerifyBtn').onclick = async () => {
      const otp = (otpInput.value || '').trim();
      if (otp.length !== 6) return showErr('Please enter the 6-digit SMS code.');
      const btn = modal.querySelector('#googlePhoneVerifyBtn');
      const txt = modal.querySelector('#googlePhoneVerifyText');
      btn.disabled = true;
      const orig = txt.textContent;
      txt.textContent = 'Activating Trial...';
      try {
        hideErr();
        const headers = { 'Content-Type': 'application/json' };
        const tok = getToken();
        const ref = getRefreshToken();
        if (tok) headers['Authorization'] = `Bearer ${tok}`;
        if (ref) headers['x-refresh-token'] = ref;
        const res = await fetch('/api/auth/google/verify-phone-otp', {
          method: 'POST',
          headers,
          credentials: 'same-origin',
          body: JSON.stringify({ phone: pendingGooglePhone, otp })
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || 'Verification failed');
        closeGooglePhoneVerifyModal();
        await checkSession({ forceSync: true });
        showStealthToast(data.message || '15 free trial minutes unlocked!', 'success', 4500);
      } catch (err) {
        showErr(err.message || 'Invalid verification code.');
      } finally {
        btn.disabled = false;
        txt.textContent = orig;
      }
    };

    if (window.lucide) window.lucide.createIcons();
    return modal;
  }

  function openGooglePhoneVerifyModal() {
    const modal = ensureGooglePhoneVerifyModal();
    modal.classList.remove('hidden');
    const step1 = modal.querySelector('#googlePhoneStep1');
    const step2 = modal.querySelector('#googlePhoneStep2');
    const err = modal.querySelector('#googlePhoneErrorBanner');
    if (err) err.classList.add('hidden');
    if (step2) step2.classList.add('hidden');
    if (step1) step1.classList.remove('hidden');
  }

  function closeGooglePhoneVerifyModal() {
    const modal = document.getElementById('planckGooglePhoneVerifyModal');
    if (modal) modal.classList.add('hidden');
  }

  function checkAuthUrlFeedback() {
    try {
      const urlObj = new URL(window.location.href);
      const authError = urlObj.searchParams.get('auth_error');
      const authAction = urlObj.searchParams.get('auth');
      const resetState = urlObj.searchParams.get('reset');
      const verifyTrial = urlObj.searchParams.get('verify_trial');
      let dirty = false;

      if (authError) {
        showStealthToast(`Sign-in error: ${authError.replace(/_/g, ' ')}`, 'error', 5000);
        urlObj.searchParams.delete('auth_error');
        dirty = true;
      }
      if (resetState === 'success') {
        showStealthToast('Password updated! Sign in with your new password.', 'success', 5000);
        urlObj.searchParams.delete('reset');
        dirty = true;
      }
      if (authAction === 'signin') {
        urlObj.searchParams.delete('auth');
        dirty = true;
        setTimeout(() => openAuthModal('signin'), 150);
      }
      if (verifyTrial === '1') {
        urlObj.searchParams.delete('verify_trial');
        dirty = true;
        setTimeout(() => openGooglePhoneVerifyModal(), 250);
      }
      if (dirty && window.history && window.history.replaceState) {
        const qs = urlObj.searchParams.toString();
        window.history.replaceState({}, document.title, `${urlObj.pathname}${qs ? '?' + qs : ''}${urlObj.hash || ''}`);
      }
    } catch (e) {}
  }

  // Auto initialize immediately and on DOMContentLoaded + sync every 60s
  function initAuthSession() {
    renderNavAuthUI();
    checkAuthUrlFeedback();
    checkSession().then((sessionData) => {
      if (sessionData?.user?.requiresPhoneVerification && !sessionStorage.getItem('planck_google_otp_prompted')) {
        sessionStorage.setItem('planck_google_otp_prompted', '1');
        openGooglePhoneVerifyModal();
      }
    });
    checkPaymentReturn();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAuthSession);
  } else {
    initAuthSession();
  }

  // Background timer: sync remaining minutes every 5 minutes ONLY on visible tabs when NOT capturing audio
  // (Active audio sessions already receive real-time quota_update pushes over WebSocket)
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    const isSessionActive = Boolean(
      window.isCapturingAudio ||
      window.isHostCapturing ||
      window._planck_audio ||
      window.isCallActive ||
      window.activeCallControlId ||
      (typeof isRecording !== 'undefined' && isRecording)
    );
    if (getUser() && !isSessionActive) {
      checkSession();
    }
  }, 300000);

  function getAccountRoomId() {
    const user = currentUser || getUser();
    if (user && user.accountRoomId) return user.accountRoomId;
    if (user && user.id) return `user_${user.id.replace(/[^a-zA-Z0-9]/g, '').substring(0, 12)}`;
    return localStorage.getItem('planck_room_id') || 'user_guest';
  }

  function getRecruiterRoomId() {
    const user = currentUser || getUser();
    if (user && user.recruiterRoomId) return user.recruiterRoomId;
    if (user && user.id) return `recruiter_${user.id.replace(/[^a-zA-Z0-9]/g, '').substring(0, 12)}`;
    return 'recruiter_default';
  }

  function getCandidatePhone() {
    const user = currentUser || getUser();
    return user?.candidatePhone || localStorage.getItem('planck_candidate_phone') || '';
  }

  async function setCandidatePhone(phone) {
    if (!phone) return;
    localStorage.setItem('planck_candidate_phone', phone);
    if (currentUser) currentUser.candidatePhone = phone;
    try {
      await fetch('/api/user/phone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ phone })
      });
    } catch (e) {
      console.warn('[Save Phone Error]', e);
    }
  }

  // Expose global API
  window.PlanckAuth = {
    checkSession,
    login,
    signup,
    logout,
    openAuthModal,
    closeAuthModal,
    openGooglePhoneVerifyModal,
    closeGooglePhoneVerifyModal,
    showAuthError,
    openPricingModal,
    closePricingModal,
    openSubscriptionDetailsModal,
    closeSubscriptionDetailsModal,
    openCancelAutoRenewalModal,
    closeCancelAutoRenewalModal,
    confirmCancelAutoRenewal,
    openTermsModal,
    closeTermsModal,
    upgradePlan,
    switchModalMobilePlan,
    onAuthStateChanged,
    updateMinutesBalance,
    isEligible,
    requireEligibility,
    getUser,
    getToken,
    getRefreshToken,
    getSubscription,
    getAccountRoomId,
    getRecruiterRoomId,
    getCandidatePhone,
    setCandidatePhone,
    openPhoneUpdateModal,
    closePhoneUpdateModal,
    toggleUserDropdown
  };

  // Window & Tab Visibility Auto-Reconciliation (60s cooldown prevents Alt-Tab Supabase burst spikes)
  let lastTabSyncTime = Date.now();
  function handleTabReconciliation() {
    if (document.visibilityState === 'visible' && Date.now() - lastTabSyncTime > 60000) {
      lastTabSyncTime = Date.now();
      checkSession();
    }
  }
  document.addEventListener('visibilitychange', handleTabReconciliation);
  window.addEventListener('focus', handleTabReconciliation);

})(window);
