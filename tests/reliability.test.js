process.env.NODE_ENV = 'test';
process.env.TEST = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const WebSocket = require('ws');

const {
  liveRooms,
  listAllSupabaseUsers,
  findSupabaseUserByEmail,
  autocorrectTechTerms,
  isIncompleteThought,
  endsWithHardDanglingWord,
  isIntroOrBackgroundQuestion,
  isTrailingOverlapOfPrevious,
  stripStalePrefixQuestion,
  isYesNoQuestion,
  buildConditionalStackGuardrails,
  shouldAttachJobDescription,
  compileQuickProfile,
  validateResumeQuality,
  generateInstantAnswer
} = require('../server');
const { TelemetryService } = require('../telemetry_service');

const MOCK_VALID_PROFILE = compileQuickProfile({
  name: 'Alex Morgan',
  targetRole: 'Senior Backend Engineer',
  yearsExperience: '6 years',
  techStack: 'Java 21, Spring Boot, Kafka, PostgreSQL, Redis, AWS',
  highlights: 'Built event-driven payment services and distributed rate limiters.'
});

test('Batches 2, 3 & 4 Reliability, Scaling & Recovery Suite', async (t) => {
  await t.test('Batch 2: listAllSupabaseUsers paginates cleanly past 50 and 1,000 users', async () => {
    const pages = {
      1: Array.from({ length: 1000 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, email: `user${i + 1}@example.com` })),
      2: Array.from({ length: 1000 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i + 1001).padStart(12, '0')}`, email: `user${i + 1001}@example.com` })),
      3: Array.from({ length: 250 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i + 2001).padStart(12, '0')}`, email: `user${i + 2001}@example.com` }))
    };
    const mockClient = {
      auth: {
        admin: {
          listUsers: async ({ page = 1 }) => ({ data: { users: pages[page] || [] }, error: null })
        }
      }
    };

    const all = await listAllSupabaseUsers(mockClient);
    assert.equal(all.length, 2250, 'Must paginate across all pages beyond 1,000 users');
    assert.equal(all[2249].email, 'user2250@example.com');
  });

  await t.test('Batch 2: findSupabaseUserByEmail uses O(1) profiles first and falls back to paginated auth scan', async () => {
    let listUsersCalls = 0;
    const fastUuid = '11111111-1111-4111-8111-111111111111';
    const profileHitClient = {
      from: () => ({
        select: () => ({
          ilike: () => ({
            limit: () => ({
              maybeSingle: async () => ({ data: { id: fastUuid, email: 'fast@example.com' }, error: null })
            })
          })
        })
      }),
      auth: {
        admin: {
          listUsers: async () => { listUsersCalls++; return { data: { users: [] }, error: null }; }
        }
      }
    };

    const hit = await findSupabaseUserByEmail('FAST@example.com', profileHitClient);
    assert.equal(hit.id, fastUuid);
    assert.equal(listUsersCalls, 0, 'O(1) profiles hit must avoid listUsers scan');

    // Fallback test: user on page 2 (>1,000th user) with no profiles row
    const deepUuid = '22222222-2222-4222-8222-222222222222';
    const fallbackClient = {
      from: () => ({
        select: () => ({
          ilike: () => ({
            limit: () => ({
              maybeSingle: async () => ({ data: null, error: null })
            })
          })
        })
      }),
      auth: {
        admin: {
          listUsers: async ({ page = 1 }) => {
            if (page === 1) {
              return { data: { users: Array.from({ length: 1000 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, email: `p1_${i}@example.com` })) }, error: null };
            }
            if (page === 2) {
              return { data: { users: [{ id: deepUuid, email: 'deepuser@example.com' }] }, error: null };
            }
            return { data: { users: [] }, error: null };
          }
        }
      }
    };

    const deepHit = await findSupabaseUserByEmail('deepuser@example.com', fallbackClient);
    assert.equal(deepHit.id, deepUuid, 'Must find user past user #1,000 via paginated fallback');
  });

  await t.test('Batch 2: Cluster worker defaults safely to 1 unless explicitly opted in', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(src.includes("const isClusteringEnabled = process.env.ENABLE_CLUSTER === 'true'"), 'Must require explicit ENABLE_CLUSTER=true');
    assert.ok(src.includes('totalSystemMemMb >= 2048'), 'Must guard auto-forking behind >=2GB memory check');
  });

  await t.test('Batch 3: Mid-stream Cerebras->Groq failover emits fresh answer_start & new answerId so HUD never corrupts', async () => {
    const roomId = 'test_failover_room_' + Date.now();
    const room = { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short', candidateContext: MOCK_VALID_PROFILE };
    liveRooms.set(roomId, room);

    const sentFrames = [];
    const mockWs = {
      readyState: WebSocket.OPEN,
      send: (raw) => sentFrames.push(JSON.parse(raw))
    };

    const failingPrimaryTier = {
      label: 'Mock Cerebras',
      model: 'mock-cerebras',
      client: {
        chat: {
          completions: {
            create: async () => (async function* () {
              yield { choices: [{ delta: { content: 'Partial half ' } }] };
              yield { choices: [{ delta: { content: 'sentence...' } }] };
              throw new Error('Cerebras mid-stream socket reset');
            })()
          }
        }
      }
    };

    const cleanFallbackTier = {
      label: 'Mock Groq',
      model: 'mock-groq',
      client: {
        chat: {
          completions: {
            create: async () => (async function* () {
              yield { choices: [{ delta: { content: 'Clean fallback ' } }] };
              yield { choices: [{ delta: { content: 'complete answer.' } }] };
            })()
          }
        }
      }
    };

    try {
      const finalAns = await generateInstantAnswer(
        'Explain Java HashMap versus ConcurrentHashMap in detail',
        mockWs,
        null,
        roomId,
        null,
        'short',
        false,
        { tiers: [failingPrimaryTier, cleanFallbackTier], ttftTimeoutMs: 1000 }
      );

      const starts = sentFrames.filter(f => f.type === 'answer_start');
      assert.equal(starts.length, 2, 'Must emit second fresh answer_start on mid-stream failover retry');
      assert.notEqual(starts[0].answerId, starts[1].answerId, 'Retry answer_start MUST mint a fresh answerId');
      assert.equal(starts[1].isFailoverRetry, true);

      const retryTokens = sentFrames.filter(f => f.type === 'answer_token' && f.answerId === starts[1].answerId);
      assert.equal(retryTokens.length, 2);
      assert.equal(retryTokens[0].tokenIndex, 1, 'Retry tokens must start cleanly from tokenIndex 1 under new answerId');
      assert.equal(finalAns, 'Clean fallback complete answer.');
      assert.equal(room.currentAnswer, 'Clean fallback complete answer.');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Batch 3: TTFT AbortController timeout aborts stalled primary tier and fails over to Groq immediately', async () => {
    const roomId = 'test_ttft_timeout_' + Date.now();
    liveRooms.set(roomId, { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short', candidateContext: MOCK_VALID_PROFILE });

    const sentFrames = [];
    const mockWs = { readyState: WebSocket.OPEN, send: (raw) => sentFrames.push(JSON.parse(raw)) };
    let primaryWasAborted = false;

    const stalledPrimaryTier = {
      label: 'Stalled Cerebras',
      model: 'stalled-cerebras',
      client: {
        chat: {
          completions: {
            create: async (_opts, reqOpts) => new Promise((_, reject) => {
              reqOpts.signal.addEventListener('abort', () => {
                primaryWasAborted = true;
                reject(reqOpts.signal.reason || new Error('Aborted'));
              });
            })
          }
        }
      }
    };

    const fastFallbackTier = {
      label: 'Fast Groq',
      model: 'fast-groq',
      client: {
        chat: {
          completions: {
            create: async () => (async function* () {
              yield { choices: [{ delta: { content: 'Fast Groq recovery.' } }] };
            })()
          }
        }
      }
    };

    try {
      const startMs = Date.now();
      const result = await generateInstantAnswer(
        'How does Kafka consumer group rebalancing work in production?',
        mockWs,
        null,
        roomId,
        null,
        'short',
        false,
        { tiers: [stalledPrimaryTier, fastFallbackTier], ttftTimeoutMs: 60 }
      );
      const elapsed = Date.now() - startMs;

      assert.equal(primaryWasAborted, true, 'Stalled primary tier must be aborted by TTFT timeout');
      assert.equal(result, 'Fast Groq recovery.');
      assert.ok(elapsed < 1000, `Failover should complete quickly (took ${elapsed}ms)`);
      assert.ok(sentFrames.some(f => f.type === 'answer_done'), 'Should emit answer_done cleanly');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Batch 3: Newer question aborts obsolete in-flight generation for the same room (no token interleaving)', async () => {
    const roomId = 'test_cancel_room_' + Date.now();
    liveRooms.set(roomId, { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short', candidateContext: MOCK_VALID_PROFILE });

    const sentFrames = [];
    const mockWs = { readyState: WebSocket.OPEN, send: (raw) => sentFrames.push(JSON.parse(raw)) };
    let firstAborted = false;

    const slowFirstTier = {
      label: 'Slow Q1',
      model: 'slow-q1',
      client: {
        chat: {
          completions: {
            create: async (_opts, reqOpts) => (async function* () {
              yield { choices: [{ delta: { content: 'Old answer start ' } }] };
              await new Promise((resolve, reject) => {
                const t = setTimeout(resolve, 400);
                reqOpts.signal.addEventListener('abort', () => {
                  clearTimeout(t);
                  firstAborted = true;
                  reject(reqOpts.signal.reason || new Error('Aborted'));
                });
              });
              yield { choices: [{ delta: { content: 'STALE_TAIL_SHOULD_NEVER_EMIT' } }] };
            })()
          }
        }
      }
    };

    const fastSecondTier = {
      label: 'Fast Q2',
      model: 'fast-q2',
      client: {
        chat: {
          completions: {
            create: async () => (async function* () {
              yield { choices: [{ delta: { content: 'Fresh answer for question two.' } }] };
            })()
          }
        }
      }
    };

    try {
      const p1 = generateInstantAnswer(
        'Explain Spring Boot dependency injection lifecycle',
        mockWs,
        null,
        roomId,
        null,
        'short',
        false,
        { tiers: [slowFirstTier], ttftTimeoutMs: 2000 }
      );

      // Give Q1 25ms to emit its first token before Q2 supersedes it
      await new Promise(r => setTimeout(r, 25));

      const p2 = generateInstantAnswer(
        'Explain PostgreSQL MVCC isolation levels',
        mockWs,
        null,
        roomId,
        null,
        'short',
        false,
        { tiers: [fastSecondTier], ttftTimeoutMs: 2000 }
      );

      const [res1, res2] = await Promise.all([p1, p2]);
      assert.equal(firstAborted, true, 'Q1 stream must be aborted when Q2 fires');
      assert.equal(res1, '', 'Superseded Q1 must return empty without error');
      assert.equal(res2, 'Fresh answer for question two.');
      assert.equal(sentFrames.some(f => f.token && f.token.includes('STALE_TAIL')), false, 'Stale tail must never be emitted');
      assert.equal(sentFrames.some(f => f.type === 'answer_error'), false, 'Cancellation must not emit answer_error');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Batch 3 & 4: Deepgram single-flight reconnect, WebRTC ICE restart, and Host reconnect sync present', () => {
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('function scheduleDeepgramReconnect'), 'Deepgram single-flight reconnect helper must exist');
    assert.ok(serverSrc.includes('dgSessionEpoch'), 'Deepgram epoch guard must exist');
    assert.ok(serverSrc.includes("type: 'server_restarting'"), 'Graceful shutdown must broadcast server_restarting');
    assert.ok(serverSrc.includes('const sameOwner = Boolean(room.userId && spec.__userId && spec.__userId === room.userId)'), 'Host Smart Adopt must enforce same-owner isolation');

    const p2pSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'p2p_streamer.js'), 'utf8');
    assert.ok(p2pSrc.includes('iceRestart: true'), 'Viewer must attempt in-place ICE restart before cold teardown');
    assert.ok(p2pSrc.includes('hostDisconnectTimers'), 'Host must apply disconnect grace period before closing PC');
    assert.ok(p2pSrc.includes('data.isIceRestart'), 'Host must handle in-place ICE restart offers without closing PC');
  });

  await t.test('Batch 4: TelemetryService computes real P50/P95 TTFT, failover rate, Deepgram drops, and WebRTC ICE/TURN metrics', () => {
    const ts = new TelemetryService();
    ts.state.reliability = {
      ttftSamples: [],
      primarySuccesses: 0,
      fallbackSuccesses: 0,
      llmFailovers: 0,
      deepgramDisconnects: 0,
      webrtcIceDirect: 0,
      webrtcIceTurn: 0,
      webrtcReconnectAttempts: 0,
      webrtcReconnectSuccesses: 0
    };

    [120, 140, 150, 160, 180, 200, 210, 220, 450, 900].forEach((ms, i) => {
      ts.recordLlmTtft(ms, i >= 8);
    });
    ts.recordLlmFailover();
    ts.recordLlmFailover();
    ts.recordDeepgramDisconnect();
    ts.recordWebRtcMetric('ice_direct');
    ts.recordWebRtcMetric('ice_direct');
    ts.recordWebRtcMetric('ice_direct');
    ts.recordWebRtcMetric('ice_turn');
    ts.recordWebRtcMetric('ice_restart_attempt');
    ts.recordWebRtcMetric('ice_restart_success');

    const m = ts.getTelemetryMetrics(0);
    assert.equal(m.reliability.ttftSampleCount, 10);
    assert.equal(m.reliability.ttftP50Ms, 180);
    assert.equal(m.reliability.ttftP95Ms, 900);
    assert.equal(m.reliability.llmFailovers, 2);
    assert.equal(m.reliability.fallbackSuccessRate, 20);
    assert.equal(m.reliability.deepgramDisconnects, 1);
    assert.equal(m.reliability.webrtcTurnRelayRate, 25);
    assert.equal(m.reliability.webrtcReconnectSuccessRate, 100);
  });

  await t.test('Small-talk / logistical fast-track emits answer_start, answer_token, and answer_done cleanly (no answerId ReferenceError)', async () => {
    const roomId = 'test_smalltalk_room_' + Date.now();
    liveRooms.set(roomId, { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short' });

    const sentFrames = [];
    const mockWs = { readyState: WebSocket.OPEN, send: (raw) => sentFrames.push(JSON.parse(raw)) };

    try {
      const reply = await generateInstantAnswer('Okay. Yeah. Thank you.', mockWs, null, roomId, null, 'short', false, {
        tiers: [{ label: 'Unused', model: 'unused', client: { chat: { completions: { create: async () => { throw new Error('Should not hit LLM'); } } } } }]
      });

      assert.ok(reply && reply.length > 0, 'Small-talk fast-track must return a natural spoken reply');
      const startFrame = sentFrames.find(f => f.type === 'answer_start');
      const tokenFrame = sentFrames.find(f => f.type === 'answer_token');
      const doneFrame = sentFrames.find(f => f.type === 'answer_done');

      assert.ok(startFrame && startFrame.answerId, 'Must emit answer_start with answerId');
      assert.ok(tokenFrame && tokenFrame.answerId === startFrame.answerId, 'Must emit answer_token with matching answerId');
      assert.ok(doneFrame && doneFrame.answerId === startFrame.answerId, 'Must emit answer_done with matching answerId');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Twilio Inbound Webhook Guard: ring hold timeout stays strictly below Twilio 15s Error 11200 limit', () => {
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('12500 - elapsedBeforeHoldMs'), 'Twilio voice webhook must respond strictly under Twilio 15s HTTP read timeout');
    assert.equal(serverSrc.includes('}, 22000);'), false, 'Must NOT hold Twilio webhook for 22s (triggers Error 11200 Application Error)');
    assert.ok(serverSrc.includes('function scheduleTelecomDgReconnect'), 'Twilio phone stream must auto-reconnect Deepgram on drops');
  });

  await t.test('Resume Gate & Quick-Fill: compileQuickProfile and validateResumeQuality detect bad parses and accept valid profiles', () => {
    assert.equal(compileQuickProfile({ name: 'Only Name' }), '', 'Quick profile requires role and techStack');
    const compiled = compileQuickProfile({
      name: 'Priya Sharma',
      targetRole: 'Senior Python Data Engineer',
      yearsExperience: '5 years',
      techStack: 'Python, Spark, Airflow, Snowflake, AWS',
      highlights: 'Built real-time ETL pipelines processing 2B events/day.'
    });
    assert.ok(compiled.includes('Priya Sharma') && compiled.includes('Snowflake'));
    assert.equal(validateResumeQuality(compiled).isValid, true);

    assert.equal(validateResumeQuality('').status, 'empty');
    assert.equal(validateResumeQuality('Scanned PDF header only 6 words').isValid, false);
    assert.equal(validateResumeQuality('PK\x03\x04 binary docx zip garbage ' + 'a '.repeat(40)).status, 'unreadable');
    assert.equal(validateResumeQuality('\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD ' + 'word '.repeat(35)).status, 'unreadable');

    const spaced = 'E X P E R I E N C E J A V A S P R I N G B O O T R E A C T A W S K A F K A R E D I S 2022 Senior Engineer';
    const spacedRes = validateResumeQuality(spaced);
    assert.equal(spacedRes.status, 'warning', 'Spaced-out PDF letters must trigger warning');
    assert.ok(spacedRes.warnings.some(w => w.includes('spaced-out')));
  });

  await t.test('Resume Gate: generateInstantAnswer blocks empty-profile rooms with resume_required and zero LLM calls', async () => {
    const roomId = 'test_no_resume_' + Date.now();
    liveRooms.set(roomId, { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short' });

    const sentFrames = [];
    const mockWs = { readyState: WebSocket.OPEN, send: (raw) => sentFrames.push(JSON.parse(raw)) };
    let llmCalled = false;

    try {
      const res = await generateInstantAnswer(
        'Tell me about yourself and your engineering background.',
        mockWs,
        null,
        roomId,
        null,
        'short',
        false,
        {
          tiers: [{
            label: 'ShouldNotRun',
            model: 'unused',
            client: { chat: { completions: { create: async () => { llmCalled = true; throw new Error('Should not run'); } } } }
          }]
        }
      );

      assert.equal(res, '', 'Empty-profile room must return empty string');
      assert.equal(llmCalled, false, 'Empty-profile room must NEVER invoke LLM');
      assert.equal(sentFrames.some(f => f.type === 'resume_required'), true, 'Must emit resume_required event to UI');
      assert.equal(sentFrames.some(f => f.type === 'answer_start'), false, 'Must not emit answer_start when blocked');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Job Description & Groq GPT-OSS Fix: separates JD lens from resume and sets reasoning_effort=low on Groq gpt-oss', async () => {
    const roomId = 'test_jd_and_gptoss_' + Date.now();
    liveRooms.set(roomId, {
      hostWs: null,
      spectators: new Set(),
      history: [],
      currentQuestion: '',
      currentAnswer: '',
      answerStyle: 'short',
      candidateContext: MOCK_VALID_PROFILE,
      jobDescription: 'Looking for a Backend Engineer with Java, Kafka, and optional Golang experience.'
    });

    const sentFrames = [];
    const mockWs = { readyState: WebSocket.OPEN, send: (raw) => sentFrames.push(JSON.parse(raw)) };
    let capturedReq = null;

    try {
      const ans = await generateInstantAnswer(
        'Have you worked with Kafka and Golang?',
        mockWs,
        null,
        roomId,
        null,
        'short',
        false,
        {
          tiers: [{
            label: 'Groq openai/gpt-oss-120b',
            model: 'openai/gpt-oss-120b',
            isCerebras: false,
            client: {
              chat: {
                completions: {
                  create: async (req) => {
                    capturedReq = req;
                    return (async function* () {
                      yield { choices: [{ delta: { content: 'Yes on Kafka, not yet on Go.' } }] };
                    })();
                  }
                }
              }
            }
          }]
        }
      );

      assert.equal(ans, 'Yes on Kafka, not yet on Go.');
      assert.ok(capturedReq, 'LLM request must have been captured');
      assert.equal(capturedReq.reasoning_effort, 'low', 'Groq gpt-oss tier MUST send reasoning_effort: low');
      assert.ok(capturedReq.max_tokens >= 450, 'Groq gpt-oss tier MUST allocate token headroom for reasoning + content');
      const sysPrompt = capturedReq.messages[0].content;
      assert.ok(sysPrompt.includes('TARGET JOB DESCRIPTION (FRAMING LENS ONLY'), 'System prompt must fence Job Description separately');
      assert.ok(sysPrompt.includes('optional Golang experience'), 'Job Description text must be included');
      assert.ok(sysPrompt.includes('Alex Morgan'), 'Candidate Profile must be included');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Frontend Resume Resilience: live.html, recruiter.html, and index.html load shared resume_helper.js + Mammoth DOCX support', () => {
    const liveHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'live.html'), 'utf8');
    const recHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'recruiter.html'), 'utf8');
    const idxHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(liveHtml.includes('/resume_helper.js'), 'live.html must load shared resume_helper.js');
    assert.ok(recHtml.includes('/resume_helper.js') && recHtml.includes('mammoth.browser.min.js'), 'recruiter.html must load resume_helper.js and Mammoth DOCX parser');
    assert.ok(idxHtml.includes('/resume_helper.js'), 'index.html must load shared resume_helper.js');
    assert.ok(liveHtml.includes('liveQuickTabPane') && liveHtml.includes('liveJobDescriptionInput'), 'live.html must provide Quick Fill blocks and Job Description');
    assert.ok(recHtml.includes('recQuickTabPane') && recHtml.includes('recJobDescriptionInput'), 'recruiter.html must provide Quick Fill blocks and Job Description');
  });

  await t.test('Live Audio Resilience: STT corrections, incomplete-thought hold, no 12s bleed-over, and deterministic Playbook anchor sync', async () => {
    assert.ok(autocorrectTechTerms('caching with Redis or Kafine').includes('Caffeine'));
    assert.ok(autocorrectTechTerms('Tuning Workman for PostgreSQL complex joint operations').includes('work_mem'));
    assert.ok(autocorrectTechTerms('Tuning Workman for PostgreSQL complex joint operations').includes('complex join operations'));
    assert.ok(autocorrectTechTerms('How does g one collect garbage in the JVM heap').includes('G1'));
    assert.ok(autocorrectTechTerms('A media joiner, Expected salary?').toLowerCase().includes('immediate joiner'));

    assert.equal(isIncompleteThought('What patterns did you implement to handle service discovery and'), true);
    assert.equal(isIncompleteThought('ensure fast response times for frequently accessed'), true);
    assert.equal(isIncompleteThought('How do you ensure observability and trace errors effectively in a distributed'), true);
    assert.equal(isIncompleteThought('How do you design caching strategies with Redis and Caffeine?'), false);

    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.equal(serverSrc.includes('timeSinceLastAnswer <= 12000'), false, 'Must NOT glue next question onto previous question for 12s');
    assert.ok(serverSrc.includes('shouldMergeAsContinuation(cleanChunk, lastActiveQuestion, timeSinceLastAnswer)') && serverSrc.includes('timeSinceLastAnswerMs > maxWindowMs'), 'Must bound continuation merge cleanly via shouldMergeAsContinuation');

    // Verify answer_done fires BEFORE turn_summary_update and ledger entries carry answerId
    const roomId = 'test_anchor_order_' + Date.now();
    liveRooms.set(roomId, { hostWs: null, spectators: new Set(), history: [], narrativeLedger: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short', candidateContext: MOCK_VALID_PROFILE });
    const frames = [];
    const mockWs = { readyState: WebSocket.OPEN, send: (raw) => frames.push(JSON.parse(raw)) };
    try {
      await generateInstantAnswer('How do you optimize PostgreSQL joins?', mockWs, null, roomId, null, 'short', false, {
        tiers: [{
          label: 'Mock', model: 'mock',
          client: { chat: { completions: { create: async () => (async function* () { yield { choices: [{ delta: { content: 'Use EXPLAIN ANALYZE and composite indexes.' } }] }; })() } } }
        }]
      });
      const doneIdx = frames.findIndex(f => f.type === 'answer_done');
      const summaryIdx = frames.findIndex(f => f.type === 'turn_summary_update');
      assert.ok(doneIdx !== -1 && summaryIdx !== -1, 'Must emit both answer_done and turn_summary_update');
      assert.ok(doneIdx < summaryIdx, 'answer_done MUST fire before turn_summary_update so pastTurns[0] exists');
      const ledger = frames[summaryIdx].narrativeLedger;
      assert.ok(ledger && ledger[0] && ledger[0].answerId === frames[doneIdx].answerId, 'Ledger anchor must carry matching answerId');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Playbook Dec-04 Regressions: no leaked half-questions, strict <=70w Short ceiling, strict <=38w Yes/No cap, clean sentence trim', async () => {
    // 1. Mid-sentence holds from actual live transcript
    assert.equal(isIncompleteThought('How would you design resilient microservices without dropping'), true);
    assert.equal(isIncompleteThought('How would you handle distributed transactions without relying on two phase'), true);
    assert.equal(isIncompleteThought('does your data encryption strategy ensure protection across all'), true);
    assert.equal(isIncompleteThought('how would you design a blue green pipeline to ensure continuous'), true);

    // 2. Trailing overlap filter drops late Deepgram tail of already-answered question
    assert.equal(
      isTrailingOverlapOfPrevious('Spikes without dropping requests?', 'How would you design resilient microservices to handle traffic spikes without dropping'),
      true
    );
    assert.equal(
      isTrailingOverlapOfPrevious('Without relying on two phase commits?', 'How would you handle distributed transactions without relying on two phase'),
      true
    );
    assert.equal(
      isTrailingOverlapOfPrevious('How do you enforce GDPR across distributed storage tiers?', 'Would you favor Kafka over Pulsar for that event backbone'),
      false
    );

    // 3. Stale half-question prefix stripper cleans leaked previous question + interviewer praise
    assert.equal(
      stripStalePrefixQuestion('Is eventual consistency acceptable in your Saga implementation? Accurate. Would you favor Kafka over Pulsar for that event backbone?'),
      'Would you favor Kafka over Pulsar for that event backbone?'
    );
    assert.equal(
      stripStalePrefixQuestion('Compliance requirements like GDPR across distributed storage tiers? Understood. Moving to compliance, does your data encryption strategy ensure end to end protection?'),
      'does your data encryption strategy ensure end to end protection?'
    );

    // 4. Direct Yes/No detector distinguishes technical Yes/No from open design/comparison questions
    assert.equal(isYesNoQuestion('Is eventual consistency acceptable in your Saga implementation?'), true);
    assert.equal(isYesNoQuestion('Moving to compliance, does your data encryption strategy ensure end to end protection across all storage tiers?'), true);
    assert.equal(isYesNoQuestion('Would you favor Kafka over Pulsar for that event backbone?'), false);
    assert.equal(isYesNoQuestion('How would you design a zero downtime blue green deployment pipeline?'), false);

    // 5. Hard word ceiling enforcement: Short <= 70 words, Yes/No <= 38 words, complete sentence in answer_done.answer
    const roomId = 'test_word_cap_' + Date.now();
    liveRooms.set(roomId, { hostWs: null, spectators: new Set(), history: [], narrativeLedger: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short', candidateContext: MOCK_VALID_PROFILE });
    const longRamble = 'First sentence explains the core architecture cleanly using an API gateway and Kafka outbox buffering. ' +
      'Second sentence adds Resilience4j circuit breakers with Redis rate limiting and horizontal pod autoscaling on latency metrics. ' +
      'Third sentence keeps rambling about observability dashboards and distributed tracing spans across every downstream service. ' +
      'Fourth sentence definitely pushes this well past ninety words if left unchecked by the ceiling guard.';
    try {
      const shortFrames = [];
      const shortWs = { readyState: WebSocket.OPEN, send: (raw) => shortFrames.push(JSON.parse(raw)) };
      const shortAns = await generateInstantAnswer('How would you design resilient microservices for traffic spikes?', shortWs, null, roomId, null, 'short', false, {
        tiers: [{
          label: 'MockLong', model: 'mock',
          client: { chat: { completions: { create: async () => (async function* () {
            for (const w of longRamble.split(' ')) yield { choices: [{ delta: { content: w + ' ' } }] };
          })() } } }
        }]
      });
      const shortWords = shortAns.split(/\s+/).filter(Boolean).length;
      assert.ok(shortWords <= 70, `Short answer must be <= 70 words (got ${shortWords})`);
      assert.match(shortAns, /[.!?]$/, 'Short answer must end on a complete sentence');
      const shortDone = shortFrames.find(f => f.type === 'answer_done');
      assert.equal(shortDone.answer, shortAns, 'answer_done must send clean trimmed answer to frontend');

      const ynFrames = [];
      const ynWs = { readyState: WebSocket.OPEN, send: (raw) => ynFrames.push(JSON.parse(raw)) };
      const ynAns = await generateInstantAnswer('Is eventual consistency acceptable in your Saga implementation?', ynWs, null, roomId, null, 'short', false, {
        tiers: [{
          label: 'MockYesNo', model: 'mock',
          client: { chat: { completions: { create: async () => (async function* () {
            const ynRamble = 'Yes, eventual consistency works well for Sagas when short read staleness is acceptable. Each service writes state and an outbox event atomically while compensating transactions handle rollbacks. And here is a third extra sentence that should be cut off cleanly.';
            for (const w of ynRamble.split(' ')) yield { choices: [{ delta: { content: w + ' ' } }] };
          })() } } }
        }]
      });
      const ynWords = ynAns.split(/\s+/).filter(Boolean).length;
      assert.ok(ynWords <= 38, `Yes/No answer must be <= 38 words (got ${ynWords})`);
      assert.match(ynAns, /[.!?]$/, 'Yes/No answer must end on a complete sentence');

      // Deep mode must strictly cap at <= 140 words and <= 2 paragraphs
      const deepFrames = [];
      const deepWs = { readyState: WebSocket.OPEN, send: (raw) => deepFrames.push(JSON.parse(raw)) };
      const deepRamble =
        'Use a lease-based lock stored in a quorum service like etcd so each instance writes a short-lived lease key and only proceeds while renewing before TTL expires. Because a majority quorum owns the lease, network partitions cannot allow two active leaders simultaneously.\n\n' +
        'Pair that with exponential backoff retries, fencing tokens in payload headers, and downstream verification before state-changing writes so stale leaders get rejected cleanly under heavy load.\n\n' +
        'Third extra paragraph that should never be emitted in deep mode because strict two-paragraph and one-hundred-forty-word ceilings apply to every detailed answer in production.';
      const deepAns = await generateInstantAnswer('How do you prevent split brain during network partitions with distributed locks?', deepWs, null, roomId, null, 'deep', false, {
        tiers: [{
          label: 'MockDeep', model: 'mock',
          client: { chat: { completions: { create: async () => (async function* () {
            for (const part of deepRamble.split(' ')) yield { choices: [{ delta: { content: part + ' ' } }] };
          })() } } }
        }]
      });
      const deepWords = deepAns.split(/\s+/).filter(Boolean).length;
      const deepParas = deepAns.split(/\n\s*\n/).filter(Boolean).length;
      assert.ok(deepWords <= 140, `Deep answer must be <= 140 words (got ${deepWords})`);
      assert.ok(deepParas <= 2, `Deep answer must be <= 2 paragraphs (got ${deepParas})`);
      assert.match(deepAns, /[.!?]$/, 'Deep answer must end on a complete sentence');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Universal Stack-Agnostic Prompt & Conditional JD Gating: zero Java leakage on Python/Frontend and JD only on experience turns', async () => {
    // 1. Conditional stack pack routing
    const pyPack = buildConditionalStackGuardrails('How do you handle CPU-bound work with asyncio?', 'Senior Python Engineer: FastAPI, PostgreSQL, Celery');
    assert.ok(pyPack.includes('PYTHON:'), 'Python profile/question must attach PYTHON pack');
    assert.equal(pyPack.includes('JAVA/SPRING:'), false, 'Python profile/question must NOT leak JAVA/SPRING pack');

    const fePack = buildConditionalStackGuardrails('How do you structure state in Angular?', 'Senior Frontend Engineer: Angular, RxJS, TypeScript');
    assert.ok(fePack.includes('FRONTEND:'), 'Angular question must attach FRONTEND pack');
    assert.equal(fePack.includes('JAVA/SPRING:'), false, 'Frontend profile/question must NOT leak JAVA/SPRING pack');

    const distPack = buildConditionalStackGuardrails('How do you prevent split brain with distributed locks?', 'Senior Go Engineer: Go, etcd');
    assert.ok(distPack.includes('DISTRIBUTED SYSTEMS/DB:'), 'Distributed lock question must attach DISTRIBUTED SYSTEMS/DB pack');
    assert.ok(distPack.includes('GO/RUST:'), 'Go profile must attach GO/RUST pack');
    assert.equal(distPack.includes('JAVA/SPRING:'), false, 'Go profile must NOT leak JAVA/SPRING pack');

    // 2. Conditional JD gating
    assert.equal(shouldAttachJobDescription('How does optimistic vs pessimistic locking work?'), false);
    assert.equal(shouldAttachJobDescription('How do you prevent split brain during network partitions?'), false);
    assert.equal(shouldAttachJobDescription('Have you worked with Kafka and Golang?'), true);
    assert.equal(shouldAttachJobDescription('Tell me about a time you solved a tough production outage.'), true);
    assert.equal(shouldAttachJobDescription('Why are you interested in this role?'), true);

    // 3. End-to-end prompt verification on Python room with saved JD
    const pyProfile = compileQuickProfile({
      name: 'Priya Nair',
      targetRole: 'Senior Python Backend Engineer',
      yearsExperience: '6 years',
      techStack: 'Python 3.12, FastAPI, PostgreSQL, Redis, Celery, Docker, AWS',
      highlights: 'Built async API gateways and Celery worker pipelines for real-time billing.'
    });
    const roomId = 'test_universal_py_' + Date.now();
    liveRooms.set(roomId, {
      hostWs: null, spectators: new Set(), history: [], narrativeLedger: [],
      currentQuestion: '', currentAnswer: '', answerStyle: 'short',
      candidateContext: pyProfile,
      jobDescription: 'Senior Python Engineer with FastAPI and Kubernetes experience.'
    });

    const capturedPrompts = [];
    const mockTier = {
      label: 'MockCapture', model: 'mock',
      client: {
        chat: {
          completions: {
            create: async (req) => {
              capturedPrompts.push(req.messages[0].content);
              return (async function* () { yield { choices: [{ delta: { content: 'Clean spoken answer.' } }] }; })();
            }
          }
        }
      }
    };

    try {
      // Pure conceptual question -> NO JD, NO Java/Spring, YES Python, static core BEFORE dynamic mode
      await generateInstantAnswer('How does the Python GIL affect asyncio versus multiprocessing?', null, null, roomId, null, 'short', false, { tiers: [mockTier] });
      const conceptPrompt = capturedPrompts[0];
      assert.equal(conceptPrompt.includes('TARGET JOB DESCRIPTION'), false, 'Pure conceptual question must NOT attach JD');
      assert.equal(conceptPrompt.includes('JAVA/SPRING:'), false, 'Python user must NOT receive Java/Spring rules');
      assert.equal(conceptPrompt.includes('PayPal'), false, 'Universal core must NOT hardcode personal employer names');
      assert.ok(conceptPrompt.includes('PYTHON:'), 'Python user must receive PYTHON guardrail pack');
      assert.ok(conceptPrompt.indexOf('VOICE CADENCE EXAMPLES:') < conceptPrompt.indexOf('ACTIVE LENGTH MODE'), 'Static core must precede dynamic Short/Deep mode for prefix caching');

      // Experience question -> DOES attach JD
      await generateInstantAnswer('Tell me about your production experience with FastAPI and Kubernetes.', null, null, roomId, null, 'short', false, { tiers: [mockTier] });
      const expPrompt = capturedPrompts[1];
      assert.ok(expPrompt.includes('TARGET JOB DESCRIPTION (FRAMING LENS ONLY'), 'Experience question MUST attach JD');
      assert.ok(expPrompt.includes('FastAPI and Kubernetes experience'), 'Experience question MUST include saved JD text');
      assert.ok(expPrompt.startsWith('You coach a Senior Software Engineer'), 'Opening line should consistently target Senior Software Engineer level');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Hedged Racing: fast Tier 1 (< hedgeDelayMs) never invokes Tier 2 ($0 extra LLM cost)', async () => {
    const roomId = 'test_hedge_fast_' + Date.now();
    liveRooms.set(roomId, { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short', candidateContext: MOCK_VALID_PROFILE });

    let hedgeCalls = 0;
    const fastPrimary = {
      label: 'Fast Cerebras', model: 'qwen-3.8-27b', isCerebras: true,
      client: {
        chat: {
          completions: {
            create: async () => (async function* () {
              yield { choices: [{ delta: { content: 'Fast primary ' } }] };
              yield { choices: [{ delta: { content: 'wins cleanly.' } }] };
            })()
          }
        }
      }
    };
    const hedgeBackup = {
      label: 'Groq Hedge', model: 'qwen/qwen3.8-27b', isCerebras: false,
      client: {
        chat: {
          completions: {
            create: async () => {
              hedgeCalls++;
              return (async function* () { yield { choices: [{ delta: { content: 'Should never run.' } }] }; })();
            }
          }
        }
      }
    };

    try {
      const ans = await generateInstantAnswer(
        'How does consistent hashing reduce cache re-distribution?',
        null, null, roomId, null, 'short', false,
        { tiers: [fastPrimary, hedgeBackup], ttftTimeoutMs: 1000, hedgeDelayMs: 120 }
      );
      assert.equal(ans, 'Fast primary wins cleanly.');
      assert.equal(hedgeCalls, 0, 'Tier 2 hedge MUST NOT be called when Tier 1 emits token 1 before hedgeDelayMs');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Hedged Racing: slow Tier 1 triggers Tier 2 after hedgeDelayMs, streams winner, and aborts loser cleanly', async () => {
    const roomId = 'test_hedge_race_' + Date.now();
    liveRooms.set(roomId, { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short', candidateContext: MOCK_VALID_PROFILE });

    const sentFrames = [];
    const mockWs = { readyState: WebSocket.OPEN, send: (raw) => sentFrames.push(JSON.parse(raw)) };
    let primaryAborted = false;
    let hedgeCalls = 0;

    const slowPrimary = {
      label: 'Slow Cerebras', model: 'qwen-3.8-27b', isCerebras: true,
      client: {
        chat: {
          completions: {
            create: async (_opts, reqOpts) => new Promise((_, reject) => {
              reqOpts.signal.addEventListener('abort', () => {
                primaryAborted = true;
                reject(reqOpts.signal.reason || new Error('Aborted'));
              });
            })
          }
        }
      }
    };
    const fastHedge = {
      label: 'Fast Groq Hedge', model: 'qwen/qwen3.8-27b', isCerebras: false,
      client: {
        chat: {
          completions: {
            create: async () => {
              hedgeCalls++;
              return (async function* () {
                yield { choices: [{ delta: { content: 'Groq hedge ' } }] };
                yield { choices: [{ delta: { content: 'answered fast.' } }] };
              })();
            }
          }
        }
      }
    };

    try {
      const t0 = Date.now();
      const ans = await generateInstantAnswer(
        'Explain write-ahead logging in PostgreSQL crash recovery.',
        mockWs, null, roomId, null, 'short', false,
        { tiers: [slowPrimary, fastHedge], ttftTimeoutMs: 1200, hedgeDelayMs: 40 }
      );
      const elapsed = Date.now() - t0;

      assert.equal(ans, 'Groq hedge answered fast.');
      assert.equal(hedgeCalls, 1, 'Hedge tier must be launched once after hedgeDelayMs');
      assert.equal(primaryAborted, true, 'Slow primary must be aborted once hedge emits first token');
      assert.ok(elapsed < 600, `Hedged response must beat primary 1200ms timeout (took ${elapsed}ms)`);
      const tokens = sentFrames.filter(f => f.type === 'answer_token').map(f => f.token).join('');
      assert.equal(tokens, 'Groq hedge answered fast.', 'No interleaved tokens across competing streams');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Hedged Racing: fast failure of Tier 1 launches Tier 2 immediately, and double-failure advances to Tier 3', async () => {
    const roomId = 'test_hedge_tier3_' + Date.now();
    liveRooms.set(roomId, { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short', candidateContext: MOCK_VALID_PROFILE });

    const callOrder = [];
    const errPrimary = {
      label: 'Err Primary', model: 'qwen-3.8-27b', isCerebras: true,
      client: { chat: { completions: { create: async () => { callOrder.push('T1'); throw new Error('429 rate limit'); } } } }
    };
    const errHedge = {
      label: 'Err Hedge', model: 'qwen/qwen3.8-27b', isCerebras: false,
      client: { chat: { completions: { create: async () => { callOrder.push('T2'); throw new Error('503 overloaded'); } } } }
    };
    const okTier3 = {
      label: 'OK Tier 3', model: 'openai/gpt-oss-120b', isCerebras: false,
      client: {
        chat: {
          completions: {
            create: async () => {
              callOrder.push('T3');
              return (async function* () { yield { choices: [{ delta: { content: 'Tier 3 saved the turn.' } }] }; })();
            }
          }
        }
      }
    };

    try {
      const t0 = Date.now();
      const ans = await generateInstantAnswer(
        'How does Raft leader election prevent split brain?',
        null, null, roomId, null, 'short', false,
        { tiers: [errPrimary, errHedge, okTier3], ttftTimeoutMs: 1000, hedgeDelayMs: 400 }
      );
      const elapsed = Date.now() - t0;

      assert.equal(ans, 'Tier 3 saved the turn.');
      assert.deepEqual(callOrder, ['T1', 'T2', 'T3'], 'Must advance T1 -> T2 (immediately on T1 error) -> T3 cleanly');
      assert.ok(elapsed < 300, `T1 error must launch T2 immediately without waiting 400ms hedgeDelayMs (took ${elapsed}ms)`);
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Intro / Tell Me About Yourself Route & Half-Question Dangling Guard (Playbook Dec-06 Fixes)', async () => {
    // 1. Intro / background detector
    assert.equal(isIntroOrBackgroundQuestion('Tell me about yourself.'), true);
    assert.equal(isIntroOrBackgroundQuestion('Could you walk me through your overall professional experience?'), true);
    assert.equal(isIntroOrBackgroundQuestion('Give me a quick intro of your background.'), true);
    assert.equal(isIntroOrBackgroundQuestion('How does Redis handle cache stampede?'), false);

    // 2. Hard dangling word detector blocks Q27-style half-questions ("...walk me through your")
    assert.equal(endsWithHardDanglingWord('Based on the complex systems we just discussed, can you walk me through your'), true);
    assert.equal(endsWithHardDanglingWord('Can you explain the'), true);
    assert.equal(endsWithHardDanglingWord('Can you walk me through your overall professional experience?'), false);

    // 3. Intro route gives Present->Past->Forward prompt and NEVER chops a 4-paragraph intro at 47 words (Q29 fix)
    const roomId = 'test_intro_fix_' + Date.now();
    liveRooms.set(roomId, { hostWs: null, spectators: new Set(), history: [], narrativeLedger: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short', candidateContext: MOCK_VALID_PROFILE });

    let capturedSysPrompt = '';
    const fourShortParagraphIntro =
      'I have over eight years of experience building distributed backend systems in Java and Kafka.\n\n' +
      'Most recently at PayPal, I architected step-up identity verification microservices using Spring Kafka and transactional outboxes.\n\n' +
      'Before that at 1kosmos, I built real-time MFA connectors with OAuth and low-latency event streams.\n\n' +
      'Earlier at GitLab and Tampa General, I owned REST APIs, RabbitMQ pipelines, and patient portals, and now I am looking to solve high-throughput platform problems.';

    const mockIntroTier = {
      label: 'MockIntro', model: 'qwen-3.8-27b',
      client: {
        chat: {
          completions: {
            create: async (req) => {
              capturedSysPrompt = req.messages[0].content;
              return (async function* () {
                for (const chunk of fourShortParagraphIntro.match(/\S+\s*|\n+/g)) {
                  yield { choices: [{ delta: { content: chunk } }] };
                }
              })();
            }
          }
        }
      }
    };

    try {
      const introAns = await generateInstantAnswer(
        'Tell me about yourself and walk me through your overall professional experience.',
        null, null, roomId, null, 'short', false,
        { tiers: [mockIntroTier] }
      );
      assert.ok(capturedSysPrompt.includes('INTRO / TELL ME ABOUT YOURSELF'), 'Must activate dedicated Intro length mode even in Short mode');
      assert.ok(capturedSysPrompt.includes('Present -> Past -> Forward'), 'Must instruct Present->Past->Forward order');
      assert.ok(introAns.includes('PayPal'), 'Must preserve PayPal');
      assert.ok(introAns.includes('1kosmos'), 'Must NOT chop off 3rd short paragraph (1kosmos)');
      assert.ok(introAns.includes('GitLab'), 'Must NOT chop off 4th short paragraph (GitLab)');
      const paras = introAns.split(/\n\s*\n/).filter(Boolean).length;
      assert.ok(paras <= 2, `Final intro must stay <= 2 clean paragraphs (got ${paras})`);
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Recruiter Copilot Mandatory Resume Gate: blocks recruiter calls without resume with resume_required and zero LLM calls', async () => {
    const recRoomId = 'recruiter_no_resume_' + Date.now();
    liveRooms.set(recRoomId, { hostWs: null, spectators: new Set(), history: [], narrativeLedger: [], currentQuestion: '', currentAnswer: '', answerStyle: 'short', candidateContext: '' });
    const sentFrames = [];
    const mockWs = { readyState: WebSocket.OPEN, send: (raw) => sentFrames.push(JSON.parse(raw)) };
    let llmCalled = 0;

    try {
      const ans = await generateInstantAnswer(
        'Are you open to a senior backend contract role on W2?',
        mockWs, null, recRoomId, null, 'short', false,
        {
          isRecruiter: true,
          tiers: [{
            label: 'MockRecNoResume', model: 'qwen-3.8-27b',
            client: {
              chat: {
                completions: {
                  create: async () => {
                    llmCalled++;
                    return (async function* () {
                      yield { choices: [{ delta: { content: 'Should never be called without resume.' } }] };
                    })();
                  }
                }
              }
            }
          }]
        }
      );
      assert.equal(llmCalled, 0, 'Recruiter Copilot MUST block LLM calls when no resume/quick profile is saved');
      assert.equal(sentFrames.some(f => f.type === 'resume_required'), true, 'Recruiter Copilot MUST emit resume_required when no resume is saved');
      assert.equal(ans, '', 'Blocked answer must return empty string');
    } finally {
      liveRooms.delete(recRoomId);
    }
  });

  await t.test('Prefix Caching: keeps static core + Candidate Profile byte-identical across turns/modes and sets Cerebras-only prompt_cache_key', async () => {
    const roomId = 'test_prefix_cache_' + Date.now();
    liveRooms.set(roomId, {
      hostWs: null,
      spectators: new Set(),
      history: [],
      narrativeLedger: [{ q: 'Previous Q', a: 'Previous A' }],
      currentQuestion: '',
      currentAnswer: '',
      answerStyle: 'short',
      candidateContext: MOCK_VALID_PROFILE,
      jobDescription: 'Looking for a Senior Backend Engineer skilled in Kafka and AWS.'
    });

    const capturedCerebrasReqs = [];
    const capturedGroqReqs = [];

    const mockCerebrasTier = {
      label: 'MockCerebras',
      model: 'qwen-3.8-27b',
      isCerebras: true,
      client: {
        chat: {
          completions: {
            create: async (req) => {
              capturedCerebrasReqs.push(req);
              return (async function* () {
                yield { choices: [{ delta: { content: 'Kafka partitions scale throughput horizontally while preserving per-key ordering.' } }] };
              })();
            }
          }
        }
      }
    };

    const mockGroqTier = {
      label: 'MockGroq',
      model: 'qwen/qwen3.8-27b',
      isCerebras: false,
      client: {
        chat: {
          completions: {
            create: async (req) => {
              capturedGroqReqs.push(req);
              return (async function* () {
                yield { choices: [{ delta: { content: 'Redis uses single-threaded event loops for predictable sub-millisecond reads.' } }] };
              })();
            }
          }
        }
      }
    };

    try {
      await generateInstantAnswer(
        'How does Kafka guarantee message ordering across partitions in your experience?',
        null, null, roomId, null, 'short', false,
        { tiers: [mockCerebrasTier] }
      );
      await generateInstantAnswer(
        'Explain optimistic vs pessimistic locking in PostgreSQL.',
        null, null, roomId, null, 'deep', false,
        { tiers: [mockCerebrasTier] }
      );
      await generateInstantAnswer(
        'How does Redis handle eviction policies?',
        null, null, roomId, null, 'short', false,
        { tiers: [mockGroqTier] }
      );

      assert.equal(capturedCerebrasReqs.length, 2);
      assert.equal(capturedGroqReqs.length, 1);

      const sys1 = capturedCerebrasReqs[0].messages[0].content;
      const sys2 = capturedCerebrasReqs[1].messages[0].content;

      const profileIdx1 = sys1.indexOf('Candidate Profile:');
      const modeIdx1 = sys1.indexOf('ACTIVE LENGTH MODE');
      const jdIdx1 = sys1.indexOf('TARGET JOB DESCRIPTION');
      const ledgerIdx1 = sys1.indexOf('ESTABLISHED INTERVIEW TURNS');

      assert.ok(profileIdx1 > 0, 'Must contain Candidate Profile');
      assert.ok(modeIdx1 > profileIdx1, 'Candidate Profile must precede ACTIVE LENGTH MODE for prefix caching');
      assert.ok(jdIdx1 > modeIdx1, 'Dynamic Job Description must come after ACTIVE LENGTH MODE');
      assert.ok(ledgerIdx1 > modeIdx1, 'Dynamic Narrative Ledger must come after ACTIVE LENGTH MODE');

      const prefix1 = sys1.slice(0, sys1.indexOf('ACTIVE LENGTH MODE'));
      const prefix2 = sys2.slice(0, sys2.indexOf('ACTIVE LENGTH MODE'));
      assert.equal(prefix1, prefix2, 'Static prefix (core rules + Candidate Profile) must be byte-for-byte identical across different domains and Short/Deep modes');

      assert.equal(capturedCerebrasReqs[0].prompt_cache_key, `planck:${roomId}:qa`, 'Cerebras request must set stable session prompt_cache_key');
      assert.equal(capturedCerebrasReqs[1].prompt_cache_key, capturedCerebrasReqs[0].prompt_cache_key, 'Cerebras prompt_cache_key must match across turns');
      assert.equal(capturedGroqReqs[0].prompt_cache_key, undefined, 'Groq request must NOT receive Cerebras-only prompt_cache_key');
    } finally {
      liveRooms.delete(roomId);
    }
  });

  await t.test('Live HUD Question Box: zero double/4x duplication on Auto/Manual Solve & strict <=28vh scrollable question cap', () => {
    const vm = require('node:vm');
    const liveHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'live.html'), 'utf8');

    // 1. Extract & execute real cleanClientText() and KineticStreamer from live.html
    const cleanMatch = liveHtml.match(/function cleanClientText\(text\)[\s\S]*?\n    \}/);
    const streamerMatch = liveHtml.match(/class KineticStreamer \{[\s\S]*?\n    \}/);
    assert.ok(cleanMatch, 'Must find cleanClientText in live.html');
    assert.ok(streamerMatch, 'Must find KineticStreamer in live.html');

    const sandbox = {
      document: {
        createDocumentFragment() { return { nodes: [], appendChild(n) { this.nodes.push(n); } }; },
        createElement(tag) {
          return {
            nodeType: 1,
            tagName: tag.toUpperCase(),
            className: '',
            textContent: '',
            classList: { contains(c) { return String(this._owner.className).split(/\s+/).includes(c); }, _owner: null }
          };
        }
      }
    };
    const origCreate = sandbox.document.createElement;
    sandbox.document.createElement = (tag) => {
      const el = origCreate(tag);
      el.classList._owner = el;
      return el;
    };
    vm.runInNewContext(`${cleanMatch[0]}\n${streamerMatch[0]}\nthis.cleanClientText = cleanClientText;\nthis.KineticStreamer = KineticStreamer;`, sandbox);

    // 2. Verify cleanClientText collapses exact 50+ word doubled quote-glued interviewer prompt from live screenshot
    const doubledScreenshot = '"That is a rock solid strategy. By coupling exponential back off and jitter with dead letter queues, you prevent cascading failures and alert fatigue while preserving system durability. This effectively balances eventual consistency with practical operational oversight. Since you\'ve got a firm grasp on distributed resilience, let\'s shift gears to system design. Briefly outline how you would approach scaling a real time notification service for millions of active users."That is a rock solid strategy. By coupling exponential back off and jitter with dead letter queues, you prevent cascading failures and alert fatigue while preserving system durability. This effectively balances eventual consistency with practical operational oversight. Since you\'ve got a firm grasp on distributed resilience, let\'s shift gears to system design. Briefly outline how you would approach scaling a real time notification service for millions of active users.';
    const cleaned = sandbox.cleanClientText(doubledScreenshot);
    const occurrences = cleaned.toLowerCase().split('that is a rock solid strategy').length - 1;
    assert.equal(occurrences, 1, `Doubled 50+ word prompt must collapse to 1 copy (got ${occurrences}): ${cleaned}`);
    assert.ok(cleaned.includes('millions of active users.'), 'Must preserve full clean question without truncation');

    // 3. Verify KineticStreamer wipes foreign quoted TextNodes (e.g. after answer_start / Solve click) before appending live spans
    const fakeContainer = {
      childNodes: [],
      set innerHTML(val) {
        this.childNodes = val ? [{ nodeType: 3, textContent: val }] : [];
      },
      get textContent() {
        return this.childNodes.map(n => n.textContent).join('');
      },
      appendChild(frag) {
        if (frag && Array.isArray(frag.nodes)) this.childNodes.push(...frag.nodes);
        else if (frag) this.childNodes.push(frag);
      },
      removeChild(n) {
        const idx = this.childNodes.lastIndexOf(n);
        if (idx >= 0) this.childNodes.splice(idx, 1);
      },
      get lastChild() { return this.childNodes[this.childNodes.length - 1]; }
    };
    const streamer = new sandbox.KineticStreamer(fakeContainer);
    // Simulate Solve click writing quoted TextNode directly into container
    streamer.clear();
    fakeContainer.innerHTML = '"Briefly outline how you would approach scaling"';
    // Simulate interviewer continuing speech -> streamer.update must self-heal & replace TextNode instead of appending after it
    streamer.update('Briefly outline how you would approach scaling a notification service');
    const rendered = fakeContainer.textContent.trim();
    assert.equal(rendered.split('Briefly outline').length - 1, 1, `KineticStreamer must never leave quoted TextNode + duplicate spans (got: ${rendered})`);
    assert.ok(!rendered.includes('"'), 'Live streamed question must not contain stray leftover static quotes');

    // 4. Verify live.html wiring: submitManualQuestion clears streamer & debounces identical Solve clicks, shouldCarryPrevQuestion clears streamer, and question card is capped <=28vh with internal scroll
    assert.ok(liveHtml.includes('hasForeignDomState()'), 'KineticStreamer must guard against foreign DOM TextNodes');
    assert.ok(liveHtml.includes('lastManualSolveKey') && liveHtml.includes('qaStreamer.clear()'), 'submitManualQuestion must clear KineticStreamer and debounce duplicate Solve clicks');
    assert.ok(liveHtml.includes('#interviewerQuestionCard {') && liveHtml.includes('max-height: 28vh;') && liveHtml.includes('max-height: 28dvh;'), 'Interviewer Question card must be strictly capped at <=28% viewport height');
    assert.ok(liveHtml.includes('id="qaLiveSpeechScroll"') && liveHtml.includes('overflow-y-auto'), 'Long interviewer questions must scroll inside dedicated #qaLiveSpeechScroll container without crushing the answer screen');
    assert.ok(liveHtml.includes('id="stealthViewSwitchContainer"') && liveHtml.includes('id="stealthMorePopover"'), 'Stealth App Row 1 must include Answers|Code switcher and More (•••) popover');
    assert.ok(
      liveHtml.indexOf('id="stealthViewSwitchContainer"') < liveHtml.indexOf('id="mobileSnapBtn"') &&
      liveHtml.indexOf('id="stealthMorePopover"') < liveHtml.indexOf('id="mobilePinBtn"') &&
      liveHtml.includes('<span>Answer</span>') &&
      liveHtml.includes('<span>Code</span>') &&
      liveHtml.includes('* 0.8625'),
      'Stealth App Row 1 must place Answer|Code at the start with balanced button sizing, move Pin inside More, and extend window height 15% downwards for Question tab'
    );
    assert.ok(
      liveHtml.includes('Answer Length') &&
      liveHtml.includes('Auto Scroll Speed') &&
      liveHtml.includes('id="qaHistoryDownloadBtn"') &&
      liveHtml.includes('Past Q&amp;A (') &&
      liveHtml.includes('Download Q&amp;A'),
      'Stealth More popover must use Answer Length (Short/Long) & Auto Scroll Speed, and bottom history bar must include Past Q&A + Download Q&A'
    );
    assert.ok(liveHtml.includes('html.is-stealth-app #qaPrompterHeaderBar') && liveHtml.includes('id="qaPrompterHeaderBar"'), 'Stealth App compact mode must collapse redundant 2-row prompter header into Row 1 & More popover');
    assert.ok(
      liveHtml.includes('html.is-stealth-app #interviewerQuestionCard') &&
      liveHtml.includes('min-height: 125px;') &&
      liveHtml.includes('html.is-stealth-app #qaAnswerCard'),
      'Stealth App compact mode must expand Question card downwards (min-height 125px) while preserving Answer tab height'
    );
    assert.ok(
      liveHtml.includes('id="qaManualSolveBtn"') &&
      liveHtml.includes('<span>Answer</span>') &&
      liveHtml.includes('>Space</kbd>') &&
      /if\s*\(e\.code\s*===\s*'Space'\)[\s\S]{0,180}activeGenerationMode\s*===\s*'manual'[\s\S]{0,120}triggerManualAnswerForCurrentQuestion\(\)/.test(liveHtml),
      'Manual mode button must be labeled Answer with Space kbd badge and Spacebar must trigger answer generation in manual mode'
    );
  });
});
