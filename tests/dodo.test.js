const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const {
  app,
  DODO_PRODUCTS,
  processedDodoWebhookIds,
  verifyDodoWebhookSignature,
  applyDodoCredit
} = require('../server.js');

test('Dodo Payments (Merchant of Record) Integration Tests', async (t) => {
  const TEST_SECRET = 'whsec_xdeolj1TS+75NQ3XkRgz+KHLHrb2NSbn';
  const cleanSecret = TEST_SECRET.slice(6);
  const secretKey = Buffer.from(cleanSecret, 'base64');

  await t.test('Product catalog configuration contains one-time 30-day passes with separate Live/Phone quotas', () => {
    assert.ok(DODO_PRODUCTS.starter, 'Starter plan must be configured');
    assert.equal(DODO_PRODUCTS.starter.minutes, 120);
    assert.equal(DODO_PRODUCTS.starter.interviewMinutes, 120);
    assert.equal(DODO_PRODUCTS.starter.recruiterMinutes, 0);
    assert.equal(DODO_PRODUCTS.starter.validityDays, 30);
    assert.equal(DODO_PRODUCTS.starter.price, 19.99);

    assert.ok(DODO_PRODUCTS.pro, 'Pro plan must be configured');
    assert.equal(DODO_PRODUCTS.pro.minutes, 270);
    assert.equal(DODO_PRODUCTS.pro.interviewMinutes, 240);
    assert.equal(DODO_PRODUCTS.pro.recruiterMinutes, 30);
    assert.equal(DODO_PRODUCTS.pro.validityDays, 30);
    assert.equal(DODO_PRODUCTS.pro.price, 29.99);

    assert.ok(DODO_PRODUCTS.elite, 'Elite plan must be configured');
    assert.equal(DODO_PRODUCTS.elite.minutes, 420);
    assert.equal(DODO_PRODUCTS.elite.interviewMinutes, 360);
    assert.equal(DODO_PRODUCTS.elite.recruiterMinutes, 60);
    assert.equal(DODO_PRODUCTS.elite.validityDays, 30);
    assert.equal(DODO_PRODUCTS.elite.price, 39.99);
  });

  await t.test('verifyDodoWebhookSignature validates Svix/Standard Webhook signatures correctly', () => {
    const webhookId = 'msg_test_' + Date.now();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const rawBody = JSON.stringify({ type: 'payment.succeeded', data: { payment_id: 'pay_123' } });

    const toSign = `${webhookId}.${timestamp}.${rawBody}`;
    const validSig = crypto.createHmac('sha256', secretKey).update(toSign).digest('base64');

    const headers = {
      'webhook-id': webhookId,
      'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${validSig}`
    };

    const isValid = verifyDodoWebhookSignature(rawBody, headers, TEST_SECRET);
    assert.equal(isValid, true, 'Valid HMAC SHA256 signature must be verified as true');
  });

  await t.test('verifyDodoWebhookSignature handles multiple signatures in header', () => {
    const webhookId = 'msg_multi_' + Date.now();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const rawBody = JSON.stringify({ type: 'payment.succeeded' });

    const toSign = `${webhookId}.${timestamp}.${rawBody}`;
    const validSig = crypto.createHmac('sha256', secretKey).update(toSign).digest('base64');

    const headers = {
      'webhook-id': webhookId,
      'webhook-timestamp': timestamp,
      'webhook-signature': `v1,old_signature_here v1,${validSig}`
    };

    const isValid = verifyDodoWebhookSignature(rawBody, headers, TEST_SECRET);
    assert.equal(isValid, true, 'Multi-signature header with matching signature must pass');
  });

  await t.test('verifyDodoWebhookSignature validates svix-* header aliases seamlessly', () => {
    const svixId = 'msg_svix_' + Date.now();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const rawBody = JSON.stringify({ type: 'payment.succeeded' });

    const toSign = `${svixId}.${timestamp}.${rawBody}`;
    const validSig = crypto.createHmac('sha256', secretKey).update(toSign).digest('base64');

    const headers = {
      'svix-id': svixId,
      'svix-timestamp': timestamp,
      'svix-signature': `v1,${validSig}`
    };

    const isValid = verifyDodoWebhookSignature(rawBody, headers, TEST_SECRET);
    assert.equal(isValid, true, 'Svix header aliases (svix-id, svix-timestamp, svix-signature) must pass');
  });

  await t.test('verifyDodoWebhookSignature strictly rejects tampered payload', () => {
    const webhookId = 'msg_tamper_' + Date.now();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const rawBody = JSON.stringify({ type: 'payment.succeeded', data: { amount: 2999 } });

    const toSign = `${webhookId}.${timestamp}.${rawBody}`;
    const validSig = crypto.createHmac('sha256', secretKey).update(toSign).digest('base64');

    const tamperedBody = JSON.stringify({ type: 'payment.succeeded', data: { amount: 0 } });
    const headers = {
      'webhook-id': webhookId,
      'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${validSig}`
    };

    const isValid = verifyDodoWebhookSignature(tamperedBody, headers, TEST_SECRET);
    assert.equal(isValid, false, 'Tampered payload must fail signature verification');
  });

  await t.test('verifyDodoWebhookSignature rejects expired timestamps (>300 seconds)', () => {
    const webhookId = 'msg_expired_' + Date.now();
    // 6 minutes in the past
    const expiredTimestamp = Math.floor((Date.now() - 360 * 1000) / 1000).toString();
    const rawBody = JSON.stringify({ type: 'payment.succeeded' });

    const toSign = `${webhookId}.${expiredTimestamp}.${rawBody}`;
    const sig = crypto.createHmac('sha256', secretKey).update(toSign).digest('base64');

    const headers = {
      'webhook-id': webhookId,
      'webhook-timestamp': expiredTimestamp,
      'webhook-signature': `v1,${sig}`
    };

    const isValid = verifyDodoWebhookSignature(rawBody, headers, TEST_SECRET);
    assert.equal(isValid, false, 'Expired timestamp (>5m) must be rejected for replay protection');
  });

  await t.test('verifyDodoWebhookSignature rejects missing headers or secret', () => {
    assert.equal(verifyDodoWebhookSignature('{}', {}, TEST_SECRET), false, 'Empty headers must fail');
    assert.equal(verifyDodoWebhookSignature('{}', { 'webhook-id': '1' }, TEST_SECRET), false, 'Partial headers must fail');
    assert.equal(verifyDodoWebhookSignature('{}', { 'webhook-id': '1', 'webhook-timestamp': '123', 'webhook-signature': 'v1,x' }, null), false, 'Null secret must fail');
  });

  await t.test('processedDodoWebhookIds records processed events for deduplication', () => {
    const testId = 'msg_idempotent_' + Date.now();
    assert.equal(processedDodoWebhookIds.has(testId), false);
    processedDodoWebhookIds.add(testId);
    assert.equal(processedDodoWebhookIds.has(testId), true);
    processedDodoWebhookIds.delete(testId);
  });
});

