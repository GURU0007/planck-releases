process.env.NODE_ENV = 'test';
process.env.TEST = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const winSynth = require('../electron_os_input_synthesizer');
const macSynth = require('../mac_os_input_synthesizer');
const {
  liveRooms,
  roomToUserIdMap,
  getAccountRoomId,
  validateAndNormalizeUSPhone,
  normalizePhoneNumber,
  verifySubscriberEligibility,
  validateOsRemoteInput,
  canSpectatorSendRemoteInput
} = require('../server');

test('Security & Identity Isolation Unit Tests', async (t) => {
  await t.test('getAccountRoomId generates isolated account rooms and updates roomToUserIdMap', () => {
    const testUserId = '870a1eaf-d906-48ab-b867-e91ddf001876';
    const userRoom = getAccountRoomId(testUserId, 'user');
    const recruiterRoom = getAccountRoomId(testUserId, 'recruiter');

    assert.ok(userRoom.startsWith('user_870a1eaf'), 'User room must prefix with user_ and clean ID');
    assert.ok(recruiterRoom.startsWith('recruiter_870a1eaf'), 'Recruiter room must prefix with recruiter_ and clean ID');

    assert.equal(roomToUserIdMap.get(userRoom), testUserId);
    assert.equal(roomToUserIdMap.get(recruiterRoom), testUserId);
  });

  await t.test('Domestic US (+1 NANP) Phone Validation strictly filters toll fraud numbers', () => {
    assert.equal(validateAndNormalizeUSPhone('4155552671'), '+14155552671');
    assert.equal(validateAndNormalizeUSPhone('(415) 555-2671'), '+14155552671');
    assert.equal(validateAndNormalizeUSPhone('+1-415-555-2671'), '+14155552671');
    assert.equal(validateAndNormalizeUSPhone('14155552671'), '+14155552671');

    assert.equal(validateAndNormalizeUSPhone('+44 20 7946 0991'), null, 'UK number must be rejected');
    assert.equal(validateAndNormalizeUSPhone('+91 98765 43210'), null, 'India number must be rejected');
    assert.equal(validateAndNormalizeUSPhone('12345'), null, 'Shortcode must be rejected');
    assert.equal(validateAndNormalizeUSPhone(''), null, 'Empty string must be rejected');
    assert.equal(validateAndNormalizeUSPhone(null), null, 'Null must be rejected');
  });

  await t.test('Room isolation: ensures room objects track userId and authUser', () => {
    const testRoomId = 'recruiter_test_sec_' + Date.now();
    const testUser = { id: 'usr_secure_999', email: 'candidate@test.com' };
    const testSub = { plan_tier: 'free', minutes_recruiter: 10, minutes_balance: 20 };

    liveRooms.set(testRoomId, {
      hostWs: null,
      spectators: new Set(),
      userId: testUser.id,
      authUser: testUser,
      userSub: testSub
    });

    const retrieved = liveRooms.get(testRoomId);
    assert.equal(retrieved.userId, 'usr_secure_999');
    assert.equal(retrieved.authUser.email, 'candidate@test.com');
    assert.equal(retrieved.userSub.minutes_recruiter, 10);

    liveRooms.delete(testRoomId);
  });
});

