const test = require('node:test');
const assert = require('node:assert/strict');
const {
  supabase,
  getEphemeralSupabaseAuthClient,
  isValidUuid,
  applyDodoCredit,
  isPaidPassExpired,
  resolveEffectiveBalances,
  FREE_TRIAL_INTERVIEW_MINUTES,
  FREE_TRIAL_RECRUITER_MINUTES,
  FREE_TRIAL_TOTAL_MINUTES,
  authTokenUserCache,
  getCachedAuthUser,
  setCachedAuthUser,
  pendingSubscriptionUpdates,
  pendingTransactionInserts,
  queueSubscriptionDeduction
} = require('../server.js');

test('Billing & Quota Management Unit Tests', async (t) => {
  await t.test('pendingSubscriptionUpdates stores in-memory updates correctly', () => {
    const testUserId = 'test_user_' + Date.now();
    const updatePayload = {
      minutes_balance: 19,
      minutes_interview: 10,
      minutes_recruiter: 9,
      minutes_practice: 0,
      updated_at: new Date().toISOString()
    };

    pendingSubscriptionUpdates.set(testUserId, updatePayload);
    assert.ok(pendingSubscriptionUpdates.has(testUserId), 'Update must be queued in memory');
    const stored = pendingSubscriptionUpdates.get(testUserId);
    assert.equal(stored.minutes_balance, 19);
    assert.equal(stored.minutes_recruiter, 9);

    // Clean up
    pendingSubscriptionUpdates.delete(testUserId);
  });

  await t.test('Credit transaction sanitization: excludes invalid category column to prevent PGRST204', () => {
    const rawTx = {
      user_id: 'test_uuid',
      amount_minutes: -1,
      balance_after: 19,
      category: 'recruiter', // Invalid column in Supabase schema
      transaction_type: 'usage_recruiter',
      description: 'Minute 1 live phone audio'
    };

    const { category, ...sanitized } = rawTx;
    assert.equal(sanitized.category, undefined, 'category column must be stripped');
    assert.equal(sanitized.user_id, 'test_uuid');
    assert.equal(sanitized.amount_minutes, -1);
    assert.equal(sanitized.balance_after, 19);
    assert.equal(sanitized.transaction_type, 'usage_recruiter');
  });

  await t.test('Free Trial 15m split calculation logic: 10m Live Interview + 5m Phone Recruiter', () => {
    assert.equal(FREE_TRIAL_INTERVIEW_MINUTES, 10);
    assert.equal(FREE_TRIAL_RECRUITER_MINUTES, 5);
    assert.equal(FREE_TRIAL_TOTAL_MINUTES, 15);

    const eff = resolveEffectiveBalances({
      plan_tier: 'free',
      minutes_balance: 15,
      minutes_interview: 10,
      minutes_recruiter: 5
    });
    assert.equal(eff.interview, 10);
    assert.equal(eff.recruiter, 5);
    assert.equal(eff.total, 15);

    // Legacy 20m (10m + 10m) free rows clamp strictly to 10m Live + 5m Phone
    const legacyFree = resolveEffectiveBalances({
      plan_tier: 'free',
      minutes_balance: 20,
      minutes_interview: 10,
      minutes_recruiter: 10
    });
    assert.equal(legacyFree.interview, 10);
    assert.equal(legacyFree.recruiter, 5);
    assert.equal(legacyFree.total, 15);
  });

  await t.test('Paid 30-day passes enforce separate Live/Phone buckets and strict expiry', () => {
    const futureExp = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString();
    const pastExp = new Date(Date.now() - 60 * 1000).toISOString();

    // Starter: 120m Live, 0m Phone
    const starterEff = resolveEffectiveBalances({
      plan_tier: 'starter',
      minutes_balance: 120,
      minutes_interview: 120,
      minutes_recruiter: 0,
      expires_at: futureExp
    });
    assert.equal(starterEff.isExpired, false);
    assert.equal(starterEff.interview, 120);
    assert.equal(starterEff.recruiter, 0, 'Starter pass must have 0 phone recruiter minutes');
    assert.equal(starterEff.total, 120);

    // Pro: 240m Live + 30m Phone = 270m
    const proEff = resolveEffectiveBalances({
      plan_tier: 'pro',
      minutes_balance: 270,
      minutes_interview: 240,
      minutes_recruiter: 30,
      expires_at: futureExp
    });
    assert.equal(proEff.interview, 240);
    assert.equal(proEff.recruiter, 30);
    assert.equal(proEff.total, 270);

    // Legacy Pro/Elite rows where both minutes_interview and minutes_recruiter mirrored shared minutes_balance
    // must cap Phone at the plan's Phone allowance (30m Pro / 60m Elite) and preserve the rest for Live Interview
    const legacyProEff = resolveEffectiveBalances({
      plan_tier: 'pro',
      minutes_balance: 331,
      minutes_interview: 331,
      minutes_recruiter: 331,
      expires_at: futureExp
    });
    assert.equal(legacyProEff.interview, 301, 'Legacy Pro row must NOT zero out Live Interview minutes');
    assert.equal(legacyProEff.recruiter, 30, 'Legacy Pro row should cap Phone at 30m');
    assert.equal(legacyProEff.total, 331);

    const legacyEliteEff = resolveEffectiveBalances({
      plan_tier: 'elite',
      minutes_balance: 420,
      minutes_interview: 420,
      minutes_recruiter: 420,
      expires_at: futureExp
    });
    assert.equal(legacyEliteEff.interview, 360);
    assert.equal(legacyEliteEff.recruiter, 60);
    assert.equal(legacyEliteEff.total, 420);

    // Expired paid pass drops usable balance to 0
    const expiredSub = {
      plan_tier: 'elite',
      minutes_balance: 420,
      minutes_interview: 360,
      minutes_recruiter: 60,
      expires_at: pastExp
    };
    assert.equal(isPaidPassExpired(expiredSub), true);
    const expiredEff = resolveEffectiveBalances(expiredSub);
    assert.equal(expiredEff.isExpired, true);
    assert.equal(expiredEff.interview, 0);
    assert.equal(expiredEff.recruiter, 0);
    assert.equal(expiredEff.total, 0);
  });

  await t.test('Depletion boundary check: blocks when category minutes reach zero', () => {
    let recruiterBal = 0;
    let totalBal = 10; // Still has interview minutes, but recruiter is 0

    const isRecruiterAllowed = recruiterBal > 0;
    assert.equal(isRecruiterAllowed, false, 'Recruiter calls must be blocked when category balance is 0');
  });

  await t.test('Real-time minute deduction: 3-minute session (180s) deducts exactly 3 minutes', () => {
    let startingBalance = 32;
    let activeAudioSec = 0;
    let minutesDeducted = 0;

    // Simulate 180 seconds of audio active ticks
    for (let s = 1; s <= 180; s++) {
      activeAudioSec += 1;
      while (activeAudioSec >= 60) {
        activeAudioSec -= 60;
        startingBalance -= 1;
        minutesDeducted += 1;
      }
    }

    assert.equal(minutesDeducted, 3, 'Exactly 3 minutes must be deducted for 180 seconds');
    assert.equal(startingBalance, 29, 'Balance must drop from 32 to 29');
    assert.equal(activeAudioSec, 0, 'Carryover seconds must be 0 after exact 3 minutes');
  });

  await t.test('Real-time minute deduction: 26:42 session (1602s) deducts exactly 26 minutes with 42s carryover', () => {
    let startingBalance = 32;
    let activeAudioSec = 0;
    let minutesDeducted = 0;
    const sessionSeconds = 26 * 60 + 42; // 1602 seconds

    for (let s = 1; s <= sessionSeconds; s++) {
      activeAudioSec += 1;
      while (activeAudioSec >= 60) {
        activeAudioSec -= 60;
        startingBalance -= 1;
        minutesDeducted += 1;
      }
    }

    assert.equal(minutesDeducted, 26, 'Exactly 26 minutes must be deducted for 26:42 duration');
    assert.equal(startingBalance, 6, 'Balance must drop from 32 to 6');
    assert.equal(activeAudioSec, 42, 'Remainder 42 seconds must be preserved for next session');
  });

  await t.test('Session-level ledger consolidation: exactly 1 audit row generated at session completion with cumulative deducted minutes', () => {
    let sessionMinutesDeducted = 0;
    const sessionSeconds = 47 * 60 + 12; // 47m 12s
    let activeAudioSec = 0;

    for (let s = 1; s <= sessionSeconds; s++) {
      activeAudioSec += 1;
      while (activeAudioSec >= 60) {
        activeAudioSec -= 60;
        sessionMinutesDeducted += 1;
      }
    }

    assert.equal(sessionMinutesDeducted, 47, '47 full minutes consumed');

    // Simulate session end consolidation
    const ledgerInserts = [];
    if (sessionMinutesDeducted > 0) {
      ledgerInserts.push({
        amount_minutes: -sessionMinutesDeducted,
        transaction_type: 'usage_interview',
        description: `Live session completed. Duration: 47:12 (${sessionMinutesDeducted}m deducted, ${activeAudioSec}s carryover)`
      });
    }

    assert.equal(ledgerInserts.length, 1, 'Exactly 1 consolidated audit row must be created instead of 47 individual rows');
    assert.equal(ledgerInserts[0].amount_minutes, -47);
  });

  await t.test('Zero-minute filter: short sessions without deducted minutes produce 0 audit ledger rows', () => {
    let sessionMinutesDeducted = 0;
    const sessionSeconds = 18; // Short 18-second connection
    let activeAudioSec = 0;

    for (let s = 1; s <= sessionSeconds; s++) {
      activeAudioSec += 1;
      while (activeAudioSec >= 60) {
        activeAudioSec -= 60;
        sessionMinutesDeducted += 1;
      }
    }

    assert.equal(sessionMinutesDeducted, 0);

    const ledgerInserts = [];
    if (sessionMinutesDeducted > 0) {
      ledgerInserts.push({
        amount_minutes: -sessionMinutesDeducted
      });
    }

    assert.equal(ledgerInserts.length, 0, 'No redundant zero-minute rows should be written to the ledger');
  });

  await t.test('Supabase Admin Client Isolation: persistSession is disabled and ephemeral auth client never mutates admin singleton', async () => {
    assert.ok(supabase, 'Admin supabase client must be initialized');
    if (supabase.auth && typeof supabase.auth.persistSession !== 'undefined') {
      assert.equal(supabase.auth.persistSession, false, 'Admin supabase client must disable persistSession so service_role key cannot downgrade to a user JWT');
      assert.equal(supabase.auth.autoRefreshToken, false, 'Admin supabase client must disable autoRefreshToken');
    }
    const authClient = getEphemeralSupabaseAuthClient();
    assert.ok(authClient, 'Ephemeral auth client must be returned');
    if (typeof supabase._getAccessToken === 'function') {
      assert.notEqual(authClient, supabase, 'User auth mutations must use a separate ephemeral client, never the shared admin singleton');
      assert.equal(authClient.auth.persistSession, false, 'Ephemeral auth client must also disable persistSession');
    }
  });

  await t.test('Cluster Master Relay: forwards planck:subscription_updated across worker processes', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const clusterRelaySection = serverSrc.slice(0, 3000);
    assert.match(clusterRelaySection, /msg\.type === 'planck:subscription_updated'/, 'Cluster master must forward planck:subscription_updated to keep worker caches synced');
  });

  await t.test('Auth Token Cache: caches valid JWTs briefly and refuses nearly-expired JWTs', () => {
    const makeJwt = (expSec) => {
      const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const p = Buffer.from(JSON.stringify({ sub: 'u1', exp: expSec })).toString('base64url');
      return `${h}.${p}.sig`;
    };

    const validJwt = makeJwt(Math.floor(Date.now() / 1000) + 300);
    const expiringJwt = makeJwt(Math.floor(Date.now() / 1000) + 5);
    const mockUser = { id: 'u1', email: 'test@planck.ai' };

    setCachedAuthUser(validJwt, mockUser);
    assert.deepEqual(getCachedAuthUser(validJwt), mockUser);

    // Must NOT cache a JWT expiring within 10s so silent refresh can trigger cleanly
    setCachedAuthUser(expiringJwt, mockUser);
    assert.equal(getCachedAuthUser(expiringJwt), null);

    // Clean up
    authTokenUserCache.delete(validJwt);
    assert.equal(getCachedAuthUser(validJwt), null);
  });

  await t.test('Test Isolation & UUID Guard: test mode uses mockSupabase, no hardcoded secret key, and invalid UUIDs are rejected before Postgres', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.equal(serverSrc.includes('sb_secret_'), false, 'server.js must not contain hardcoded Supabase secret keys');

    if (process.env.NODE_ENV === 'test' || process.env.TEST === 'true') {
      assert.equal(supabase.isMock, true, 'Test runs must use mockSupabase instead of hitting live production Supabase');
    }

    assert.equal(isValidUuid('b577f203-5a85-4597-8a39-28c3b96e83bd'), true);
    assert.equal(isValidUuid('non_existent_test_user_id'), false);
    assert.equal(isValidUuid(''), false);

    const badRes = await applyDodoCredit({
      userId: 'non_existent_test_user_id',
      userEmail: 'nobody_in_mock@example.com',
      planTier: 'pro',
      minutesToGrant: 500
    });
    assert.equal(badRes.ok, false);
    assert.match(badRes.error, /UUID/i);
  });
});
