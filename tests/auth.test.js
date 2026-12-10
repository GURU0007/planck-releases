const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { app } = require('../server.js');

test('Authentication & Token Lifecycle Endpoint Tests', async (t) => {
  let serverInstance = null;
  let baseUrl = '';

  t.before(async () => {
    await new Promise((resolve) => {
      serverInstance = http.createServer(app);
      serverInstance.listen(0, '127.0.0.1', () => {
        const port = serverInstance.address().port;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  t.after(async () => {
    if (serverInstance) {
      await new Promise((resolve) => serverInstance.close(resolve));
    }
  });

  await t.test('POST /api/auth/login requires email and password', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.equal(data.error, 'Email and password are required');
  });

  await t.test('POST /api/auth/login rejects invalid credentials', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'invalid_nonexistent_user_999@test.com',
        password: 'WrongPassword123!'
      })
    });
    // Supabase returns 400 or 401 on invalid login
    assert.ok(res.status === 400 || res.status === 401);
    const data = await res.json();
    assert.ok(data.error);
  });

  await t.test('POST /api/auth/refresh rejects missing refresh token with 401', async () => {
    const res = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(res.status, 401);
    const data = await res.json();
    assert.equal(data.error, 'No refresh token available');
  });

  await t.test('POST /api/auth/refresh rejects invalid/corrupted refresh token with 401', async () => {
    const res = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'invalid_dummy_token_xyz' })
    });
    assert.equal(res.status, 401);
    const data = await res.json();
    assert.ok(data.error.includes('expired') || data.error.includes('Session'));
  });

  await t.test('GET /api/auth/me returns unauthenticated when no token provided', async () => {
    const res = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.authenticated, false);
  });

  await t.test('POST /api/auth/logout clears auth cookies and returns ok', async () => {
    const res = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST'
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);

    const setCookie = res.headers.get('set-cookie');
    assert.ok(setCookie);
  });

  await t.test('Google OAuth PKCE helpers & anti-abuse phone trial gate logic', () => {
    const crypto = require('node:crypto');
    const {
      sanitizeAuthRedirectPath,
      generatePkcePair,
      isGoogleUserRequiringPhoneTrialGate
    } = require('../server.js');

    // 1. Open-redirect protection
    assert.equal(sanitizeAuthRedirectPath('/live'), '/live');
    assert.equal(sanitizeAuthRedirectPath('/recruiter?mode=phone'), '/recruiter?mode=phone');
    assert.equal(sanitizeAuthRedirectPath('//evil.com/phish'), '/');
    assert.equal(sanitizeAuthRedirectPath('https://evil.com'), '/');
    assert.equal(sanitizeAuthRedirectPath('/\\evil.com'), '/');
    assert.equal(sanitizeAuthRedirectPath(''), '/');

    // 2. RFC 7636 S256 PKCE verifier/challenge pair
    const { codeVerifier, codeChallenge } = generatePkcePair();
    assert.ok(codeVerifier.length >= 43, 'PKCE verifier must be >= 43 base64url chars');
    const expectedChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    assert.equal(codeChallenge, expectedChallenge, 'PKCE S256 challenge must match SHA-256 of verifier');

    // 3. 1-time phone OTP anti-abuse gate for brand-new Google signups only
    const freshGoogleUser = {
      id: 'u_new_google',
      created_at: new Date().toISOString(),
      app_metadata: { provider: 'google', providers: ['google'] },
      user_metadata: {}
    };
    assert.equal(isGoogleUserRequiringPhoneTrialGate(freshGoogleUser, { plan_tier: 'free' }), true, 'Brand-new Google free signup must require 1-time phone OTP');
    assert.equal(isGoogleUserRequiringPhoneTrialGate(freshGoogleUser, { plan_tier: 'pro' }), false, 'Paid pass users must bypass phone OTP');
    assert.equal(
      isGoogleUserRequiringPhoneTrialGate(
        { ...freshGoogleUser, user_metadata: { phone_verified: true, candidate_phone: '+14155551234' } },
        { plan_tier: 'free' }
      ),
      false,
      'Already phone-verified Google user must bypass OTP'
    );
    assert.equal(
      isGoogleUserRequiringPhoneTrialGate(
        { ...freshGoogleUser, app_metadata: { provider: 'google', providers: ['email', 'google'] } },
        { plan_tier: 'free' }
      ),
      false,
      'Existing email/password user who links Google must NOT be re-gated'
    );
  });

  await t.test('GET /api/auth/google & /auth/callback enforce PKCE cookie, exact callback URL, and safe errors', async () => {
    const prevUrl = process.env.SUPABASE_URL;
    process.env.SUPABASE_URL = 'https://mock-project.supabase.co';
    try {
      const res = await fetch(`${baseUrl}/api/auth/google?next=%2Frecruiter`, { redirect: 'manual' });
      assert.equal(res.status, 302);
      const loc = res.headers.get('location') || '';
      assert.ok(loc.startsWith('https://mock-project.supabase.co/auth/v1/authorize?'), 'Must redirect to Supabase Google authorize endpoint');
      assert.ok(loc.includes('provider=google'), 'Must specify provider=google');
      assert.ok(loc.includes('prompt=login'), 'Must specify prompt=login for unconditional account selection and re-authentication');
      assert.ok(loc.includes('query_params='), 'Must specify query_params for Supabase GoTrue provider parameter forwarding');
      assert.ok(loc.includes('code_challenge_method=S256'), 'Must enforce PKCE S256');
      assert.ok(loc.includes(encodeURIComponent(`${baseUrl}/auth/callback`)), 'redirect_to must be exact /auth/callback with zero dynamic query params');
      const setCookie = res.headers.get('set-cookie') || '';
      assert.ok(setCookie.includes('planck_oauth_pkce=') && setCookie.includes('HttpOnly'), 'Must store PKCE verifier in HttpOnly cookie');

      // Callback without PKCE cookie must fail closed cleanly
      const expiredRes = await fetch(`${baseUrl}/auth/callback?code=fake_code_123`, { redirect: 'manual' });
      assert.equal(expiredRes.status, 302);
      assert.equal(expiredRes.headers.get('location'), '/?auth_error=oauth_session_expired');

      // Callback with OAuth error must redirect cleanly
      const errRes = await fetch(`${baseUrl}/auth/callback?error=access_denied`, { redirect: 'manual' });
      assert.equal(errRes.status, 302);
      assert.equal(errRes.headers.get('location'), '/?auth_error=access_denied');
    } finally {
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
    }
  });

  await t.test('Forgot Password & Reset Password endpoints enforce validation, anti-enumeration, rate limiting, and token verification', async () => {
    const fs = require('node:fs');
    const path = require('node:path');

    // 1. Invalid email rejected with 400
    const badEmailRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.41' },
      body: JSON.stringify({ email: 'not-an-email' })
    });
    assert.equal(badEmailRes.status, 400);

    // 2. Valid emails return uniform anti-enumeration 200; 4th request from same IP hits 429 rate limit
    for (let i = 1; i <= 3; i++) {
      const okRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.42' },
        body: JSON.stringify({ email: `reset_user_${i}@example.com` })
      });
      assert.equal(okRes.status, 200);
      const body = await okRes.json();
      assert.equal(body.ok, true);
      assert.ok(body.message.includes('If an account exists'));
    }
    const rateLimitedRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.42' },
      body: JSON.stringify({ email: 'reset_user_4@example.com' })
    });
    assert.equal(rateLimitedRes.status, 429, 'Must rate-limit forgot-password after 3 requests / 15 min');

    // 3. POST /api/auth/reset-password validation + token verification
    const shortPwRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPassword: '123', accessToken: 'mock_token' })
    });
    assert.equal(shortPwRes.status, 400);

    const invalidTokRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPassword: 'NewStrongPassword1!', accessToken: 'expired_bad_token' })
    });
    assert.equal(invalidTokRes.status, 401);

    const validHashRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPassword: 'NewStrongPassword1!', tokenHash: 'valid_recovery_hash' })
    });
    assert.equal(validHashRes.status, 200);
    const validHashData = await validHashRes.json();
    assert.equal(validHashData.ok, true);

    const validAccessRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPassword: 'NewStrongPassword2!', accessToken: 'mock_token' })
    });
    assert.equal(validAccessRes.status, 200);

    // 4. GET /reset-password serves pure-black recovery page & auth.js wires Google + Forgot Password + Trial OTP modal
    const resetPageRes = await fetch(`${baseUrl}/reset-password`);
    assert.equal(resetPageRes.status, 200);
    const resetHtml = await resetPageRes.text();
    assert.ok(resetHtml.includes('/api/auth/reset-password') && resetHtml.includes('history.replaceState'), 'Reset page must scrub URL tokens and submit to /api/auth/reset-password');
    assert.ok(!/\b(?:alert|confirm|prompt)\s*\(/.test(resetHtml), 'Reset page must have zero native alert/confirm/prompt dialogs');

    const authJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'auth.js'), 'utf8');
    assert.ok(authJs.includes('id="authGoogleBtn"') && authJs.includes('/api/auth/google?next='), 'auth.js must wire Continue with Google button');
    assert.ok(authJs.includes('id="authForgotPasswordLink"') && authJs.includes('/api/auth/forgot-password'), 'auth.js must wire Forgot Password modal flow');
    assert.ok(authJs.includes('planckGooglePhoneVerifyModal') && authJs.includes('/api/auth/google/verify-phone-otp'), 'auth.js must wire 1-time Google phone-OTP free trial unlock modal');
    assert.ok(authJs.includes('id="navClaimFreeTrialBtn"') && authJs.includes("reason: 'phone_verification_required'"), 'auth.js must expose persistent Claim 15 Free Mins UI instead of falsely showing Free Trial Ended');

    // 5. Disable standalone PWA capture on landing & manifest so Chrome never hijacks /reset-password or /auth/callback into an isolated window
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'manifest.json'), 'utf8'));
    assert.equal(manifest.scope, '/live/', 'PWA manifest scope must be restricted to /live/');
    assert.equal(manifest.display, 'browser', 'PWA manifest display must be browser to prevent isolated window capture');
    const landingHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.html'), 'utf8');
    assert.ok(!landingHtml.includes('rel="manifest"'), 'landing.html must not register standalone PWA manifest');
    assert.ok(landingHtml.includes("reason === 'phone_verification_required'") && landingHtml.includes('Claim 15 Free Mins'), 'landing.html must show Claim 15 Free Mins banner when Google user skipped phone OTP');
  });
});