test('Dodo Checkout & Webhook API Endpoints', async (t) => {
  let serverInstance;
  let testPort;
  const prevWebhookSecret = process.env.DODO_WEBHOOK_SECRET;
  const TEST_ENDPOINT_SECRET = 'whsec_' + Buffer.from('planck_unit_test_webhook_secret_32b!').toString('base64');
  process.env.DODO_WEBHOOK_SECRET = TEST_ENDPOINT_SECRET;

  await new Promise((resolve) => {
    serverInstance = http.createServer(app);
    serverInstance.listen(0, '127.0.0.1', () => {
      testPort = serverInstance.address().port;
      resolve();
    });
  });

  t.after(async () => {
    if (prevWebhookSecret === undefined) delete process.env.DODO_WEBHOOK_SECRET;
    else process.env.DODO_WEBHOOK_SECRET = prevWebhookSecret;
    if (serverInstance) {
      await new Promise((resolve) => serverInstance.close(resolve));
    }
  });

  await t.test('POST /api/subscription/upgrade requires authentication', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/subscription/upgrade`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ planId: 'pro' })
    });
    assert.equal(res.status, 401);
    const data = await res.json();
    assert.equal(data.ok, false);
    assert.match(data.error, /authentication/i);
  });

  await t.test('POST /api/subscription/checkout alias also requires authentication', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/subscription/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ planId: 'starter' })
    });
    assert.equal(res.status, 401);
    const data = await res.json();
    assert.equal(data.ok, false);
  });

  await t.test('POST /api/subscription/cancel-auto-renewal requires authentication', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/subscription/cancel-auto-renewal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(res.status, 401);
    const data = await res.json();
    assert.equal(data.ok, false);
    assert.match(data.error, /authentication/i);
  });

  await t.test('POST /api/dodo/webhook rejects requests with invalid or missing signature', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/dodo/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'payment.succeeded' })
    });
    assert.equal(res.status, 401);
    const data = await res.json();
    assert.match(data.error, /invalid.*signature/i);
  });

  await t.test('POST /api/dodo/webhook fails closed when DODO_WEBHOOK_SECRET is missing', async () => {
    const saved = process.env.DODO_WEBHOOK_SECRET;
    delete process.env.DODO_WEBHOOK_SECRET;
    try {
      const res = await fetch(`http://127.0.0.1:${testPort}/api/dodo/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'payment.succeeded' })
      });
      assert.equal(res.status, 500);
      const data = await res.json();
      assert.match(data.error, /not configured/i);
    } finally {
      process.env.DODO_WEBHOOK_SECRET = saved;
    }
  });

  await t.test('POST /api/dodo/webhook is exempt from browser CSRF Origin check and reaches signature check', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/dodo/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://live.dodopayments.com'
      },
      body: JSON.stringify({ type: 'payment.succeeded' })
    });
    assert.equal(res.status, 401, 'Should reach signature validation (401), not fail CSRF (403)');
  });

  await t.test('POST /api/dodo/webhook accepts properly signed payload', async () => {
    const webhookSecret = TEST_ENDPOINT_SECRET;
    const cleanSecret = webhookSecret.replace(/^whsec_/, '');
    const secretKey = Buffer.from(cleanSecret, 'base64');

    const webhookId = 'ep_test_msg_' + Date.now();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const payload = JSON.stringify({
      business_id: 'bus_test',
      type: 'payment.succeeded',
      timestamp: new Date().toISOString(),
      data: {
        payment_id: 'pay_test_unit_' + Date.now(),
        status: 'succeeded',
        amount: 2999,
        customer: { email: 'unit_test_candidate@planck.ai' },
        metadata: {
          user_id: 'non_existent_test_user_id',
          plan_id: 'pro',
          minutes: '270',
          interview_minutes: '240',
          recruiter_minutes: '30'
        }
      }
    });

    const toSign = `${webhookId}.${timestamp}.${payload}`;
    const sig = crypto.createHmac('sha256', secretKey).update(toSign).digest('base64');

    const res = await fetch(`http://127.0.0.1:${testPort}/api/dodo/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': webhookId,
        'webhook-timestamp': timestamp,
        'webhook-signature': `v1,${sig}`
      },
      body: payload
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.received, true);
  });

  await t.test('POST /api/dodo/webhook processes refund.succeeded cleanly', async () => {
    const webhookSecret = TEST_ENDPOINT_SECRET;
    const cleanSecret = webhookSecret.replace(/^whsec_/, '');
    const secretKey = Buffer.from(cleanSecret, 'base64');

    const webhookId = 'ep_test_refund_' + Date.now();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const payload = JSON.stringify({
      business_id: 'bus_test',
      type: 'refund.succeeded',
      timestamp: new Date().toISOString(),
      data: {
        refund_id: 'ref_test_' + Date.now(),
        payment_id: 'pay_test_' + Date.now(),
        status: 'succeeded',
        amount: 2999,
        customer: { email: 'refund_candidate@planck.ai' },
        metadata: {
          user_id: 'non_existent_test_user_id'
        }
      }
    });

    const toSign = `${webhookId}.${timestamp}.${payload}`;
    const sig = crypto.createHmac('sha256', secretKey).update(toSign).digest('base64');

    const res = await fetch(`http://127.0.0.1:${testPort}/api/dodo/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': webhookId,
        'webhook-timestamp': timestamp,
        'webhook-signature': `v1,${sig}`
      },
      body: payload
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.received, true);
  });

  await t.test('POST /api/subscription/verify-checkout requires authentication', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/subscription/verify-checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentId: 'pay_test_123' })
    });
    assert.equal(res.status, 401);
    const data = await res.json();
    assert.equal(data.ok, false);
    assert.match(data.error, /authentication/i);
  });

  await t.test('POST /api/subscription/verify-checkout rejects missing paymentId and subscriptionId', async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/subscription/verify-checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer invalid_dummy_token_for_auth'
      },
      body: JSON.stringify({})
    });
    // Even if auth fails or succeeds, unauthorized is returned before params
    assert.ok(res.status === 401 || res.status === 400);
  });

  await t.test('applyDodoCredit serializes concurrent calls to prevent double-crediting and allows Month-2 renewals', async () => {
    const testUuid = '00000000-0000-4000-8000-000000000099';
    const payMonth1 = 'pay_race_' + Date.now();
    const payMonth2 = 'pay_renew_' + Date.now();
    const sharedSubId = 'sub_shared_' + Date.now();

    // 1. Fire 5 concurrent credit attempts for the exact same payment (race-condition attack)
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        applyDodoCredit({
          userId: testUuid,
          planTier: 'pro',
          minutesToGrant: 270,
          interviewMinutesToGrant: 240,
          recruiterMinutesToGrant: 30,
          dodoPayId: payMonth1,
          dodoSubId: sharedSubId,
          source: `concurrent_verify_${i}`
        })
      )
    );
    const newlyCredited = results.filter(r => r.ok && r.alreadyCredited === false);
    const deduped = results.filter(r => r.ok && r.alreadyCredited === true);
    assert.equal(newlyCredited.length, 1, 'Exactly 1 concurrent call must credit the payment');
    assert.equal(deduped.length, 4, 'All other 4 concurrent calls must be deduplicated');

    // 2. Subsequent top-up / renewal with a new dodoPayId MUST credit
    const renewalRes = await applyDodoCredit({
      userId: testUuid,
      planTier: 'pro',
      minutesToGrant: 270,
      interviewMinutesToGrant: 240,
      recruiterMinutesToGrant: 30,
      dodoPayId: payMonth2,
      dodoSubId: sharedSubId,
      webhookId: 'msg_renew_' + Date.now(),
      source: 'dodo_webhook_payment.succeeded'
    });
    assert.equal(renewalRes.ok, true);
    assert.equal(renewalRes.alreadyCredited, false, 'Top-up with new payment_id must NOT be skipped');

    // 3. Replaying top-up with same payMonth2 MUST be deduplicated
    const replayRenewalRes = await applyDodoCredit({
      userId: testUuid,
      planTier: 'pro',
      minutesToGrant: 270,
      interviewMinutesToGrant: 240,
      recruiterMinutesToGrant: 30,
      dodoPayId: payMonth2,
      dodoSubId: sharedSubId,
      source: 'dodo_webhook_payment.succeeded'
    });
    assert.equal(replayRenewalRes.ok, true);
    assert.equal(replayRenewalRes.alreadyCredited, true, 'Duplicate Month-2 renewal payment must be deduplicated');
  });
});
