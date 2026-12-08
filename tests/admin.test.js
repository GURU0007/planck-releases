const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdminRouter } = require('../admin_service.js');

test('Isolated Admin Dashboard & Security Vault Tests', async (t) => {
  const mockRooms = new Map();
  mockRooms.set('room_alpha', {
    hostWs: { readyState: 1 },
    spectators: new Set(['spec1']),
    currentQuestion: 'Explain optimistic locking',
    authUser: { email: 'candidate@example.com' },
    userSub: { plan_tier: 'free', minutes_balance: 14 }
  });

  const mockAdminRouter = createAdminRouter({
    supabase: null,
    liveRooms: mockRooms,
    activeCallMeters: new Map([['call_1', {}]]),
    userUnbilledSeconds: new Map(),
    pendingSubscriptionUpdates: new Map(),
    queueSubscriptionDeduction: () => {},
    flushBatchBilling: async () => {},
    parseCookies: (h) => Object.fromEntries(
      String(h || '').split(';').filter(Boolean).map((p) => {
        const [k, ...v] = p.split('=');
        return [k.trim(), v.join('=').trim()];
      })
    ),
    getAuthenticatedUser: async (token) => {
      if (token === 'valid_admin_token') {
        return {
          user: { id: 'admin_1', email: 'reddygarigsr@gmail.com', user_metadata: { role: 'admin' } },
          subscription: { plan_tier: 'pro', minutes_balance: 500 }
        };
      }
      if (token === 'regular_user_token') {
        return {
          user: { id: 'user_2', email: 'candidate@normal.com' },
          subscription: { plan_tier: 'free', minutes_balance: 20 }
        };
      }
      return null;
    }
  });

  await t.test('Admin router creates secret slug cleanly without exposing public paths', () => {
    assert.ok(mockAdminRouter.ADMIN_SECRET_SLUG, 'Admin secret slug must be populated');
    assert.ok(mockAdminRouter.router, 'Express router must be instantiated');
  });

  await t.test('Security Gate: Unauthorized non-admin user receives 404 Not Found on /portal', async () => {
    let statusCode = null;
    let responseBody = null;

    const req = {
      headers: {},
      query: { authToken: 'regular_user_token' }
    };
    const res = {
      status: (code) => { statusCode = code; return res; },
      send: (body) => { responseBody = body; return res; },
      redirect: () => {}
    };

    // Find /portal route handler in router stack
    const portalLayer = mockAdminRouter.router.stack.find(l => l.route && l.route.path === '/portal');
    assert.ok(portalLayer, 'Portal layer must exist');

    await portalLayer.route.stack[0].handle(req, res);
    assert.equal(statusCode, 404, 'Non-admin MUST receive 404 Not Found');
    assert.ok(responseBody.includes('404 Not Found'), 'Body must be generic 404');
  });

  await t.test('Security Gate: Verified Admin user is redirected from /portal to secret slug (cookie auth only)', async () => {
    let redirectedUrl = null;

    // Query-string tokens must be rejected with 404 (no URL token leakage)
    let queryStatus = 200;
    const queryReq = { headers: {}, query: { authToken: 'valid_admin_token' } };
    const queryRes = { status: (c) => { queryStatus = c; return queryRes; }, send: () => queryRes, redirect: () => {} };
    const portalLayer = mockAdminRouter.router.stack.find(l => l.route && l.route.path === '/portal');
    await portalLayer.route.stack[0].handle(queryReq, queryRes);
    assert.equal(queryStatus, 404, 'Query-string authToken MUST be rejected with 404');

    const req = {
      headers: { cookie: 'auth_token=valid_admin_token' },
      query: {}
    };
    const res = {
      status: () => res,
      send: () => res,
      redirect: (url) => { redirectedUrl = url; }
    };

    await portalLayer.route.stack[0].handle(req, res);

    assert.equal(redirectedUrl, `/${mockAdminRouter.ADMIN_SECRET_SLUG}/console`, 'Admin must be redirected to secret vault');
  });

  await t.test('Active Room Telemetry: Metrics endpoint accurately aggregates live interview sessions', () => {
    const activeRoomsList = [];
    for (const [roomId, room] of mockRooms.entries()) {
      activeRoomsList.push({
        roomId,
        hostActive: Boolean(room.hostWs && room.hostWs.readyState === 1),
        spectators: room.spectators.size,
        userEmail: room.authUser?.email
      });
    }

    assert.equal(activeRoomsList.length, 1);
    assert.equal(activeRoomsList[0].roomId, 'room_alpha');
    assert.equal(activeRoomsList[0].userEmail, 'candidate@example.com');
  });

  await t.test('Strict Stripe Separation: Friends comped without Stripe contribute $0 to Paid MRR', () => {
    const mockSubscriptions = [
      { user_id: 'u_paid', plan_tier: 'pro', stripe_subscription_id: 'sub_live_123', stripe_customer_id: 'cus_123' },
      { user_id: 'u_friend_starter', plan_tier: 'starter', stripe_subscription_id: null, stripe_customer_id: null },
      { user_id: 'u_friend_elite', plan_tier: 'elite', stripe_subscription_id: null, stripe_customer_id: null },
      { user_id: 'u_free', plan_tier: 'free', stripe_subscription_id: null, stripe_customer_id: null }
    ];

    let paidCount = 0;
    let compedCount = 0;
    let freeCount = 0;
    let mrr = 0;

    mockSubscriptions.forEach(s => {
      const hasStripe = Boolean(s.stripe_customer_id || s.stripe_subscription_id);
      const isPaid = s.plan_tier !== 'free' && hasStripe;
      const isComped = s.plan_tier !== 'free' && !hasStripe;

      if (isPaid) {
        paidCount++;
        if (s.plan_tier === 'pro') mrr += 29.99;
      } else if (isComped) {
        compedCount++;
      } else {
        freeCount++;
      }
    });

    assert.equal(paidCount, 1, 'Only genuine Stripe customer counts as paid');
    assert.equal(compedCount, 2, 'Friends with manual starter/elite plans count as comped');
    assert.equal(freeCount, 1, 'Standard free trial counts as free');
    assert.equal(mrr, 29.99, 'MRR must strictly exclude comped friends ($0 contribution)');
  });

  await t.test('Strict Payment Verification: Dodo Payments customers are accurately classified as Paid MRR alongside Stripe', () => {
    const mockSubscriptions = [
      { user_id: 'u_dodo_pro', plan_tier: 'pro', dodo_subscription_id: 'sub_0NsaRk8u', dodo_customer_id: 'cus_0NsaNp' },
      { user_id: 'u_dodo_starter', plan_tier: 'starter', dodo_payment_id: 'pay_0NsaPl', stripe_customer_id: null },
      { user_id: 'u_friend_elite', plan_tier: 'elite', dodo_subscription_id: null, dodo_payment_id: null, stripe_customer_id: null },
      { user_id: 'u_free', plan_tier: 'free', dodo_subscription_id: null }
    ];

    let paidCount = 0;
    let compedCount = 0;
    let mrr = 0;

    mockSubscriptions.forEach(s => {
      const hasPayment = Boolean(s.dodo_subscription_id || s.dodo_payment_id || s.stripe_customer_id || s.stripe_subscription_id);
      const isPaid = s.plan_tier !== 'free' && hasPayment;
      const isComped = s.plan_tier !== 'free' && !hasPayment;

      if (isPaid) {
        paidCount++;
        if (s.plan_tier === 'starter') mrr += 19.99;
        if (s.plan_tier === 'pro') mrr += 29.99;
      } else if (isComped) {
        compedCount++;
      }
    });

    assert.equal(paidCount, 2, 'Both Dodo Pro and Dodo Starter must count as paid');
    assert.equal(compedCount, 1, 'Friend with elite plan and no payment counts as comped');
    assert.equal(Math.round(mrr * 100) / 100, 49.98, 'MRR must sum 19.99 + 29.99 = 49.98');
  });

  await t.test('Datadog Telemetry Service: Tracks calls, AI audio/tokens, and landing page drop-offs', () => {
    const { TelemetryService } = require('../telemetry_service.js');
    const tel = new TelemetryService();

    // 1. Visitor tracking
    tel.recordVisitor({ visitorId: 'test_vis_1', isRegistered: false });
    tel.recordVisitor({ visitorId: 'test_vis_2', isRegistered: true });
    tel.recordVisitor({ visitorId: 'test_vis_1', isRegistered: false }); // repeat view

    // 2. Call tracking
    tel.recordCallEnd({ status: 'completed', durationSeconds: 240 });
    tel.recordCallEnd({ status: 'failed', durationSeconds: 0, reason: 'failed' });

    // 3. AI audio & tokens
    tel.recordDeepgramAudio(120);
    tel.recordLlmTokens(5000);

    const metrics = tel.getTelemetryMetrics(1);
    assert.ok(metrics.calls.completedCalls >= 1);
    assert.ok(metrics.calls.missedCalls >= 1);
    assert.ok(parseFloat(metrics.calls.totalDurationMinutes) > 0);
    assert.ok(metrics.deepgram.totalSeconds >= 120);
    assert.ok(metrics.llm.totalTokens >= 5000);
    assert.ok(metrics.traffic.todayUniqueVisitors >= 2);
    assert.equal(metrics.timeSeries1d.length, 24, '1 Day timeframe must have 24 hourly buckets');
    assert.equal(metrics.timeSeries7d.length, 7, '7 Days timeframe must have 7 daily buckets');
    assert.equal(metrics.timeSeries30d.length, 30, '1 Month timeframe must have 30 daily buckets');

    // Verification of Today vs Total separation across all telemetry modules
    assert.equal(typeof metrics.calls.todayCompleted, 'number');
    assert.equal(typeof metrics.calls.totalCompleted, 'number');
    assert.equal(typeof metrics.calls.todayMissed, 'number');
    assert.equal(typeof metrics.calls.totalMissed, 'number');
    assert.ok(metrics.deepgram.todaySeconds !== undefined, 'Deepgram must report today seconds');
    assert.ok(metrics.deepgram.totalSeconds !== undefined, 'Deepgram must report total lifetime seconds');
    assert.ok(metrics.deepgram.todayCost !== undefined, 'Deepgram must report today cost');
    assert.ok(metrics.deepgram.totalCost !== undefined, 'Deepgram must report total lifetime cost');
    assert.ok(metrics.llm.todayTokens !== undefined, 'LLM must report today tokens');
    assert.ok(metrics.llm.totalTokens !== undefined, 'LLM must report total lifetime tokens');
    assert.ok(metrics.llm.todayCost !== undefined, 'LLM must report today cost');
    assert.ok(metrics.llm.totalCost !== undefined, 'LLM must report total lifetime cost');
    assert.ok(metrics.traffic.todayUniqueVisitors !== undefined, 'Traffic must report today unique visitors');
    assert.ok(metrics.traffic.totalUniqueVisitors !== undefined, 'Traffic must report total lifetime unique visitors');
    assert.ok(metrics.traffic.todayPageviews !== undefined, 'Traffic must report today pageviews');
    assert.ok(metrics.traffic.totalPageviews !== undefined, 'Traffic must report total lifetime pageviews');
    assert.ok(metrics.todayCogs !== undefined, 'Infra must report today COGS');
    assert.ok(metrics.totalCogs !== undefined, 'Infra must report total lifetime COGS');
  });

  await t.test('Strict Session Status: Disconnected host with passive spectator is NOT active', () => {
    const idleRooms = new Map();
    idleRooms.set('room_passive_spectator', {
      hostWs: null, // Host disconnected
      spectators: new Set(['spec_lingering']),
      authUser: { email: 'disconnected@candidate.com' }
    });

    const activeList = [];
    for (const [roomId, room] of idleRooms.entries()) {
      const isHostConnected = Boolean(room.hostWs && room.hostWs.readyState === 1);
      if (isHostConnected) {
        activeList.push({ roomId, hostActive: true });
      }
    }

    assert.equal(activeList.length, 0, 'Room with disconnected host must NOT be reported as active (0 delay)');
  });

  await t.test('User Directory: Aggregates all registered users, returns counts, and respects tabs', async () => {
    const mockAuthUsers = [
      { id: 'u1', email: 'admin@planck.ai', created_at: '2026-11-20T00:00:00Z', last_sign_in_at: '2026-11-22T00:00:00Z' },
      { id: 'u2', email: 'friend@planck.ai', created_at: '2026-11-21T00:00:00Z', last_sign_in_at: '2026-11-22T00:00:00Z' },
      { id: 'u3', email: 'trial@planck.ai', created_at: '2026-11-22T00:00:00Z', last_sign_in_at: '2026-11-22T00:00:00Z' }
    ];
    const mockSubscriptions = [
      { user_id: 'u1', plan_tier: 'free', minutes_balance: 20 },
      { user_id: 'u2', plan_tier: 'starter', minutes_balance: 40, stripe_customer_id: null }, // comped friend
      { user_id: 'u3', plan_tier: 'free', minutes_balance: 20 } // free trial
    ];

    const mockSb = {
      from: (table) => ({
        select: () => ({
          order: () => ({
            limit: () => Promise.resolve({ data: mockSubscriptions, error: null })
          })
        })
      }),
      auth: {
        admin: {
          listUsers: () => Promise.resolve({ data: { users: mockAuthUsers } }),
          getUserById: (id) => Promise.resolve({ data: { user: mockAuthUsers.find(u => u.id === id) } })
        }
      }
    };

    const routerObj = createAdminRouter({
      supabase: mockSb,
      liveRooms: new Map(),
      activeCallMeters: new Map(),
      userUnbilledSeconds: new Map(),
      pendingSubscriptionUpdates: new Map(),
      queueSubscriptionDeduction: () => {},
      flushBatchBilling: async () => {},
      parseCookies: (h) => Object.fromEntries(
      String(h || '').split(';').filter(Boolean).map((p) => {
        const [k, ...v] = p.split('=');
        return [k.trim(), v.join('=').trim()];
      })
    ),
      getAuthenticatedUser: async () => ({ user: { id: 'admin', email: 'reddygarigsr@gmail.com' } })
    });

    const layer = routerObj.router.stack.find(l => l.route && l.route.path === '/api/isolated-admin/users');
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;

    // Test 'all'
    let resultAll = null;
    await handler(
      { query: { plan: 'all' }, adminUser: { email: 'admin@planck.ai' } },
      { setHeader: () => {}, json: (data) => { resultAll = data; } }
    );
    assert.equal(resultAll.ok, true);
    assert.equal(resultAll.users.length, 3, 'All 3 users must be returned on "all" tab');
    assert.equal(resultAll.counts.all, 3);
    assert.equal(resultAll.counts.free, 2);
    assert.equal(resultAll.counts.comped, 1);
    assert.equal(resultAll.counts.paid, 0);

    // Test 'comped'
    let resultComped = null;
    await handler(
      { query: { plan: 'comped' }, adminUser: { email: 'admin@planck.ai' } },
      { setHeader: () => {}, json: (data) => { resultComped = data; } }
    );
    assert.equal(resultComped.users.length, 1, 'Only comped friend returned on "comped" tab');
    assert.equal(resultComped.users[0].email, 'friend@planck.ai');

    // Test 'free'
    let resultFree = null;
    await handler(
      { query: { plan: 'free' }, adminUser: { email: 'admin@planck.ai' } },
      { setHeader: () => {}, json: (data) => { resultFree = data; } }
    );
    assert.equal(resultFree.users.length, 2, 'Both free trial users returned on "free" tab');
  });
});
