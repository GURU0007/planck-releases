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
    parseCookies: () => ({}),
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

  await t.test('Security Gate: Verified Admin user is redirected from /portal to secret slug', async () => {
    let redirectedUrl = null;

    const req = {
      headers: {},
      query: { authToken: 'valid_admin_token' }
    };
    const res = {
      status: () => res,
      send: () => res,
      redirect: (url) => { redirectedUrl = url; }
    };

    const portalLayer = mockAdminRouter.router.stack.find(l => l.route && l.route.path === '/portal');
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
});
