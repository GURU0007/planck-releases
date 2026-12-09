const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
// CI has no .env (no SUPABASE_SECRET_KEY): give the handoff cipher a deterministic test key
process.env.DESKTOP_HANDOFF_SECRET = process.env.DESKTOP_HANDOFF_SECRET || 'test-only-desktop-handoff-secret';
const { app, sealDesktopHandoffTicket } = require('../server.js');

test('Desktop (Stealth) Google Sign-In Handoff', async (t) => {
  let serverInstance = null;
  let baseUrl = '';

  t.before(async () => {
    await new Promise((resolve) => {
      serverInstance = http.createServer(app);
      serverInstance.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
        resolve();
      });
    });
  });

  t.after(async () => {
    if (serverInstance) await new Promise((resolve) => serverInstance.close(resolve));
  });

  const post = (path, body) => fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });

  await t.test('start returns a secret and a browser URL bound to sha256(secret)', async () => {
    const res = await post('/api/auth/desktop/google/start');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.secret && data.url);
    const binding = crypto.createHash('sha256').update(data.secret).digest('base64url');
    const next = new URL(data.url).searchParams.get('next');
    assert.equal(next, `/auth/desktop-complete?b=${binding}`);
    assert.ok(!data.url.includes(data.secret), 'secret must never appear in the browser URL');
  });

  await t.test('desktop-complete rejects missing session or malformed binding', async () => {
    const res = await fetch(`${baseUrl}/auth/desktop-complete?b=short`);
    assert.equal(res.status, 400);
    const res2 = await fetch(`${baseUrl}/auth/desktop-complete?b=${'a'.repeat(43)}`);
    assert.equal(res2.status, 400, 'no auth cookies -> no ticket');
  });

  await t.test('desktop-complete issues a planck:// ticket and clears browser session cookies', async () => {
    const res = await fetch(`${baseUrl}/auth/desktop-complete?b=${'a'.repeat(43)}`, {
      headers: { Cookie: 'auth_token=fake_access; refresh_token=fake_refresh' }
    });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /planck:\/\/auth\?ticket=[A-Za-z0-9_-]+/);
    assert.ok(!html.includes('fake_access') && !html.includes('fake_refresh'), 'raw tokens must be encrypted, never in page');
    const setCookie = res.headers.getSetCookie().join(';');
    assert.match(setCookie, /auth_token=;/);
    assert.match(setCookie, /refresh_token=;/);
  });

  await t.test('redeem rejects tampered, expired, and wrong-secret tickets', async () => {
    const secret = crypto.randomBytes(32).toString('base64url');
    const b = crypto.createHash('sha256').update(secret).digest('base64url');
    const good = sealDesktopHandoffTicket({ a: 'x', r: 'y', b, exp: Date.now() + 60000 });
    assert.ok(good);

    const tampered = good.slice(0, -2) + (good.endsWith('AA') ? 'BB' : 'AA');
    assert.equal((await post('/api/auth/desktop/google/redeem', { ticket: tampered, secret })).status, 400);

    const expired = sealDesktopHandoffTicket({ a: 'x', r: 'y', b, exp: Date.now() - 1 });
    assert.equal((await post('/api/auth/desktop/google/redeem', { ticket: expired, secret })).status, 410);

    const wrongSecret = crypto.randomBytes(32).toString('base64url');
    assert.equal((await post('/api/auth/desktop/google/redeem', { ticket: good, secret: wrongSecret })).status, 403);

    // Correct secret but fake tokens -> Supabase validation fails, no cookies issued
    const res = await post('/api/auth/desktop/google/redeem', { ticket: good, secret });
    assert.ok([401, 500].includes(res.status));
    assert.ok(!res.headers.getSetCookie().some(c => /^auth_token=[^;]+/.test(c) && !/^auth_token=;/.test(c)));
  });
});
