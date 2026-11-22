const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { app } = require('../server.js');

test('Phase 1: Telephony & Carrier Engine Integration Tests', async (t) => {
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

  await t.test('POST /api/twilio/bridge-twiml generates valid TwiML with telecom stream URL and roomId parameter', async () => {
    const res = await fetch(`${baseUrl}/api/twilio/bridge-twiml?recruiter=+14155552671&roomId=recruiter_test_123`, {
      method: 'POST'
    });
    assert.equal(res.status, 200);
    const contentType = res.headers.get('content-type');
    assert.ok(contentType.includes('text/xml'), 'Must return XML Content-Type');

    const xml = await res.text();
    assert.ok(xml.includes('<Response>'), 'XML must contain Response tag');
    assert.ok(xml.includes('<Stream url="'), 'XML must contain Twilio Media Stream URL');
    assert.ok(xml.includes('telecom-stream'), 'Stream URL must point to telecom-stream endpoint');
    assert.ok(xml.includes('<Parameter name="roomId" value="recruiter_test_123" />'), 'XML must pass roomId parameter');
  });

  await t.test('POST /api/twilio/bridge-twiml rejects international toll-fraud numbers with polite rejection TwiML', async () => {
    const res = await fetch(`${baseUrl}/api/twilio/bridge-twiml?recruiter=+442079460991&roomId=recruiter_intl`, {
      method: 'POST'
    });
    assert.equal(res.status, 200);
    const xml = await res.text();
    assert.ok(xml.includes('<Hangup/>'), 'Must terminate international calls immediately');
    assert.ok(xml.includes('Call rejected'), 'Must state rejection reason via TTS');
  });

  await t.test('POST /api/telecom/simulate creates interactive recruiter demo call and returns ringing state', async () => {
    const res = await fetch(`${baseUrl}/api/telecom/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'recruiter_sim_test' })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.ok(data.callControlId.startsWith('demo_'), 'Call ID must prefix with demo_');
  });

  await t.test('Telecom Minute Billing Schedule calculation: exact second triggers', () => {
    // Schedule rule: at second 1, second 61, second 121, etc.
    const isMinuteBoundary = (elapsed) => (elapsed === 1) || (elapsed > 1 && (elapsed - 1) % 60 === 0);

    assert.equal(isMinuteBoundary(1), true, 'Second 1 triggers Minute 1 bill');
    assert.equal(isMinuteBoundary(30), false, 'Second 30 must not trigger bill');
    assert.equal(isMinuteBoundary(60), false, 'Second 60 is within Minute 1');
    assert.equal(isMinuteBoundary(61), true, 'Second 61 triggers Minute 2 bill');
    assert.equal(isMinuteBoundary(120), false, 'Second 120 is within Minute 2');
    assert.equal(isMinuteBoundary(121), true, 'Second 121 triggers Minute 3 bill');
  });
});
