const test = require('node:test');
const assert = require('node:assert/strict');
const { PostHogService } = require('../posthog_service.js');

test('PostHog Server-Side Analytics & Error Tracking Suite', async (t) => {
  await t.test('Disabled cleanly when POSTHOG_API_KEY is missing (zero network calls)', async () => {
    let fetchCalled = false;
    const ph = new PostHogService({
      apiKey: '',
      enabled: false,
      fetchImpl: async () => { fetchCalled = true; return { ok: true, status: 200 }; }
    });
    assert.equal(ph.enabled, false);
    assert.equal(ph.capture('user_1', 'answer_generated', { ttft_ms: 210 }), false);
    assert.equal(ph.captureException('user_1', new Error('boom')), false);
    const res = await ph.flush();
    assert.equal(res.sent, 0);
    assert.equal(fetchCalled, false);
    await ph.shutdown();
  });

  await t.test('Batches events cleanly and posts to /batch/ with api_key and latency metadata', async () => {
    const payloads = [];
    const ph = new PostHogService({
      apiKey: 'phc_test_key_123',
      host: 'https://us.i.posthog.com/',
      enabled: true,
      flushAt: 2,
      flushIntervalMs: 60000,
      fetchImpl: async (url, opts) => {
        payloads.push({ url, body: JSON.parse(opts.body) });
        return { ok: true, status: 200 };
      }
    });

    try {
      ph.capture('u_42', 'answer_generated', { ttft_ms: 195, e2e_ms: 520, is_coding: false, hedged: false });
      assert.equal(payloads.length, 0, 'Should wait until flushAt=2 before auto-flushing');
      ph.capture('u_42', 'code_snapped', { latency_ms: 2100, has_images: true, ok: true });

      // Wait briefly for microtask flush triggered by hitting flushAt
      await new Promise(r => setTimeout(r, 20));
      assert.equal(payloads.length, 1);
      assert.equal(payloads[0].url, 'https://us.i.posthog.com/batch/');
      assert.equal(payloads[0].body.api_key, 'phc_test_key_123');
      assert.equal(payloads[0].body.batch.length, 2);
      assert.equal(payloads[0].body.batch[0].event, 'answer_generated');
      assert.equal(payloads[0].body.batch[0].properties.ttft_ms, 195);
      assert.equal(payloads[0].body.batch[1].event, 'code_snapped');
    } finally {
      await ph.shutdown();
    }
  });

  await t.test('capturePageview sets pk_vid cookie when absent and records $pageview with page_name', async () => {
    const payloads = [];
    const cookiesSet = {};
    const ph = new PostHogService({
      apiKey: 'phc_test_key_123',
      enabled: true,
      flushAt: 10,
      flushIntervalMs: 60000,
      fetchImpl: async (_url, opts) => {
        payloads.push(JSON.parse(opts.body));
        return { ok: true, status: 200 };
      }
    });

    try {
      const mockReq = {
        path: '/live',
        cookies: {},
        headers: { host: 'planck-ai.onrender.com', 'x-forwarded-proto': 'https', 'user-agent': 'Chrome' }
      };
      const mockRes = { cookie: (name, val) => { cookiesSet[name] = val; } };

      assert.equal(ph.capturePageview(mockReq, mockRes, 'interview'), true);
      assert.ok(cookiesSet.pk_vid && cookiesSet.pk_vid.startsWith('v_'), 'Must mint visitor cookie');

      await ph.flush();
      assert.equal(payloads.length, 1);
      const ev = payloads[0].batch[0];
      assert.equal(ev.event, '$pageview');
      assert.equal(ev.distinct_id, cookiesSet.pk_vid);
      assert.equal(ev.properties.page_name, 'interview');
      assert.equal(ev.properties.$pathname, '/live');
    } finally {
      await ph.shutdown();
    }
  });

  await t.test('captureException emits native PostHog $exception format and never crashes on network error', async () => {
    const captured = [];
    const ph = new PostHogService({
      apiKey: 'phc_test_key_123',
      enabled: true,
      flushAt: 10,
      flushIntervalMs: 60000,
      fetchImpl: async (_url, opts) => {
        captured.push(JSON.parse(opts.body));
        throw new Error('simulated network offline');
      }
    });

    try {
      ph.captureException('u_99', new TypeError('Groq 429 rate limit'), { component: 'llm_answer', is_coding: true });
      const res = await ph.flush();
      assert.equal(res.sent, 0, 'Failed network flush should return sent=0 without throwing');
      assert.equal(captured.length, 1);
      const ex = captured[0].batch[0];
      assert.equal(ex.event, '$exception');
      assert.equal(ex.properties.$exception_type, 'TypeError');
      assert.equal(ex.properties.$exception_message, 'Groq 429 rate limit');
      assert.equal(ex.properties.component, 'llm_answer');
      assert.ok(Array.isArray(ex.properties.$exception_list) && ex.properties.$exception_list.length === 1);
    } finally {
      await ph.shutdown();
    }
  });
});
