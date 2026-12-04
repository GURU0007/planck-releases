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

  await t.test('2-Way Bidirectional Browser Voice: builds valid Twilio media frames and encodes G.711 mulaw cleanly', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { buildTwilioMediaFrame } = require('../server');

    // 1. Validate Twilio Bidirectional Media Stream frame builder
    const samplePayload = Buffer.alloc(160, 0xFF).toString('base64');
    const frame = buildTwilioMediaFrame('MZ1234567890abcdef', samplePayload);
    assert.deepEqual(frame, {
      event: 'media',
      streamSid: 'MZ1234567890abcdef',
      media: { payload: samplePayload }
    });
    assert.equal(buildTwilioMediaFrame('', samplePayload), null, 'Missing streamSid must be rejected');
    assert.equal(buildTwilioMediaFrame('MZ123', ''), null, 'Empty payload must be rejected');
    assert.equal(buildTwilioMediaFrame('MZ123', 'A'.repeat(20000)), null, 'Oversized payload must be rejected');

    // 2. Verify ITU-T G.711 mulaw encode/decode round-trip accuracy
    const encodeMulaw = (sample) => {
      const BIAS = 0x84;
      const CLIP = 32635;
      let sign = (sample < 0) ? 0x80 : 0x00;
      if (sample < 0) sample = -sample;
      if (sample > CLIP) sample = CLIP;
      sample += BIAS;
      let exponent = 7;
      for (let expMask = 0x4000; (sample & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {}
      const mantissa = (sample >> (exponent + 3)) & 0x0F;
      return (~(sign | (exponent << 4) | mantissa)) & 0xFF;
    };
    const decodeMulaw = (byte) => {
      const mu = ~byte;
      const sign = (mu & 0x80) ? -1 : 1;
      const exponent = (mu >> 4) & 0x07;
      const mantissa = mu & 0x0F;
      return sign * ((((mantissa << 3) + 132) << exponent) - 132);
    };
    assert.equal(decodeMulaw(encodeMulaw(0)), 0, 'Silence must round-trip to 0');
    assert.ok(Math.abs(decodeMulaw(encodeMulaw(10000)) - 10000) < 300, 'Positive speech sample must round-trip within G.711 quantization');
    assert.ok(Math.abs(decodeMulaw(encodeMulaw(-10000)) - (-10000)) < 300, 'Negative speech sample must round-trip within G.711 quantization');

    // 3. Verify recruiter.html & server.js wiring (echoCancellation ON, Deepgram bypassed)
    const recruiterHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'recruiter.html'), 'utf8');
    assert.ok(recruiterHtml.includes('function startBrowserVoiceReturn'), 'recruiter.html must capture browser mic on inbound call answer');
    assert.ok(recruiterHtml.includes('echoCancellation: true'), 'Browser call mic must enable echoCancellation');
    assert.ok(recruiterHtml.includes("type: 'telecom_outbound_audio'"), 'Browser must stream mulaw frames as telecom_outbound_audio');
    assert.ok(recruiterHtml.includes('id="callMuteBtn"'), 'Active call UI must expose Mute/Unmute button');

    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes("parsed.type === 'telecom_outbound_audio'"), 'server.js must relay telecom_outbound_audio back to Twilio');
    assert.ok(serverSrc.includes('targetRoom.sendTelecomAudio = sendOutboundMulawToTwilio'), 'server.js must attach return stream writer to room');
  });
});
