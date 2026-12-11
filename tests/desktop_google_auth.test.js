const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { app, desktopHandoffBinding, desktopHandoffCode } = require('../server.js');

test('Desktop (Stealth) Google Sign-In Handoff (browser confirm + desktop polling)', async (t) => {
  let serverInstance = null;
  let baseUrl = '';
  let origin = '';

  t.before(async () => {
    await new Promise((resolve) => {
      serverInstance = http.createServer(app);
      serverInstance.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
        origin = baseUrl;
        resolve();
      });
    });
  });

  t.after(async () => {
    if (serverInstance) await new Promise((resolve) => serverInstance.close(resolve));
  });

  const postJson = (path, body) => fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(body || {})
  });

  // Simulates the user's browser (holding Google session cookies) confirming the code
  const confirmInBrowser = (binding, cookie = 'auth_token=fake_access; refresh_token=fake_refresh', extraHeaders = {}) =>
    fetch(`${baseUrl}/auth/desktop-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: origin, ...extraHeaders },
      body: `b=${encodeURIComponent(binding)}`,
      redirect: 'manual'
    });

  async function startHandoff() {
    const res = await postJson('/api/auth/desktop/google/start');
    assert.equal(res.status, 200);
    return res.json();
  }

  await t.test('start returns secret, matching display code, and a browser URL that never contains the secret', async () => {
    const data = await startHandoff();
    const binding = desktopHandoffBinding(data.secret);
    assert.equal(new URL(data.url).searchParams.get('next'), `/auth/desktop-complete?b=${binding}`);
    assert.ok(!data.url.includes(data.secret));
    assert.match(data.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(data.code, desktopHandoffCode(binding));
  });

  await t.test('poll stays pending until the browser confirms', async () => {
    const { secret } = await startHandoff();
    const res = await postJson('/api/auth/desktop/google/poll', { secret });
    assert.equal(res.status, 202);
    assert.equal((await res.json()).pending, true);
  });

  await t.test('browser confirm page shows the same code; rejects missing session or bad binding', async () => {
    const { secret, code } = await startHandoff();
    const binding = desktopHandoffBinding(secret);
    const page = await fetch(`${baseUrl}/auth/desktop-complete?b=${binding}`, { headers: { Cookie: 'auth_token=fake_access' } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes(code), 'confirm page must display the desktop code');
    assert.ok(!html.includes('fake_access'), 'tokens must never be rendered');

    assert.equal((await fetch(`${baseUrl}/auth/desktop-complete?b=${binding}`)).status, 400, 'no Google session');
    assert.equal((await fetch(`${baseUrl}/auth/desktop-complete?b=short`, { headers: { Cookie: 'auth_token=x' } })).status, 400);
    assert.equal((await confirmInBrowser(binding, '')).status, 400, 'confirm without session');
  });

  await t.test('cross-site confirm is blocked by CSRF origin check', async () => {
    const { secret } = await startHandoff();
    const res = await confirmInBrowser(desktopHandoffBinding(secret), undefined, { Origin: 'https://evil.example' });
    assert.equal(res.status, 403);
    const poll = await postJson('/api/auth/desktop/google/poll', { secret });
    assert.equal(poll.status, 202, 'nothing parked after a blocked confirm');
  });

  await t.test('confirm keeps browser cookies intact, then only the matching secret can claim the session, exactly once', async () => {
    const { secret } = await startHandoff();
    const binding = desktopHandoffBinding(secret);
    const confirm = await confirmInBrowser(binding);
    assert.equal(confirm.status, 200);
    const setCookie = confirm.headers.getSetCookie().join(';');
    assert.doesNotMatch(setCookie, /auth_token=;/);
    assert.doesNotMatch(setCookie, /refresh_token=;/);

    const wrong = await postJson('/api/auth/desktop/google/poll', { secret: crypto.randomBytes(32).toString('base64url') });
    assert.equal(wrong.status, 202, 'a different window must not see this session');

    // Matching secret claims it (fake tokens fail Supabase validation -> 401, but the entry is consumed)
    const claim = await postJson('/api/auth/desktop/google/poll', { secret });
    assert.ok([401, 500].includes(claim.status));
    assert.ok(!claim.headers.getSetCookie().some(c => /^auth_token=[^;]+/.test(c) && !/^auth_token=;/.test(c)), 'no cookies for invalid tokens');

    const again = await postJson('/api/auth/desktop/google/poll', { secret });
    assert.equal(again.status, 202, 'single use: second claim finds nothing');
  });

  await t.test('poll rejects malformed secrets', async () => {
    assert.equal((await postJson('/api/auth/desktop/google/poll', { secret: 'short' })).status, 400);
    assert.equal((await postJson('/api/auth/desktop/google/poll', {})).status, 400);
  });
});
