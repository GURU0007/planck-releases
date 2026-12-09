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
    assert.ok(!recruiterHtml.includes('id="callMuteBtn"'), 'Mic On/Mute UI button must remain removed from recruiter bottom bar');

    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes("parsed.type === 'telecom_outbound_audio'"), 'server.js must relay telecom_outbound_audio back to Twilio');
    assert.ok(serverSrc.includes('if (isBinary)'), 'server.js must support fast-path binary mulaw uplink frames');
    assert.ok(serverSrc.includes('targetRoom.sendTelecomAudio = sendOutboundMulawToTwilio'), 'server.js must attach return stream writer to room');
    assert.ok(serverSrc.includes('bufferedAmount < 32768') && serverSrc.includes('socketBackpressureCap: 4096'), 'server.js must enforce tight real-time WebSocket backpressure caps for audio frames');

    // 4. Verify Telephony DSP Pipeline: AudioWorklet jitter buffer + 3.4kHz anti-aliasing LPF + shared AEC AudioContext
    const workletSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'telecom-audio-worklet.js'), 'utf8');
    assert.ok(workletSrc.includes("registerProcessor('telecom-playback-processor'"), 'AudioWorklet must register jitter-buffered playback processor');
    assert.ok(workletSrc.includes("registerProcessor('telecom-mic-processor'"), 'AudioWorklet must register off-main-thread mic mulaw encoder');
    assert.ok(workletSrc.includes('PREBUFFER_SAMPLES = 480'), 'Playback worklet must use a 60ms jitter pre-buffer');
    assert.ok(workletSrc.includes('this.FRAME_BYTES = 320'), 'Mic worklet must pack 40ms (320-byte) frames for low-overhead binary WS uplink');
    assert.ok(recruiterHtml.includes('/telecom-audio-worklet.js?v=3'), 'recruiter.html must load latest telecom-audio-worklet.js');
    assert.ok(recruiterHtml.includes('socket.bufferedAmount > 4096'), 'recruiter.html must enforce tight 4KB uplink backpressure cap');
    assert.ok(recruiterHtml.includes('browserCallMicLpf1.frequency.value = 3400'), 'Mic chain must apply 3.4kHz anti-aliasing low-pass filter before 8kHz downsampling');
    assert.ok(recruiterHtml.includes('telecomPlaybackFilter.frequency.value = 3500'), 'Playback chain must apply 3.5kHz anti-imaging filter');
  });

  await t.test('Server-Side Twilio Outbound Pacer & Single-Sender Mic Lock: prevents 0.25x multi-tab stretch and 5s backlog', () => {
    const {
      createTwilioOutboundPacer,
      canSocketSendTelecomAudio
    } = require('../server.js');
    const WebSocket = require('ws');

    // 1. Single-sender lock blocks duplicate tabs/devices from interleaving into Twilio FIFO
    const room = {};
    const phoneWs = { readyState: WebSocket.OPEN, id: 'phone' };
    const laptopWs = { readyState: WebSocket.OPEN, id: 'laptop' };

    assert.equal(canSocketSendTelecomAudio(room, phoneWs, true, 1000), true, 'Phone explicitly claiming mic must succeed');
    assert.equal(canSocketSendTelecomAudio(room, laptopWs, false, 1100), false, 'Second open tab must be blocked from flooding Twilio FIFO');
    assert.equal(canSocketSendTelecomAudio(room, phoneWs, false, 1200), true, 'Current owner must continue sending');
    assert.equal(canSocketSendTelecomAudio(room, laptopWs, false, 3000), true, 'Failover to second tab must work if first tab goes silent >1.5s');

    // 2. Pacer strictly slices 40ms (320B) binary chunks into uniform 20ms (160B) Twilio frames and trims huge bursts
    const sentFrames = [];
    let clearCount = 0;
    let fakeBufferedAmount = 0;

    const pacer = createTwilioOutboundPacer({
      sendFrame: (b64) => { sentFrames.push(Buffer.from(b64, 'base64')); return true; },
      sendClear: () => { clearCount += 1; },
      getBufferedAmount: () => fakeBufferedAmount,
      maxBufferBytes: 1280,
      targetTrimBytes: 320,
      frameBytes: 160,
      socketBackpressureCap: 4096
    });

    // Enqueue a massive 2.4-second stale TCP burst (19,200 bytes) — must trim immediately to 320B (40ms)
    const burst = Buffer.alloc(3200, 0xAA);
    pacer.enqueue(burst);
    assert.equal(pacer.available(), 320, 'Burst exceeding 160ms cap must immediately trim back to 40ms (320 bytes)');

    // Drain strictly at 20ms cadence: t=1000 sends 1st 160B frame, t=1010 sends 0, t=1020 sends 2nd 160B frame
    assert.equal(pacer.tick(1000), 1);
    assert.equal(sentFrames[0].length, 160);
    assert.equal(pacer.tick(1010), 0, 'Must not send second frame before 20ms pacing interval');
    assert.equal(pacer.tick(1020), 1);
    assert.equal(sentFrames.length, 2);
    assert.equal(pacer.available(), 0);

    // Backpressure stall >= 300ms must drop & emit Twilio clear once recovered
    fakeBufferedAmount = 8192;
    pacer.enqueue(Buffer.alloc(320, 0xBB));
    assert.equal(pacer.tick(2000), 0, 'Must pause sending while Twilio WS bufferedAmount exceeds 4KB');
    assert.equal(pacer.tick(2350), 0);
    fakeBufferedAmount = 0;
    assert.equal(pacer.tick(2400), 1, 'Must resume sending when backpressure clears');
    assert.equal(clearCount, 1, 'Must send Twilio clear event after >=300ms TCP backpressure stall to flush stale FIFO');
  });

  await t.test('Active Call State Persistence Across Browser Refresh (Mobile & Web)', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const {
      activeTelecomCalls,
      activeCallMeters,
      liveRooms,
      getActiveTelecomCallForRoom,
      RECRUITER_DISCONNECT_GRACE_MS
    } = require('../server.js');

    assert.ok(RECRUITER_DISCONNECT_GRACE_MS >= 30000, 'Reconnect grace window must allow >=30s for mobile/web refresh');

    const testRoomId = 'recruiter_refresh_persist_test';
    const testCallId = 'CA_refresh_test_001';
    const startTs = Date.now() - 42000;

    try {
      // 1. Outbound 2-way cell bridge call state snapshot
      activeTelecomCalls.set(testCallId, {
        callControlId: testCallId,
        roomId: testRoomId,
        from: '+14155550100',
        to: '+14155550200',
        mode: 'bridge',
        status: 'in-progress',
        startTime: startTs,
        answeredAt: startTs + 3000
      });
      const bridgeState = getActiveTelecomCallForRoom(testRoomId);
      assert.ok(bridgeState, 'Must resolve active bridge call for room');
      assert.equal(bridgeState.callControlId, testCallId);
      assert.equal(bridgeState.isOutboundBridge, true);
      assert.equal(bridgeState.status, 'in-progress');
      assert.equal(bridgeState.answeredAt, startTs + 3000);

      // 2. Inbound browser-voice call with active media stream
      const inboundCallId = 'CA_refresh_inbound_002';
      activeTelecomCalls.delete(testCallId);
      activeTelecomCalls.set(inboundCallId, {
        callControlId: inboundCallId,
        roomId: testRoomId,
        from: '+14155550300',
        mode: 'inbound',
        status: 'answered',
        startTime: startTs,
        answeredAt: startTs + 2000
      });
      activeCallMeters.set(inboundCallId, {
        roomId: testRoomId,
        stop: () => {},
        sendTelecomAudio: () => {}
      });
      const inboundState = getActiveTelecomCallForRoom(testRoomId);
      assert.ok(inboundState, 'Must resolve active inbound call');
      assert.equal(inboundState.isOutboundBridge, false);
      assert.equal(inboundState.bidirectional, true);

      // 3. Verify server.js does NOT immediately hang up calls on WS close and sends activeCall in session_init
      const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
      assert.ok(serverSrc.includes('activeCall,') && serverSrc.includes('currentTranscript,'), 'session_init must send activeCall and currentTranscript');
      assert.ok(serverSrc.includes('room.disconnectGraceTimer = setTimeout'), 'WS close must use reconnect grace timer instead of immediate hangup');
      assert.ok(serverSrc.includes("cData.mode !== 'bridge'"), 'Cell-bridge calls must never be auto-hung up on browser close/refresh');
      assert.ok(serverSrc.includes('isSupersededByNewerStream'), 'Old Twilio stream close must never wipe a superseded stream or emit false telecom_call_ended');
      assert.ok(serverSrc.includes('if (!resolvedViaPendingWebhook)'), '/api/telecom/answer must not fire a duplicate REST TwiML update when pending webhook already answered');

      // 4. Verify recruiter.html persists & rehydrates active call + self-heals on live phone transcripts/stream_ready
      const recruiterHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'recruiter.html'), 'utf8');
      assert.ok(recruiterHtml.includes('function saveRecruiterStateSnapshot'), 'recruiter.html must persist call snapshot in sessionStorage');
      assert.ok(recruiterHtml.includes('function restoreRecruiterStateSnapshot'), 'recruiter.html must restore call snapshot on reload');
      assert.ok(recruiterHtml.includes('id="resumeCallAudioBanner"'), 'recruiter.html must expose 1-tap audio/mic resume banner after refresh');
      assert.ok(recruiterHtml.includes('data.activeCall && data.activeCall.callControlId'), 'recruiter.html must rehydrate authoritative server activeCall from session_init');
      assert.ok(recruiterHtml.includes("data.type === 'telecom_stream_ready'"), 'recruiter.html must self-heal active call UI on telecom_stream_ready');
      assert.ok(recruiterHtml.includes('if (data.isPhoneCall && !activeCallControlId)'), 'recruiter.html must self-heal active call UI when live phone speech arrives');
      assert.ok(!recruiterHtml.includes('declineCallBtn.click()'), 'visibilitychange must NOT auto-hangup active calls when switching tabs/apps on mobile');
    } finally {
      activeTelecomCalls.delete(testCallId);
      activeTelecomCalls.delete('CA_refresh_inbound_002');
      activeCallMeters.delete('CA_refresh_inbound_002');
      liveRooms.delete(testRoomId);
    }
  });

  await t.test('Deepgram Recruiter STT: dynamic stack-agnostic resume extraction & 8kHz phonetic autocorrection', () => {
    const {
      buildDeepgramKeyterms,
      extractResumeKeyterms,
      autocorrectTechTerms
    } = require('../server.js');

    // 1. Dynamic resume tech extraction works for ANY stack (even terms NOT in hardcoded catalog: C++/Embedded, .NET, Salesforce, AI)
    const sampleResume = `
      Senior Full Stack Engineer with Angular, RxJS, Spring WebFlux, Snowflake, PySpark, ArgoCD, Datadog, and LangChain on AWS EKS.
      Skills: CMake, FreeRTOS, ZeroMQ, Blazor, SignalR, ClickHouse, Temporal, Pydantic, MuleSoft, PowerBI, ASP.NET, PL/SQL
    `;
    const extracted = extractResumeKeyterms(sampleResume);
    assert.ok(extracted.includes('Angular'), 'Must extract Angular from resume');
    assert.ok(extracted.includes('Spring WebFlux'), 'Must extract Spring WebFlux from resume');
    assert.ok(extracted.includes('Snowflake'), 'Must extract Snowflake from resume');
    assert.ok(extracted.includes('ArgoCD'), 'Must extract ArgoCD from resume');
    assert.ok(extracted.includes('LangChain'), 'Must extract LangChain from resume');
    assert.ok(extracted.includes('CMake'), 'Must dynamically extract C++ CMake without hardcoded catalog');
    assert.ok(extracted.includes('FreeRTOS'), 'Must dynamically extract Embedded FreeRTOS without hardcoded catalog');
    assert.ok(extracted.includes('Blazor') && extracted.includes('SignalR'), 'Must dynamically extract .NET Blazor & SignalR');
    assert.ok(extracted.includes('ClickHouse') && extracted.includes('Temporal'), 'Must dynamically extract ClickHouse & Temporal');
    assert.ok(extracted.includes('MuleSoft') && extracted.includes('PowerBI'), 'Must dynamically extract MuleSoft & PowerBI');
    assert.ok(!extracted.includes('Senior') && !extracted.includes('Engineer'), 'Must exclude generic resume stopwords');

    const recruiterKeyterms = buildDeepgramKeyterms({ mode: 'recruiter', resumeText: sampleResume });
    const estTokens = recruiterKeyterms.join(' ').split(/[\s/.-]+/).filter(Boolean).length;
    assert.ok(recruiterKeyterms.length <= 55, `Recruiter keyterms (${recruiterKeyterms.length}) must stay <= 55 to prevent 8kHz English over-biasing`);
    assert.ok(estTokens <= 140, `Keyterm token count (${estTokens}) must stay focused well under Deepgram Nova-3 cap`);
    assert.ok(recruiterKeyterms.includes('W2') && recruiterKeyterms.includes('C2C'), 'Recruiter keyterms must include screening terms');
    assert.ok(recruiterKeyterms.includes('AWS') && recruiterKeyterms.includes('Azure') && recruiterKeyterms.includes('Micro-frontends') && recruiterKeyterms.includes('Playwright'), 'Recruiter keyterms must include core cloud/frontend/testing terms');
    assert.ok(!recruiterKeyterms.includes('S3') && !recruiterKeyterms.includes('RAG'), 'Short noisy acronyms must be excluded from 8kHz phone keyterms');
    assert.ok(recruiterKeyterms.indexOf('Snowflake') < recruiterKeyterms.indexOf('W2'), 'Resume stack terms must be prioritized ahead of base list');

    // Verify telephony STT tuning & instant ringback-killing RTP comfort-silence priming
    const fs = require('node:fs');
    const path = require('node:path');
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('endpointing: 500') && serverSrc.includes('utterance_end_ms: 1000'), '8kHz telephony Deepgram must use 500ms endpointing + utterance_end_ms');
    assert.ok(serverSrc.includes('pendingAudioQueue.length < 250'), 'Must pre-buffer up to 5s of opening recruiter audio during Deepgram handshake');
    assert.ok(serverSrc.includes('Buffer.alloc(160, 0xFF).toString(\'base64\')'), 'Must prime Twilio return RTP path with 100ms mulaw silence on start to stop caller ringback immediately');

    // 2. 8kHz narrowband phone phonetic corrections work with full sentence context without false positives
    assert.equal(autocorrectTechTerms('Have you used Spring Boot with GPA and high bernate?'), 'Have you used Spring Boot with JPA and Hibernate?');
    assert.equal(autocorrectTechTerms('Do you deploy AWS easy to instances and S free buckets?'), 'Do you deploy AWS EC2 instances and S3 buckets?');
    assert.equal(autocorrectTechTerms('Are you open to see to see or double you two?'), 'Are you open to C2C or W2?');
    assert.equal(autocorrectTechTerms('We use graph cool, terror form, data dog, and my crow services.'), 'We use GraphQL, Terraform, Datadog, and microservices.');
    assert.equal(autocorrectTechTerms('Can you explain microservices and microphone?'), 'Can you explain microservices and micro-frontends?');
    assert.equal(autocorrectTechTerms('Explain the microservices and Microsoft system.'), 'Explain the microservices and micro-frontends.');
    assert.equal(autocorrectTechTerms('Explain the difference between Spring Boot and Spring Boot.'), 'Explain the difference between Spring Boot and Spring.');
    assert.equal(autocorrectTechTerms('Experience situation where you fix production work.'), 'Experience situation where you fix a production bug.');

    // Context-gated safety: normal English must NOT be corrupted
    assert.equal(autocorrectTechTerms('My college GPA was 3.9 and it is easy to learn.'), 'My college GPA was 3.9 and it is easy to learn.');
    assert.equal(autocorrectTechTerms('Please read this email from Jason.'), 'Please read this email from Jason.');
  });

  await t.test('8kHz Phone STT Background LLM Context-Repair: guardrails, stack-agnostic repair, fail-open timeout, and Recruiter prompt safety net', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const {
      shouldAttemptTelecomTranscriptRepair,
      sanitizeRepairedTelecomTranscript,
      repairTelecomTranscriptWithLLM
    } = require('../server.js');

    // 1. Pre-filter guardrails: skip tiny conversational acks & literal audio/mic checks, allow 2+ word technical prompts
    assert.equal(shouldAttemptTelecomTranscriptRepair(''), false);
    assert.equal(shouldAttemptTelecomTranscriptRepair('Sounds good okay'), false, 'Must skip short filler acks');
    assert.equal(shouldAttemptTelecomTranscriptRepair('Used memo.'), true, 'Must allow 2-word technical prompts like Used memo');
    assert.equal(shouldAttemptTelecomTranscriptRepair('Can you hear my microphone clearly?'), false, 'Must skip literal microphone audio checks');
    assert.equal(shouldAttemptTelecomTranscriptRepair('Is my mic working okay right now?'), false, 'Must skip literal mic working checks');
    assert.equal(shouldAttemptTelecomTranscriptRepair('Have you built microphone architecture in React?'), true, 'Must allow technical sentence with phonetic mishearing');
    assert.equal(shouldAttemptTelecomTranscriptRepair('Have you built microphone services in Spring Boot?'), true, 'Must allow backend sentence with phonetic mishearing');

    // 1b. Live-call observed 0ms deterministic phonetic fixes (from real 8kHz call logs)
    const { autocorrectTechTerms } = require('../server.js');
    assert.equal(autocorrectTechTerms('Hello? Can you explain me microservices and microfinance.'), 'Hello? Can you explain me microservices and micro-frontends.');
    assert.equal(autocorrectTechTerms('How do you differentiate between microservices and micro content?'), 'How do you differentiate between microservices and micro-frontends?');
    assert.equal(autocorrectTechTerms('Microservices and micro company.'), 'microservices and micro-frontends.');
    assert.equal(autocorrectTechTerms('Used memo.'), 'useMemo.');
    assert.equal(autocorrectTechTerms('How do you use ref?'), 'How do you useRef?');
    assert.equal(autocorrectTechTerms('How can you integrate React and access with front end?'), 'How can you integrate React and Axios with front end?');
    assert.equal(autocorrectTechTerms('Next year is a different Next. Js with frontend.'), 'Next.js is a different Next.js with frontend.');
    assert.equal(autocorrectTechTerms('Explain a critical action bug.'), 'Explain a critical production bug.');
    assert.equal(autocorrectTechTerms('React or Next. Yes.'), 'React or Next.js.');
    assert.equal(autocorrectTechTerms('What is it you cook? What is a React hook?'), 'What is it React hook? What is a React hook?');
    assert.equal(sanitizeRepairedTelecomTranscript('Used memo.', 'useMemo.'), 'useMemo.', 'Sanitizer must accept camelCase collapse Used memo -> useMemo');

    // 2. Output sanitizer: accept phonetic repairs (including multi-word phonetic collapse) & reject LLM answers/chatter
    assert.equal(
      sanitizeRepairedTelecomTranscript(
        'Have you built microphone architecture in React?',
        '"Have you built microfrontend architecture in React?"'
      ),
      'Have you built microfrontend architecture in React?'
    );
    assert.equal(
      sanitizeRepairedTelecomTranscript(
        'Have you used cube er net ease?',
        'Repaired: Have you used Kubernetes?'
      ),
      'Have you used Kubernetes?'
    );
    assert.equal(
      sanitizeRepairedTelecomTranscript(
        'Have you built microphone architecture in React?',
        'Sure! I have five years of experience designing microfrontend architectures using React and Webpack Module Federation.'
      ),
      'Have you built microphone architecture in React?',
      'Must reject LLM attempting to answer the question instead of repairing transcript'
    );
    assert.equal(
      sanitizeRepairedTelecomTranscript(
        'Have you built microphone architecture in React?',
        'Here is the corrected transcript:\nHave you built microfrontend architecture in React?'
      ),
      'Have you built microphone architecture in React?',
      'Must reject multi-line meta-chatter'
    );

    // 3. Context-aware LLM repair with deterministic mock client (React -> microfrontend, Spring Boot -> microservices)
    const mockFastClient = {
      chat: {
        completions: {
          create: async (payload) => {
            const input = payload.messages[1].content;
            assert.equal(payload.temperature, 0, 'Repair call must run at temperature 0');
            assert.equal(payload.stream, false, 'Repair call must be non-streaming');
            if (/React/i.test(input)) {
              return { choices: [{ message: { content: input.replace(/microphone/i, 'microfrontend') } }] };
            }
            if (/Spring Boot/i.test(input)) {
              return { choices: [{ message: { content: input.replace(/microphone/i, 'microservices') } }] };
            }
            return { choices: [{ message: { content: input } }] };
          }
        }
      }
    };

    const reactRes = await repairTelecomTranscriptWithLLM({
      text: 'Have you designed microphone architecture in React?',
      resumeTerms: ['React', 'TypeScript', 'Module Federation'],
      client: mockFastClient,
      model: 'llama-3.1-8b-instant',
      timeoutMs: 300
    });
    assert.equal(reactRes.changed, true);
    assert.equal(reactRes.repairedText, 'Have you designed microfrontend architecture in React?');

    const springRes = await repairTelecomTranscriptWithLLM({
      text: 'How do you deploy microphone in Spring Boot?',
      resumeTerms: ['Java', 'Spring Boot', 'Kafka'],
      client: mockFastClient,
      model: 'llama-3.1-8b-instant',
      timeoutMs: 300
    });
    assert.equal(springRes.changed, true);
    assert.equal(springRes.repairedText, 'How do you deploy microservices in Spring Boot?');

    // Literal audio check skips LLM call completely
    let calledOnAudioCheck = false;
    const guardClient = {
      chat: { completions: { create: async () => { calledOnAudioCheck = true; return {}; } } }
    };
    const audioRes = await repairTelecomTranscriptWithLLM({
      text: 'Can you hear my microphone?',
      client: guardClient
    });
    assert.equal(audioRes.skipped, true);
    assert.equal(audioRes.repairedText, 'Can you hear my microphone?');
    assert.equal(calledOnAudioCheck, false, 'Must never call LLM on literal audio check');

    // 4. Fail-open timeout: slow LLM aborts cleanly and returns original Deepgram text
    const slowClient = {
      chat: {
        completions: {
          create: async (_payload, reqOpts) => new Promise((_resolve, reject) => {
            const onAbort = () => reject(new Error('Aborted'));
            if (reqOpts?.signal?.aborted) return onAbort();
            reqOpts?.signal?.addEventListener('abort', onAbort, { once: true });
          })
        }
      }
    };
    const timeoutRes = await repairTelecomTranscriptWithLLM({
      text: 'Have you built microphone architecture in React?',
      client: slowClient,
      timeoutMs: 40
    });
    assert.equal(timeoutRes.changed, false);
    assert.equal(timeoutRes.timedOut, true);
    assert.equal(timeoutRes.repairedText, 'Have you built microphone architecture in React?');

    // 5. Verify server.js & recruiter.html wiring (turn-version race guard, non-blocking debounce, 8kHz Recruiter prompt rule, late-packet UI guard)
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('function scheduleTelecomTranscriptRepair'), 'server.js must schedule non-blocking background telecom transcript repair');
    assert.ok(serverSrc.includes('target.telecomTurnVersion = (target.telecomTurnVersion || 0) + 1'), 'clearRoomSpeechBuffer must bump telecomTurnVersion to reject stale repairs');
    assert.ok(serverSrc.includes('8KHZ PHONE STT DISAMBIGUATION (SOFTWARE ENGINEERING RECRUITER CALL)'), 'generateInstantAnswer must include 8kHz phonetic disambiguation safety net for Recruiter sessions');
    assert.ok(serverSrc.includes('isRepaired: true'), 'Repaired transcript broadcast must tag isRepaired: true');

    const recruiterHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'recruiter.html'), 'utf8');
    assert.ok(
      recruiterHtml.includes('data.isRepaired && (questionAnsweredPendingNextTurn || document.activeElement === speechBox)'),
      'recruiter.html must ignore late in-flight repair packets after Generate Answer or during manual edits'
    );
  });

  await t.test('Option 1 Browser Call Audio DSP: Cubic Hermite upsampling, click-free jitter trim crossfade, and speaker/mic EQ+compressor chains', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');

    const workletSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'telecom-audio-worklet.js'), 'utf8');
    const processors = {};
    const sandbox = {
      sampleRate: 48000,
      Float32Array,
      Uint8Array,
      Math,
      AudioWorkletProcessor: class {
        constructor() { this.port = { onmessage: null, postMessage() {} }; }
      },
      registerProcessor(name, ctor) { processors[name] = ctor; }
    };
    vm.runInNewContext(workletSrc, sandbox);
    assert.ok(processors['telecom-playback-processor'], 'Must register telecom-playback-processor');
    assert.ok(processors['telecom-mic-processor'], 'Must register telecom-mic-processor');

    // 1. Verify Cubic Hermite upsampling accurately reconstructs a smooth 1kHz sine wave at 48kHz from 8kHz input
    const player = new processors['telecom-playback-processor']();
    const inSamples = new Float32Array(640); // 80ms @ 8kHz (> 60ms prebuffer)
    for (let i = 0; i < inSamples.length; i++) {
      inSamples[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 8000);
    }
    player.port.onmessage({ data: inSamples });

    const outFrames = [];
    for (let block = 0; block < 8; block++) {
      const buf = new Float32Array(128);
      player.process([], [[buf]]);
      outFrames.push(...buf);
    }
    const maxAbs = outFrames.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    assert.ok(maxAbs > 0.45 && maxAbs <= 0.55, `Upsampled 1kHz tone peak (${maxAbs.toFixed(3)}) must preserve amplitude without overshoot/clipping`);

    // 2. Verify click-free jitter trim crossfade blends smoothly when overflowing MAX_DELAY_SAMPLES (1600)
    player.port.onmessage({ data: { type: 'reset' } });
    const burst = new Float32Array(1800); // Forces overflow trim back to TARGET_TRIM_SAMPLES (640)
    for (let i = 0; i < burst.length; i++) {
      burst[i] = i < 1000 ? 0.6 : -0.6; // Deliberate polarity jump across trimmed region
    }
    player.port.onmessage({ data: burst });
    assert.equal(player.available(), player.TARGET_TRIM_SAMPLES, 'Overflow burst must trim cleanly to TARGET_TRIM_SAMPLES');
    const postTrimStart = player.ring[player.readPos];
    const postTrimEnd = player.ring[(player.readPos + player.TRIM_XFADE_SAMPLES - 1) & player.RING_MASK];
    assert.ok(postTrimStart > 0.4, `Trim crossfade start (${postTrimStart.toFixed(2)}) must preserve outgoing polarity`);
    assert.ok(postTrimEnd < -0.4, `Trim crossfade end (${postTrimEnd.toFixed(2)}) must smoothly transition to incoming polarity`);
    // Adjacent samples across the crossfade must never have a hard 1.2 step discontinuity
    let maxStep = 0;
    for (let k = 1; k < player.TRIM_XFADE_SAMPLES; k++) {
      const a = player.ring[(player.readPos + k - 1) & player.RING_MASK];
      const b = player.ring[(player.readPos + k) & player.RING_MASK];
      maxStep = Math.max(maxStep, Math.abs(b - a));
    }
    assert.ok(maxStep < 0.08, `Trim crossfade max sample-to-sample step (${maxStep.toFixed(3)}) must stay click-free (< 0.08)`);

    // 3. Verify reset clears Cubic Hermite state cleanly
    player.port.onmessage({ data: { type: 'reset' } });
    assert.equal(player.isPlaying, false);
    assert.equal(player.s0, 0);
    assert.equal(player.s3, 0);

    // 4. Verify recruiter.html wires both Speaker (Receiver) & Mic (Sender) Web Audio DSP chains & cache-busts worklet v=3
    const recruiterHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'recruiter.html'), 'utf8');
    assert.ok(recruiterHtml.includes("'/telecom-audio-worklet.js?v=3'"), 'Worklet module URL must be bumped to v=3');
    assert.ok(recruiterHtml.includes('function ensureTelecomPlaybackChain()'), 'Must define reusable speaker DSP chain for both worklet & fallback');
    assert.ok(recruiterHtml.includes('telecomPlaybackHpf.frequency.value = 220'), 'Speaker chain must include 220Hz high-pass rumble filter');
    assert.ok(recruiterHtml.includes('telecomPlaybackPresenceEq.frequency.value = 2600') && recruiterHtml.includes('telecomPlaybackPresenceEq.gain.value = 3.5'), 'Speaker chain must include +3.5dB @ 2.6kHz presence EQ');
    assert.ok(recruiterHtml.includes('telecomPlaybackCompressor = livePlaybackAudioCtx.createDynamicsCompressor()'), 'Speaker chain must include broadcast dynamics compressor');
    assert.ok(recruiterHtml.includes('browserCallMicPresenceEq.frequency.value = 2500') && recruiterHtml.includes('browserCallMicPresenceEq.gain.value = 2.5'), 'Mic chain must include +2.5dB @ 2.5kHz vocal presence EQ');
    assert.ok(recruiterHtml.includes('browserCallMicCompressor = ctx.createDynamicsCompressor()'), 'Mic chain must include dynamics compressor ahead of 4th-order 3.4kHz LPF');
    assert.ok(recruiterHtml.includes('browserCallMicMakeupGain.connect(browserCallMicLpf1)'), 'Mic dynamics must sit strictly BEFORE 4th-order 3.4kHz anti-aliasing LPF');
    assert.ok(recruiterHtml.includes('browserCallMicCompressor.disconnect()') && recruiterHtml.includes('browserCallMicPresenceEq.disconnect()'), 'stopBrowserVoiceReturn must cleanly disconnect new mic DSP nodes');
  });

  await t.test('Candidate -> Recruiter Uplink Resilience: speech-aware multi-tab failover, AudioWorklet encoding, non-blocking AudioContext resume, and cross-worker relay', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const WebSocket = require('ws');
    const {
      computeMulawFrameRms,
      canSocketSendTelecomAudio
    } = require('../server.js');

    // 1. G.711 mulaw RMS detector distinguishes silence (0xFF/0x7F) from spoken voice
    const silenceFrame = Buffer.alloc(320, 0xFF);
    const negSilenceFrame = Buffer.alloc(320, 0x7F);
    const speechFrame = Buffer.alloc(320, 0x90); // ~ -12k PCM16 speech amplitude
    assert.equal(computeMulawFrameRms(silenceFrame), 0, '0xFF mulaw silence must have 0 RMS');
    assert.equal(computeMulawFrameRms(negSilenceFrame), 0, '0x7F mulaw silence must have 0 RMS');
    assert.ok(computeMulawFrameRms(speechFrame) > 2000, 'Spoken mulaw frame must report high RMS');

    // 2. Speech-aware multi-tab mic lock:
    //    - Active speaker keeps exclusive lock (blocks concurrent silent/speaking second tab)
    //    - Silent lock holder (>1.2s of pure silence) yields automatically to an actively speaking second tab
    const room = {};
    const phoneWs = { readyState: WebSocket.OPEN, id: 'phone' };
    const laptopWs = { readyState: WebSocket.OPEN, id: 'laptop' };

    assert.equal(canSocketSendTelecomAudio(room, phoneWs, true, 1000), true, 'Phone explicitly claims mic');
    // Phone sends only silence frames every 40ms from t=1040..2500
    assert.equal(canSocketSendTelecomAudio(room, phoneWs, false, 1500, silenceFrame), true);
    // At t=1600 (only 600ms since claim/speech), laptop is still blocked
    assert.equal(canSocketSendTelecomAudio(room, laptopWs, false, 1600, speechFrame), false, 'Must hold lock for 1.2s grace before failover');
    // Phone keeps sending silence at t=2250 -> lastMs refreshes, but speechMs stays at 1000!
    assert.equal(canSocketSendTelecomAudio(room, phoneWs, false, 2250, silenceFrame), true);
    // At t=2300 (>1.2s of silence on phone), laptop speaks -> seamless failover to laptop!
    assert.equal(canSocketSendTelecomAudio(room, laptopWs, false, 2300, speechFrame), true, 'Speaking tab must take over when lock holder has been silent >1.2s');
    // Now laptop is actively speaking; phone sending silence or noise must be blocked
    assert.equal(canSocketSendTelecomAudio(room, phoneWs, false, 2340, silenceFrame), false, 'Silent tab must not steal lock back from active speaker');

    // 3. TelecomMicProcessor encodes 48kHz speech cleanly into 320-byte non-silent G.711 mulaw packets
    const workletSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'telecom-audio-worklet.js'), 'utf8');
    const processors = {};
    const emittedPackets = [];
    const sandbox = {
      sampleRate: 48000,
      Float32Array,
      Uint8Array,
      Math,
      AudioWorkletProcessor: class {
        constructor() {
          this.port = {
            onmessage: null,
            postMessage(data) { emittedPackets.push(data); }
          };
        }
      },
      registerProcessor(name, ctor) { processors[name] = ctor; }
    };
    vm.runInNewContext(workletSrc, sandbox);
    const micProc = new processors['telecom-mic-processor']();
    // Feed 20 blocks of 128 samples @ 48kHz (53.3ms -> > 40ms / 320B frame) of 440Hz speech tone
    let sampleIdx = 0;
    for (let block = 0; block < 20; block++) {
      const inBuf = new Float32Array(128);
      const outBuf = new Float32Array(128);
      for (let i = 0; i < 128; i++, sampleIdx++) {
        inBuf[i] = 0.4 * Math.sin((2 * Math.PI * 440 * sampleIdx) / 48000);
      }
      micProc.process([[inBuf]], [[outBuf]]);
    }
    assert.ok(emittedPackets.length >= 1, 'TelecomMicProcessor must emit at least one 320-byte mulaw packet per 40ms');
    assert.equal(emittedPackets[0].length, 320, 'Emitted packet must be exact 320 bytes (40ms @ 8kHz)');
    assert.ok(computeMulawFrameRms(emittedPackets[0]) > 2000, 'Encoded speech tone packet must have strong non-silent RMS');

    // 4. Verify recruiter.html & server.js resilience wiring
    const recruiterHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'recruiter.html'), 'utf8');
    assert.ok(recruiterHtml.includes('pendingClaimTelecomMic'), 'startBrowserVoiceReturn must preserve explicit mic claim across concurrent startup');
    assert.ok(recruiterHtml.includes('Promise.race([') && recruiterHtml.includes('livePlaybackAudioCtx.resume()'), 'startBrowserVoiceReturn must never deadlock indefinitely on autoplay-blocked AudioContext.resume()');
    assert.ok(recruiterHtml.includes('AudioWorklet produced 0 packets in 2s'), 'recruiter.html must include 2s AudioWorklet stall watchdog with ScriptProcessor fallback');
    assert.ok(recruiterHtml.includes('window._planckTelecomMicStats'), 'recruiter.html must expose live uplink packet diagnostic counters');
    assert.ok(recruiterHtml.includes('Re-claim telecom mic ownership across mid-call WebSocket reconnects'), 'socket.onopen must re-claim mic ownership on mid-call reconnect');

    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('function relayTelecomOutboundAudio'), 'server.js must support cross-worker & Redis relay for browser-to-Twilio outbound audio');
    assert.ok(serverSrc.includes("'planck:telecom_outbound_audio'"), 'server.js cluster & Redis channels must subscribe/relay planck:telecom_outbound_audio');
  });
});