test('Batch 1 Security Hardening Suite', async (t) => {
  await t.test('Windows OS Synthesizer: escapes SendKeys metacharacters and strips newlines/control chars', () => {
    const attack = "^{ESC}cmd{ENTER}\r\nStart-Process calc; 'quoted'+%~()[]";
    const cmd = winSynth.buildPsCommand({ action: 'type_string', text: attack });

    assert.ok(cmd.startsWith("[System.Windows.Forms.SendKeys]::SendWait('"), 'Must emit SendWait call');
    assert.ok(cmd.endsWith("');"), 'Must close SendWait call cleanly');
    assert.equal(cmd.includes('\n'), false, 'Must NEVER contain raw newline (prevents PowerShell stdin breakout)');
    assert.equal(cmd.includes('\r'), false, 'Must NEVER contain raw carriage return');
    assert.ok(cmd.includes('{^}{{}`'.slice(0, 6)), 'Must escape ^ and {');
    assert.ok(cmd.includes('{^}{{}ESC{}}cmd{{}ENTER{}}'), 'Must neutralize ^{ESC} and {ENTER} so Start menu cannot open');
    assert.ok(cmd.includes("''quoted''"), 'Must escape PowerShell single quotes');
    assert.ok(cmd.includes('{+}{%}{~}{(}{)}{[}{]}'), 'Must escape all SendKeys metacharacters');
  });

  await t.test('Windows OS Synthesizer: blocks high-risk OS shell combos and validates numeric fields', () => {
    assert.equal(winSynth.buildPsCommand({ action: 'key_press', key: 'Escape', ctrlKey: true }), '', 'Must block Ctrl+Escape (Start Menu)');
    assert.equal(winSynth.buildPsCommand({ action: 'key_press', key: 'F4', altKey: true }), '', 'Must block Alt+F4');
    assert.equal(winSynth.buildPsCommand({ action: 'key_press', key: 'Delete', ctrlKey: true, altKey: true }), '', 'Must block Ctrl+Alt+Delete');

    // Legitimate coding keys still work
    const saveCmd = winSynth.buildPsCommand({ action: 'key_press', key: 's', ctrlKey: true });
    assert.equal(saveCmd, "[System.Windows.Forms.SendKeys]::SendWait('^s');");

    // Malicious / non-finite mouse_wheel deltaY rejected
    assert.equal(winSynth.buildPsCommand({ action: 'mouse_wheel', deltaY: '120; Start-Process calc' }), '');
    assert.equal(winSynth.buildPsCommand({ action: 'mouse_wheel', deltaY: NaN }), '');
    assert.equal(winSynth.buildPsCommand({ action: 'mouse_wheel', deltaY: Infinity }), '');

    // Clamped valid wheel delta works
    const wheelCmd = winSynth.buildPsCommand({ action: 'mouse_wheel', deltaY: 99999 });
    assert.equal(wheelCmd, '[Planck.Win32Mouse]::mouse_event(0x0800, 0, 0, -1200, 0);');

    // Non-finite coords ignored; out-of-range coords clamped to screen bounds
    assert.equal(winSynth.buildPsCommand({ action: 'mouse_move', x: NaN, y: 0.5 }), '');
    winSynth.setScreenBounds(1920, 1080);
    const clampedMove = winSynth.buildPsCommand({ action: 'mouse_move', x: 5, y: -2 });
    assert.equal(clampedMove, '[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(1920, 0);');
  });

  await t.test('macOS OS Synthesizer: uses execFile spec (no /bin/sh shell) and neutralizes shell injection', () => {
    const attack = "'; open -a Calculator; #\nwhoami";
    const spec = macSynth.buildExecutionSpec({ action: 'type_string', text: attack });

    assert.ok(spec, 'Should produce execFile spec');
    assert.equal(spec.bin, 'osascript', 'Must execute osascript binary directly via execFile');
    assert.equal(spec.args[0], '-e');
    assert.equal(spec.args[1].includes('\n'), false, 'Must strip newlines');
    assert.ok(spec.args[1].startsWith('tell application "System Events" to keystroke "'), 'Must wrap literal text safely');

    // Non-finite wheel delta rejected
    assert.equal(macSynth.buildExecutionSpec({ action: 'mouse_wheel', deltaY: 'not-a-number' }), null);

    // Ensure source uses execFile and does not invoke child_process.exec
    const macSource = fs.readFileSync(path.join(__dirname, '..', 'mac_os_input_synthesizer.js'), 'utf8');
    assert.equal(macSource.includes('const { exec }'), false, 'macOS synthesizer must not use child_process.exec');
    assert.ok(macSource.includes('execFile('), 'macOS synthesizer must invoke execFile');
  });

  await t.test('Server OS Remote Input Validator: enforces strict schema, clamps values, strips extra fields', () => {
    assert.equal(validateOsRemoteInput(null), null);
    assert.equal(validateOsRemoteInput({ action: 'run_shell', cmd: 'whoami' }), null);
    assert.equal(validateOsRemoteInput({ action: 'mouse_move', x: '0.5', y: 0.5 }), null);
    assert.equal(validateOsRemoteInput({ action: 'mouse_wheel', deltaY: 'bad' }), null);
    assert.equal(validateOsRemoteInput({ action: 'key_press', key: 'Escape', ctrlKey: true }), null);
    assert.equal(validateOsRemoteInput({ action: 'key_press', key: '\n' }), null);
    assert.equal(validateOsRemoteInput({ action: 'type_string', text: '\r\n\x00' }), null);

    const cleanClick = validateOsRemoteInput({
      action: 'mouse_down',
      x: 1.5,
      y: -0.2,
      button: 'right',
      injectedProp: 'evil'
    });
    assert.deepEqual(cleanClick, { action: 'mouse_down', x: 1, y: 0, button: 'right' });

    const cleanText = validateOsRemoteInput({
      action: 'type_string',
      text: "hello\r\nworld",
      extra: 123
    });
    assert.deepEqual(cleanText, { action: 'type_string', text: 'helloworld' });
  });

  await t.test('Server OS Remote Input Authorization: owner-only default + explicit host kill-switch/opt-in', () => {
    const ownerRoom = { userId: 'user-owner-1' };
    assert.equal(canSpectatorSendRemoteInput(ownerRoom, { id: 'user-owner-1' }), true, 'Owner companion allowed by default');
    assert.equal(canSpectatorSendRemoteInput(ownerRoom, { id: 'user-stranger-2' }), false, 'Non-owner denied by default');
    assert.equal(canSpectatorSendRemoteInput(ownerRoom, null), false, 'Unauthenticated denied');

    const killedRoom = { userId: 'user-owner-1', remoteControlAllowed: false };
    assert.equal(canSpectatorSendRemoteInput(killedRoom, { id: 'user-owner-1' }), false, 'Host kill-switch blocks even owner');

    const optedInRoom = { userId: 'user-owner-1', remoteControlAllowed: true };
    assert.equal(canSpectatorSendRemoteInput(optedInRoom, { id: 'user-helper-3' }), true, 'Explicit host opt-in allows helper');
  });

  await t.test('Auth Security: verifySubscriberEligibility rejects query-string JWTs without headers/cookies', async () => {
    const fakeReq = {
      url: '/ws?roomId=user_test&authToken=leaked_jwt_in_url&refreshToken=leaked_refresh',
      headers: {},
      cookies: {},
      query: { authToken: 'leaked_jwt_in_url', refreshToken: 'leaked_refresh' }
    };
    const result = await verifySubscriberEligibility(fakeReq);
    assert.equal(result.ok, false, 'Query-string JWT must not authenticate');
    assert.equal(result.reason, 'auth_required');
  });

  await t.test('Launcher Handoff Security: /download/stealth never embeds raw auth or refresh tokens in launcher scripts', () => {
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.equal(serverSource.includes('targetUrl += `&authToken='), false, 'Must not put authToken in URL query string');
    assert.equal(serverSource.includes('targetUrl += `&refreshToken='), false, 'Must not put refreshToken in URL query string');
    assert.equal(serverSource.includes('hashParts.push(`authToken='), false, 'Must not embed raw authToken in downloaded launcher script');
    assert.equal(serverSource.includes('hashParts.push(`refreshToken='), false, 'Must not embed raw refreshToken in downloaded launcher script');

    const authJsSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'auth.js'), 'utf8');
    assert.ok(authJsSource.includes("cleanHash.replace(/^#/, '')"), 'auth.js must still scrub any legacy URL fragment tokens cleanly');
  });

  await t.test('Stealth Zero-Dialog Shield & Manual Solve Capture: zero native alert/confirm/prompt calls and live transcript priority', () => {
    const publicDir = path.join(__dirname, '..', 'public');
    const filesToGuard = ['live.html', 'recruiter.html', 'app.js', 'auth.js'];
    for (const file of filesToGuard) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.equal(/(?<![.\w])alert\s*\(/.test(content), false, `${file} must NEVER call native alert() (leaks outside WDA_EXCLUDEFROMCAPTURE)`);
      assert.equal(/(?<![.\w])confirm\s*\(/.test(content), false, `${file} must NEVER call native confirm()`);
      assert.equal(/(?<![.\w])prompt\s*\(\s*['"`]/.test(content), false, `${file} must NEVER call native prompt()`);
    }

    const authJs = fs.readFileSync(path.join(publicDir, 'auth.js'), 'utf8');
    assert.ok(authJs.includes('window.showStealthToast = showStealthToast'), 'auth.js must expose in-DOM stealth toast');
    assert.ok(authJs.includes('window.alert = function'), 'auth.js must trap window.alert into stealth toast');

    const liveHtml = fs.readFileSync(path.join(publicDir, 'live.html'), 'utf8');
    assert.ok(liveHtml.includes('latestLiveTranscript = activeDisplay'), 'live.html must capture latestLiveTranscript on every incoming transcript');
    assert.ok(liveHtml.includes("activeGenerationMode !== 'manual'"), 'live.html must NOT auto-wipe spoken speech after 3.5s silence in Manual Mode');
    assert.ok(liveHtml.includes('qaLiveSpeechText ? qaLiveSpeechText.textContent'), 'Solve must read textContent instead of layout-dependent innerText');

    for (const overlayPath of ['stealth-overlay.js', path.join('stealth-package', 'stealth-overlay.js')]) {
      const fullOverlayPath = path.join(__dirname, '..', overlayPath);
      if (overlayPath.startsWith('stealth-package') && !fs.existsSync(fullOverlayPath)) continue;
      const overlaySrc = fs.readFileSync(fullOverlayPath, 'utf8');
      assert.ok(overlaySrc.includes('window.alert = function'), `${overlayPath} must override window.alert at Electron dom-ready`);
      assert.ok(overlaySrc.includes('window.prompt = function'), `${overlayPath} must override window.prompt at Electron dom-ready`);
    }
  });

  await t.test('Batch 2 Critical Security Hardening: Twilio signature, signed stream tokens, /api/diagnostic lockdown, CSRF fail-closed, HSTS, cross-user hangup prevention & per-user billing lock', async () => {
    const http = require('node:http');
    const {
      app,
      activeTelecomCalls,
      computeTwilioSignature,
      createTelecomStreamToken,
      verifyTelecomStreamToken,
      withUserBillingLock
    } = require('../server.js');

    const srv = http.createServer(app);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const prevTwilioAuth = process.env.TWILIO_AUTH_TOKEN;

    try {
      // 1. /api/diagnostic must return 404 to unauthenticated callers (no Deepgram DoS, no key prefix leak)
      const diagRes = await fetch(`${baseUrl}/api/diagnostic`);
      assert.equal(diagRes.status, 404, '/api/diagnostic must return 404 to non-admins');

      // 2. HSTS header set on HTTPS proxy requests
      const hstsRes = await fetch(`${baseUrl}/healthz`, {
        headers: { 'x-forwarded-proto': 'https' }
      });
      assert.equal(hstsRes.status, 200);
      assert.ok(
        (hstsRes.headers.get('strict-transport-security') || '').includes('max-age=31536000'),
        'Must emit Strict-Transport-Security over HTTPS'
      );

      // 3. CSRF middleware must fail closed on cookie-authenticated POST missing Origin/Referer and Bearer
      const csrfBlockedRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Cookie: 'auth_token=fake_session_cookie'
        }
      });
      assert.equal(csrfBlockedRes.status, 403, 'Cookie-authenticated POST missing Origin/Referer must be blocked by CSRF guard');

      // Same cookie-authenticated POST with valid same-origin Origin header must pass CSRF guard
      const csrfAllowedRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Cookie: 'auth_token=fake_session_cookie',
          Origin: baseUrl
        }
      });
      assert.equal(csrfAllowedRes.status, 200, 'Same-origin POST with matching Origin must pass CSRF guard');

      // 4. Twilio X-Twilio-Signature validation blocks forged webhooks and accepts valid HMAC-SHA1 signatures
      process.env.TWILIO_AUTH_TOKEN = 'test_twilio_secret_token_987654';
      const forgedTwilioRes = await fetch(`${baseUrl}/api/twilio/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'CallSid=CA_forged_1&CallStatus=completed'
      });
      assert.equal(forgedTwilioRes.status, 403, 'Unsigned Twilio webhook must be rejected with 403 when TWILIO_AUTH_TOKEN is configured');

      const statusUrl = `${baseUrl}/api/twilio/status`;
      const validParams = { CallSid: 'CA_valid_1', CallStatus: 'ringing' };
      const validSig = computeTwilioSignature(process.env.TWILIO_AUTH_TOKEN, statusUrl, validParams);
      const validTwilioRes = await fetch(statusUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-twilio-signature': validSig
        },
        body: new URLSearchParams(validParams).toString()
      });
      assert.equal(validTwilioRes.status, 200, 'Validly signed Twilio webhook must succeed');

      // 5. Signed Twilio Media Stream tokens reject tampering, wrong roomId, and expiry
      const validStreamTok = createTelecomStreamToken('recruiter_room_alpha', 60000);
      assert.ok(validStreamTok.includes('.'), 'Stream token must be formatted as exp.sig');
      assert.equal(verifyTelecomStreamToken(validStreamTok, 'recruiter_room_alpha'), true);
      assert.equal(verifyTelecomStreamToken(validStreamTok, 'recruiter_room_beta'), false, 'Stream token must be bound to exact roomId');
      assert.equal(verifyTelecomStreamToken(`${validStreamTok}tamper`, 'recruiter_room_alpha'), false, 'Tampered stream token must fail');
      const expiredStreamTok = createTelecomStreamToken('recruiter_room_alpha', -1000);
      assert.equal(verifyTelecomStreamToken(expiredStreamTok, 'recruiter_room_alpha'), false, 'Expired stream token must fail');

      // 6. /api/telecom/hangup must NEVER fall back to hanging up another user's active call when callControlId is omitted
      activeTelecomCalls.set('CA_victim_call_1', {
        callControlId: 'CA_victim_call_1',
        roomId: 'recruiter_victim_room',
        userId: '00000000-0000-4000-8000-000000000099',
        status: 'in-progress'
      });
      await fetch(`${baseUrl}/api/telecom/hangup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({})
      });
      assert.equal(activeTelecomCalls.has('CA_victim_call_1'), true, 'Empty hangup payload must NOT terminate another user active call');

      // 7. Shared per-user billing mutex serializes overlapping async read-modify-write tasks cleanly
      const order = [];
      let balance = 100;
      await Promise.all([
        withUserBillingLock('user_lock_test', async () => {
          const snapshot = balance;
          order.push('t1_start');
          await new Promise(r => setTimeout(r, 25));
          balance = snapshot + 60;
          order.push('t1_end');
        }),
        withUserBillingLock('user_lock_test', async () => {
          const snapshot = balance;
          order.push('t2_start');
          await new Promise(r => setTimeout(r, 10));
          balance = snapshot - 10;
          order.push('t2_end');
        })
      ]);
      assert.deepEqual(order, ['t1_start', 't1_end', 't2_start', 't2_end'], 'Per-user billing lock must serialize concurrent mutations');
      assert.equal(balance, 150, 'Serialized read-modify-write must preserve both credit (+60) and deduction (-10) with zero lost update');
    } finally {
      activeTelecomCalls.delete('CA_victim_call_1');
      if (prevTwilioAuth === undefined) delete process.env.TWILIO_AUTH_TOKEN;
      else process.env.TWILIO_AUTH_TOKEN = prevTwilioAuth;
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  await t.test('API Data Minimization & Cookie-Only Auth Hardening: zero raw tokens, processor IDs, Twilio SIDs, or stack inventory leaks', async () => {
    const http = require('node:http');
    const {
      app,
      formatPublicUser,
      formatPublicSubscription
    } = require('../server.js');

    // 1. Allowlist DTO serializers strip sensitive Supabase metadata & payment processor IDs
    const rawUser = {
      id: 'b577f203-5a85-4597-8a39-28c3b96e83bd',
      email: 'candidate@example.com',
      app_metadata: { provider: 'google' },
      identities: [{ provider_id: '123456' }],
      user_metadata: {
        full_name: 'Jane Doe',
        avatar_url: 'https://example.com/a.png',
        candidate_phone: '+14155551234',
        phone_verified: true,
        compliance_certified: true,
        compliance_ip: '70.123.77.99',
        candidate_context: 'PRIVATE RESUME CONTENT'
      }
    };
    const publicUser = formatPublicUser(rawUser, { requiresPhoneVerification: false });
    assert.equal(publicUser.email, 'candidate@example.com');
    assert.equal(publicUser.complianceCertified, true);
    assert.equal('user_metadata' in publicUser, false);
    assert.equal('app_metadata' in publicUser, false);
    assert.equal('compliance_ip' in publicUser, false);
    assert.equal('candidate_context' in publicUser, false);
    assert.equal('token' in publicUser, false);
    assert.equal('refreshToken' in publicUser, false);

    const rawSub = {
      id: '80c66b91-93b2-469e-9a93-a47b86179044',
      user_id: 'b577f203-5a85-4597-8a39-28c3b96e83bd',
      plan_tier: 'pro',
      minutes_balance: 270,
      minutes_interview: 240,
      minutes_recruiter: 30,
      minutes_practice: 0,
      total_minutes_granted: 270,
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      is_active: true,
      stripe_customer_id: 'cus_secret123',
      stripe_subscription_id: 'sub_secret123',
      dodo_customer_id: 'cus_secret123',
      dodo_subscription_id: 'sub_secret123',
      dodo_payment_id: 'pay_secret123',
      unbilled_seconds: 12,
      created_at: '2026-11-22T20:28:09.056404+00:00',
      updated_at: '2026-12-06T20:44:16.27+00:00'
    };
    const publicSub = formatPublicSubscription(rawSub);
    assert.equal(publicSub.planTier, 'pro');
    assert.equal(publicSub.minutesBalance, 270);
    assert.equal(publicSub.hasPaymentProfile, true);
    assert.equal(publicSub.isPersisted, true);
    for (const forbidden of ['id', 'user_id', 'dodoCustomerId', 'dodoPaymentId', 'dodoSubscriptionId', 'dodo_customer_id', 'dodo_payment_id', 'dodo_subscription_id', 'stripe_customer_id', 'stripe_subscription_id', 'unbilledSeconds', 'unbilled_seconds', 'createdAt', 'updatedAt']) {
      assert.equal(forbidden in publicSub, false, `Public subscription DTO must NOT expose ${forbidden}`);
    }

    // 2. Live HTTP check: /api/status hides stack & Twilio DID, and X-Powered-By is disabled
    const srv = http.createServer(app);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    try {
      const statusRes = await fetch(`${baseUrl}/api/status`);
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.headers.get('x-powered-by'), null, 'X-Powered-By header must be disabled');
      const statusBody = await statusRes.json();
      assert.equal(statusBody.ok, true);
      assert.equal(typeof statusBody.ready, 'boolean');
      assert.equal('twilioNumber' in statusBody, false, '/api/status must NOT leak Twilio DID');
      assert.equal('redisConnected' in statusBody, false, '/api/status must NOT leak internal stack state');
      assert.equal('deepgramConfigured' in statusBody, false, '/api/status must NOT leak provider inventory');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    // 3. Static verification: no localStorage token storage in auth.js, no query-string admin tokens, no raw Twilio object dump
    const authJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'auth.js'), 'utf8');
    assert.equal(authJs.includes("localStorage.setItem('planck_auth_token'"), false, 'auth.js must never write auth tokens to localStorage');
    assert.equal(authJs.includes("localStorage.setItem('planck_refresh_token'"), false, 'auth.js must never write refresh tokens to localStorage');
    assert.equal(authJs.includes('JSON.stringify({ token:'), false, 'auth.js must never send raw tokens in POST JSON bodies');

    const adminSrc = fs.readFileSync(path.join(__dirname, '..', 'admin_service.js'), 'utf8');
    assert.equal(adminSrc.includes('req.query?.authToken'), false, 'admin_service.js must reject query-string authToken');
    assert.equal(adminSrc.includes('req.query?.refreshToken'), false, 'admin_service.js must reject query-string refreshToken');

    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.equal(serverSrc.includes('data: twilioData'), false, '/api/telecom/outbound must NOT return raw Twilio call object with account_sid');
  });
});
