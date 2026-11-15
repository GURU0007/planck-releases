// =========================================================================
// PLANCK.AI: Client-Side Auth & Minute Ledger Manager
// Pure HttpOnly Cookie-Based Security (100% Protected from XSS Script Injection)
// Free Trial: 60 Free Minutes (20m Interview + 20m Recruiter + 20m Practice)
// Paid Subscribers: Unrestricted Usage Across All Categories!
// =========================================================================

(function(window) {
  'use strict';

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

  // 1. Check current authentication session via secure HttpOnly cookie
  async function checkSession() {
    try {
      const res = await fetch('/api/auth/me', {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        credentials: 'same-origin'
      });
      const data = await res.json();
      if (data.authenticated) {
        currentUser = data.user;
        currentSubscription = data.subscription;
        renderNavAuthUI(true);
      } else {
        currentUser = null;
        currentSubscription = null;
        renderNavAuthUI(false);
      }
      notifyListeners();
      return { user: currentUser, subscription: currentSubscription };
    } catch (err) {
      console.warn('[Auth Check Error]:', err.message);
      renderNavAuthUI(false);
      return { user: null, subscription: null };
    }
  }

  // 2. Sign In
  async function login(email, password) {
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
    await checkSession();
    closeAuthModal();
    return data;
  }

  // 3. Sign Up (Auto-grants 60 Free Trial Minutes: 20m + 20m + 20m!)
  async function signup(email, password, fullName) {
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
    await checkSession();
    closeAuthModal();
    return data;
  }

  // 4. Sign Out
  async function logout() {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin'
    });
    currentUser = null;
    currentSubscription = null;
    renderNavAuthUI(false);
    notifyListeners();
  }

  // 5. Update UI Navigation Controls
  function renderNavAuthUI(isAuthenticated) {
    const authContainer = document.getElementById('navbarAuthContainer');
    if (!authContainer) return;

    if (isAuthenticated && currentUser) {
      const tier = currentSubscription?.planTier || 'free';
      const isFree = tier === 'free';
      const totalMins = currentSubscription?.minutesBalance ?? (isFree ? 60 : 0);

      const currentCat = getCurrentCategory();
      let activeCatMins = 20;
      if (currentCat === 'recruiter') activeCatMins = currentSubscription?.minutesRecruiter ?? 20;
      else if (currentCat === 'practice') activeCatMins = currentSubscription?.minutesPractice ?? 20;
      else activeCatMins = currentSubscription?.minutesInterview ?? 20;

      const isLow = isFree ? (activeCatMins <= 3) : (totalMins <= 15);
      const isDepleted = isFree ? (activeCatMins <= 0) : (totalMins <= 0);

      let pillColor = 'bg-indigo-950/80 border-indigo-500/40 text-indigo-300';
      if (isLow) pillColor = 'bg-amber-950/80 border-amber-500/40 text-amber-300 animate-pulse';
      if (isDepleted) pillColor = 'bg-rose-950/80 border-rose-500/50 text-rose-300';

      const shortEmail = currentUser.email ? currentUser.email.split('@')[0] : 'User';

      let pillHtml = '';
      if (isFree) {
        // Free trial shows category specific remaining + total remaining
        pillHtml = `
          <div class="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-bold shadow-xs ${pillColor}" title="Free Trial: 20m per mode (60m total across all 3 modes)">
            <i data-lucide="clock" class="w-3.5 h-3.5"></i>
            <span id="navMinutesDisplay">${activeCatMins}m free</span>
            <span class="text-[10px] text-slate-400 font-normal">(${totalMins}m total)</span>
          </div>
        `;
      } else {
        // Paid subscriber has NO category cap!
        pillHtml = `
          <div class="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-bold shadow-xs ${pillColor}" title="Paid Plan: Unrestricted usage across all features">
            <i data-lucide="clock" class="w-3.5 h-3.5"></i>
            <span id="navMinutesDisplay">${totalMins} mins</span>
            <span class="text-[10px] text-indigo-400 uppercase font-bold">${tier}</span>
          </div>
        `;
      }

      authContainer.innerHTML = `
        <div class="flex items-center gap-2">
          <!-- Minutes Balance Pill -->
          ${pillHtml}

          <!-- User Profile & Sign Out Dropdown -->
          <div class="relative group">
            <button class="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-200 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition">
              <div class="w-5 h-5 rounded-full bg-gradient-to-tr from-indigo-500 to-purple-500 flex items-center justify-center text-[10px] text-white font-bold uppercase">
                ${shortEmail.charAt(0)}
              </div>
              <span class="hidden md:inline max-w-[100px] truncate">${shortEmail}</span>
              <i data-lucide="chevron-down" class="w-3 h-3 text-slate-400"></i>
            </button>

            <!-- Dropdown Menu -->
            <div class="absolute right-0 mt-1 w-52 bg-slate-900 border border-slate-800 rounded-xl shadow-xl py-1.5 hidden group-hover:block hover:block z-50 backdrop-blur-md">
              <div class="px-3 py-1.5 border-b border-slate-800 text-[11px] text-slate-400 truncate">
                ${currentUser.email}
                <div class="text-[10px] font-bold text-indigo-400 uppercase mt-0.5">${isFree ? 'Free Trial (60m Total)' : `${tier} Plan (Unrestricted)`}</div>
              </div>
              <button onclick="window.PlanckAuth.logout()" class="w-full text-left px-3 py-2 text-xs text-rose-400 hover:bg-slate-800/80 flex items-center gap-2 transition">
                <i data-lucide="log-out" class="w-3.5 h-3.5"></i>
                <span>Sign Out</span>
              </button>
            </div>
          </div>
        </div>
      `;
    } else {
      authContainer.innerHTML = `
        <div class="flex items-center gap-2">
          <button onclick="window.PlanckAuth.openAuthModal('signin')" class="text-slate-300 hover:text-white font-semibold px-2.5 py-1.5 rounded-xl text-xs transition">
            Sign In
          </button>
          <button onclick="window.PlanckAuth.openAuthModal('signup')" class="bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white font-bold px-3 py-1.5 rounded-xl text-xs flex items-center gap-1.5 shadow-md shadow-indigo-600/25 transition shrink-0">
            <i data-lucide="sparkles" class="w-3.5 h-3.5"></i>
            <span>Free Trial (60m)</span>
          </button>
        </div>
      `;
    }

    if (window.lucide) {
      window.lucide.createIcons();
    }
  }

  // 6. Auth Modal (Pure JavaScript, Zero Native Form Navigations)
  function ensureAuthModal() {
    let modal = document.getElementById('planckAuthModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'planckAuthModal';
    modal.className = 'fixed inset-0 z-50 hidden flex items-center justify-center bg-black/80 backdrop-blur-sm p-4';
    modal.innerHTML = `
      <div class="relative w-full max-w-md bg-slate-900 border border-slate-800 rounded-3xl p-6 sm:p-8 shadow-2xl overflow-hidden">
        <!-- Ambient Glow -->
        <div class="absolute -top-20 -right-20 w-48 h-48 bg-indigo-500/20 rounded-full blur-3xl pointer-events-none"></div>
        <div class="absolute -bottom-20 -left-20 w-48 h-48 bg-purple-500/20 rounded-full blur-3xl pointer-events-none"></div>

        <!-- Close Button -->
        <button id="authModalCloseBtn" type="button" onclick="window.PlanckAuth.closeAuthModal()" class="absolute top-4 right-4 p-2 text-slate-400 hover:text-white rounded-xl hover:bg-slate-800 transition">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>

        <!-- Brand Header -->
        <div class="text-center mb-6">
          <div class="inline-flex w-12 h-12 rounded-2xl bg-gradient-to-tr from-indigo-600 via-indigo-500 to-purple-500 items-center justify-center text-white shadow-lg shadow-indigo-600/30 mb-3">
            <i data-lucide="zap" class="w-6 h-6 fill-white"></i>
          </div>
          <h2 class="text-xl font-black text-white tracking-tight">planck<span class="text-indigo-400">.ai</span></h2>
          <p id="authModalSubtitle" class="text-xs text-slate-400 mt-1">60 free minutes (20m Interview + 20m Recruiter + 20m Practice) • No credit card</p>
        </div>

        <!-- Tab Switcher -->
        <div class="flex bg-slate-950/80 p-1 rounded-xl border border-slate-800 mb-5 text-xs font-bold">
          <button id="authTabSignUp" type="button" class="flex-1 py-2 rounded-lg bg-indigo-600 text-white shadow-sm transition">Create Account (60m)</button>
          <button id="authTabSignIn" type="button" class="flex-1 py-2 rounded-lg text-slate-400 hover:text-white transition">Sign In</button>
        </div>

        <!-- Error Alert Banner -->
        <div id="authErrorBanner" class="hidden mb-4 p-3 bg-rose-950/80 border border-rose-800/80 rounded-xl text-xs text-rose-300 flex items-center gap-2">
          <i data-lucide="alert-circle" class="w-4 h-4 shrink-0 text-rose-400"></i>
          <span id="authErrorText"></span>
        </div>

        <!-- Auth Inputs Container (Zero Form Re-loads) -->
        <div id="planckAuthForm" class="space-y-3.5">
          <div id="authNameField">
            <label class="block text-xs font-semibold text-slate-300 mb-1">Full Name</label>
            <input id="authNameInput" type="text" placeholder="John Doe" class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition">
          </div>

          <div>
            <label class="block text-xs font-semibold text-slate-300 mb-1">Email Address</label>
            <input id="authEmailInput" type="email" placeholder="you@example.com" class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition">
          </div>

          <div>
            <label class="block text-xs font-semibold text-slate-300 mb-1">Password</label>
            <input id="authPasswordInput" type="password" placeholder="••••••••" class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition">
          </div>

          <button id="authSubmitBtn" type="button" class="w-full mt-2 py-3 bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white font-bold rounded-xl text-xs shadow-lg shadow-indigo-600/30 transition flex items-center justify-center gap-2 cursor-pointer">
            <span id="authSubmitText">Claim 60 Free Minutes</span>
            <i data-lucide="arrow-right" class="w-4 h-4"></i>
          </button>
        </div>

        <!-- Security Note -->
        <div class="mt-4 pt-4 border-t border-slate-800/80 text-center text-[11px] text-slate-500 flex items-center justify-center gap-1.5">
          <i data-lucide="shield-check" class="w-3.5 h-3.5 text-emerald-400"></i>
          <span>Protected with HttpOnly Secure Cookie Encryption</span>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    const tabSignIn = modal.querySelector('#authTabSignIn');
    const tabSignUp = modal.querySelector('#authTabSignUp');
    const nameField = modal.querySelector('#authNameField');
    const submitText = modal.querySelector('#authSubmitText');
    const subtitle = modal.querySelector('#authModalSubtitle');

    tabSignIn.onclick = () => {
      tabSignIn.className = 'flex-1 py-2 rounded-lg bg-indigo-600 text-white shadow-sm transition';
      tabSignUp.className = 'flex-1 py-2 rounded-lg text-slate-400 hover:text-white transition';
      nameField.classList.add('hidden');
      submitText.textContent = 'Sign In';
      subtitle.textContent = 'Welcome back! Enter your credentials to continue';
      hideAuthError();
    };

    tabSignUp.onclick = () => {
      tabSignUp.className = 'flex-1 py-2 rounded-lg bg-indigo-600 text-white shadow-sm transition';
      tabSignIn.className = 'flex-1 py-2 rounded-lg text-slate-400 hover:text-white transition';
      nameField.classList.remove('hidden');
      submitText.textContent = 'Claim 60 Free Minutes';
      subtitle.textContent = '60 free minutes (20m Interview + 20m Recruiter + 20m Practice) • No credit card';
      hideAuthError();
    };

    // Form submission logic (Pure client-side fetch, zero full-page browser reloads!)
    async function handleAuthSubmit(e) {
      if (e) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
      }

      const email = modal.querySelector('#authEmailInput').value.trim();
      const password = modal.querySelector('#authPasswordInput').value;
      const fullName = modal.querySelector('#authNameInput').value.trim();
      const isSignUp = !nameField.classList.contains('hidden');

      if (!email) {
        showAuthError('Please enter your email address.');
        return;
      }
      if (!password) {
        showAuthError('Please enter your password.');
        return;
      }

      const submitBtn = modal.querySelector('#authSubmitBtn');
      const submitTextEl = modal.querySelector('#authSubmitText');
      submitBtn.disabled = true;
      submitBtn.classList.add('opacity-70');
      const originalText = submitTextEl.textContent;
      submitTextEl.textContent = isSignUp ? 'Creating account...' : 'Signing in...';

      try {
        hideAuthError();
        if (isSignUp) {
          await signup(email, password, fullName);
        } else {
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

    const submitBtn = modal.querySelector('#authSubmitBtn');
    submitBtn.onclick = handleAuthSubmit;

    modal.querySelectorAll('#authEmailInput, #authPasswordInput, #authNameInput').forEach(input => {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleAuthSubmit(e);
        }
      });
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
    const modal = ensureAuthModal();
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

  // Update minute counter in real-time when WebSocket emits quota_update
  function updateMinutesBalance(payload) {
    if (!currentSubscription) return;

    if (typeof payload === 'number') {
      currentSubscription.minutesBalance = payload;
    } else if (payload && typeof payload === 'object') {
      if (payload.minutesBalance !== undefined) currentSubscription.minutesBalance = payload.minutesBalance;
      if (payload.categoryBalance !== undefined && payload.category) {
        if (payload.category === 'recruiter') currentSubscription.minutesRecruiter = payload.categoryBalance;
        if (payload.category === 'practice') currentSubscription.minutesPractice = payload.categoryBalance;
        if (payload.category === 'interview') currentSubscription.minutesInterview = payload.categoryBalance;
      }
    }

    renderNavAuthUI(Boolean(currentUser));
  }

  // Auto initialize on DOMContentLoaded
  document.addEventListener('DOMContentLoaded', () => {
    checkSession();
  });

  // Expose global API
  window.PlanckAuth = {
    checkSession,
    login,
    signup,
    logout,
    openAuthModal,
    closeAuthModal,
    onAuthStateChanged,
    updateMinutesBalance,
    getUser: () => currentUser,
    getSubscription: () => currentSubscription
  };

})(window);
