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
});
