#!/usr/bin/env node
/**
 * Planck.ai Stage 1 Stress / Load Test (100 Concurrent Authenticated WebSockets + HTTP)
 * Zero external API cost (runs in isolated TEST=true mode against real Express + ws server).
 *
 * Usage:
 *   node scripts/load_test.js
 *   node scripts/load_test.js --users 100 --hold 15 --http-burst 200
 */

process.env.TEST = 'true';
process.env.NODE_ENV = 'test';
// Disable real external API keys during Stage 1 pure server/WS stress test
process.env.DEEPGRAM_API_KEY = '';
process.env.GROQ_API_KEY = '';
process.env.CEREBRAS_API_KEY = '';

const { performance, monitorEventLoopDelay } = require('perf_hooks');
const WebSocket = require('ws');

const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1] !== undefined) return Number(args[idx + 1]) || fallback;
  return fallback;
}

const CONCURRENT_USERS = getArg('--users', 100);
const HOLD_SECONDS = getArg('--hold', 15);
const HTTP_BURST_REQUESTS = getArg('--http-burst', 200);
const RAMP_MS = getArg('--ramp-ms', 2500);

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function makeFakeJwt(sub) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    sub,
    exp: Math.floor(Date.now() / 1000) + 3600
  })).toString('base64url');
  return `${header}.${payload}.loadtest_sig`;
}

function formatMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function run() {
  // Silence noisy per-connection server console logs so the load test report stays readable
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};

  const {
    server,
    liveRooms,
    setCachedAuthUser,
    applyDodoCredit,
    pendingSubscriptionUpdates
  } = require('../server.js');

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const httpBase = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  // Restore stdout for our load test output
  const out = (...m) => origLog(...m);

  out(`\n=================================================================`);
  out(`⚡ PLANCK.AI STAGE 1 STRESS TEST — ${CONCURRENT_USERS} CONCURRENT WEBSOCKETS`);
  out(`=================================================================`);
  out(`Target: ${wsBase} | Hold: ${HOLD_SECONDS}s | HTTP Burst: ${HTTP_BURST_REQUESTS} reqs`);

  const eld = monitorEventLoopDelay({ resolution: 10 });
  eld.enable();

  const memBaseline = process.memoryUsage();
  out(`[Baseline] RSS: ${formatMb(memBaseline.rss)} | HeapUsed: ${formatMb(memBaseline.heapUsed)} | liveRooms: ${liveRooms.size}`);

  // 1. Pre-seed distinct authenticated users (valid UUIDs + Pro 30-day passes via applyDodoCredit)
  const users = [];
  for (let i = 1; i <= CONCURRENT_USERS; i++) {
    const hex = i.toString(16).padStart(12, '0');
    const id = `00000000-0000-4000-8000-${hex}`;
    const token = makeFakeJwt(id);
    const roomId = `load_room_${i}`;
    setCachedAuthUser(token, {
      id,
      email: `loaduser_${i}@planck.test`,
      user_metadata: { full_name: `Load User ${i}` }
    });
    await applyDodoCredit({
      userId: id,
      userEmail: `loaduser_${i}@planck.test`,
      planTier: 'pro',
      minutesToGrant: 270,
      interviewMinutesToGrant: 240,
      recruiterMinutesToGrant: 30,
      dodoPayId: `pay_loadtest_${i}_${Date.now()}`,
      source: 'load_test_seed'
    });
    users.push({ id, token, roomId, index: i });
  }

  // 2. Ramp 0 -> CONCURRENT_USERS simultaneous authenticated host WebSockets
  const wsConnectLatencies = [];
  const wsErrors = [];
  const unexpectedCloses = [];
  const sockets = [];
  let wsMessagesSent = 0;
  let wsMessagesReceived = 0;
  let quotaUpdatesReceived = 0;

  const rampStart = performance.now();
  const perUserDelay = Math.max(1, Math.floor(RAMP_MS / CONCURRENT_USERS));

  const connectPromises = users.map((u, idx) => new Promise((resolve) => {
    setTimeout(() => {
      const t0 = performance.now();
      const ws = new WebSocket(`${wsBase}/ws?role=host&roomId=${encodeURIComponent(u.roomId)}&mode=interview`, {
        headers: {
          Authorization: `Bearer ${u.token}`,
          Origin: httpBase
        }
      });

      let settled = false;
      const done = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };

      const connectTimeout = setTimeout(() => {
        wsErrors.push(`User ${u.index}: connect timeout`);
        try { ws.terminate(); } catch (e) {}
        done(false);
      }, 8000);

      ws.on('open', () => {
        clearTimeout(connectTimeout);
        wsConnectLatencies.push(performance.now() - t0);
        sockets.push({ ws, user: u });
        done(true);
      });

      ws.on('message', (data) => {
        wsMessagesReceived++;
        try {
          const parsed = JSON.parse(data.toString());
          if (parsed.type === 'quota_update') quotaUpdatesReceived++;
        } catch (e) {}
      });

      ws.on('error', (err) => {
        clearTimeout(connectTimeout);
        wsErrors.push(`User ${u.index}: ${err.message}`);
        done(false);
      });

      ws.on('close', (code) => {
        if (!ws._expectedClose) {
          unexpectedCloses.push(`User ${u.index}: code=${code}`);
        }
      });
    }, idx * perUserDelay);
  }));

  await Promise.all(connectPromises);
  const rampElapsedMs = Math.round(performance.now() - rampStart);
  const memAtPeakConnect = process.memoryUsage();
  out(`[Connected] ${sockets.length}/${CONCURRENT_USERS} WS open in ${rampElapsedMs}ms | liveRooms: ${liveRooms.size} | RSS: ${formatMb(memAtPeakConnect.rss)} | HeapUsed: ${formatMb(memAtPeakConnect.heapUsed)}`);

  // 3. Sustain traffic for HOLD_SECONDS: every WS sends realistic 1s audio_active_tick + style toggles
  const tickInterval = setInterval(() => {
    for (const s of sockets) {
      if (s.ws.readyState === WebSocket.OPEN) {
        s.ws.send(JSON.stringify({ type: 'audio_active_tick', category: 'interview' }));
        wsMessagesSent++;
      }
    }
  }, 1000);

  // Send an immediate style/mode config burst across all 100 rooms
  for (const s of sockets) {
    if (s.ws.readyState === WebSocket.OPEN) {
      s.ws.send(JSON.stringify({ type: 'set_answer_style', style: 'short' }));
      s.ws.send(JSON.stringify({ type: 'set_generation_mode', mode: 'auto' }));
      wsMessagesSent += 2;
    }
  }

  // 4. Concurrently fire HTTP burst while all 100 WebSockets are active
  const httpLatencies = [];
  const httpStatusCounts = {};
  const httpErrors = [];
  const endpoints = [
    { path: '/healthz', auth: false },
    { path: '/api/subscription/plans', auth: false },
    { path: '/', auth: false },
    { path: '/api/auth/me', auth: true }
  ];

  const httpStart = performance.now();
  const batchSize = 25;
  for (let offset = 0; offset < HTTP_BURST_REQUESTS; offset += batchSize) {
    const slice = Math.min(batchSize, HTTP_BURST_REQUESTS - offset);
    await Promise.all(Array.from({ length: slice }, async (_, j) => {
      const reqNum = offset + j;
      const ep = endpoints[reqNum % endpoints.length];
      const user = users[reqNum % users.length];
      const t0 = performance.now();
      try {
        const headers = ep.auth ? { Authorization: `Bearer ${user.token}` } : {};
        const res = await fetch(`${httpBase}${ep.path}`, { headers });
        await res.arrayBuffer();
        httpLatencies.push(performance.now() - t0);
        httpStatusCounts[res.status] = (httpStatusCounts[res.status] || 0) + 1;
      } catch (e) {
        httpErrors.push(e.message);
      }
    }));
  }
  const httpElapsedMs = Math.round(performance.now() - httpStart);

  // Wait remaining hold window so ticks keep hammering all 100 sockets
  const elapsedSinceHttp = performance.now() - httpStart;
  const remainingHoldMs = Math.max(0, HOLD_SECONDS * 1000 - elapsedSinceHttp);
  if (remainingHoldMs > 0) {
    await new Promise((r) => setTimeout(r, remainingHoldMs));
  }

  clearInterval(tickInterval);
  const memPeakHold = process.memoryUsage();
  const stillOpenAtEnd = sockets.filter(s => s.ws.readyState === WebSocket.OPEN).length;

  // 5. Gracefully disconnect all 100 WebSockets and check post-disconnect state
  await Promise.all(sockets.map(s => new Promise((resolve) => {
    s.ws._expectedClose = true;
    if (s.ws.readyState === WebSocket.CLOSED) return resolve();
    s.ws.once('close', resolve);
    try { s.ws.close(1000, 'load_test_done'); } catch (e) { resolve(); }
    setTimeout(resolve, 1500);
  })));

  await new Promise((r) => setTimeout(r, 500));
  const memAfterClose = process.memoryUsage();
  eld.disable();

  // Print full benchmark report
  out(`\n-------------------- STRESS TEST RESULTS --------------------`);
  out(`WebSocket Connections : ${sockets.length}/${CONCURRENT_USERS} opened | ${stillOpenAtEnd}/${sockets.length} stayed open for ${HOLD_SECONDS}s`);
  out(`WS Connect Latency    : p50=${percentile(wsConnectLatencies, 50)}ms | p95=${percentile(wsConnectLatencies, 95)}ms | p99=${percentile(wsConnectLatencies, 99)}ms | max=${percentile(wsConnectLatencies, 100)}ms`);
  out(`WS Traffic            : sent=${wsMessagesSent} msgs | received=${wsMessagesReceived} msgs (quota_updates=${quotaUpdatesReceived})`);
  out(`WS Errors / Drops     : errors=${wsErrors.length} | unexpected_closes=${unexpectedCloses.length}`);
  out(`HTTP Burst (${HTTP_BURST_REQUESTS} reqs)  : completed in ${httpElapsedMs}ms (${Math.round(HTTP_BURST_REQUESTS / (httpElapsedMs / 1000))} req/s) | statuses=${JSON.stringify(httpStatusCounts)} | errors=${httpErrors.length}`);
  out(`HTTP Latency          : p50=${percentile(httpLatencies, 50)}ms | p95=${percentile(httpLatencies, 95)}ms | p99=${percentile(httpLatencies, 99)}ms | max=${percentile(httpLatencies, 100)}ms`);
  out(`Event Loop Delay      : p50=${(eld.percentile(50) / 1e6).toFixed(2)}ms | p95=${(eld.percentile(95) / 1e6).toFixed(2)}ms | p99=${(eld.percentile(99) / 1e6).toFixed(2)}ms | max=${(eld.max / 1e6).toFixed(2)}ms`);
  out(`Memory (RSS / Heap)   : Baseline ${formatMb(memBaseline.rss)}/${formatMb(memBaseline.heapUsed)} -> Peak ${formatMb(memPeakHold.rss)}/${formatMb(memPeakHold.heapUsed)} -> Post-Close ${formatMb(memAfterClose.rss)}/${formatMb(memAfterClose.heapUsed)}`);
  out(`Delta RSS (Peak-Base) : +${formatMb(memPeakHold.rss - memBaseline.rss)} (~${((memPeakHold.rss - memBaseline.rss) / Math.max(1, sockets.length) / 1024).toFixed(1)} KB / active WS)`);
  out(`Pending Billing Queue : ${pendingSubscriptionUpdates.size} | Active liveRooms post-close (grace window): ${liveRooms.size}`);
  out(`-------------------------------------------------------------\n`);

  if (wsErrors.length > 0) out('Sample WS errors:', wsErrors.slice(0, 5));
  if (unexpectedCloses.length > 0) out('Sample unexpected closes:', unexpectedCloses.slice(0, 5));
  if (httpErrors.length > 0) out('Sample HTTP errors:', httpErrors.slice(0, 5));

  console.log = origLog;
  console.warn = origWarn;
  server.close(() => process.exit(wsErrors.length > 0 || unexpectedCloses.length > 0 || httpErrors.length > 0 ? 1 : 0));
  setTimeout(() => process.exit(0), 1500).unref();
}

run().catch((err) => {
  console.error('Load test crashed:', err);
  process.exit(1);
});
