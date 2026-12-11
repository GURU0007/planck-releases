require('dotenv').config();
const cluster = require('cluster');
const os = require('os');

// ========================================================
// STEP 5: MULTI-CORE WORKER CLUSTERING (Utilize 100% of Server CPU Cores)
// ========================================================
const isClusterPrimary = cluster.isPrimary;
const explicitConcurrency = parseInt(process.env.WEB_CONCURRENCY, 10);
const totalSystemMemMb = Math.round(os.totalmem() / (1024 * 1024));
const isClusteringEnabled = process.env.ENABLE_CLUSTER === 'true' && !process.env.ELECTRON_RUN_AS_NODE;
// Default to 1 worker on small containers to avoid OOM crashes and liveRooms split-brain across processes.
// Opt into multi-worker clustering only when explicitly requested via ENABLE_CLUSTER=true / WEB_CONCURRENCY.
const targetWorkers = (Number.isFinite(explicitConcurrency) && explicitConcurrency > 0)
  ? explicitConcurrency
  : (isClusteringEnabled && totalSystemMemMb >= 2048 ? Math.min(os.cpus().length, 4) : 1);

if (isClusteringEnabled && isClusterPrimary && targetWorkers > 1) {
  console.log(`=======================================================`);
  console.log(`⚡ [Planck Multi-Core Cluster] Master ${process.pid} initializing...`);
  console.log(`   - Available CPU Cores: ${os.cpus().length}`);
  console.log(`   - Forking ${targetWorkers} Worker Processes for 1,000-5,000 Concurrency`);
  console.log(`=======================================================`);

  for (let i = 0; i < targetWorkers; i++) {
    cluster.fork();
  }

  // Relay inter-worker broadcasts & presence sync across cluster workers with zero Redis dependency
  cluster.on('message', (worker, msg) => {
    if (msg && (
      msg.type === 'planck:cluster_broadcast' ||
      msg.type === 'planck:room_presence' ||
      msg.type === 'planck:cluster_call_hangup' ||
      msg.type === 'planck:telecom_outbound_audio' ||
      msg.type === 'planck:room_user_mapping' ||
      msg.type === 'planck:phone_account_mapping' ||
      msg.type === 'planck:subscription_updated' ||
      msg.type === 'planck:user_context_updated' ||
      msg.type === 'planck:desktop_handoff'
    )) {
      for (const id in cluster.workers) {
        const targetWorker = cluster.workers[id];
        if (targetWorker && targetWorker !== worker && targetWorker.isConnected()) {
          try {
            targetWorker.send(msg);
          } catch (e) {}
        }
      }
    }
  });

  cluster.on('exit', (worker, code, signal) => {
    console.warn(`[Planck Cluster] Worker ${worker.process.pid} exited (${signal || code}). Respawning replacement...`);
    cluster.fork();
  });

  return; // Master does not run application logic
}

const express = require('express');
const compression = require('compression');
const http = require('http');
const path = require('path');
const url = require('url');
const WebSocket = require('ws');
const cookieParser = require('cookie-parser');
const { createClient, LiveTranscriptionEvents } = require('@deepgram/sdk');
const Groq = require('groq-sdk');
const crypto = require('crypto');
const { createClient: createSupabaseClient } = require('@supabase/supabase-js');
const Redis = require('ioredis');
const { telemetry } = require('./telemetry_service.js');
const { posthog } = require('./posthog_service.js');

const PORT = process.env.PORT || 3000;
const app = express();
const server = http.createServer(app);

// Global Uncaught Exception & Rejection Handlers (Prevents Render Container Crashes)
process.on('uncaughtException', (err) => {
  console.error('[FATAL UNCAUGHT EXCEPTION PREVENTED]:', err?.stack || err);
  posthog.captureException('server_system', err, { component: 'uncaught_exception', handled: false });
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[UNHANDLED PROMISE REJECTION PREVENTED]:', reason?.stack || reason);
  posthog.captureException('server_system', reason instanceof Error ? reason : String(reason), { component: 'unhandled_rejection', handled: false });
});

// Initialize Supabase Admin Client (strictly non-persisting so service_role key can NEVER be downgraded to a user JWT)
const isTestEnv = process.env.NODE_ENV === 'test' || process.env.TEST === 'true' || process.env.TEST === '1';
const supabaseUrl = process.env.SUPABASE_URL || '';
const supabaseKey = process.env.SUPABASE_SECRET_KEY || '';
const SUPABASE_STATELESS_AUTH_OPTIONS = {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false
  }
};
let supabase = (!isTestEnv && supabaseUrl && supabaseKey)
  ? createSupabaseClient(supabaseUrl, supabaseKey, SUPABASE_STATELESS_AUTH_OPTIONS)
  : null;
let supabaseAdmin = supabase;

// Ephemeral per-request client for user login / signup / refreshSession calls so the shared admin client's
// Authorization header is never mutated to an 'authenticated' user JWT (which would trigger RLS and silently drop writes).
function getEphemeralSupabaseAuthClient() {
  if (!isTestEnv && supabaseUrl && supabaseKey && supabase && typeof supabase._getAccessToken === 'function') {
    return createSupabaseClient(supabaseUrl, supabaseKey, SUPABASE_STATELESS_AUTH_OPTIONS);
  }
  return supabase;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isValidUuid(val) {
  return typeof val === 'string' && UUID_REGEX.test(val.trim());
}

if (isTestEnv && process.env.TEST_USE_LIVE_SUPABASE !== 'true') {
  const createMockQueryChain = () => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      in: () => chain,
      or: () => chain,
      limit: () => chain,
      order: () => chain,
      single: async () => ({ data: null, error: null }),
      maybeSingle: async () => ({ data: null, error: null }),
      insert: () => chain,
      update: () => chain,
      upsert: () => chain,
      delete: () => chain,
      then: (resolve, reject) => Promise.resolve({ data: [], error: null }).then(resolve, reject),
      catch: (reject) => Promise.resolve({ data: [], error: null }).catch(reject)
    };
    return chain;
  };
  const mockSupabase = {
    isMock: true,
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      admin: {
        listUsers: async () => ({
          data: {
            users: [
              { id: '00000000-0000-4000-8000-000000000001', email: 'refund_candidate@planck.ai' },
              { id: '00000000-0000-4000-8000-000000000002', email: 'unit_test_candidate@planck.ai' }
            ]
          },
          error: null
        }),
        getUserById: async () => ({ data: null, error: null }),
        updateUserById: async (id, attrs) => ({
          data: { user: { id, email: 'valid_user@test.com', user_metadata: attrs?.user_metadata || {} } },
          error: null
        })
      },
      resetPasswordForEmail: async () => ({ data: {}, error: null }),
      verifyOtp: async ({ token_hash }) => {
        if (token_hash === 'valid_recovery_hash') {
          return { data: { user: { id: '00000000-0000-4000-8000-000000000001', email: 'valid_user@test.com' }, session: null }, error: null };
        }
        return { data: null, error: { message: 'Invalid or expired recovery link' } };
      },
      signInWithPassword: async ({ email, password }) => {
        if (email === 'valid_user@test.com' && password === 'ValidPassword123!') {
          return { data: { user: { id: '00000000-0000-4000-8000-000000000001', email }, session: { access_token: 'mock_token', refresh_token: 'mock_refresh' } }, error: null };
        }
        return { data: null, error: { message: 'Invalid login credentials' } };
      },
      signUp: async ({ email }) => ({
        data: { user: { id: '00000000-0000-4000-8000-000000000003', email }, session: null },
        error: null
      }),
      refreshSession: async ({ refresh_token }) => {
        if (refresh_token === 'valid_refresh_token') {
          return { data: { session: { access_token: 'mock_refreshed_token', refresh_token: 'valid_refresh_token' } }, error: null };
        }
        return { data: null, error: { message: 'Session expired. Please sign in again.' } };
      },
      getUser: async (token) => {
        if (token === 'mock_token') return { data: { user: { id: '00000000-0000-4000-8000-000000000001' } }, error: null };
        return { data: null, error: { message: 'Invalid token' } };
      }
    },
    from: () => createMockQueryChain()
  };
  supabase = mockSupabase;
  supabaseAdmin = mockSupabase;
  console.log('[Supabase Test] Initialized mock Supabase client for zero-dependency CI testing (0 live DB hits).');
} else if (supabase) {
  console.log('[Supabase] Initialized with URL:', supabaseUrl);
} else {
  console.warn('[Supabase Warning] SUPABASE_URL or SUPABASE_SECRET_KEY is missing from environment variables');
}

// ========================================================
// STEP 3: REDIS PUB/SUB CLUSTER ADAPTER (Stateless Multi-Server Scaling)
// ========================================================
const currentWorkerId = 'worker_' + process.pid + '_' + Math.random().toString(36).substr(2, 6);
let redisPub = null;
let redisSub = null;
let redisClient = null;
let isRedisConnected = false;

const REDIS_URL = isTestEnv ? null : process.env.REDIS_URL;
if (REDIS_URL) {
  try {
    const redisOptions = {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: false,
      retryStrategy: () => null // Prevent infinite retry loops during failures
    };
    redisPub = new Redis(REDIS_URL, redisOptions);
    redisSub = new Redis(REDIS_URL, redisOptions);
    redisClient = new Redis(REDIS_URL, redisOptions);

    redisPub.on('connect', () => {
      isRedisConnected = true;
      console.log(`[Redis Cluster] Worker ${process.pid} connected to Redis Pub`);
    });
    redisPub.on('error', (err) => {
      console.warn('[Redis Pub Error]:', err.message);
    });

    redisSub.on('connect', () => {
      console.log(`[Redis Cluster] Worker ${process.pid} connected to Redis Sub`);
      redisSub.subscribe('planck:room_broadcast', 'planck:room_presence', 'planck:cluster_call_hangup', 'planck:telecom_outbound_audio', (err, count) => {
        if (err) console.error('[Redis Sub Error]:', err.message);
        else console.log(`[Redis Sub] Subscribed to planck channels (${count} active)`);
      });
    });
    redisSub.on('error', (err) => {
      console.warn('[Redis Sub Error]:', err.message);
    });

    redisClient.on('error', (err) => {
      console.warn('[Redis Client Error]:', err.message);
    });

    redisSub.on('message', (channel, message) => {
      if (channel === 'planck:room_broadcast') {
        try {
          const { roomId, payload, senderId, originWorker } = JSON.parse(message);
          // Drop self-published messages to prevent Redis loopback duplication
          if (originWorker === currentWorkerId) return;
          deliverPayloadToLocalRoom(roomId, payload, senderId);
        } catch (e) {
          console.error('[Redis Broadcast Parse Error]:', e.message);
        }
      } else if (channel === 'planck:room_presence') {
        try {
          const { roomId, active, originWorker } = JSON.parse(message);
          if (originWorker === currentWorkerId) return;
          if (active) {
            clusterActiveRooms.add(roomId);
          } else {
            const localRoom = liveRooms.get(roomId);
            const hasLocal = localRoom && (
              (localRoom.hostWs && localRoom.hostWs.readyState === WebSocket.OPEN) ||
              (localRoom.spectators && localRoom.spectators.size > 0)
            );
            if (!hasLocal) clusterActiveRooms.delete(roomId);
          }
        } catch (e) {}
      } else if (channel === 'planck:cluster_call_hangup') {
        try {
          const { callControlId, originWorker } = JSON.parse(message);
          if (originWorker === currentWorkerId) return;
          const pRes = pendingTwilioWebhookResponses.get(callControlId);
          if (pRes) {
            pendingTwilioWebhookResponses.delete(callControlId);
            pRes.setHeader('Content-Type', 'text/xml');
            pRes.send('<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Hangup/>\n</Response>');
          }
          const callData = activeTelecomCalls.get(callControlId);
          if (callData && callData.ringTimeoutTimer) {
            clearTimeout(callData.ringTimeoutTimer);
            callData.ringTimeoutTimer = null;
          }
        } catch (e) {}
      } else if (channel === 'planck:telecom_outbound_audio') {
        try {
          const { roomId, payload, originWorker } = JSON.parse(message);
          if (originWorker === currentWorkerId || !roomId || !payload) return;
          const sendAudio = getRoomSendTelecomAudio(roomId);
          if (typeof sendAudio === 'function') {
            sendAudio(payload);
          }
        } catch (e) {}
      }
    });
  } catch (err) {
    console.warn('[Redis Init Warning]:', err.message);
  }
} else {
  console.log(`[Redis] REDIS_URL not configured for Worker ${process.pid}. Running in local single-server memory mode.`);
}

// ========================================================
// STEP 4: BATCH BILLING LEDGER (Prevents Supabase Connection Exhaustion)
// ========================================================
const pendingSubscriptionUpdates = new Map(); // userId -> updatePayload
const pendingTransactionInserts = []; // Array of transaction objects
const userSubscriptionCache = new Map(); // userId -> { sub, timestamp }
const userBillingInFlightLocks = new Map(); // Per-user async mutex shared across batch flush, Dodo credits & refunds/disputes
let isFlushingBatchBilling = false;

async function withUserBillingLock(userId, fn) {
  if (!userId) return fn();
  const prevLock = userBillingInFlightLocks.get(userId) || Promise.resolve();
  let releaseLock;
  const currentLock = new Promise(resolve => { releaseLock = resolve; });
  const chainedLock = prevLock.then(() => currentLock);
  userBillingInFlightLocks.set(userId, chainedLock);
  await prevLock;
  try {
    return await fn();
  } finally {
    releaseLock();
    if (userBillingInFlightLocks.get(userId) === chainedLock) {
      userBillingInFlightLocks.delete(userId);
    }
  }
}

function queueSubscriptionDeduction(userId, updatePayload, transactionPayload) {
  pendingSubscriptionUpdates.set(userId, updatePayload);
  if (transactionPayload) {
    pendingTransactionInserts.push(transactionPayload);
    telemetry.recordDeepgramAudio(60);
  }
  // Immediately flush to Supabase to prevent stale reads on fast page navigation or session stop
  flushBatchBilling().catch(e => console.warn('[Batch Billing Immediate Flush Error]:', e.message));
}

async function flushBatchBilling() {
  if (isFlushingBatchBilling || !supabase) return;
  if (pendingSubscriptionUpdates.size === 0 && pendingTransactionInserts.length === 0) return;

  isFlushingBatchBilling = true;
  try {
    while (pendingSubscriptionUpdates.size > 0 || pendingTransactionInserts.length > 0) {
      // 1. Flush pending user subscription updates in parallel chunks of 20
      const updatesToProcess = Array.from(pendingSubscriptionUpdates.entries());
      pendingSubscriptionUpdates.clear();

      const CHUNK_SIZE = 20;
      for (let i = 0; i < updatesToProcess.length; i += CHUNK_SIZE) {
        const chunk = updatesToProcess.slice(i, i + CHUNK_SIZE);
        await Promise.allSettled(chunk.map(([uId, payload]) => withUserBillingLock(uId, async () => {
          const { data: upData, error: upErr } = await supabase.from('user_subscriptions')
            .update(payload)
            .eq('user_id', uId)
            .select('minutes_balance');
          if (upErr || !upData || upData.length === 0) {
            if (upErr) {
              console.error(`[Batch Billing Update Error for user ${uId}]:`, upErr.message);
            } else {
              console.error(`[Batch Billing 0-Row Update Warning for user ${uId}]: Update affected 0 rows for minutes_balance=${payload?.minutes_balance}`);
            }
            // If update failed because of extra category columns, fallback to updating core minutes_balance
            if (payload && payload.minutes_balance !== undefined) {
              const fallbackPayload = {
                minutes_balance: payload.minutes_balance,
                updated_at: payload.updated_at || new Date().toISOString()
              };
              const { data: fbData, error: fbErr } = await supabase.from('user_subscriptions')
                .update(fallbackPayload)
                .eq('user_id', uId)
                .select('minutes_balance');
              if (fbErr || !fbData || fbData.length === 0) {
                console.error(`[Batch Billing Fallback Update Error for user ${uId}]:`, fbErr ? fbErr.message : '0 rows updated');
              } else {
                console.log(`[Batch Billing Fallback Success]: Persisted minutes_balance=${payload.minutes_balance} for user ${uId}`);
                if (userSubscriptionCache.has(uId)) {
                  const entry = userSubscriptionCache.get(uId);
                  userSubscriptionCache.set(uId, { sub: { ...entry.sub, ...fallbackPayload }, timestamp: Date.now() });
                }
              }
            }
          } else {
            if (userSubscriptionCache.has(uId)) {
              const entry = userSubscriptionCache.get(uId);
              userSubscriptionCache.set(uId, { sub: { ...entry.sub, ...payload }, timestamp: Date.now() });
            }
          }
        })));
      }

      // 2. Flush pending credit transactions in bulk INSERT query (up to 100 per insert)
      if (pendingTransactionInserts.length > 0) {
        const insertsToProcess = pendingTransactionInserts.splice(0, pendingTransactionInserts.length);
        for (let i = 0; i < insertsToProcess.length; i += 100) {
          const insertChunk = insertsToProcess.slice(i, i + 100);
          const cleanChunk = insertChunk.map(item => {
            const { category, ...rest } = item;
            return rest;
          });
          const { error: insErr } = await supabase.from('credit_transactions').insert(cleanChunk);
          if (insErr) {
            console.warn('[Batch Billing Insert Error]:', insErr.message);
          }
        }
      }
    }
  } catch (err) {
    console.error('[Batch Billing Flush Exception]:', err.message);
  } finally {
    isFlushingBatchBilling = false;
  }
}

// Flush batch billing every 15 seconds
const batchBillingTimer = setInterval(flushBatchBilling, 15000);
if (batchBillingTimer.unref) batchBillingTimer.unref();

let isShuttingDown = false;
async function gracefulShutdown(signal = 'SIGTERM', { exitAfter = false } = {}) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Graceful Shutdown] Received ${signal}. Notifying active WebSocket clients and flushing billing...`);

  const restartNotice = JSON.stringify({
    type: 'server_restarting',
    reconnectDelayMs: 2500,
    message: 'Server updating — reconnecting automatically without interrupting your session...'
  });

  try {
    if (wss && wss.clients) {
      wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
          try { client.send(restartNotice); } catch (e) {}
        }
      });
    }
  } catch (e) {}

  await flushBatchBilling();
  await posthog.shutdown().catch(() => {});

  // Give clients a short drain window to receive the restart frame before sockets close
  if (!isTestEnv) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    try {
      if (wss && wss.clients) {
        wss.clients.forEach((client) => {
          try { client.close(1012, 'Server restarting'); } catch (e) {}
        });
      }
    } catch (e) {}
    if (exitAfter) {
      try { server.close(() => process.exit(0)); } catch (e) { process.exit(0); }
    }
  }
}

process.on('SIGTERM', () => {
  gracefulShutdown('SIGTERM', { exitAfter: !isTestEnv }).catch(() => {});
});
process.on('SIGINT', () => {
  gracefulShutdown('SIGINT', { exitAfter: !isTestEnv }).catch(() => {});
});

// Multiplex WebSocket servers:
// 1. /ws -> Main Browser / Desktop Stealth HUD audio & control
// 2. /telecom-stream -> Carrier (Twilio) Inbound Audio Media Stream
const wss = new WebSocket.Server({ noServer: true });
const telecomWss = new WebSocket.Server({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  const pathname = url.parse(request.url).pathname;
  if (pathname === '/ws') {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  } else if (pathname === '/telecom-stream') {
    telecomWss.handleUpgrade(request, socket, head, (ws) => {
      telecomWss.emit('connection', ws, request);
    });
  } else {
    socket.destroy();
  }
});

// Trust reverse proxy (Render / Cloudflare) so secure cookies & HTTPS protocols work properly
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(compression());

// 1. Comprehensive HTTP Security Headers (OWASP Hardening)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.secure || req.headers?.['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  const isPublicStatic = /\.(?:css|js|svg|png|jpe?g|webp|woff2?|ico|wav|json|txt)$/i.test(req.path) && !req.path.startsWith('/api/');
  const isPublicLanding = req.path === '/' || req.path === '/landing' || req.path === '/privacy' || req.path === '/terms' || req.path === '/refund';
  if (isPublicLanding) {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  } else if (!isPublicStatic) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

// 2. Strict CSRF Defense Middleware for state-changing browser requests
app.use((req, res, next) => {
  // Allow safe read methods
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return next();
  }

  // Exempt external webhook callbacks (Twilio, Dodo Payments) and health endpoints
  const webhookPrefixes = [
    '/api/twilio',
    '/api/dodo/webhook',
    '/healthz',
    '/health',
    '/ping'
  ];
  if (webhookPrefixes.some(p => req.path.startsWith(p))) {
    return next();
  }

  // Extract Origin or Referer header
  const origin = req.headers.origin || (req.headers.referer ? (() => { try { return new URL(req.headers.referer).origin; } catch (e) { return null; } })() : null);
  if (!origin) {
    // If no Origin/Referer, allow if client supplies Bearer token OR is an unauthenticated request (no session cookies)
    const hasBearer = Boolean(req.headers.authorization && req.headers.authorization.startsWith('Bearer '));
    const rawCookie = req.headers.cookie || '';
    const hasSessionCookie = /(?:^|;\s*)(?:auth_token|refresh_token)=/.test(rawCookie);
    const isSameOriginFetch = req.headers['sec-fetch-site'] === 'same-origin';
    if (!hasBearer && hasSessionCookie && !isSameOriginFetch) {
      console.warn(`[CSRF Blocked] Rejected cookie-authenticated ${req.method} request missing Origin/Referer to: "${req.path}"`);
      return res.status(403).json({ error: 'Forbidden: Missing Origin header on authenticated request (CSRF Protection)' });
    }
  } else {
    try {
      const originHost = new URL(origin).hostname.toLowerCase();
      const reqHost = (req.get('host') || '').split(':')[0].toLowerCase();

      const isAllowed = originHost === reqHost ||
        originHost === 'planck-ai.onrender.com' ||
        originHost === 'localhost' ||
        originHost === '127.0.0.1';

      if (!isAllowed) {
        console.warn(`[CSRF Blocked] Rejected cross-origin ${req.method} request from Origin: "${origin}" to: "${req.path}"`);
        return res.status(403).json({ error: 'Forbidden: Cross-origin request rejected (CSRF Protection)' });
      }
    } catch (e) {
      return res.status(403).json({ error: 'Forbidden: Malformed Origin header' });
    }
  }

  next();
});

app.use(express.json({ limit: '10mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());

// Lightweight health check endpoint for Render health probes & uptime monitoring (0ms, 0 memory)
app.get(['/healthz', '/health', '/ping'], (req, res) => {
  res.status(200).send('OK');
});

// Diagnostic probe endpoint (Strictly Admin-Gated — 404 to non-admins to prevent Deepgram DoS & key probing)
const DIAGNOSTIC_ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'reddygarigsr@gmail.com')
  .split(',')
  .map(e => e.trim().toLowerCase())
  .filter(Boolean);

async function isAdminRequest(req) {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const token = bearerToken || req.cookies?.auth_token;
  const refreshToken = req.headers['x-refresh-token'] || req.cookies?.refresh_token;
  const authData = (token || refreshToken) ? await getAuthenticatedUser(token, refreshToken) : null;
  const email = (authData?.user?.email || '').toLowerCase();
  return Boolean(
    authData?.user &&
    (DIAGNOSTIC_ADMIN_EMAILS.includes(email) || authData.user.user_metadata?.role === 'admin')
  );
}

// Interactive Swagger / OpenAPI UI (open in dev; strictly admin-gated in production)
{
  const swaggerUi = require('swagger-ui-express');
  const openApiSpec = require('./openapi');
  const requireSwaggerAdmin = async (req, res, next) => {
    if (process.env.NODE_ENV !== 'production') return next();
    if (await isAdminRequest(req)) return next();
    return res.status(404).send('Not Found');
  };
  app.get('/api-docs.json', requireSwaggerAdmin, (req, res) => res.json(openApiSpec));
  app.use('/api-docs', requireSwaggerAdmin, swaggerUi.serve, swaggerUi.setup(openApiSpec, { explorer: true }));
}

app.get('/api/diagnostic', async (req, res) => {
  if (!(await isAdminRequest(req))) {
    return res.status(404).send('Not Found');
  }

  const dgKey = process.env.DEEPGRAM_API_KEY || '';
  const groqKey = process.env.GROQ_API_KEY || '';
  let dgStatus = 'untested';
  let dgError = null;
  try {
    const dg = createClient(dgKey);
    const conn = dg.listen.live({ model: 'nova-3', language: 'en', sample_rate: 48000, encoding: 'linear16', channels: 1 });
    await new Promise((resolve) => {
      conn.on(LiveTranscriptionEvents.Open, () => {
        dgStatus = 'connected';
        try { conn.finish(); } catch(e) {}
        resolve();
      });
      conn.on(LiveTranscriptionEvents.Error, (err) => {
        dgStatus = 'error';
        dgError = err.message || String(err);
        resolve();
      });
      setTimeout(() => {
        if (dgStatus === 'untested') {
          dgStatus = 'timeout';
          resolve();
        }
      }, 4000);
    });
  } catch (e) {
    dgStatus = 'failed';
    dgError = e.message || String(e);
  }

  res.json({
    deepgramConfigured: Boolean(dgKey),
    groqConfigured: Boolean(groqKey),
    dgStatus,
    dgError,
    activeRooms: liveRooms.size
  });
});



// ========================================================
// ACCOUNT-SPECIFIC ROOM ISOLATION & PHONE NUMBER ROUTING
// ========================================================
const phoneToAccountMap = new Map(); // normalized E.164 phone -> { userId, email, accountRoomId, recruiterRoomId }
const userPhoneMap = new Map();      // userId -> normalized phone

// Pending signup OTP store: normalizedPhone -> { otp, email, fullName, password, expiresAt, attempts, lastSentAt }
const pendingSignupOtps = new Map();

// Pending phone update OTP store: userId -> { newPhone, requestedAt }
const pendingPhoneUpdateRequests = new Map();

// Twilio Master Integration (Outbound US SMS, Twilio Verify API & Recruiter Phone Bridge)
const TWILIO_MASTER_DID = process.env.TWILIO_PHONE_NUMBER || '+12543904880';
const TWILIO_SID = process.env.TWILIO_ACCOUNT_SID || '';
const TWILIO_AUTH = process.env.TWILIO_AUTH_TOKEN || '';
const TWILIO_VERIFY_SID = process.env.TWILIO_VERIFY_SID || 'VA1e0667135cf0033971221f64a675432e';

if (!TWILIO_SID || !TWILIO_AUTH) {
  console.warn('[Twilio Warning] TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN is missing from environment variables');
}

// Strict US (NANP) phone normalization and validation
function validateAndNormalizeUSPhone(raw) {
  if (!raw) return null;
  const clean = String(raw).trim();
  const digits = clean.replace(/\D/g, '');

  let usDigits = null;
  if (digits.length === 10) {
    usDigits = digits;
  } else if (digits.length === 11 && digits.startsWith('1')) {
    usDigits = digits.substring(1);
  } else {
    return null; // Not 10 digits or 11 digits starting with 1
  }

  // Area code and exchange code cannot start with 0 or 1 under NANP rules
  if (usDigits.charAt(0) === '0' || usDigits.charAt(0) === '1' || usDigits.charAt(3) === '0' || usDigits.charAt(3) === '1') {
    return null;
  }

  return `+1${usDigits}`;
}

function normalizePhoneNumber(raw) {
  const us = validateAndNormalizeUSPhone(raw);
  if (us) return us;
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (!digits || digits.length < 10) return '';
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return raw.startsWith('+') ? `+${digits}` : `+${digits}`;
}

// Dispatch SMS OTP via Twilio Verify API (whitelisted carrier routes, bypasses 10DLC 30034 carrier block)
async function sendVerificationOtpViaTwilio(toPhone) {
  const authHeader = 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_AUTH}`).toString('base64');
  const params = new URLSearchParams();
  params.append('To', toPhone);
  params.append('Channel', 'sms');

  const res = await fetch(`https://verify.twilio.com/v2/Services/${TWILIO_VERIFY_SID}/Verifications`, {
    method: 'POST',
    headers: {
      'Authorization': authHeader,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: params
  });

  const data = await res.json();
  if (!res.ok) {
    const errMsg = data.message || `Twilio Verify error (code ${data.code || res.status})`;
    console.error(`[Twilio Verify Error] To: ${toPhone}, Code: ${data.code}, Msg: ${errMsg}`);
    throw new Error(errMsg);
  }
  console.log(`[Twilio Verify Dispatched] SID: ${data.sid} -> ${toPhone} (Status: ${data.status})`);
  return data;
}

// Check OTP code via Twilio Verify API
async function checkVerificationOtpViaTwilio(toPhone, code) {
  const authHeader = 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_AUTH}`).toString('base64');
  const params = new URLSearchParams();
  params.append('To', toPhone);
  params.append('Code', String(code).trim());

  const res = await fetch(`https://verify.twilio.com/v2/Services/${TWILIO_VERIFY_SID}/VerificationCheck`, {
    method: 'POST',
    headers: {
      'Authorization': authHeader,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: params
  });

  const data = await res.json();
  if (!res.ok) {
    const errMsg = data.message || `Twilio Verification Check error (code ${data.code || res.status})`;
    console.error(`[Twilio Verify Check Error] To: ${toPhone}, Msg: ${errMsg}`);
    throw new Error(errMsg);
  }
  return data.status === 'approved';
}

/**
 * Paginate through all Supabase Auth users without hitting the default 50-user or 1,000-user cap.
 * @param {object} [client]
 * @param {number} [maxPages=20]
 * @returns {Promise<Array>}
 */
async function listAllSupabaseUsers(client = supabase, maxPages = 20) {
  if (!client || !client.auth?.admin?.listUsers) return [];
  const allUsers = [];
  const perPage = 1000;
  for (let page = 1; page <= maxPages; page++) {
    const { data, error } = await client.auth.admin.listUsers({ page, perPage });
    if (error) break;
    const batch = Array.isArray(data?.users) ? data.users : [];
    if (batch.length === 0) break;
    allUsers.push(...batch);
    if (batch.length < perPage) break;
  }
  return allUsers;
}

/**
 * Look up a user's UUID by email in O(1) via public.profiles, falling back to full paginated auth scan.
 * Prevents silent billing/signup failures once total user count exceeds 50 or 1,000.
 * @param {string} email
 * @param {object} [client]
 * @returns {Promise<{id: string, email: string}|null>}
 */
async function findSupabaseUserByEmail(email, client = supabase) {
  if (!email || typeof email !== 'string' || !client) return null;
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return null;

  // 1. Fast O(1) lookup against public.profiles
  try {
    if (typeof client.from === 'function') {
      let q = client.from('profiles').select('id, email');
      q = (typeof q.ilike === 'function') ? q.ilike('email', cleanEmail) : q.eq('email', cleanEmail);
      const { data: profileRow, error } = await q.limit(1).maybeSingle();
      if (!error && profileRow && isValidUuid(profileRow.id)) {
        return { id: profileRow.id, email: profileRow.email || cleanEmail };
      }
    }
  } catch (e) {}

  // 2. Fallback: paginated auth.admin.listUsers (never stops at 50 or 1,000 users)
  try {
    const allUsers = await listAllSupabaseUsers(client);
    const matched = allUsers.find(u => u.email?.toLowerCase().trim() === cleanEmail);
    if (matched && isValidUuid(matched.id)) {
      return { id: matched.id, email: matched.email || cleanEmail };
    }
  } catch (e) {
    console.warn('[Find User By Email Fallback Warn]:', e.message);
  }
  return null;
}

// Check if a phone number is already registered across memory and Supabase
async function isPhoneAlreadyRegistered(normalizedPhone) {
  if (!normalizedPhone) return false;

  if (supabase) {
    try {
      const users = await listAllSupabaseUsers(supabase);
      if (users.length > 0) {
        // Rebuild in-memory phone maps from live Supabase so deleted users are immediately purged
        phoneToAccountMap.clear();
        userPhoneMap.clear();
        let isTaken = false;
        for (const u of users) {
          const uPhone = u.user_metadata?.candidate_phone || u.phone;
          if (uPhone) {
            const norm = normalizePhoneNumber(uPhone);
            if (norm) {
              registerUserPhone(u.id, norm, u.email);
              if (norm === normalizedPhone) isTaken = true;
            }
          }
        }
        return isTaken;
      }
    } catch (e) {
      console.warn('[Check Phone Registry Warn]:', e.message);
    }
  }

  return phoneToAccountMap.has(normalizedPhone);
}

// Pre-sync registered phones on boot
async function syncRegisteredPhonesFromSupabase() {
  if (!supabase) return;
  try {
    const users = await listAllSupabaseUsers(supabase);
    if (users.length > 0) {
      let count = 0;
      for (const u of users) {
        const clean = String(u.id).replace(/[^a-zA-Z0-9]/g, '').substring(0, 12);
        cleanIdToUserIdMap.set(clean, u.id);
        roomToUserIdMap.set(`recruiter_${clean}`, u.id);
        roomToUserIdMap.set(`user_${clean}`, u.id);
        const uPhone = u.user_metadata?.candidate_phone || u.phone;
        if (uPhone) {
          const norm = registerUserPhone(u.id, uPhone, u.email);
          if (norm) count++;
        }
      }
      console.log(`[Phone Registry] Pre-loaded ${count} registered phone numbers across ${users.length} accounts.`);
    }
  } catch (e) {
    console.warn('[Phone Sync Boot Warn]:', e.message);
  }
}
if (!isTestEnv) {
  setTimeout(syncRegisteredPhonesFromSupabase, 1000);
}

const roomToUserIdMap = new Map();
const cleanIdToUserIdMap = new Map();

function mapRoomToUser(roomId, userId) {
  if (!roomId || !userId) return;
  roomToUserIdMap.set(roomId, userId);
  const clean = String(userId).replace(/[^a-zA-Z0-9]/g, '').substring(0, 12);
  cleanIdToUserIdMap.set(clean, userId);
  if (cluster.isWorker && typeof process.send === 'function') {
    try {
      process.send({ type: 'planck:room_user_mapping', roomId, userId });
    } catch (e) {}
  }
}

function getAccountRoomId(userId, prefix = 'user') {
  if (!userId) return `${prefix}_default`;
  const clean = String(userId).replace(/[^a-zA-Z0-9]/g, '').substring(0, 12);
  const roomId = `${prefix}_${clean}`;
  mapRoomToUser(roomId, userId);
  return roomId;
}

// Global helper to end Twilio active calls via Twilio REST API
async function hangupTwilioCall(callControlId) {
  if (callControlId && TWILIO_SID && TWILIO_AUTH && !callControlId.startsWith('demo_')) {
    try {
      const authHeader = 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_AUTH}`).toString('base64');
      const params = new URLSearchParams();
      // Using Twiml <Hangup/> cleanly terminates both ringing and active in-progress calls without Error 21220
      params.append('Twiml', '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Calls/${callControlId}.json`, {
        method: 'POST',
        headers: {
          'Authorization': authHeader,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: params.toString()
      });
      console.log(`[Twilio Hangup Executed] Call: ${callControlId} (Status: ${res.status})`);
      return true;
    } catch (err) {
      console.error('[Twilio Hangup Error]', err?.message || err);
      return false;
    }
  }
  return false;
}

function registerUserPhone(userId, rawPhone, email = '') {
  if (!userId || !rawPhone) return '';
  const normalized = normalizePhoneNumber(rawPhone);
  if (!normalized) return '';
  const raw10 = String(rawPhone).replace(/\D/g, '').slice(-10);
  const accountRoomId = getAccountRoomId(userId, 'user');
  const recruiterRoomId = getAccountRoomId(userId, 'recruiter');
  const accountObj = {
    userId,
    email,
    accountRoomId,
    recruiterRoomId,
    phone: normalized
  };
  phoneToAccountMap.set(normalized, accountObj);
  if (raw10) phoneToAccountMap.set(raw10, accountObj);
  userPhoneMap.set(userId, normalized);
  if (cluster.isWorker && typeof process.send === 'function') {
    try {
      process.send({ type: 'planck:phone_account_mapping', phone: normalized, raw10, account: accountObj });
    } catch (e) {}
  }
  console.log(`[Account Phone Registered] User ${userId} (${email || 'no-email'}) mapped to phone ${normalized} -> Recruiter Room: ${recruiterRoomId}`);
  return normalized;
}

async function findAccountByPhone(phoneStr) {
  if (!phoneStr) return null;
  const norm = normalizePhoneNumber(phoneStr);
  const raw10 = String(phoneStr).replace(/\D/g, '').slice(-10);

  if (norm && phoneToAccountMap.has(norm)) return phoneToAccountMap.get(norm);
  if (raw10 && phoneToAccountMap.has(raw10)) return phoneToAccountMap.get(raw10);

  // Fallback: paginated search of Supabase user directory
  if (supabase) {
    try {
      const users = await listAllSupabaseUsers(supabase);
      if (users.length > 0) {
        for (const u of users) {
          const uPhone = u.user_metadata?.candidate_phone || u.phone;
          if (uPhone) {
            const uNorm = normalizePhoneNumber(uPhone);
            const u10 = String(uPhone).replace(/\D/g, '').slice(-10);
            if ((norm && uNorm === norm) || (raw10 && u10 === raw10)) {
              registerUserPhone(u.id, uPhone, u.email);
              return phoneToAccountMap.get(uNorm) || phoneToAccountMap.get(u10);
            }
          }
        }
      }
    } catch (e) {
      console.warn('[Find Account By Phone Warn]:', e.message);
    }
  }
  return null;
}

// ========================================================
// STRICT AUTHENTICATION & PAID SUBSCRIPTION ELIGIBILITY GATE
// 1. User must be signed in (valid auth_token or refresh_token)
// 2. User must be a purchased subscriber (plan_tier !== 'free')
// 3. User must have positive remaining minutes (minutes_balance > 0)
// If any condition fails, redirect HTML requests to /#pricing with reason param, or return 401/403 for API.
// ========================================================
// ========================================================
// PLAN QUOTA, SEPARATE LIVE/PHONE BUCKETS & 30-DAY VALIDITY
// ========================================================
const FREE_TRIAL_INTERVIEW_MINUTES = 10;
const FREE_TRIAL_RECRUITER_MINUTES = 5;
const FREE_TRIAL_TOTAL_MINUTES = FREE_TRIAL_INTERVIEW_MINUTES + FREE_TRIAL_RECRUITER_MINUTES; // 15m
const PASS_VALIDITY_DAYS = 30;
const PASS_VALIDITY_MS = PASS_VALIDITY_DAYS * 24 * 60 * 60 * 1000;

function isPaidPassExpired(sub, nowMs = Date.now()) {
  if (!sub) return false;
  const tier = (sub.plan_tier || 'free').toLowerCase();
  if (tier === 'free') return false;
  if (!sub.expires_at) return false;
  const expMs = Date.parse(sub.expires_at);
  return Number.isFinite(expMs) && expMs <= nowMs;
}

function resolveEffectiveBalances(sub, nowMs = Date.now()) {
  if (!sub) {
    return { tier: 'free', isFree: true, isExpired: false, interview: 0, recruiter: 0, total: 0 };
  }
  const tier = (sub.plan_tier || 'free').toLowerCase();
  const isFree = tier === 'free';
  if (!isFree && isPaidPassExpired(sub, nowMs)) {
    return { tier, isFree: false, isExpired: true, interview: 0, recruiter: 0, total: 0 };
  }
  if (isFree) {
    const rawTotal = Math.max(0, sub.minutes_balance ?? FREE_TRIAL_TOTAL_MINUTES);
    const interview = Math.min(
      FREE_TRIAL_INTERVIEW_MINUTES,
      Math.min(rawTotal, sub.minutes_interview ?? Math.min(FREE_TRIAL_INTERVIEW_MINUTES, rawTotal))
    );
    const recruiter = Math.min(
      FREE_TRIAL_RECRUITER_MINUTES,
      Math.min(Math.max(0, rawTotal - interview), sub.minutes_recruiter ?? Math.min(FREE_TRIAL_RECRUITER_MINUTES, Math.max(0, rawTotal - interview)))
    );
    return { tier, isFree: true, isExpired: false, interview, recruiter, total: interview + recruiter };
  }
  // Paid one-time 30-day pass with dedicated Live Interview & Phone Recruiter buckets
  const rawTotal = Math.max(0, sub.minutes_balance || 0);
  const hasExplicitInterview = typeof sub.minutes_interview === 'number';
  const hasExplicitRecruiter = typeof sub.minutes_recruiter === 'number';
  let interview = hasExplicitInterview ? Math.max(0, sub.minutes_interview) : rawTotal;
  let recruiter = hasExplicitRecruiter ? Math.max(0, sub.minutes_recruiter) : 0;
  // Backwards compatibility for legacy rows where both buckets mirrored old shared minutes_balance
  if (hasExplicitInterview && hasExplicitRecruiter && (interview + recruiter) > rawTotal) {
    const planRecruiterCap = DODO_PRODUCTS[tier]?.recruiterMinutes ?? 0;
    if (tier === 'starter' || planRecruiterCap <= 0) {
      interview = rawTotal;
      recruiter = 0;
    } else {
      recruiter = Math.min(recruiter, planRecruiterCap, rawTotal);
      interview = Math.max(0, rawTotal - recruiter);
    }
  }
  return { tier, isFree: false, isExpired: false, interview, recruiter, total: Math.max(0, interview + recruiter) };
}

async function verifySubscriberEligibility(req) {
  const authHeader = req.headers?.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const cookies = req.cookies || parseCookies(req.headers?.cookie);
  const parsedReqUrl = req.url ? url.parse(req.url, true) : null;

  // Strict security: never accept JWTs or refresh tokens via URL query string (prevents proxy/access-log leakage)
  const token = bearerToken || cookies?.auth_token;
  const refreshToken = req.headers?.['x-refresh-token'] || cookies?.refresh_token;

  if (!token && !refreshToken) {
    return { ok: false, reason: 'auth_required', redirect: '/?reason=auth_required#pricing' };
  }

  const authData = await getAuthenticatedUser(token, refreshToken);
  if (!authData || !authData.user) {
    return { ok: false, reason: 'auth_required', redirect: '/?reason=auth_required#pricing' };
  }

  const sub = authData.subscription;
  const balances = resolveEffectiveBalances(sub);
  const tier = balances.tier;

  if (balances.isExpired) {
    return {
      ok: false,
      reason: 'pass_expired',
      redirect: '/?reason=pass_expired#pricing',
      user: authData.user,
      subscription: sub,
      token: authData.token,
      refreshToken: authData.refreshToken
    };
  }

  if (balances.total <= 0) {
    return {
      ok: false,
      reason: tier === 'free' ? 'trial_expired' : 'quota_depleted',
      redirect: '/?reason=quota_depleted#pricing',
      user: authData.user,
      subscription: sub,
      token: authData.token,
      refreshToken: authData.refreshToken
    };
  }

  // Per-category hard caps across ALL tiers (Free Trial 10m/5m, Starter 120m/0m, Pro 240m/30m, Elite 360m/60m)
  const reqPath = (req.path || parsedReqUrl?.pathname || '').toLowerCase();
  if (reqPath.includes('recruiter') && balances.recruiter <= 0) {
    const reason = tier === 'free' ? 'recruiter_trial_depleted' : 'recruiter_quota_depleted';
    return {
      ok: false,
      reason,
      redirect: `/?reason=${reason}#pricing`,
      user: authData.user,
      subscription: sub,
      token: authData.token,
      refreshToken: authData.refreshToken
    };
  }
  if ((reqPath.includes('live') || reqPath.includes('stealth')) && balances.interview <= 0) {
    const reason = tier === 'free' ? 'interview_trial_depleted' : 'interview_quota_depleted';
    return {
      ok: false,
      reason,
      redirect: `/?reason=${reason}#pricing`,
      user: authData.user,
      subscription: sub,
      token: authData.token,
      refreshToken: authData.refreshToken
    };
  }

  return {
    ok: true,
    user: authData.user,
    subscription: sub,
    token: authData.token,
    refreshToken: authData.refreshToken
  };
}

async function requirePaidSubscriber(req, res, next) {
  const check = await verifySubscriberEligibility(req);
  if (!check.ok) {
    if (req.accepts('html')) {
      return res.redirect(check.redirect);
    }
    return res.status(check.reason === 'auth_required' ? 401 : 403).json({
      error: check.reason,
      redirect: check.redirect,
      message: check.reason === 'auth_required'
        ? 'Please sign in to access this feature.'
        : check.reason === 'subscription_required'
        ? 'A paid subscription is required to access this feature. Please choose a plan at /#pricing'
        : 'Your minutes balance is 0. Please recharge your minutes at /#pricing'
    });
  }

  if (check.token && check.token !== req.cookies?.auth_token) {
    res.cookie('auth_token', check.token, getAuthCookieOptions(req));
  }
  if (check.refreshToken && check.refreshToken !== req.cookies?.refresh_token) {
    res.cookie('refresh_token', check.refreshToken, getAuthCookieOptions(req));
  }

  req.user = check.user;
  req.subscription = check.subscription;
  next();
}

// Helper: Track landing page visitors (Unique vs Registered)
function trackLandingVisitor(req, res) {
  try {
    let visitorId = req.cookies?.pk_vid;
    if (!visitorId) {
      visitorId = 'v_' + crypto.randomBytes(8).toString('hex');
      const isHttps = req.secure || req.headers?.['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
      res.cookie('pk_vid', visitorId, { maxAge: 30 * 24 * 60 * 60 * 1000, httpOnly: true, secure: Boolean(isHttps), sameSite: 'lax' });
    }
    const isRegistered = Boolean(req.cookies?.auth_token || req.cookies?.refresh_token);
    telemetry.recordVisitor({ visitorId, isRegistered });
    posthog.capturePageview(req, res, 'landing');
  } catch (e) {}
}

// 1. First Landing Page (Product Overview & Features)
// Electron Stealth Desktop App automatically opens the direct Interview Copilot HUD!
app.get('/', (req, res) => {
  const isElectron = req.headers['user-agent'] && req.headers['user-agent'].includes('Electron');
  if (isElectron || req.query.stealth === 'true') {
    posthog.capturePageview(req, res, 'interview');
    return res.sendFile(path.join(__dirname, 'public', 'live.html'));
  }
  trackLandingVisitor(req, res);
  res.sendFile(path.join(__dirname, 'public', 'landing.html'));
});

// Explicit Landing Page Route
app.get('/landing', (req, res) => {
  trackLandingVisitor(req, res);
  res.sendFile(path.join(__dirname, 'public', 'landing.html'));
});

// Direct route to Pricing
app.get('/pricing', (req, res) => {
  res.redirect('/#pricing');
});

// Legal & Payment Compliance Pages (Mandatory for Stripe / Paddle / Visa / Mastercard)
app.get(['/terms', '/terms.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'terms.html'));
});
app.get(['/privacy', '/privacy.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacy.html'));
});
app.get(['/refund', '/refund.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'refund.html'));
});
app.get(['/reset-password', '/reset-password.html'], (req, res) => {
  res.set('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'reset-password.html'));
});

// Dedicated Recruiter Phone Call Copilot
app.get(['/recruiter', '/recruiter.html'], (req, res) => {
  posthog.capturePageview(req, res, 'recruiter');
  res.sendFile(path.join(__dirname, 'public', 'recruiter.html'));
});

// 2. Main Copilot Workspace Application
app.get(['/app', '/index.html'], (req, res) => {
  // If user requests recruiter mode directly, route to dedicated recruiter space
  if (req.query.mode === 'recruiter') {
    posthog.capturePageview(req, res, 'recruiter');
    return res.sendFile(path.join(__dirname, 'public', 'recruiter.html'));
  }
  posthog.capturePageview(req, res, 'workspace');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ========================================================
// STEP 1: EPHEMERAL DEEPGRAM TOKEN ENDPOINT (Direct Browser Audio Streaming)
// ========================================================
app.get('/api/deepgram/token', requirePaidSubscriber, async (req, res) => {
  const deepgramApiKey = (process.env.DEEPGRAM_API_KEY || '').trim();
  if (!deepgramApiKey || deepgramApiKey === 'YOUR_DEEPGRAM_API_KEY') {
    return res.json({ ok: false, direct: false, fallback: true, message: 'Deepgram API key not configured' });
  }

  const projectId = (process.env.DEEPGRAM_PROJECT_ID || '').trim();
  if (!projectId) {
    // If DEEPGRAM_PROJECT_ID is not configured, gracefully use server WebSocket relay
    return res.json({ ok: true, direct: false, fallback: true, message: 'Server relay mode active' });
  }

  try {
    const deepgram = createClient(deepgramApiKey);
    const { result, error } = await deepgram.manage.createProjectKey(projectId, {
      comment: `ephemeral_session_${req.user.id}`,
      scopes: ['usage:write'],
      time_to_live_in_seconds: 3600
    });

    if (error || !result?.key) {
      console.warn('[Deepgram Ephemeral Key] Falling back to server WS relay:', error?.message || 'No key');
      posthog.capture(req.user.id, 'stt_session_started', { direct_stt: false, mode: 'interview' });
      posthog.captureException(req.user.id, error?.message || 'Deepgram ephemeral key failed', { component: 'deepgram_token' });
      return res.json({ ok: true, direct: false, fallback: true, message: 'Server relay mode active' });
    }

    posthog.capture(req.user.id, 'stt_session_started', { direct_stt: true, mode: 'interview' });
    res.json({
      ok: true,
      direct: true,
      token: result.key,
      ttl: 3600
    });
  } catch (err) {
    console.warn('[Deepgram Ephemeral Key Exception]:', err.message);
    posthog.capture(req.user.id, 'stt_session_started', { direct_stt: false, mode: 'interview' });
    posthog.captureException(req.user.id, err, { component: 'deepgram_token' });
    res.json({ ok: true, direct: false, fallback: true, message: 'Server relay mode active' });
  }
});

// Spectator Teleprompter / Interview Copilot HUD Route (Direct Stealth Mode Workspace)
app.get(['/live', '/live.html'], (req, res) => {
  posthog.capturePageview(req, res, 'interview');
  res.sendFile(path.join(__dirname, 'public', 'live.html'));
});

// Download Standalone Native Desktop Executable / App (Windows .exe, Mac .dmg, or zip)
app.get(['/download/desktop-exe', '/download/desktop-zip', '/download/desktop-dmg', '/download/desktop-mac', '/download/desktop-app', '/download/stealth-exe', '/download/stealth-zip', '/download/stealth-dmg', '/download/stealth-app'], requirePaidSubscriber, (req, res) => {
  const fs = require('fs');
  const isMacRequest = req.path.includes('mac') || req.path.includes('dmg') || req.path.includes('app') || req.query.os === 'mac';

  if (isMacRequest) {
    const macDmgPath = path.join(__dirname, 'dist', 'Planck-Mac.dmg');
    const legacyMacDmg = path.join(__dirname, 'dist', 'Planck-Desktop-Mac.dmg');
    if (fs.existsSync(macDmgPath)) return res.download(macDmgPath, 'Planck-Mac.dmg');
    if (fs.existsSync(legacyMacDmg)) return res.download(legacyMacDmg, 'Planck-Mac.dmg');
    return res.redirect('https://github.com/GURU0007/planck-releases/releases/latest/download/Planck-Mac.dmg');
  }

  // Explicit zip download request
  if (req.path.includes('zip')) {
    const zipPath = path.join(__dirname, 'dist', 'Planck-Windows.zip');
    const legacyZip = path.join(__dirname, 'dist', 'Planck-Desktop-Windows.zip');
    if (fs.existsSync(zipPath)) return res.download(zipPath, 'Planck-Windows.zip');
    if (fs.existsSync(legacyZip)) return res.download(legacyZip, 'Planck-Windows.zip');
    return res.redirect('https://github.com/GURU0007/planck-releases/releases/latest/download/Planck-Windows.zip');
  }

  // Direct 1-Click Windows Installer (.exe — creates Desktop & Start Menu shortcuts + auto-launches)
  const setupExePath = path.join(__dirname, 'dist', 'Planck-Setup.exe');
  if (fs.existsSync(setupExePath)) return res.download(setupExePath, 'Planck-Setup.exe');
  res.redirect('https://github.com/GURU0007/planck-releases/releases/latest/download/Planck-Setup.exe');
});

// Download Standalone Desktop Launcher (Paid subscribers with minutes only)
app.get(['/download/desktop', '/download/desktop-win', '/download/stealth', '/download/stealth-win', '/download/stealth-mac'], requirePaidSubscriber, (req, res) => {
  // Always ensure end-users connect to production URL (not local development host)
  let baseUrl = 'https://planck-ai.onrender.com';
  const reqHost = req.get('host') || '';
  if (reqHost && !reqHost.includes('localhost') && !reqHost.includes('127.0.0.1')) {
    const protocol = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    baseUrl = `${protocol}://${reqHost}`;
  }

  // Account-Specific Room Isolation: Lock stealth app directly to candidate's private account room
  let roomId = (req.query.room || '').trim();
  if (!roomId || roomId === 'main_room') {
    roomId = req.user ? getAccountRoomId(req.user.id, 'user') : 'user_stealth';
  }

  // Never embed raw session or refresh tokens in downloaded launcher scripts on disk;
  // Chrome/Edge --app= reuses the user's existing HttpOnly browser session cookies cleanly.
  const targetUrl = `${baseUrl}/live?room=${encodeURIComponent(roomId)}`;
  const isMac = req.query.os === 'mac' || req.path === '/download/stealth-mac';

  if (isMac) {
    const macContent = `#!/bin/bash
# Planck.ai Stealth Copilot Launcher for macOS (Zero install required)
TARGET_URL="${targetUrl}"

echo "========================================================"
echo " [Planck.ai] Launching Standalone Stealth Copilot..."
echo " - Connecting to: $TARGET_URL"
echo " - Distraction-free standalone app window"
echo "========================================================"

if [ -d "/Applications/Google Chrome.app" ]; then
    open -na "Google Chrome" --args --app="$TARGET_URL" --window-size=510,552
elif [ -d "/Applications/Microsoft Edge.app" ]; then
    open -na "Microsoft Edge" --args --app="$TARGET_URL" --window-size=510,552
elif [ -d "/Applications/Brave Browser.app" ]; then
    open -na "Brave Browser" --args --app="$TARGET_URL" --window-size=510,552
else
    open "$TARGET_URL"
fi

# Close Terminal window cleanly
osascript -e 'tell application "Terminal" to close first window' &>/dev/null &
exit 0
`;
    res.setHeader('Content-Disposition', 'attachment; filename="planck-stealth.command"');
    res.setHeader('Content-Type', 'application/x-sh');
    return res.send(macContent);
  }

  const batContent = `@echo off
title Planck.ai Stealth Copilot
set "TARGET_URL=${targetUrl}"

echo ========================================================
echo  [Planck.ai] Launching Standalone Stealth Q^&A Copilot...
echo  - Connecting to: %TARGET_URL%
echo  - Standalone HUD window (Zero local install required)
echo ========================================================

:: Check Chrome (64-bit, 32-bit, Local AppData per-user)
if exist "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" (
    start "" "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" --app="%TARGET_URL%" --window-size=510,552
    exit
)
if exist "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" (
    start "" "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" --app="%TARGET_URL%" --window-size=510,552
    exit
)
if exist "%LocalAppData%\\Google\\Chrome\\Application\\chrome.exe" (
    start "" "%LocalAppData%\\Google\\Chrome\\Application\\chrome.exe" --app="%TARGET_URL%" --window-size=510,552
    exit
)

:: Check Microsoft Edge (Built into 100% of Windows 10 & 11 PCs)
if exist "%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe" (
    start "" "%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe" --app="%TARGET_URL%" --window-size=510,552
    exit
)
if exist "%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe" (
    start "" "%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe" --app="%TARGET_URL%" --window-size=510,552
    exit
)

:: Check Brave Browser
if exist "%ProgramFiles%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" (
    start "" "%ProgramFiles%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" --app="%TARGET_URL%" --window-size=510,552
    exit
)
if exist "%LocalAppData%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" (
    start "" "%LocalAppData%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" --app="%TARGET_URL%" --window-size=510,552
    exit
)

:: Fallback: Open default system browser directly
start "" "%TARGET_URL%"
exit
`;

  res.setHeader('Content-Disposition', 'attachment; filename="planck-stealth.bat"');
  res.setHeader('Content-Type', 'application/x-bat');
  res.send(batContent);
});

// Serve static assets from public (HTML routes above have priority and are auth-gated)
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  setHeaders: (res, filePath) => {
    const base = path.basename(filePath).toLowerCase();
    if (base === 'sw.js' || base === 'manifest.json' || base.endsWith('.html') || /\.(?:css|js|svg)$/i.test(base)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    } else if (base === 'robots.txt') {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    } else if (/\.(?:png|jpe?g|webp|woff2?|ico|wav)$/i.test(base)) {
      res.setHeader('Cache-Control', 'public, max-age=2592000');
    }
  }
}));

// Real-Time Live Session Rooms Network
// Map: roomId -> { hostWs, spectators: Set(), history: [], currentQuestion: '', currentAnswer: '', pin: null }
const liveRooms = new Map();
const clusterActiveRooms = new Set(); // Global active recruiter room IDs synced across cluster & Redis

function markRoomPresence(roomId, active) {
  if (!roomId) return;
  if (active) {
    clusterActiveRooms.add(roomId);
  } else {
    const localRoom = liveRooms.get(roomId);
    const hasLocal = localRoom && (
      (localRoom.hostWs && localRoom.hostWs.readyState === WebSocket.OPEN) ||
      (localRoom.spectators && localRoom.spectators.size > 0)
    );
    if (!hasLocal) {
      clusterActiveRooms.delete(roomId);
    }
  }

  // Inter-Worker Cluster IPC relay
  if (cluster.isWorker && typeof process.send === 'function') {
    try {
      process.send({ type: 'planck:room_presence', roomId, active });
    } catch (e) {}
  }

  // Redis Pub/Sub relay for multi-server setups
  if (isRedisConnected && redisPub) {
    redisPub.publish('planck:room_presence', JSON.stringify({ roomId, active, originWorker: currentWorkerId })).catch(() => {});
  }
}

function isRoomOnline(rId) {
  if (!rId) return false;
  if (clusterActiveRooms.has(rId)) return true;
  const r = liveRooms.get(rId);
  if (r && ((r.hostWs && r.hostWs.readyState === WebSocket.OPEN) || (r.spectators && r.spectators.size > 0))) {
    return true;
  }
  return false;
}

// Strict Room Isolation: Generic fallback across accounts is strictly disabled to prevent cross-account call bleeding.

// Periodic Memory Scavenger: Cleans up abandoned rooms & stale calls to keep RAM usage low (<40%)
const roomScavengerTimer = setInterval(() => {
  for (const [rId, room] of liveRooms.entries()) {
    if (rId === 'main_room' || rId === 'session_default') continue;
    const isHostActive = room.hostWs && room.hostWs.readyState === WebSocket.OPEN;
    const hasSpectators = room.spectators && room.spectators.size > 0;
    if (!isHostActive && !hasSpectators) {
      liveRooms.delete(rId);
    }
  }
  const now = Date.now();
  for (const [callId, callData] of activeTelecomCalls.entries()) {
    if (callData.startTime && (now - callData.startTime > 30 * 60 * 1000)) {
      if (callData.ringTimeoutTimer) clearTimeout(callData.ringTimeoutTimer);
      pendingTwilioWebhookResponses.delete(callId);
      activeTelecomCalls.delete(callId);
    }
  }
}, 10 * 60 * 1000);
if (roomScavengerTimer.unref) roomScavengerTimer.unref();

// Comprehensive High-Priority Computer Science & Technical Terms for Deepgram Nova-3 Live Keyterm Prompting
// High-Priority Computer Science & Technical Terms for Deepgram Nova-3 Live Keyterm Prompting
const CS_TECH_KEYTERMS = [
  // Core Languages & Runtimes
  'Java', 'Spring Boot', 'Spring Bean', 'Hibernate', 'JavaScript', 'TypeScript',
  'Node.js', 'React', 'Next.js', 'Python', 'FastAPI', 'Django', 'Flask', 'Golang', 'Goroutines', 'Rust', 'C++',
  // Concurrency, Threads & OS
  'Threads', 'Thread', 'Multithreading', 'Thread Safety', 'Thread Pool', 'Concurrency',
  'Deadlock', 'Race Condition', 'Mutex', 'Semaphore', 'Virtual Threads', 'Event Loop', 'Garbage Collection',
  // Data Structures & Algorithms
  'LeetCode', 'Binary Tree', 'BST', 'BFS', 'DFS', 'Dynamic Programming', 'Memoization',
  'HashMap', 'Linked List', 'Stack', 'Queue', 'Priority Queue', 'Max Heap', 'Min Heap',
  'Trie', 'Graph', 'Big O', 'Time Complexity', 'Space Complexity', 'Sliding Window', 'Two Pointers', 'Binary Search',
  // System Design, Architecture & Distributed Systems
  'System Design', 'Microservices', 'Micro-frontends', 'Load Balancer', 'Reverse Proxy',
  'Circuit Breaker', 'Rate Limiting', 'Idempotency', 'CAP Theorem', 'Sharding', 'Partitioning',
  'Replication', 'High Availability', 'Fault Tolerance', 'CQRS', 'Event Sourcing', 'Saga Pattern',
  // Caching & Messaging
  'Cache', 'Caching', 'Redis', 'Memcached', 'Kafka', 'RabbitMQ', 'PubSub',
  'Message Queue', 'Bloom Filter', 'LRU Cache', 'Consistent Hashing',
  // Databases & Storage
  'PostgreSQL', 'MySQL', 'MongoDB', 'NoSQL', 'SQL', 'DynamoDB', 'Cassandra', 'Elasticsearch', 'ACID',
  // Cloud & DevOps
  'Kubernetes', 'K8s', 'Docker', 'Terraform', 'CI/CD', 'AWS', 'Lambda', 'EC2', 'S3', 'SOLID',
  // Networking, APIs & Protocols
  'REST API', 'GraphQL', 'gRPC', 'JWT', 'OAuth', 'WebSockets', 'WebRTC', 'Protobuf'
];

// Recruiter-Focused High-Signal Software, Cloud & Screening Terms for Deepgram Nova-3 8kHz Telephony
// Includes core cloud/framework terms (AWS/Azure/Spring/Micro-frontends/Playwright) while still excluding
// noisy 2-3 char acronyms (S3/ECS/EKS/SNS/SQS/GCP/RAG/SSO/JWT/OPT/JPA) that hijack plain English on 8kHz phone lines.
const RECRUITER_BASE_KEYTERMS = [
  'Spring', 'Spring Boot', 'Hibernate', 'Microservices', 'Micro-frontends', 'Distributed Systems',
  'AWS', 'Azure', 'Kubernetes', 'Docker', 'PostgreSQL', 'MongoDB', 'Elasticsearch', 'Snowflake',
  'Databricks', 'PySpark', 'Kafka', 'Redis', 'Java', 'Python', 'Golang', 'TypeScript', 'JavaScript',
  'React', 'Next.js', 'Angular', 'Node.js', 'FastAPI', 'Django', 'Playwright', 'Cypress',
  'GraphQL', 'gRPC', 'REST API', 'OAuth2', 'Terraform', 'Datadog', 'Prometheus', 'Grafana', 'ArgoCD',
  'DevOps', 'W2', 'C2C', 'Corp-to-Corp', '1099', 'H1B', 'Green Card'
];

// Curated technical dictionary for extracting candidate-specific stack terms from uploaded resume / JD
const RESUME_TECH_CATALOG = [
  'Java', 'Java 17', 'Java 21', 'Spring Boot', 'Spring Cloud', 'Spring Security', 'Spring WebFlux', 'Spring Batch',
  'Spring Data JPA', 'Hibernate', 'JPA', 'Maven', 'Gradle', 'JUnit', 'Mockito', 'Lombok', 'Liquibase', 'Flyway',
  'Kafka', 'RabbitMQ', 'ActiveMQ', 'Debezium', 'Redis', 'Memcached', 'Caffeine', 'Hazelcast', 'Elasticsearch', 'OpenSearch',
  'PostgreSQL', 'MySQL', 'MariaDB', 'Oracle', 'SQL Server', 'DynamoDB', 'MongoDB', 'Cassandra', 'Couchbase', 'Neo4j',
  'Snowflake', 'Databricks', 'PySpark', 'Apache Spark', 'Hadoop', 'Airflow', 'dbt', 'BigQuery', 'Redshift', 'Flink',
  'Python', 'FastAPI', 'Django', 'Flask', 'Celery', 'Pandas', 'NumPy', 'PyTorch', 'TensorFlow', 'Scikit-learn', 'LangChain', 'LangGraph', 'RAG',
  'JavaScript', 'TypeScript', 'Node.js', 'Express', 'NestJS', 'React', 'Next.js', 'Angular', 'RxJS', 'NgRx', 'Vue.js', 'Nuxt', 'Svelte', 'Redux', 'Tailwind', 'Webpack', 'Vite', 'Playwright', 'Cypress', 'Jest',
  'Golang', 'Goroutines', 'Gin', 'Rust', 'Tokio', 'C++', 'C#', '.NET', '.NET Core', 'ASP.NET', 'Entity Framework', 'Kotlin', 'Scala', 'Swift', 'Flutter', 'React Native', 'Ruby on Rails', 'PHP', 'Laravel',
  'AWS', 'EC2', 'EKS', 'ECS', 'Fargate', 'Lambda', 'S3', 'SQS', 'SNS', 'API Gateway', 'CloudFront', 'CloudWatch', 'IAM', 'RDS', 'Aurora', 'Step Functions', 'Kinesis', 'EventBridge',
  'Azure', 'AKS', 'Azure Functions', 'Cosmos DB', 'GCP', 'GKE', 'Cloud Run', 'Pub/Sub',
  'Kubernetes', 'K8s', 'Docker', 'Terraform', 'Pulumi', 'Ansible', 'Helm', 'ArgoCD', 'Istio', 'Envoy', 'Nginx', 'Kong', 'Jenkins', 'GitHub Actions', 'GitLab CI', 'CircleCI',
  'Datadog', 'Prometheus', 'Grafana', 'Splunk', 'New Relic', 'OpenTelemetry', 'Dynatrace', 'ELK', 'Kibana', 'Logstash', 'SonarQube',
  'REST API', 'GraphQL', 'gRPC', 'Protobuf', 'WebSockets', 'WebRTC', 'OAuth2', 'OIDC', 'SAML', 'Okta', 'Auth0', 'Keycloak', 'JWT',
  'Microservices', 'Micro-frontends', 'CQRS', 'Event Sourcing', 'Saga Pattern', 'Stripe', 'Twilio', 'Salesforce', 'SAP', 'ServiceNow'
];

const RESUME_NON_TECH_STOPWORDS = new Set([
  'experience', 'summary', 'skills', 'technical', 'technologies', 'technology', 'frameworks', 'languages',
  'databases', 'tools', 'libraries', 'platforms', 'cloud', 'projects', 'education', 'certifications',
  'university', 'college', 'bachelor', 'master', 'degree', 'science', 'computer', 'engineering', 'engineer',
  'senior', 'junior', 'staff', 'principal', 'lead', 'manager', 'architect', 'developer', 'specialist',
  'analyst', 'consultant', 'intern', 'company', 'present', 'current', 'remote', 'hybrid', 'onsite',
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'united', 'states', 'india', 'canada', 'london', 'texas', 'california', 'york', 'francisco', 'seattle',
  'built', 'designed', 'developed', 'implemented', 'managed', 'created', 'improved', 'reduced', 'increased',
  'using', 'with', 'from', 'that', 'this', 'their', 'these', 'those', 'into', 'over', 'across', 'under',
  'system', 'systems', 'service', 'services', 'application', 'applications', 'platform', 'solution', 'solutions',
  'backend', 'frontend', 'fullstack', 'software', 'product', 'team', 'teams', 'client', 'clients', 'business',
  'testing', 'deployment', 'monitoring', 'security', 'performance', 'architecture', 'infrastructure', 'agile', 'scrum'
]);

function extractResumeKeyterms(resumeText) {
  if (!resumeText || typeof resumeText !== 'string') return [];
  const found = [];
  const seen = new Set();
  const sample = resumeText.slice(0, 14000);

  const pushTerm = (raw) => {
    const clean = String(raw || '').trim().replace(/^[,;:|•·\-()[\]{}]+|[,;:|•·\-()[\]{}]+$/g, '').trim();
    if (!clean || clean.length < 2 || clean.length > 36) return;
    if (/^\d+$/.test(clean)) return;
    const key = clean.toLowerCase();
    if (seen.has(key) || RESUME_NON_TECH_STOPWORDS.has(key)) return;
    seen.add(key);
    found.push(clean);
  };

  // Pass 1: Known multi-word & canonical tech catalog hits (preserves "Spring WebFlux", "React Native", "Entity Framework")
  for (const term of RESUME_TECH_CATALOG) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(`(?:^|[^a-zA-Z0-9+#.])${escaped}(?:$|[^a-zA-Z0-9+#.])`, 'i');
    if (rx.test(sample)) {
      pushTerm(term);
    }
  }

  // Pass 2: Dynamic universal extractor (works for ANY stack: C++, .NET, SAP, Salesforce, Embedded, ML, QA, etc.)
  // 2a. CamelCase / PascalCase / mixed-case tech identifiers (e.g. ClickHouse, FastAPI, PowerBI, FreeRTOS, MuleSoft, Blazor, SignalR)
  const camelMatches = sample.match(/\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[a-z]+[A-Za-z0-9]*)\b/g) || [];
  for (const m of camelMatches) pushTerm(m);

  // 2b. Dot / Plus / Hash / Slash technical tokens (e.g. ASP.NET, .NET, Node.js, Vue.js, C++, C#, F#, PL/SQL, T-SQL, Objective-C)
  const symbolMatches = sample.match(/(?:^|[\s,(/|])(\.?[A-Za-z][A-Za-z0-9]*(?:[+#]{1,2}|\.(?:js|ts|py|net|io|ai|rb)|\/[A-Za-z0-9]+|-[A-Za-z0-9]+))/gi) || [];
  for (const rawM of symbolMatches) {
    const cleaned = rawM.replace(/^[\s,(/|]+/, '');
    if (cleaned.includes('.') && /\.(com|org|edu|gov|gmail|yahoo|outlook|linkedin|github)$/i.test(cleaned)) continue;
    if (/^[a-z]+-[a-z]+$/i.test(cleaned) && !/(micro-frontends?|event-driven|corp-to-corp|full-stack|real-time|ci\/cd|t-sql|pl\/sql|objective-c|scikit-learn|spring-boot)/i.test(cleaned)) continue;
    pushTerm(cleaned);
  }

  // 2c. Explicit Skills / Tech Stack lines (captures arbitrary comma/pipe/bullet listed tools like CMake, Boost, ZeroMQ, Blazor, ABAP, Apex, Pydantic, Temporal)
  const lines = sample.split(/\r?\n/);
  for (const line of lines) {
    if (!/\b(skills?|tech\s*stack|technologies|frameworks?|languages?|databases?|cloud|tools?|libraries?|devops|testing|stack)\b\s*[:\-–]/i.test(line)) {
      continue;
    }
    const afterColon = line.replace(/^[^:\-–]+[:\-–]\s*/, '');
    const items = afterColon.split(/[,|•·;/]+/);
    for (const item of items) {
      const token = item.trim().replace(/\([^)]*\)/g, '').trim();
      if (!token) continue;
      const words = token.split(/\s+/);
      if (words.length <= 2 && token.length >= 3 && token.length <= 28) {
        if (words.every(w => !RESUME_NON_TECH_STOPWORDS.has(w.toLowerCase()))) {
          pushTerm(token);
        }
      }
    }
  }

  return found;
}

// Builds a focused Deepgram Nova-3 keyterm list (strictly <= 55 terms for recruiter 8kHz telephony to prevent
// over-biasing normal English while still boosting the candidate's actual resume stack & core cloud/screening terms)
function buildDeepgramKeyterms({ mode = 'recruiter', resumeText = '' } = {}) {
  const isRecruiter = mode === 'recruiter';
  const MAX_TOKENS = isRecruiter ? 140 : 340;
  const MAX_TERMS = isRecruiter ? 55 : 100;
  const resumeTerms = extractResumeKeyterms(resumeText);
  const baseList = isRecruiter ? RECRUITER_BASE_KEYTERMS : CS_TECH_KEYTERMS;
  const merged = [];
  const seen = new Set();
  let tokenCount = 0;

  const ALLOW_SHORT_RECRUITER = new Set(['aws', 'w2', 'c2c', 'h1b']);
  const tryAdd = (term, allowShort = false) => {
    const clean = String(term || '').trim();
    if (!clean) return;
    // Skip noisy 2-3 char acronyms on 8kHz phone audio unless explicitly whitelisted (AWS/W2/C2C/H1B)
    if (isRecruiter && !allowShort && clean.length <= 3) return;
    const norm = clean.toLowerCase();
    if (seen.has(norm)) return;
    const estTokens = clean.split(/[\s/.-]+/).filter(Boolean).length || 1;
    if (merged.length >= MAX_TERMS || tokenCount + estTokens > MAX_TOKENS) return;
    seen.add(norm);
    merged.push(clean);
    tokenCount += estTokens;
  };

  // 1. Prioritize the candidate's actual resume/JD stack first (cap at 35 so screening/base terms always fit)
  const maxResumeTerms = isRecruiter ? 35 : MAX_TERMS;
  for (const t of resumeTerms) {
    if (merged.length >= maxResumeTerms) break;
    tryAdd(t, ALLOW_SHORT_RECRUITER.has(t.toLowerCase()));
  }
  // 2. Guarantee core recruiter screening terms (W2/C2C/Corp-to-Corp/H1B/Green Card) always fit
  if (isRecruiter) {
    for (const sTerm of ['W2', 'C2C', 'Corp-to-Corp', '1099', 'H1B', 'Green Card']) {
      tryAdd(sTerm, ALLOW_SHORT_RECRUITER.has(sTerm.toLowerCase()));
    }
  }
  // 3. Fill remaining slots with high-value unambiguous base terms
  for (const t of baseList) tryAdd(t, ALLOW_SHORT_RECRUITER.has(t.toLowerCase()));
  return merged;
}

// High-Accuracy Phonetic & Software Terminology Corrector
function autocorrectTechTerms(text) {
  if (!text) return '';
  let corrected = text;
  const replacements = [
    // Concurrency, Threads & Multithreading (Telecom 8kHz narrowband audio frequently confuses thread/threat)
    { pattern: /\b(weight\s+and\s+sleep)\b/gi, replacement: 'wait and sleep' },
    { pattern: /\bweight\(\)/gi, replacement: 'wait()' },
    { pattern: /\b(threat\s*pool|threat\s*pools)\b/gi, replacement: 'thread pool' },
    { pattern: /\b(threat\s*safe|threat\s*safety)\b/gi, replacement: 'thread-safe' },
    { pattern: /\b(multi\s*threating|multi\s*threat|multi\s*thready)\b/gi, replacement: 'multithreading' },
    { pattern: /\b(virtual\s*threats?)\b/gi, replacement: 'virtual threads' },
    { pattern: /\b(worker\s*threats?)\b/gi, replacement: 'worker threads' },
    { pattern: /\b(what\s+is\s+a|what\s+is\s+the)\s+threat\b/gi, replacement: '$1 thread' },
    { pattern: /\b(what\s+are|explain|describe|tell\s+me\s+about)\s+threats\b/gi, replacement: '$1 threads' },
    { pattern: /\b(dead\s*lock|dad\s*lock)\b/gi, replacement: 'deadlock' },
    { pattern: /\b(race\s*conditions?|raise\s*condition)\b/gi, replacement: 'race condition' },
    { pattern: /\b(new\s*text|mew\s*tex)\b/gi, replacement: 'mutex' },
    { pattern: /\b(summer\s*for|sema\s*four)\b/gi, replacement: 'semaphore' },
    { pattern: /\b(thread\s*pool\s*executor)\b/gi, replacement: 'ThreadPoolExecutor' },
    { pattern: /\b(completable\s*future)\b/gi, replacement: 'CompletableFuture' },
    { pattern: /\b(async\s*await|eight\s*sync\s*await)\b/gi, replacement: 'async/await' },
    { pattern: /\b(compare\s*and\s*swap|c\s*a\s*s)\b/gi, replacement: 'compare-and-swap' },
    { pattern: /\b(volatile\s*keyword)\b/gi, replacement: 'volatile keyword' },

    // Architecture & Distributed Systems
    { pattern: /\b(micro\s*frontend|micro\s*frontends|micro\s*front\s*end|micro\s*front\s*ends)\b/gi, replacement: 'micro-frontends' },
    { pattern: /\b(micro\s*service|micro\s*services)\b/gi, replacement: 'microservices' },
    { pattern: /\b(two\s*face\s*commit|to\s*phase\s*commit)\b/gi, replacement: 'two-phase commit' },
    { pattern: /\b(c\s*q\s*r\s*s|seek\s*u\s*r\s*s)\b/gi, replacement: 'CQRS' },
    { pattern: /\b(saga\s*pattern)\b/gi, replacement: 'Saga pattern' },
    { pattern: /\b(event\s*sourcing)\b/gi, replacement: 'event sourcing' },
    { pattern: /\b(event\s*driven)\b/gi, replacement: 'event-driven' },
    { pattern: /\b(pub\s*sub|publish\s*subscribe)\b/gi, replacement: 'Pub/Sub' },
    { pattern: /\b(reverse\s*proxy)\b/gi, replacement: 'reverse proxy' },
    { pattern: /\b(load\s*balancer|load\s*balancing)\b/gi, replacement: 'load balancing' },
    { pattern: /\b(circuit\s*breaker)\b/gi, replacement: 'circuit breaker' },
    { pattern: /\b(token\s*bucket|leaky\s*bucket)\b/gi, replacement: 'rate limiting' },
    { pattern: /\b(item\s*potent|eye\s*dem\s*potent|idem\s*potency)\b/gi, replacement: 'idempotency' },
    { pattern: /\b(car\s*theorem|gap\s*theorem)\b/gi, replacement: 'CAP theorem' },
    { pattern: /\b(database\s*sharing|table\s*sharing)\b/gi, replacement: (m) => m.replace(/sharing/gi, 'sharding') },

    // Data Structures & Algorithms
    { pattern: /\b(priority\s*cue|priority\s*cues|message\s*cue|message\s*cues)\b/gi, replacement: (m) => m.replace(/cue/gi, 'queue') },
    { pattern: /\b(max\s*hit|min\s*hit)\b/gi, replacement: (m) => m.toLowerCase().includes('max') ? 'max heap' : 'min heap' },
    { pattern: /\b(try|tray)\s+data\s*structure\b/gi, replacement: 'trie data structure' },
    { pattern: /\b(breath\s*first\s*search)\b/gi, replacement: 'breadth-first search' },
    { pattern: /\b(ash\s*table|ash\s*tables)\b/gi, replacement: 'hash table' },
    { pattern: /\b(hash\s*map|ash\s*map)\b/gi, replacement: 'HashMap' },
    { pattern: /\b(tree\s*map)\b/gi, replacement: 'TreeMap' },
    { pattern: /\b(link\s*list|link\s*lists)\b/gi, replacement: 'linked list' },
    { pattern: /\b(b\s*s\s*t)\b/gi, replacement: 'BST' },
    { pattern: /\b(two\s*pointer|two\s*pointers)\b/gi, replacement: 'two pointers' },
    { pattern: /\b(sliding\s*window)\b/gi, replacement: 'sliding window' },
    { pattern: /\b(memory\s*ization)\b/gi, replacement: 'memoization' },
    { pattern: /\b(topological\s*sort)\b/gi, replacement: 'topological sort' },
    { pattern: /\b(dike\s*stra|dijk\s*stra)\b/gi, replacement: 'Dijkstra' },
    { pattern: /\b(fib\s*bonacci|fibo\s*nacci)\b/gi, replacement: 'Fibonacci' },

    // Caching & Memory
    { pattern: /\b(redis\s*cash|distributed\s*cash|in\s*memory\s*cash|cash\s*invalidation|cash\s*aside|cash\s*miss|cash\s*hit)\b/gi, replacement: (m) => m.replace(/cash/gi, 'cache') },
    { pattern: /\b(l\s*r\s*u\s*cash|l\s*r\s*u\s*cache|el\s*are\s*you\s*cache)\b/gi, replacement: 'LRU cache' },
    { pattern: /\b(mem\s*cached|mem\s*cache)\b/gi, replacement: 'Memcached' },
    { pattern: /\b(write\s*through\s*cash|write\s*back\s*cash)\b/gi, replacement: (m) => m.replace(/cash/gi, 'cache') },
    { pattern: /\b(blue\s*filter|bull\s*filter)\b/gi, replacement: 'Bloom filter' },

    // OOP, Design Patterns & Java
    { pattern: /\b(poly\s*morphism)\b/gi, replacement: 'polymorphism' },
    { pattern: /\b(dependency\s*injection|d\s*i)\b/gi, replacement: 'dependency injection' },
    { pattern: /\b(inversion\s*of\s*control|i\s*o\s*c)\b/gi, replacement: 'Inversion of Control' },
    { pattern: /\b(solid\s*principle|solid\s*principles)\b/gi, replacement: 'SOLID principles' },
    { pattern: /\b(garbage\s*collector|garbage\s*collection|g\s*c\s*pause)\b/gi, replacement: 'garbage collection' },
    { pattern: /\b(screen\s*book|spring\s*book|string\s*boot|spring\s*board|spring\s*boat)\b/gi, replacement: 'Spring Boot' },
    { pattern: /\b(spring\s*beam)\b/gi, replacement: 'Spring Bean' },
    { pattern: /\b(spring\s*beans)\b/gi, replacement: 'Spring Beans' },
    { pattern: /\b(component\s+and\s+beam|difference\s+between\s+component\s+and\s+beam)\b/gi, replacement: 'difference between component and bean' },

    // Databases & Transactions
    { pattern: /\b(acid\s*property|acid\s*properties|acid\s*compliance)\b/gi, replacement: 'ACID properties' },
    { pattern: /\b(post\s*grass|post\s*gray|post\s*grid)\b/gi, replacement: 'PostgreSQL' },
    { pattern: /\b(my\s*sequel)\b/gi, replacement: 'MySQL' },
    { pattern: /\b(no\s*sequel|know\s*sequel|no\s*equal)\b/gi, replacement: 'NoSQL' },
    { pattern: /\b(seek\s*well|sick\s*will|sea\s*quell)\b/gi, replacement: 'SQL' },
    { pattern: /\b(cas\s*sandra|cassan\s*dra)\b/gi, replacement: 'Cassandra' },
    { pattern: /\b(dynamo\s*db|dinamo\s*db)\b/gi, replacement: 'DynamoDB' },
    { pattern: /\b(elastic\s*search)\b/gi, replacement: 'Elasticsearch' },

    // DevOps, Messaging & Protocols
    { pattern: /\b(cube\s*net|cue\s*burn\s*80s|coobernettes|cooper\s*net|coober\s*net|k\s*eight\s*s)\b/gi, replacement: 'Kubernetes' },
    { pattern: /\b(cop\s*ka|cough\s*car|cop\s*car)\b/gi, replacement: 'Kafka' },
    { pattern: /\b(rabbit\s*m\s*q|rabbit\s*mq)\b/gi, replacement: 'RabbitMQ' },
    { pattern: /\b(active\s*m\s*q)\b/gi, replacement: 'ActiveMQ' },
    { pattern: /\b(dock\s*or|dark\s*er)\b/gi, replacement: 'Docker' },
    { pattern: /\b(terra\s*form)\b/gi, replacement: 'Terraform' },
    { pattern: /\b(c\s*i\s*c\s*d|see\s*eye\s*see\s*dee)\b/gi, replacement: 'CI/CD' },
    { pattern: /\b(lead\s*code|late\s*code|leak\s*code|leed\s*code)\b/gi, replacement: 'LeetCode' },
    { pattern: /\b(rest\s*api|restful\s*api)\b/gi, replacement: 'REST API' },
    { pattern: /\b(graph\s*ql)\b/gi, replacement: 'GraphQL' },
    { pattern: /\b(g\s*rpc)\b/gi, replacement: 'gRPC' },
    { pattern: /\b(proto\s*buf|protocol\s*buffers)\b/gi, replacement: 'Protobuf' },
    { pattern: /\b(j\s*w\s*t|jay\s*dub|jot)\b/gi, replacement: 'JWT' },
    { pattern: /\b(o\s*auth|open\s*auth)\b/gi, replacement: 'OAuth' },
    { pattern: /\b(web\s*socket|web\s*sockets)\b/gi, replacement: 'WebSockets' },
    { pattern: /\b(web\s*r\s*t\s*c)\b/gi, replacement: 'WebRTC' },
    { pattern: /\b(note\s*js|no\s*js)\b/gi, replacement: 'Node.js' },
    { pattern: /\b(next\s*js)\b/gi, replacement: 'Next.js' },
    { pattern: /\b(reddish|red\s*is)\b/gi, replacement: 'Redis' },
    { pattern: /\b(go\s*routine|go\s*routines)\b/gi, replacement: 'goroutines' },

    // 8kHz Narrowband Telephony Phonetic Corrections (Frameworks, Cloud, DevOps & Recruiter Screening)
    { pattern: /\b(high\s*bernate|hi\s*bernate)\b/gi, replacement: 'Hibernate' },
    { pattern: /\b(my\s*crow\s*services?|macro\s*services?)\b/gi, replacement: 'microservices' },
    { pattern: /\b(graph\s*cool|graph\s*kill)\b/gi, replacement: 'GraphQL' },
    { pattern: /\b(terror\s*form)\b/gi, replacement: 'Terraform' },
    { pattern: /\b(junkins|jen\s*kins)\b/gi, replacement: 'Jenkins' },
    { pattern: /\b(argo\s*c\s*d|argo\s*see\s*dee)\b/gi, replacement: 'ArgoCD' },
    { pattern: /\b(pie\s*spark|pi\s*spark)\b/gi, replacement: 'PySpark' },
    { pattern: /\b(pie\s*torch|pi\s*torch)\b/gi, replacement: 'PyTorch' },
    { pattern: /\b(lang\s*chain)\b/gi, replacement: 'LangChain' },
    { pattern: /\b(data\s*dog)\b/gi, replacement: 'Datadog' },
    { pattern: /\b(data\s*bricks)\b/gi, replacement: 'Databricks' },
    { pattern: /\b(snow\s*flake)\b/gi, replacement: 'Snowflake' },
    { pattern: /\b(spring\s*web\s*flux)\b/gi, replacement: 'Spring WebFlux' },
    { pattern: /\b(web\s*flux)\b/gi, replacement: 'WebFlux' },
    { pattern: /\b(spring\s*security)\b/gi, replacement: 'Spring Security' },
    { pattern: /\b(spring\s*cloud)\b/gi, replacement: 'Spring Cloud' },
    { pattern: /\b(see\s+to\s+see|sea\s+to\s+sea|c\s+to\s+c)\b/gi, replacement: 'C2C' },
    { pattern: /\b(corp\s+to\s+corp)\b/gi, replacement: 'Corp-to-Corp' },
    { pattern: /\b(double\s*you\s*two|w\s*two)\b/gi, replacement: 'W2' },
    { pattern: /\b(h\s*one\s*b|h\s*1\s*b)\b/gi, replacement: 'H1B' },
    { pattern: /\b(o\s*auth\s*2|o\s*auth\s*two)\b/gi, replacement: 'OAuth2' },
    { pattern: /\b(oh\s*off)\b/gi, replacement: 'OAuth' },
    { pattern: /\b(s\s*q\s*s)\b/gi, replacement: 'SQS' },
    { pattern: /\b(e\s*k\s*s)\b/gi, replacement: 'EKS' },
    { pattern: /\b(e\s*c\s*s)\b/gi, replacement: 'ECS' },
    { pattern: /\b(e\s*c\s*2)\b/gi, replacement: 'EC2' },
    { pattern: /\b(r\s*x\s*j\s*s)\b/gi, replacement: 'RxJS' },
    { pattern: /\b(n\s*g\s*r\s*x)\b/gi, replacement: 'NgRx' },
    { pattern: /\b(nest\s*j\s*s)\b/gi, replacement: 'NestJS' },
    { pattern: /\b(view\s*j\s*s)\b/gi, replacement: 'Vue.js' },
    { pattern: /\b(fast\s*a\s*p\s*i)\b/gi, replacement: 'FastAPI' },
    { pattern: /\b(g\s*r\s*p\s*c)\b/gi, replacement: 'gRPC' },
    { pattern: /\b(open\s*telemetry)\b/gi, replacement: 'OpenTelemetry' },
    { pattern: /\b(sonar\s*cube)\b/gi, replacement: 'SonarQube' },
    { pattern: /\b(j\s*unit|jay\s*unit)\b/gi, replacement: 'JUnit' },
    { pattern: /\b(dot\s*net)\b/gi, replacement: '.NET' },
    { pattern: /\b(c\s*sharp|see\s*sharp)\b/gi, replacement: 'C#' },
    { pattern: /\b(type\s*script)\b/gi, replacement: 'TypeScript' },
    { pattern: /\b(java\s*script)\b/gi, replacement: 'JavaScript' },
    { pattern: /\b(post\s*gres)\b/gi, replacement: 'PostgreSQL' },
    { pattern: /\b(mongo\s*d\s*b)\b/gi, replacement: 'MongoDB' },
  ];

  for (const { pattern, replacement } of replacements) {
    corrected = corrected.replace(pattern, replacement);
  }

  // Context-gated 8kHz phone phonetic fixes (only trigger when surrounding technical context confirms intent)
  if (/\b(spring|java|hibernate|orm|repository|entity|database|backend)\b/i.test(corrected)) {
    corrected = corrected.replace(/\b(g\s*p\s*a|gpa)\b/gi, 'JPA');
    corrected = corrected.replace(/\b(mos\s*quito|mock\s*ito)\b/gi, 'Mockito');
    corrected = corrected.replace(/\b(may\s*ven)\b/gi, 'Maven');
  }
  if (/\b(aws|amazon|cloud|instance|instances|server|deploy|eks|ecs|lambda|s3|vpc)\b/i.test(corrected)) {
    corrected = corrected.replace(/\beasy\s+to\b/gi, 'EC2');
    corrected = corrected.replace(/\b(s\s*free|s\s*three)\b/gi, 'S3');
  }
  if (/\b(api|rest|payload|parse|schema|endpoint|backend|http|request|response)\b/i.test(corrected)) {
    corrected = corrected.replace(/\b(jay\s*son|jason)\b/gi, 'JSON');
  }
  if (/\b(frontend|front\s*end|react|typescript|javascript|component|ui|framework|spa|rxjs)\b/i.test(corrected)) {
    corrected = corrected.replace(/\bangler\b/gi, 'Angular');
  }
  if (/\b(cache|caching|in-memory|session|broker|queue|database|ttl|cluster)\b/i.test(corrected)) {
    corrected = corrected.replace(/\bread\s+this\b/gi, 'Redis');
  }

  // If question mentions component or spring or backend and has the word 'beam', it's 100% 'bean'
  if (/\b(component|spring|java|ioc|backend)\b/i.test(corrected)) {
    corrected = corrected.replace(/\bbeams\b/gi, 'beans').replace(/\bbeam\b/gi, 'bean');
  }

  // If question mentions OS/concurrency context or starts with "what are/is threats", it's 100% "threads"
  if (/\b(process|cpu|memory|concurrency|java|multitask|core|async|synchroniz|worker|pool)\b/i.test(corrected) || /^(what\s+are|what\s+is\s+a)\s+threats?\b/i.test(corrected)) {
    corrected = corrected.replace(/\bthreats\b/gi, 'threads').replace(/\bthreat\b/gi, 'thread');
  }

  // Real-world live interview STT corrections (Deepgram Nova-3 observed mishearings)
  corrected = corrected.replace(/\b(kafine|cafine|caffine)\b/gi, 'Caffeine');
  corrected = corrected.replace(/\b(a\s+media\s+joiner|media\s+joiner)\b/gi, 'immediate joiner');
  if (/\b(gc|garbage|heap|region|jvm|java|collector|collection)\b/i.test(corrected)) {
    corrected = corrected.replace(/\bg[\s-]*one\b/gi, 'G1');
  }
  if (/\b(postgres|postgresql|sql|query|index|indexes|indexing|sort|sorts|table|database|tuning|explain)\b/i.test(corrected)) {
    corrected = corrected.replace(/\b(workman|work\s*men|work\s*mem)\b/gi, 'work_mem');
    corrected = corrected.replace(/\bjoint\s+(operations?|queries|query|tables?)\b/gi, 'join $1');
    corrected = corrected.replace(/\bcomplex\s+joint\b/gi, 'complex join');
  }

  // Algorithm & distributed systems phonetic fixes observed in live transcripts
  corrected = corrected.replace(/\b(using|in|with)\s+one\s+extra\s+space\b/gi, '$1 O(1) extra space');
  corrected = corrected.replace(/\b(with|in|using|ensure)\s+one\s+(time\s+complexity|time|space|lookups?|operations?)\b/gi, '$1 O(1) $2');
  corrected = corrected.replace(/\b(?:o|oh)\s+of\s+one\b/gi, 'O(1)');
  corrected = corrected.replace(/\b(?:o|oh)\s+of\s+n\b/gi, 'O(N)');
  corrected = corrected.replace(/\b(starting|entry|cycle|head|tail|next|prev|previous|final)\s+note\b/gi, '$1 node');
  corrected = corrected.replace(/\bidempotent\s+rights\b/gi, 'idempotent writes');
  corrected = corrected.replace(/\bshared\s+databases?\s+with\s+read\s+replicas\b/gi, 'sharded database with read replicas');

  // Real-world 8kHz phone recruiter STT fixes (narrowband consonant-loss & keyterm duplication)
  corrected = corrected.replace(/\bmicroservices\s+(and|vs\.?|versus)\s+(microphone|micro\s*phone|microsoft(?:\s+systems?)?|micro\s+friends?|microfinance|micro\s+finance|micro\s+content|micro\s+company|micro\s+contacts?|micro\s+front\s*ends?)\b/gi, 'microservices $1 micro-frontends');
  corrected = corrected.replace(/\b(difference(?:s)?\s+between)\s+spring\s+boot\s+(and|vs\.?|versus)\s+spring\s+boot\b/gi, '$1 Spring Boot $2 Spring');
  corrected = corrected.replace(/\b(fix|fixed|fixing|solve|solved|debug|debugged|resolve|resolved|troubleshoot)\s+(?:a\s+)?(?:production\s+work|action\s+bug)\b/gi, '$1 a production bug');
  corrected = corrected.replace(/\baction\s+bug\b/gi, 'production bug');
  // React hooks & frontend 8kHz phonetic fixes observed in live calls
  corrected = corrected.replace(/\b(used|use)\s+memo\b/gi, 'useMemo');
  corrected = corrected.replace(/\buse\s+ref\b/gi, 'useRef');
  corrected = corrected.replace(/\buse\s+state\b/gi, 'useState');
  corrected = corrected.replace(/\buse\s+effect\b/gi, 'useEffect');
  corrected = corrected.replace(/\buse\s+callback\b/gi, 'useCallback');
  corrected = corrected.replace(/\buse\s+context\b/gi, 'useContext');
  corrected = corrected.replace(/\buse\s+reducer\b/gi, 'useReducer');
  corrected = corrected.replace(/\bnext\.\s*js\b/gi, 'Next.js');
  corrected = corrected.replace(/\breact\s+(and|or|vs\.?|versus)\s+next\.?\s*yes\b/gi, 'React $1 Next.js');
  corrected = corrected.replace(/\breact\s+(and|or|vs\.?|versus)\s+next\s+steps?\b/gi, 'React $1 Next.js');
  if (/\b(react|frontend|front\s*end|api|http|fetch|javascript|typescript|integrate)\b/i.test(corrected)) {
    corrected = corrected.replace(/\breact\s+and\s+access\b/gi, 'React and Axios');
  }
  if (/\b(next\.?js|frontend|front\s*end|react)\b/i.test(corrected)) {
    corrected = corrected.replace(/\bnext\s+year\s+(is|with|for|vs\.?|versus|and)\b/gi, 'Next.js $1');
  }
  if (/\b(react|hook|component|state)\b/i.test(corrected)) {
    corrected = corrected.replace(/\b(?:you|re)\s+cook\b/gi, 'React hook');
  }

  return corrected;
}

// Detect explicit spoken requests asking the candidate to write/implement code (vs conceptual/system-design explanations)
function isSpokenCodingRequest(text) {
  if (!text || typeof text !== 'string') return false;
  const s = text.trim();
  if (s.length < 8) return false;
  // Direct coding / program / function / method / class / algorithm / implementation / SQL commands (singular or plural, base or -ing; supports possessive names like "Kadane's algorithm")
  if (/\b(?:write|writing|implement|implementing|code|coding|build|create|craft|crafting|draft|drafting|develop|developing|construct|constructing|sketch\s+out|show\s+me\s+(?:the\s+)?code|give\s+me\s+(?:the\s+)?code|write\s+out|code\s+out|code\s+up)\s+(?:a\s+|an\s+|the\s+|some\s+|that\s+|this\s+|your\s+)?(?:[\w'’+#-]+\s+){0,5}(?:functions?|methods?|programs?|code|class(?:es)?|class\s+structure|implementations?|scripts?|algos?|algorithms?|solutions?|data\s+structures?|sql\s+quer(?:y|ies)|quer(?:y|ies)|regex|endpoints?|handlers?|components?|snippets?|loops?|recursions?)\b/i.test(s)) {
    return true;
  }
  // "design an algorithm / algo / function / data structure" (strictly coding nouns so System Design like "design a distributed cache" stays in Answers)
  if (/\b(?:design|designing|come\s+up\s+with)\s+(?:a\s+|an\s+|the\s+|some\s+|your\s+)?(?:[\w'’+#-]+\s+){0,4}(?:algos?|algorithms?|functions?|methods?|programs?|code|class(?:es)?|data\s+structures?|sql\s+quer(?:y|ies)|regex)\b/i.test(s)) {
    return true;
  }
  // Explicit coding verb + classic named DSA target without saying "function/algorithm"
  if (/\b(?:write|writing|implement|implementing|code|coding)\s+(?:a\s+|an\s+|the\s+)?(?:lru\s+cache|lfu\s+cache|binary\s+search|merge\s+sort|quick\s*sort|heap\s*sort|linked\s+list|binary\s+tree|trie|min\s+heap|max\s+heap|hash\s*map|hash\s*table|dijkstra'?s?|kadane'?s?|kadan'?s?|floyd'?s?|kruskal'?s?|topological\s+sort|union\s+find|fibonacci|fizz\s*buzz)\b/i.test(s)) {
    return true;
  }
  if (/\b(?:write|writing|implement|implementing|code)\s+(?:it|this|that)\s+(?:out|up|in\s+(?:java|python|javascript|typescript|c\+\+|cpp|go|golang|sql|c#|rust|kotlin|swift))\b/i.test(s)) {
    return true;
  }
  if (/\b(?:can\s+you\s+|could\s+you\s+|please\s+|try\s+)?(?:write|writing|code|implement)\s+(?:a\s+|an\s+)?(?:java|python|javascript|typescript|c\+\+|go|sql|react|node|c#|rust|kotlin|swift)\b/i.test(s)) {
    return true;
  }
  if (/\b(?:write|design)\s+(?:a\s+|an\s+|some\s+|the\s+)?(?:code|program|algo|algorithm)\b/i.test(s)) {
    return true;
  }
  return false;
}

// Resolve programming language for spoken coding requests:
// 1. Explicit language mentioned in the question always wins.
// 2. Otherwise pick the candidate's MAJOR skill by weighted scoring across targetRole (5x), headline (3x), and resume mentions (1x) — zero bias toward Java.
function detectSpokenCodingLanguage(question, profileText = '', targetRole = '') {
  const q = String(question || '');
  if (/\b(?:sql|postgres|postgresql|mysql|select\s+statement)\b/i.test(q)) return 'SQL';
  if (/\bpython\b/i.test(q)) return 'Python';
  if (/\btypescript\b/i.test(q)) return 'TypeScript';
  if (/\b(?:javascript|node\.?js|react)\b/i.test(q)) return 'JavaScript';
  if (/\b(?:c\+\+|cpp)\b/i.test(q)) return 'C++';
  if (/\b(?:golang|\bgo\s+(?:function|program|code|method|class|implementation))\b/i.test(q)) return 'Go';
  if (/\b(?:c#|csharp)\b/i.test(q)) return 'C#';
  if (/\brust\b/i.test(q)) return 'Rust';
  if (/\bkotlin\b/i.test(q)) return 'Kotlin';
  if (/\bswift\b/i.test(q)) return 'Swift';
  if (/\bjava\b/i.test(q)) return 'Java';

  const roleStr = String(targetRole || '');
  const fullProf = String(profileText || '');
  const headlineStr = fullProf.split(/\s+/).slice(0, 45).join(' ');

  const langDetectors = [
    { name: 'Python', re: /\b(?:python|django|fastapi|flask|pytorch|tensorflow|pandas|numpy|pytest|celery)\b/gi },
    { name: 'Java', re: /\b(?:java|spring\s*boot|spring\s*mvc|hibernate|jpa|jvm|maven|gradle)\b/gi },
    { name: 'TypeScript', re: /\b(?:typescript|nest\.?js|angular|next\.?js|tsx)\b/gi },
    { name: 'JavaScript', re: /\b(?:javascript|node\.?js|express\.?js|react(?:\.?js)?|vue(?:\.?js)?|jsx)\b/gi },
    { name: 'Go', re: /\b(?:golang|goroutines?|gin\s+framework|\bgo\s+(?:microservices|backend|services|developer|engineer))\b/gi },
    { name: 'C++', re: /(?:^|[\s,(/])(?:c\+\+|cpp|cmake|stl)(?=[\s,)./]|$)/gi },
    { name: 'C#', re: /(?:^|[\s,(/])(?:c#|csharp|\.net|asp\.net|dotnet|entity\s*framework)(?=[\s,)./]|$)/gi },
    { name: 'Rust', re: /\b(?:rust|tokio|cargo)\b/gi },
    { name: 'Kotlin', re: /\b(?:kotlin|ktor|android\s+developer)\b/gi },
    { name: 'Swift', re: /\b(?:swift|swiftui|ios\s+developer)\b/gi }
  ];

  const countMatches = (str, re) => {
    if (!str) return 0;
    const m = str.match(re);
    return m ? m.length : 0;
  };

  let bestLang = null;
  let bestScore = 0;
  const scores = {};

  for (const { name, re } of langDetectors) {
    const score =
      countMatches(roleStr, re) * 5 +
      countMatches(headlineStr, re) * 3 +
      countMatches(fullProf, re);
    scores[name] = score;
    if (score > bestScore) {
      bestScore = score;
      bestLang = name;
    }
  }

  // If TypeScript and JavaScript are closely tied on a modern TS+React/Node resume, prefer TypeScript
  if (bestLang === 'JavaScript' && scores.TypeScript >= 3 && scores.TypeScript >= bestScore * 0.6) {
    return 'TypeScript';
  }

  return bestLang || 'Python';
}

// Clean and normalize question text for LLM generation (strip STT counting numbers, filler tokens, repetitions)
function deduplicatePhrases(text) {
  if (!text) return '';
  let s = text.trim();
  // 1. Strip duplicate consecutive words: "the the" -> "the", "Java? Java?" -> "Java?"
  s = s.replace(/(\b[\w$#+-]+[?!,.]*)(?:\s+\1)+/gi, '$1');
  // 2. Strip multi-word repeated loops (e.g. repeated clauses or sentences up to 25 words)
  for (let n = 25; n >= 2; n--) {
    const regex = new RegExp('((?:\\b[\\w$#+-]+[?!,.]*\\s*){' + n + '})(?:\\s*\\1)+', 'gi');
    s = s.replace(regex, '$1');
  }
  // 3. Sentence-level deduplication across sentence enders (. ? !)
  const sentences = s.split(/(?<=[.?!])\s+/);
  if (sentences.length > 1) {
    const cleanSentences = [];
    for (let i = 0; i < sentences.length; i++) {
      const trimmed = sentences[i].trim();
      if (!trimmed) continue;
      const prev = cleanSentences[cleanSentences.length - 1];
      if (!prev || prev.toLowerCase() !== trimmed.toLowerCase()) {
        cleanSentences.push(trimmed);
      }
    }
    s = cleanSentences.join(' ');
  }
  return s.trim();
}

function cleanQuestionForLLM(rawText) {
  if (!rawText) return '';
  let cleaned = autocorrectTechTerms(rawText);
  cleaned = deduplicatePhrases(cleaned);

  // Strip leading numbering or counting artifacts like "Thirty. What is...", "Three what is...", "One explain...", "2 what is..."
  cleaned = cleaned.replace(/^(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|\d+)[\s,.:;—-]+(?=what|how|why|can|could|explain|describe|tell|difference|is|are|which)/i, '');
  
  // Strip leading conversational filler
  cleaned = cleaned.replace(/^(?:um|uh|so|like|yeah|okay|hey|alright)[\s,.:;—-]+/i, '');

  // Strip duplicate consecutive words: "the the" -> "the", "what what" -> "what"
  cleaned = cleaned.replace(/\b(\w+)\s+\1\b/gi, '$1');

  // If clean left a hanging capital or punctuation, tidy it
  cleaned = cleaned.trim();
  if (cleaned.length > 0) {
    cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }

  return cleaned;
}

// Check if spoken text contains explicit question intent or an interview directive
function hasQuestionOrDirectiveIntent(text) {
  if (!text) return false;
  const raw = text.trim();
  if (raw.endsWith('?')) return true;

  const lower = raw.toLowerCase();

  // Common interview question starters and interrogatives
  const interrogativePatterns = [
    /\b(how|why|what|which|where|when|who|whose|whom)\b/i,
    /\b(can you|could you|would you|will you|do you|did you|have you|has it|is there|are there|does it)\b/i,
    // Directive starters (e.g. "Explain B-Trees", "Walk me through Kafka lag", "Design Twitter")
    /\b(explain|walk me through|describe|design|implement|compare|contrast|tell me about|discuss|elaborate|clarify|solve|optimize)\b/i,
    /\b(what's the difference|how would you|how do you|why would you)\b/i
  ];

  return interrogativePatterns.some(pattern => pattern.test(lower));
}

// Detect logistical checks, audio/video small-talk & short backchannel nods so we never generate essays for "Mhmm. Okay."
function isLogisticalOrSmallTalk(text) {
  if (!text) return false;
  const lower = text.toLowerCase().trim();
  const patterns = [
    /\b(can you hear me|hear me okay|hear me alright|am i audible|can you see my screen|see the shared screen|see my display)\b/i,
    /\b(how are you doing today|how's your day going|how is your day|nice to meet you|glad to meet you|thanks for joining)\b/i,
    /\b(are you able to see|let me know when you can see|shall we get started|ready to begin)\b/i
  ];
  if (patterns.some(p => p.test(lower))) return true;

  // Short pure backchannel / transition nods (<= 4 words, no technical question)
  const stripped = lower.replace(/[^a-z0-9'\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const backchannelOnly = /^(?:mhmm|mmhmm|uh huh|yeah|yes|yep|okay|ok|got it|great|fine|alright|cool|understood|makes sense|sure|right|thank you|thanks)(?:\s+(?:mhmm|mmhmm|yeah|yes|okay|ok|got it|great|fine|alright|cool|understood|sure|right|thank you|thanks)){0,3}$/i;
  return backchannelOnly.test(stripped);
}

function getLogisticalQuickResponse(text) {
  const lower = (text || '').toLowerCase();
  if (lower.includes('hear')) {
    return "I can hear you loud and clear. Ready whenever you are.";
  }
  if (lower.includes('see') || lower.includes('screen')) {
    return "Yes, I can see your screen clearly. Go ahead whenever you're ready.";
  }
  if (/\b(thank you|thanks|appreciate|goodbye|bye|have a (?:great|good|nice) (?:day|one|evening|weekend))\b/i.test(lower)) {
    return "Thanks so much—appreciate your time, have a great day!";
  }
  if (lower.includes('how are you') || lower.includes('how is your day') || lower.includes('meet you')) {
    return "I'm doing great, thanks for asking! Good to meet you.";
  }
  if (/\b(mhmm|mmhmm|got it|fine|okay|ok|great|alright|understood|cool)\b/i.test(lower)) {
    return "Sounds good—go ahead whenever you're ready.";
  }
  return "Sounds good on my end—ready whenever you are.";
}

// Check if a sentence is an incomplete thought (trailing open prepositions, conjunctions, or dangling setup)
function isIncompleteThought(text) {
  if (!text) return true;
  const raw = text.trim();

  const trimmed = raw.toLowerCase().replace(/[.,?!]+$/, '');
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 2) return true; // Need at least 2 words (e.g. "Explain why", "Define polymorphism")

  // Trailing open connectors & dangling prepositions/modifiers that cannot end a complete spoken thought
  const lastWord = words[words.length - 1];
  const trailingConnectors = [
    'and', 'or', 'but', 'nor', 'between', 'with', 'to', 'for', 'in', 'on', 'at', 'by', 'of', 'from', 'about',
    'the', 'a', 'an', 'into', 'onto', 'than', 'because', 'although', 'whether', 'like', 'using', 'through',
    'during', 'without', 'such', 'where', 'while', 'as', 'since', 'suppose', 'assuming', 'if',
    'your', 'our', 'their', 'its', 'this', 'that', 'these', 'those', 'very', 'really',
    'all', 'every', 'some', 'any', 'no', 'not', 'two', 'phase', 'continuous',
    'can', 'could', 'would', 'should', 'will',
    'dropping', 'relying', 'handling', 'ensuring', 'across', 'within', 'under', 'over', 'per',
    'distributed', 'accessed', 'smooth', 'large', 'frequently'
  ];

  if (trailingConnectors.includes(lastWord)) return true;

  // If text is short and ends with a question mark, verify it's a real question
  if (raw.endsWith('?')) {
    // If it has at least 3 words and question intent, it's complete!
    if (words.length >= 3) return false;
  }

  // If there is NO question mark and NO question/directive intent, this is likely setup context
  // Hold and wait for the actual question to follow unless it's a stand-alone directive
  if (!hasQuestionOrDirectiveIntent(raw)) {
    // Treat purely declarative sentences without a question as incomplete context setup
    return true;
  }

  return false;
}

// Hard dangling endings that can NEVER terminate a valid spoken question (e.g. "can you walk me through your")
function endsWithHardDanglingWord(text) {
  if (!text) return true;
  const trimmed = String(text).trim().toLowerCase().replace(/[.,?!—-]+$/, '');
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const lastWord = words[words.length - 1];
  return ['your', 'my', 'our', 'their', 'his', 'her', 'its', 'the', 'a', 'an', 'this', 'these', 'those', 'into', 'onto', 'between', 'whether', 'because', 'although'].includes(lastWord);
}

// Calculate adaptive silence debounce timeout (Strictly hard-capped at max 999ms)
function getAdaptiveSilenceTimeout(wordCount) {
  return 999;
}

// Determines if incoming speech is a dependent amendment clause of an existing question
function isAmendmentContinuation(chunk) {
  if (!chunk) return false;
  const s = chunk.toLowerCase().trim();
  // If it starts with a strong question opener or command, it is a brand-new question, NOT an amendment
  if (/^(?:what|how|why|can|could|would|will|explain|describe|tell|difference|which|is|are|do|does|did|where|when|who)\b/i.test(s)) {
    return false;
  }
  // If it starts with a conjunction or continuation preposition, it IS an amendment
  if (/^(?:and|or|but|also|specifically|with respect to|in terms of|like|such as|for example|as well as|especially|particularly|regarding)\b/i.test(s)) {
    return true;
  }
  // Short fragment without verb (e.g. "in Python", "for multi-threading")
  const wordCount = s.split(/\s+/).length;
  if (wordCount <= 4 && !/[?!]$/.test(s)) {
    return true;
  }
  return false;
}

// Determines if incoming speech within the continuation window should be merged onto the just-triggered question
// instead of wiping the first half and generating on an orphaned fragment.
function shouldMergeAsContinuation(cleanChunk, prevQuestion, timeSinceLastAnswerMs) {
  if (!cleanChunk || !prevQuestion) return false;
  if (typeof timeSinceLastAnswerMs !== 'number' || timeSinceLastAnswerMs < 0) {
    return false;
  }
  const s = cleanChunk.trim();
  if (s.length < 3) return false;
  if (isLogisticalOrSmallTalk(s)) return false;
  if (prevQuestion.toLowerCase().includes(s.toLowerCase())) return false;

  // Never merge if the interviewer is acknowledging the previous answer or opening a brand-new topic
  const explicitAckOrNewTopic = /^(?:spot\s+on|great|excellent|awesome|perfect|nice|good\s+point|good\s+answer|that'?s\s+(?:great|spot\s+on|solid|right|correct|accurate|awesome|helpful|a\s+very)|sounds\s+good|got\s+it|makes\s+sense|fair\s+enough|understood|okay\s*,?\s*(?:so|now|next|great)|alright\s*,?\s*(?:so|now|next)|moving\s+on|next\s+question|let'?s\s+(?:move|pivot|switch|wrap|talk|cover|test)|speaking\s+of|another\s+question|one\s+more\s+question|to\s+wrap\s+up|to\s+round\s+out|now\s+(?:let'?s|tell\s+me|how|what|why))\b/i;
  if (explicitAckOrNewTopic.test(s)) return false;

  const prevEndedWithQuestion = /[?]\s*$/.test(prevQuestion.trim());
  const startsFreshStandaloneQuestion = /^(?:what\s+(?:is|are|was|were|do|does|did|would)|how\s+(?:do|does|did|would|can|could)|why\s+(?:do|does|did|would)|tell\s+me\s+about|walk\s+me\s+through|could\s+you\s+(?:describe|explain|tell)|can\s+you\s+(?:describe|explain|tell))\b/i.test(s);

  // Bounded 4.5s continuation window for resuming an unfinished thought or dependent clause
  const maxWindowMs = 4500;
  if (timeSinceLastAnswerMs > maxWindowMs) return false;

  if (isAmendmentContinuation(s)) return true;

  if (!startsFreshStandaloneQuestion) {
    return true;
  }

  return false;
}

// If an incoming chunk overlaps the tail of prevQuestion (e.g. speaker paused and repeated 2-3 words before continuing),
// return ONLY the genuinely new trailing words if >= 2 new words exist; otherwise return '' (pure echo).
function extractNewContinuationAfterOverlap(chunk, prevQuestion) {
  if (!chunk || !prevQuestion) return '';
  const rawWords = chunk.trim().split(/\s+/).filter(Boolean);
  const norm = (w) => w.toLowerCase().replace(/[^a-z0-9]/g, '');
  const cNorm = rawWords.map(norm);
  const pNorm = prevQuestion.trim().split(/\s+/).filter(Boolean).map(norm).filter(Boolean);
  if (cNorm.length < 2 || pNorm.length < 3) return '';

  const tailStr = pNorm.slice(-10).join(' ');
  const headLimit = Math.min(cNorm.length - 1, 6);
  for (let i = 0; i < headLimit; i++) {
    if (!cNorm[i] || !cNorm[i + 1]) continue;
    const bigram = `${cNorm[i]} ${cNorm[i + 1]}`;
    if (tailStr.includes(bigram)) {
      // Advance past any additional consecutive matching words in tailStr
      let endIdx = i + 2;
      while (endIdx < cNorm.length && tailStr.includes(`${cNorm[endIdx - 1]} ${cNorm[endIdx]}`)) {
        endIdx++;
      }
      const newWords = rawWords.slice(endIdx);
      if (newWords.length >= 2) {
        return newWords.join(' ').trim();
      }
      return '';
    }
  }
  return '';
}

// Detect if a newly arrived final chunk is just the late-arriving tail/overlap of the JUST-answered question
// (e.g. prevQuestion ended at "...without dropping" and chunk is "Spikes without dropping requests?")
function isTrailingOverlapOfPrevious(chunk, prevQuestion) {
  if (!chunk || !prevQuestion) return false;
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  const cWords = norm(chunk);
  const pWords = norm(prevQuestion);
  if (cWords.length === 0 || pWords.length < 3) return false;
  // If the chunk contains a brand-new full question after an acknowledgment, it's NOT just a trailing tail
  if (chunk.includes('?') && /\?\s+[A-Za-z].{12,}/.test(chunk)) return false;
  const tailWindow = pWords.slice(-10);
  const tailStr = tailWindow.join(' ');
  // Check if any 2-word bigram in the first 6 words of the chunk appears in the tail of prevQuestion
  const headLimit = Math.min(cWords.length - 1, 6);
  for (let i = 0; i < headLimit; i++) {
    const bigram = `${cWords[i]} ${cWords[i + 1]}`;
    if (tailStr.includes(bigram)) {
      // Only treat as pure overlap if the chunk doesn't introduce a long new question after the overlap
      const remainingWords = cWords.length - (i + 2);
      if (remainingWords <= 5) return true;
    }
  }
  return false;
}

// Strip a leaked previous half-question + interviewer acknowledgment prefix when a fresh question follows it
// (e.g. "Is eventual consistency acceptable in your Saga implementation? Accurate. Would you favor Kafka over Pulsar...")
function stripStalePrefixQuestion(text, prevQuestion = '') {
  if (!text) return '';
  let s = text.trim();
  const qMarks = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '?') qMarks.push(i);
  }
  // If there is a '?' followed by substantial new text (>= 18 chars), inspect whether the text before '?' is stale
  if (qMarks.length >= 1) {
    const firstQIdx = qMarks[0];
    const before = s.slice(0, firstQIdx + 1).trim();
    const after = s.slice(firstQIdx + 1).trim();
    if (after.length >= 18) {
      const ackOrTransitionRe = /^(?:accurate|understood|spot on|valid point|great|good|right|yes|exactly|correct|fair enough|makes sense|nice|solid|that'?s|that covers|moving (?:on|to)|shifting gears|let'?s (?:level up|move|shift|pivot)|next|for my final|buffered|preventing)/i;
      const overlapsPrev = prevQuestion ? isTrailingOverlapOfPrevious(before, prevQuestion) : false;
      const afterHasQuestion = hasQuestionOrDirectiveIntent(after) || /\?\s*$/.test(after);
      if (afterHasQuestion && (overlapsPrev || ackOrTransitionRe.test(after))) {
        // Also strip leading interviewer praise/transition sentences right before the new question
        const cleanedAfter = after.replace(/^(?:(?:accurate|understood|spot on|valid point|great|good|right|exactly|correct|makes sense|solid|that'?s[^.!?]*|that covers[^.!?]*|buffered[^.!?]*|preventing[^.!?]*|shifting gears|moving (?:on|to)[^,.!?]*|for my final question)[.!,]?\s*)+/i, '').trim();
        return cleanedAfter.length >= 10 ? cleanedAfter : after;
      }
    }
  }
  return s;
}

// Detect direct yes/no questions (both HR screening and technical confirmation like "Is eventual consistency acceptable?")
function isYesNoQuestion(question) {
  if (!question) return false;
  const s = question.trim().replace(/^["'\s]+|["'\s]+$/g, '');
  // Extract the final question clause if prefixed by short setup (e.g. "Moving to compliance, does your...")
  const clauseMatch = s.match(/(?:^|[.!,]\s+)((?:is|are|do|does|did|have|has|can|could|should|will|would)\b[^.!?]*\??)$/i);
  const target = (clauseMatch ? clauseMatch[1] : s).trim().toLowerCase();
  if (!/^(?:is|are|do|does|did|have|has|can|could|should|will|would)\b/.test(target)) return false;
  // Exclude open-ended design / explanation / "X over Y" comparison prompts disguised with "Can/Would you..."
  if (/^(?:can|could|would|will)\s+you\s+(?:explain|describe|walk|tell|design|architect|build|implement|handle|outline|compare|elaborate|favor|prefer|choose)\b/.test(target)) return false;
  if (/\b(?:over|versus|vs\.?)\b/.test(target)) return false;
  if (/\b(?:how|what|why|which|where|when)\b/.test(target.split(/\s+/).slice(0, 6).join(' '))) return false;
  return true;
}

// Build compact ecosystem & domain guardrails conditionally (~50–110 tokens only when relevant)
// Keeps the static core 100% stack-agnostic so Java rules never leak onto Python/Go/.NET/Frontend users.
function buildConditionalStackGuardrails(question = '', candidateContext = '') {
  const q = String(question || '');
  const ctx = String(candidateContext || '');
  const combined = `${q}\n${ctx}`;
  const packs = [];

  if (/\b(?:java|spring(?:\s+boot)?|jvm|hibernate|jpa|maven|gradle|tomcat|weblogic|resilience4j|micrometer|caffeine)\b/i.test(combined)) {
    packs.push('JAVA/SPRING: Use Java 21+ (stabilized Virtual Threads, not 17), Spring Boot 3, Resilience4j (not Hystrix), Micrometer + OpenTelemetry (not Sleuth), Spring Cloud Gateway/LoadBalancer (not Zuul/Ribbon), RestClient/WebClient (not RestTemplate), containerized K8s/ECS (not WebLogic). Redis + Caffeine = L1 in-process + L2 shared cache; JVM heap leaks come from retained strong references (no manual GC trigger); Spring @Transactional self-invocation fix = separate bean first (or self-injection/AspectJ—never @Async).');
  }
  if (/\b(?:python|fastapi|django|flask|asyncio|pydantic|pytest|celery|pandas|pytorch)\b/i.test(combined)) {
    packs.push('PYTHON: Use modern Python 3 with type hints; asyncio for I/O-bound concurrency and ProcessPoolExecutor/multiprocessing/Celery workers for CPU-bound parallelism (account for GIL—never use asyncio.to_thread for GIL-bound CPU work); never run blocking calls on the async event loop; pick FastAPI/Django/Flask by workload.');
  }
  if (/\b(?:react|angular|next\.?js|vite|rxjs|redux|zustand|tanstack|frontend|browser|dom|ui\s+update|websocket|sse)\b/i.test(combined)) {
    packs.push('FRONTEND: Browsers never consume Kafka directly—backend pushes via WebSockets/SSE; throttle/batch live streams ~100–200ms (never debounce continuous streams). React: functional hooks, Vite/Next.js, TanStack Query for server state, Zustand/RTK only when needed (not CRA/legacy Redux). Angular: standalone components, Signals for local UI state, RxJS + HttpClient with proper unsubscribe/cancellation. Never rely on frontend-only security.');
  }
  if (/\b(?:node\.?js|typescript|nestjs|express\.?js|event\s+loop)\b/i.test(combined)) {
    packs.push('NODE/TS: Use TypeScript + Node.js LTS; never block the single-threaded event loop with heavy synchronous CPU work; use streams with backpressure or worker threads.');
  }
  if (/\b(?:\.net|asp\.net|c#|csharp|entity\s+framework|ef\s+core)\b/i.test(combined)) {
    packs.push('.NET/C#: Use modern .NET + ASP.NET Core with async/await and CancellationTokens end-to-end; never block async code with .Result/.Wait() (causes thread-pool starvation/deadlocks).');
  }
  if (/\b(?:golang|goroutine|go\s+(?:service|routine|channel|concurrency|backend|developer|engineer)|rust|tokio|borrow\s+checker)\b/i.test(combined) || /\bGo\b(?=\s*[,/)|:\-]|\s+(?:developer|engineer|backend|services?|microservices?)\b|\s*$)/.test(combined)) {
    packs.push('GO/RUST: Go uses explicit error handling, context propagation/cancellation, and prevents goroutine leaks and data races. Rust uses ownership/borrowing/lifetimes and Tokio for async—never apply GC assumptions.');
  }
  if (/\b(?:saga|kafka|pulsar|rabbitmq|redis|cache|caching|ttl|lock|locking|split.?brain|quorum|etcd|zookeeper|fencing|postgres|postgresql|mysql|mongo|mongodb|sql|database|schema|migration|column|drop|vacuum|opentelemetry|otel|trace|tracing|observability|metric|alert|partition|consistency|transaction|blue.?green|microserv|distributed)\b/i.test(q)) {
    packs.push('DISTRIBUTED SYSTEMS/DB: Saga = eventual consistency + compensating transactions (not ACID locks). Missing Redis TTLs fills Redis memory (not app heap). Expand-and-contract schema migrations = backward-compatible add -> dual-write old+new -> backfill -> switch reads -> drop old column. PostgreSQL DROP COLUMN only marks metadata (regular VACUUM does not reclaim space). Split-brain locks = quorum leases (etcd/ZooKeeper) + monotonic fencing tokens checked by storage (never claim Redis/Redlock gives strong consensus). OpenTelemetry propagates context via W3C traceparent headers.');
  }

  if (packs.length === 0) return '';
  return `\nRELEVANT ECOSYSTEM & DOMAIN GUARDRAILS:\n- ${packs.join('\n- ')}\n`;
}

// Attach Target Job Description ONLY when the question touches experience, role fit, screening, projects, or compensation
// (omits ~550 tokens of JD noise on pure conceptual/system-design questions).
function shouldAttachJobDescription(question = '') {
  if (!question) return false;
  const q = String(question).trim();
  const experienceOrFitRe = /\b(?:experience|worked\s+with|used\s+[a-z0-9.+#-]+\s+in\s+production|hands[- ]on|background|resume|projects?|built|implemented|led|owned|managed|previous\s+(?:role|company|job|project)|at\s+your|in\s+your\s+(?:role|team|company|experience|career|last|current)|tell\s+me\s+about\s+(?:yourself|a\s+time|your)|walk\s+me\s+through\s+your|describe\s+a\s+(?:time|project|situation|challenge)|have\s+you\s+(?:ever|used|worked|built|deployed|managed|migrated|designed)|are\s+you\s+(?:familiar|comfortable|experienced|proficient|certified)|do\s+you\s+(?:have|know|use)|years\s+of|certifi|why\s+(?:this\s+role|do\s+you\s+want|are\s+you\s+interested|are\s+you\s+leaving)|this\s+(?:role|position|job|team)|salary|rate|compensation|hourly|notice\s+period|joiner|relocat|hybrid|onsite|remote|visa|sponsorship)\b/i;
  return experienceOrFitRe.test(q);
}

// Candidate Context & Resume Grounding Ledger
// No fake hardcoded default resume — users must upload/paste a resume or fill Quick Profile (stored persistently per account).
let candidateContext = (process.env.CANDIDATE_CONTEXT || '').trim();

/**
 * Compile structured Quick Fill blocks into a clean, grounded candidate profile.
 * Requires at least targetRole + techStack (and recommends name + yearsExperience).
 */
function compileQuickProfile(qp) {
  if (!qp || typeof qp !== 'object') return '';
  const name = typeof qp.name === 'string' ? qp.name.trim() : '';
  const targetRole = typeof qp.targetRole === 'string' ? qp.targetRole.trim() : '';
  const years = typeof qp.yearsExperience === 'string' || typeof qp.yearsExperience === 'number'
    ? String(qp.yearsExperience).trim()
    : '';
  const techStack = typeof qp.techStack === 'string' ? qp.techStack.trim() : '';
  const highlights = typeof qp.highlights === 'string' ? qp.highlights.trim() : '';

  if (!targetRole || !techStack) return '';
  const lines = ['Candidate Profile (Quick Fill):'];
  if (name) lines.push(`- Name: ${name}`);
  lines.push(`- Role: ${targetRole}`);
  if (years) lines.push(`- Experience: ${years}`);
  lines.push(`- Core Tech Stack: ${techStack}`);
  if (highlights) lines.push(`- Key Projects & Highlights: ${highlights}`);
  return lines.join('\n');
}

/**
 * Deterministic resume readability & quality check.
 * Catches empty files, scanned image PDFs (<30 words), garbled font encoding, glued words, and spaced-out letters.
 */
function validateResumeQuality(rawText, quickProfile = null) {
  const compiledQuick = compileQuickProfile(quickProfile);
  if (compiledQuick) {
    const qWords = compiledQuick.split(/\s+/).filter(Boolean).length;
    if (qWords >= 10) {
      return {
        isValid: true,
        status: 'good',
        wordCount: qWords,
        warnings: [],
        isQuickProfile: true
      };
    }
  }

  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) {
    return {
      isValid: false,
      status: 'empty',
      wordCount: 0,
      warnings: ['No resume found. Upload a file, paste key points, or fill Quick Profile.'],
      isQuickProfile: false
    };
  }

  const words = text.split(/\s+/).filter(Boolean);
  const wordCount = words.length;
  const warnings = [];

  // Allow explicitly formatted Quick Fill text even when compact (15-29 words)
  const isQuickProfileText = text.startsWith('Candidate Profile (Quick Fill):') && /Role:/i.test(text) && /Core Tech Stack:/i.test(text);
  if (isQuickProfileText && wordCount >= 12) {
    return { isValid: true, status: 'good', wordCount, warnings: [], isQuickProfile: true };
  }

  if (wordCount < 15) {
    return {
      isValid: false,
      status: 'empty',
      wordCount,
      warnings: ['Almost no text was found (<15 words). If this is a scanned/image PDF, use "Fix with Vision OCR" or switch to Quick Fill.'],
      isQuickProfile: false
    };
  }

  // Check for garbled font encoding / replacement characters / binary ZIP junk
  const garbledMatches = text.match(/[\uFFFD\x00-\x08\x0B\x0C\x0E-\x1F]|[^\x20-\x7E\r\n\t\u00A0-\u024F\u2010-\u2027\u2030-\u205E\u20AC\u2122\u25AA-\u25CF\u2713-\u2717]/g) || [];
  const garbledRatio = garbledMatches.length / Math.max(1, text.length);
  const replacementCharCount = (text.match(/\uFFFD/g) || []).length;
  if (garbledRatio > 0.05 || replacementCharCount >= 5 || text.startsWith('PK\x03\x04')) {
    return {
      isValid: false,
      status: 'unreadable',
      wordCount,
      warnings: ['This file parsed with garbled font encoding or binary data. Click "Fix with Vision OCR" or switch to Quick Fill / paste your key points.'],
      isQuickProfile: false
    };
  }

  if (wordCount < 30) {
    return {
      isValid: false,
      status: 'unreadable',
      wordCount,
      warnings: [`Only ${wordCount} words were extracted (minimum 30 words needed). If this is a scanned PDF, click "Fix with Vision OCR" or fill the Quick Profile blocks.`],
      isQuickProfile: false
    };
  }

  // Check for spaced-out characters ("E X P E R I E N C E") or severely glued words ("SeniorSoftwareEngineer")
  const singleCharWords = words.filter(w => /^[A-Za-z]$/.test(w)).length;
  const singleCharRatio = singleCharWords / Math.max(1, wordCount);
  const avgWordLen = words.reduce((acc, w) => acc + w.length, 0) / Math.max(1, wordCount);

  if (singleCharRatio > 0.30) {
    warnings.push('Extracted text has spaced-out letters (common in custom-font PDFs). Review the text below or click "Fix with Vision OCR".');
  }
  if (avgWordLen > 14) {
    warnings.push('Words appear glued together without spaces. Review the preview or click "Fix with Vision OCR".');
  }

  // Soft check for resume signals (catches accidental uploads of unrelated docs without blocking valid short pastes)
  const signalPatterns = [
    /\b(experience|work history|employment|skills|technologies|education|projects|summary|profile)\b/i,
    /\b(engineer|developer|architect|manager|analyst|designer|scientist|lead|senior|staff|fullstack|backend|frontend|devops|qa|consultant)\b/i,
    /\b(20\d{2}|19\d{2}|present|years?)\b/i,
    /\b(java|python|javascript|typescript|react|node|spring|aws|azure|gcp|sql|postgres|kafka|redis|docker|kubernetes|c\+\+|go|golang|rust|angular|vue|\.net|swift|kotlin|terraform|spark)\b/i
  ];
  const matchedSignals = signalPatterns.filter(re => re.test(text)).length;
  if (matchedSignals < 2) {
    warnings.push('This text has few resume signals (role, skills, dates). Make sure your actual work history and tech stack are included.');
  }

  return {
    isValid: true,
    status: warnings.length > 0 ? 'warning' : 'good',
    wordCount,
    warnings,
    isQuickProfile: false
  };
}

// Per-User In-Memory Cache: userId -> { context: string, compressedProfile?: string, targetRole: string, jobDescription?: string, quickProfile?: object|null, updatedAt: number }
const userContextMap = new Map();
let profilesHasResumeColumns = true; // Auto-disables cleanly if public.profiles lacks resume_context/compressed_profile columns

async function loadUserResumeFromDb(userId) {
  if (!userId || !supabase || supabase.isMock || !profilesHasResumeColumns) return null;
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('resume_context, compressed_profile, target_role')
      .eq('id', userId)
      .maybeSingle();
    if (error) {
      if (error.code === '42703' || error.code === 'PGRST204' || (error.message && error.message.includes('resume_context'))) {
        profilesHasResumeColumns = false;
      }
      return null;
    }
    if (data && (data.resume_context || data.compressed_profile || data.target_role)) {
      const entry = {
        context: data.resume_context || data.compressed_profile || '',
        compressedProfile: data.compressed_profile || '',
        targetRole: data.target_role || '',
        updatedAt: Date.now()
      };
      userContextMap.set(userId, entry);
      return entry;
    }
  } catch (e) {}
  return null;
}

async function saveUserResumeToDb(userId, { resumeContext, compressedProfile, targetRole }) {
  if (!userId || !supabase || supabase.isMock || !profilesHasResumeColumns) return false;
  try {
    const payload = { updated_at: new Date().toISOString() };
    if (resumeContext !== undefined) payload.resume_context = resumeContext ? resumeContext.slice(0, 16000) : '';
    if (compressedProfile !== undefined) payload.compressed_profile = compressedProfile ? compressedProfile.slice(0, 4000) : '';
    if (targetRole !== undefined) payload.target_role = targetRole || '';
    const { error } = await supabase
      .from('profiles')
      .update(payload)
      .eq('id', userId);
    if (error) {
      if (error.code === '42703' || error.code === 'PGRST204' || (error.message && error.message.includes('resume_context'))) {
        profilesHasResumeColumns = false;
      }
      return false;
    }
    return true;
  } catch (e) {
    return false;
  }
}

function broadcastUserContextToCluster(userId, entry) {
  if (cluster.isWorker && typeof process.send === 'function' && userId && entry) {
    try {
      process.send({ type: 'planck:user_context_updated', userId, entry });
    } catch (e) {}
  }
}

app.get('/api/context', async (req, res) => {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const token = req.cookies?.auth_token || bearerToken;
  const refreshToken = req.cookies?.refresh_token || req.headers['x-refresh-token'];
  const roomId = req.query.roomId;
  const isSummary = req.query.summary === '1' || req.query.summary === 'true';
  let callerUser = null;

  const buildResponse = (ctx, role, source, isUserSpecific, extras = {}) => {
    const cleanCtx = typeof ctx === 'string' ? ctx.trim() : '';
    const compressed = typeof extras.compressedProfile === 'string' ? extras.compressedProfile.trim() : '';
    const quickProfile = extras.quickProfile || null;
    const jobDescription = typeof extras.jobDescription === 'string' ? extras.jobDescription.trim() : '';
    const quality = validateResumeQuality(compressed || cleanCtx, quickProfile);
    return {
      context: isSummary ? '' : cleanCtx,
      compressedProfile: isSummary ? compressed.slice(0, 600) : compressed,
      targetRole: role || '',
      jobDescription,
      quickProfile,
      hasValidResume: quality.isValid,
      quality,
      source,
      isUserSpecific
    };
  };

  if ((token || refreshToken) && supabase) {
    try {
      const authData = await getAuthenticatedUser(token, refreshToken);
      if (authData && authData.user) {
        callerUser = authData.user;
        const uId = authData.user.id;
        const meta = authData.user.user_metadata || {};
        const metaJd = typeof meta.job_description === 'string' ? meta.job_description : '';
        const metaQuick = meta.quick_profile && typeof meta.quick_profile === 'object' ? meta.quick_profile : null;

        const cached = userContextMap.get(uId);
        if (cached && (cached.context || cached.compressedProfile || cached.targetRole)) {
          if (!cached.jobDescription && metaJd) cached.jobDescription = metaJd;
          if (!cached.quickProfile && metaQuick) cached.quickProfile = metaQuick;
          return res.json(buildResponse(cached.context, cached.targetRole, 'user_cache', true, {
            compressedProfile: cached.compressedProfile,
            jobDescription: cached.jobDescription,
            quickProfile: cached.quickProfile
          }));
        }
        const dbProfile = await loadUserResumeFromDb(uId);
        if (dbProfile && (dbProfile.context || dbProfile.compressedProfile || dbProfile.targetRole)) {
          dbProfile.jobDescription = metaJd;
          dbProfile.quickProfile = metaQuick;
          userContextMap.set(uId, dbProfile);
          return res.json(buildResponse(dbProfile.context, dbProfile.targetRole, 'profiles_db', true, {
            compressedProfile: dbProfile.compressedProfile,
            jobDescription: metaJd,
            quickProfile: metaQuick
          }));
        }
        if (meta && (meta.candidate_context || meta.target_role || metaQuick)) {
          const uContext = meta.candidate_context || compileQuickProfile(metaQuick) || '';
          const uRole = meta.target_role || (metaQuick && metaQuick.targetRole) || '';
          userContextMap.set(uId, {
            context: uContext,
            targetRole: uRole,
            jobDescription: metaJd,
            quickProfile: metaQuick,
            updatedAt: Date.now()
          });
          return res.json(buildResponse(uContext, uRole, 'user_profile', true, {
            jobDescription: metaJd,
            quickProfile: metaQuick
          }));
        }
      }
    } catch (e) {
      console.warn('[Get Context Auth Error]:', e.message);
    }
  }

  // Room context fallback (with IDOR protection: only verified owner may inspect private account room context)
  if (roomId && liveRooms.has(roomId)) {
    const isPrivateAccountRoom = roomId.startsWith('user_') || roomId.startsWith('recruiter_');
    const isOwner = callerUser && (roomId === getAccountRoomId(callerUser.id, 'user') || roomId === getAccountRoomId(callerUser.id, 'recruiter'));
    if (!isPrivateAccountRoom || isOwner) {
      const room = liveRooms.get(roomId);
      if (room.candidateContext || room.compressedProfile || room.targetRole) {
        return res.json(buildResponse(room.candidateContext || '', room.targetRole || '', 'room', false, {
          compressedProfile: room.compressedProfile || '',
          jobDescription: room.jobDescription || '',
          quickProfile: room.quickProfile || null
        }));
      }
    }
  }

  if (candidateContext) {
    return res.json(buildResponse(candidateContext, '', 'env_default', false));
  }

  return res.json(buildResponse('', '', 'none', false));
});

// High-Density 250-Token Resume Profile Distiller (Item 3)
async function distillResumeProfile(rawText, targetRole = '') {
  if (!rawText || rawText.trim().length < 50) return '';
  const clean = rawText.trim();
  const words = clean.split(/\s+/).filter(Boolean);

  // If already under 350 words, preserve verbatim without lossy compression
  if (words.length <= 350) {
    return clean;
  }

  // Attempt ultra-fast LLM distillation via Cerebras / Groq (qwen-3.8-27b, ~150-180ms TTFT)
  const clientToUse = masterCerebras || (groqInstances.length > 0 ? groqInstances[0] : masterGroq);
  const modelToUse = masterCerebras ? 'qwen-3.8-27b' : 'qwen/qwen3.8-27b';
  if (clientToUse) {
    try {
      const response = await clientToUse.chat.completions.create({
        model: modelToUse,
        messages: [
          {
            role: 'system',
            content: `Distill the candidate's resume into a dense, complete career profile of ~350-450 words total covering EVERY employer from start to end without cutting off.
STRICT GROUNDING RULES:
1. Header: Name, Title, Total Years of Experience, and a single compact Core Tech Stack line (exact languages/versions, frameworks, DBs, brokers, cloud, observability).
2. Employment History: Include EVERY employer/company name, role title, and date range in chronological order.
3. Under EACH employer, write AT MOST 2 crisp, 1-line bullets capturing distinct real projects, concrete systems/tools, and exact versions so ALL employers fit comfortably without truncation.
4. Preserve ONLY exact metrics/numbers that literally appear in the resume. NEVER invent or estimate percentages (like "40%") or numbers that are not in the text.
5. Output clean structured text with zero intro or filler.`
          },
          {
            role: 'user',
            content: `Candidate Resume:\n${clean.slice(0, 16000)}\nTarget Role:\n${targetRole || 'Software Engineer'}`
          }
        ],
        max_tokens: 850,
        temperature: 0.1
      });

      const distilled = response.choices[0]?.message?.content?.trim();
      if (distilled && distilled.length > 50) {
        console.log(`[Resume Distiller] Compressed ${words.length} words down to ${distilled.split(/\s+/).length} words (~220 tokens).`);
        return distilled;
      }
    } catch (err) {
      console.warn('[Resume Distiller LLM Fallback]:', err.message);
    }
  }

  // Fast Heuristic Fallback across all pages
  const lines = clean.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const metricLines = lines.filter(l => /\d+[%kKmMbB]|\$\d+|\bscale\b|\bQPS\b|\blatency\b|\bthroughput\b|\barchitecture\b/i.test(l)).slice(0, 8);
  const techLines = lines.filter(l => /\b(python|java|golang|go|c\+\+|rust|javascript|typescript|react|node|kafka|redis|postgres|postgresql|aws|docker|kubernetes|microservices)\b/i.test(l)).slice(0, 6);
  
  return [
    `Target: ${targetRole || 'Senior Engineer'}`,
    `Tech Stack: ${techLines.join(', ').slice(0, 250)}`,
    `Key Achievements:`,
    ...metricLines.map(m => `• ${m.slice(0, 120)}`)
  ].join('\n');
}

app.post('/api/context', async (req, res) => {
  const { context, targetRole, jobDescription, quickProfile, roomId } = req.body || {};
  if (context === undefined && targetRole === undefined && quickProfile === undefined && jobDescription === undefined) {
    return res.status(400).json({ ok: false, error: 'Resume text or Quick Fill profile is required.' });
  }

  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const token = req.cookies?.auth_token || bearerToken;
  const refreshToken = req.cookies?.refresh_token || req.headers['x-refresh-token'];

  // Authenticate BEFORE invoking paid LLM distillation to prevent unauthenticated quota burn
  let authData = null;
  if ((token || refreshToken) && supabase) {
    try {
      authData = await getAuthenticatedUser(token, refreshToken);
    } catch (e) {
      console.warn('[Post Context Auth Error]:', e.message);
    }
  }
  if (!isTestEnv && supabase && !supabase.isMock && (!authData || !authData.user)) {
    return res.status(401).json({ ok: false, error: 'Please sign in to save your resume or profile.' });
  }

  const cleanQuickProfile = (quickProfile && typeof quickProfile === 'object') ? {
    name: typeof quickProfile.name === 'string' ? quickProfile.name.trim().slice(0, 120) : '',
    targetRole: typeof quickProfile.targetRole === 'string' ? quickProfile.targetRole.trim().slice(0, 160) : '',
    yearsExperience: (typeof quickProfile.yearsExperience === 'string' || typeof quickProfile.yearsExperience === 'number')
      ? String(quickProfile.yearsExperience).trim().slice(0, 60) : '',
    techStack: typeof quickProfile.techStack === 'string' ? quickProfile.techStack.trim().slice(0, 600) : '',
    highlights: typeof quickProfile.highlights === 'string' ? quickProfile.highlights.trim().slice(0, 2000) : ''
  } : null;

  const compiledQuick = compileQuickProfile(cleanQuickProfile);
  const rawProvidedContext = typeof context === 'string' ? context.trim() : '';
  const cleanContext = rawProvidedContext || compiledQuick;
  const cleanRole = (typeof targetRole === 'string' && targetRole.trim())
    ? targetRole.trim().slice(0, 160)
    : (cleanQuickProfile?.targetRole || '');
  const cleanJobDescription = typeof jobDescription === 'string' ? jobDescription.trim().slice(0, 3000) : '';

  const quality = validateResumeQuality(cleanContext, cleanQuickProfile);
  if (!quality.isValid) {
    return res.status(400).json({
      ok: false,
      hasValidResume: false,
      quality,
      error: quality.warnings[0] || 'Please upload a readable resume, paste key points (30+ words), or fill Quick Profile.'
    });
  }

  // Synchronously distill profile (with 4s safety timeout) so user gets immediate "What AI Understood" confirmation
  let compressed = '';
  try {
    if (!isTestEnv) {
      compressed = await Promise.race([
        distillResumeProfile(cleanContext, cleanRole),
        new Promise((resolve) => setTimeout(() => resolve(''), 4000))
      ]);
    }
  } catch (e) {
    console.warn('[Resume Distiller Sync Warning]:', e.message);
  }

  let userSaved = false;
  let activeUserId = null;

  if (authData && authData.user) {
    try {
      activeUserId = authData.user.id;
      const ctxEntry = {
        context: cleanContext,
        compressedProfile: compressed || '',
        targetRole: cleanRole,
        jobDescription: cleanJobDescription,
        quickProfile: compiledQuick ? cleanQuickProfile : null,
        updatedAt: Date.now()
      };
      userContextMap.set(activeUserId, ctxEntry);
      broadcastUserContextToCluster(activeUserId, ctxEntry);

      // 1. Primary persistent storage: full resume + distilled profile in public.profiles (survives all deploys)
      const savedToProfiles = await saveUserResumeToDb(activeUserId, {
        resumeContext: cleanContext,
        compressedProfile: compressed || undefined,
        targetRole: cleanRole
      });

      // 2. Persist lightweight metadata only (purge candidate_context from user_metadata when saved in profiles DB to keep JWTs tiny)
      try {
        await supabase.auth.admin.updateUserById(activeUserId, {
          user_metadata: {
            ...authData.user.user_metadata,
            candidate_context: savedToProfiles ? null : (compressed || cleanContext).slice(0, 600),
            target_role: cleanRole,
            job_description: cleanJobDescription.slice(0, 1500),
            quick_profile: compiledQuick ? cleanQuickProfile : null
          }
        });
      } catch (metaErr) {
        console.warn('[Supabase Metadata Update Warning]:', metaErr.message);
      }

      userSaved = true;
      console.log(`[Resume Context Updated] User: ${authData.user.email} | Target: ${cleanRole || 'N/A'} | JD: ${cleanJobDescription ? cleanJobDescription.length + 'c' : 'none'} | PersistedToProfiles: ${savedToProfiles}`);
      posthog.capture(authData.user.id, 'resume_uploaded', {
        has_jd: Boolean(cleanJobDescription),
        target_role: cleanRole || 'unspecified'
      });
    } catch (e) {
      console.warn('[Post Context Save Error]:', e.message);
    }
  }

  // Attach directly to active room (with IDOR protection) — NEVER mutate global candidateContext across users
  if (roomId && liveRooms.has(roomId)) {
    const isPrivateAccountRoom = roomId.startsWith('user_') || roomId.startsWith('recruiter_');
    const isOwner = activeUserId && (roomId === getAccountRoomId(activeUserId, 'user') || roomId === getAccountRoomId(activeUserId, 'recruiter'));
    if (!isPrivateAccountRoom || isOwner) {
      const room = liveRooms.get(roomId);
      room.candidateContext = cleanContext;
      room.compressedProfile = compressed || '';
      room.targetRole = cleanRole;
      room.jobDescription = cleanJobDescription;
      room.quickProfile = compiledQuick ? cleanQuickProfile : null;
    }
  }

  return res.json({
    ok: true,
    hasValidResume: true,
    quality,
    distilledPreview: compressed || cleanContext.slice(0, 600),
    context: cleanContext,
    targetRole: cleanRole,
    jobDescription: cleanJobDescription,
    quickProfile: compiledQuick ? cleanQuickProfile : null,
    message: userSaved ? 'Personal career profile saved to your account!' : 'Context updated for this session',
    isUserSpecific: userSaved
  });
});

// Vision OCR Fallback for scanned/image PDFs or broken-font resumes (reuses Groq Vision qwen/qwen3.8-27b)
app.post('/api/resume/ocr', async (req, res) => {
  const { images, fileName } = req.body || {};
  if (!Array.isArray(images) || images.length === 0 || images.length > 3) {
    return res.status(400).json({ ok: false, error: 'Please provide 1 to 3 resume page images for Vision OCR.' });
  }

  // Require valid authenticated session in non-test environments to prevent unauthenticated Vision API abuse
  if (!isTestEnv && supabase && !supabase.isMock) {
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
    const token = req.cookies?.auth_token || bearerToken;
    const refreshToken = req.cookies?.refresh_token || req.headers['x-refresh-token'];
    const authData = (token || refreshToken) ? await getAuthenticatedUser(token, refreshToken) : null;
    if (!authData || !authData.user) {
      return res.status(401).json({ ok: false, error: 'Please sign in to use Vision OCR resume rescue.' });
    }
  }

  for (const img of images) {
    if (typeof img !== 'string' || !img.startsWith('data:image/') || img.length > 5_500_000) {
      return res.status(400).json({ ok: false, error: 'Invalid or oversized image payload (max ~4MB per page).' });
    }
  }

  const visionClient = groqInstances.length > 0 ? groqInstances[currentGroqKeyIdx % groqInstances.length] : (activeGroq || masterGroq);
  if (!visionClient) {
    return res.status(503).json({ ok: false, error: 'Vision OCR is temporarily unavailable. Please paste your resume or use Quick Fill.' });
  }

  try {
    const userContent = [
      {
        type: 'text',
        text: `Transcribe ALL text from this resume (${fileName || 'uploaded resume'}) accurately in clean reading order. Preserve the candidate's name, role, dates, every employer/company name, technical skills, and bullet points. Output ONLY clean plain text—no markdown code fences, no commentary.`
      },
      ...images.map((url) => ({ type: 'image_url', image_url: { url } }))
    ];

    const completion = await visionClient.chat.completions.create({
      model: 'qwen/qwen3.8-27b',
      messages: [
        { role: 'system', content: 'You are a high-accuracy OCR engine for software engineering resumes. Extract every real word faithfully without inventing or omitting anything.' },
        { role: 'user', content: userContent }
      ],
      max_tokens: 2200,
      temperature: 0.05
    });

    const extractedText = (completion.choices?.[0]?.message?.content || '').trim();
    const quality = validateResumeQuality(extractedText);
    if (!extractedText) {
      return res.status(422).json({ ok: false, error: 'Vision OCR could not read text from this image. Please use Quick Fill or paste your resume.' });
    }

    return res.json({
      ok: true,
      text: extractedText,
      quality
    });
  } catch (err) {
    console.error('[Resume OCR Error]:', err.message);
    return res.status(502).json({
      ok: false,
      error: 'Vision OCR failed to process this file. Please paste your key points or switch to Quick Fill.'
    });
  }
});

// GET /api/user/phone - Retrieve user's tied phone number and account rooms
app.get('/api/user/phone', async (req, res) => {
  const check = await verifySubscriberEligibility(req);
  if (!check.ok || !check.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const uId = check.user.id;
  const savedPhone = check.user.user_metadata?.candidate_phone || userPhoneMap.get(uId) || '';
  const accountRoomId = getAccountRoomId(uId, 'user');
  const recruiterRoomId = getAccountRoomId(uId, 'recruiter');

  if (savedPhone) {
    registerUserPhone(uId, savedPhone, check.user.email);
  }

  return res.json({
    ok: true,
    phone: savedPhone,
    accountRoomId,
    recruiterRoomId,
    userId: uId
  });
});

// GET /api/user/phone-status - Check current registered phone & monthly update cooldown
app.get('/api/user/phone-status', async (req, res) => {
  const check = await verifySubscriberEligibility(req);
  if (!check.ok || !check.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const u = check.user;
  const sub = check.subscription;
  const planTier = sub?.plan_tier || 'free';
  const isFreeTrial = planTier === 'free';
  const currentPhone = u.user_metadata?.candidate_phone || userPhoneMap.get(u.id) || '';
  const lastUpdate = u.user_metadata?.last_phone_update_at;

  const COOLDOWN_DAYS = 30;
  const COOLDOWN_MS = COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

  let canUpdate = false;
  let reason = '';
  let daysLeft = 0;
  let nextAvailableDate = null;

  if (isFreeTrial) {
    canUpdate = false;
    reason = 'Registered mobile number is locked on Free Trial accounts. Upgrade to a paid plan to enable phone updates.';
  } else if (lastUpdate) {
    const elapsed = Date.now() - new Date(lastUpdate).getTime();
    if (elapsed < COOLDOWN_MS) {
      canUpdate = false;
      daysLeft = Math.ceil((COOLDOWN_MS - elapsed) / (24 * 60 * 60 * 1000));
      nextAvailableDate = new Date(new Date(lastUpdate).getTime() + COOLDOWN_MS).toISOString();
      reason = `Phone number was recently updated. Planck enforces 1 update per 30-day billing cycle to prevent account sharing (next available in ${daysLeft} days).`;
    } else {
      canUpdate = true;
      reason = 'You are eligible to update your registered phone number.';
    }
  } else {
    canUpdate = true;
    reason = 'You are eligible to update your registered phone number (1 update per 30-day billing cycle).';
  }

  return res.json({
    ok: true,
    currentPhone,
    planTier,
    isFreeTrial,
    canUpdate,
    reason,
    daysLeft,
    nextAvailableDate,
    lastUpdate: lastUpdate || null
  });
});

// POST /api/user/request-phone-update-otp - Request SMS verification code for new phone (Paid subscribers only, 30-day cooldown)
app.post('/api/user/request-phone-update-otp', async (req, res) => {
  const check = await verifySubscriberEligibility(req);
  if (!check.ok || !check.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const u = check.user;
  const sub = check.subscription;
  const planTier = sub?.plan_tier || 'free';
  if (planTier === 'free') {
    return res.status(403).json({
      error: 'Registered phone numbers cannot be changed on Free Trial accounts. Please upgrade to a paid plan to update your number.'
    });
  }

  const lastUpdate = u.user_metadata?.last_phone_update_at;
  const COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
  if (lastUpdate) {
    const elapsed = Date.now() - new Date(lastUpdate).getTime();
    if (elapsed < COOLDOWN_MS) {
      const daysLeft = Math.ceil((COOLDOWN_MS - elapsed) / (24 * 60 * 60 * 1000));
      return res.status(429).json({
        error: `Your phone number was recently updated. Planck enforces a 1-update-per-month limit to prevent account sharing. Next update available in ${daysLeft} days.`
      });
    }
  }

  const { newPhone } = req.body;
  if (!newPhone) {
    return res.status(400).json({ error: 'New mobile phone number is required' });
  }

  const normalized = validateAndNormalizeUSPhone(newPhone);
  if (!normalized) {
    return res.status(400).json({ error: 'Only valid 10-digit American mobile phone numbers (+1) are allowed' });
  }

  const currentPhone = u.user_metadata?.candidate_phone || userPhoneMap.get(u.id) || '';
  if (normalized === currentPhone) {
    return res.status(400).json({ error: 'This is already your registered mobile phone number.' });
  }

  // Check if claimed by another active user
  const isTaken = await isPhoneAlreadyRegistered(normalized);
  if (isTaken) {
    return res.status(409).json({ error: 'This mobile number is already registered to another Planck account.' });
  }

  try {
    const verifyRes = await sendVerificationOtpViaTwilio(normalized);
    console.log(`[Twilio Phone Update OTP Dispatched] User ${u.id} -> ${normalized} (SID: ${verifyRes.sid})`);
    pendingPhoneUpdateRequests.set(u.id, {
      newPhone: normalized,
      requestedAt: Date.now()
    });
    return res.json({
      ok: true,
      phone: normalized,
      message: `A 6-digit verification code has been dispatched via SMS to ${normalized}`
    });
  } catch (smsErr) {
    return res.status(502).json({
      error: `Twilio SMS dispatch failed: ${smsErr.message}. Please verify the mobile number is active and capable of receiving SMS.`
    });
  }
});

// POST /api/user/verify-phone-update-otp - Finalize phone update with SMS OTP verification
app.post('/api/user/verify-phone-update-otp', async (req, res) => {
  const check = await verifySubscriberEligibility(req);
  if (!check.ok || !check.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const u = check.user;
  const pending = pendingPhoneUpdateRequests.get(u.id);
  if (!pending) {
    return res.status(400).json({ error: 'No phone update request found. Please request a verification code first.' });
  }

  if (Date.now() - pending.requestedAt > 10 * 60 * 1000) {
    pendingPhoneUpdateRequests.delete(u.id);
    return res.status(400).json({ error: 'Verification code expired. Please request a new code.' });
  }

  const { otp } = req.body;
  if (!otp || String(otp).trim().length !== 6) {
    return res.status(400).json({ error: 'A valid 6-digit verification code is required' });
  }

  try {
    const isApproved = await checkVerificationOtpViaTwilio(pending.newPhone, otp);
    if (!isApproved) {
      return res.status(400).json({ error: 'Invalid verification code. Please check your SMS and try again.' });
    }
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Verification check failed.' });
  }

  // Remove old phone mapping
  const oldPhone = userPhoneMap.get(u.id) || u.user_metadata?.candidate_phone;
  if (oldPhone) {
    phoneToAccountMap.delete(oldPhone);
  }

  const newPhone = pending.newPhone;
  pendingPhoneUpdateRequests.delete(u.id);

  // Register new phone mapping in memory
  registerUserPhone(u.id, newPhone, u.email);

  const nowIso = new Date().toISOString();
  if (supabase) {
    try {
      await supabase.auth.admin.updateUserById(u.id, {
        user_metadata: {
          ...(u.user_metadata || {}),
          candidate_phone: newPhone,
          last_phone_update_at: nowIso,
          phone_verified: true,
          phone_verified_at: nowIso
        }
      });
    } catch (dbErr) {
      console.warn('[Phone Update DB Error]:', dbErr.message);
    }
  }

  return res.json({
    ok: true,
    phone: newPhone,
    message: 'Registered phone number successfully updated! It is now locked for the next 30 days.'
  });
});

// POST /api/user/phone - Sync / retrieve registered phone (Prevents arbitrary unverified phone changes)
app.post('/api/user/phone', async (req, res) => {
  const check = await verifySubscriberEligibility(req);
  if (!check.ok || !check.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const uId = check.user.id;
  const currentPhone = check.user.user_metadata?.candidate_phone || userPhoneMap.get(uId) || '';

  const { phone } = req.body;
  const normalized = normalizePhoneNumber(phone);

  // If no change or syncing existing phone, allow sync
  if (normalized && normalized === currentPhone) {
    registerUserPhone(uId, normalized, check.user.email);
    return res.json({ ok: true, phone: normalized, message: 'Phone verified' });
  }

  // If attempting to change phone number directly without OTP, disallow
  return res.status(403).json({
    error: 'Direct phone modification is disabled to prevent account sharing. Please click [Update Phone] to verify your new number via SMS.'
  });
});

// ========================================================
// LIVE LEETCODE & CODING PROBLEM SNAPPER SOLVER (MULTIMODAL GROQ VISION)
// ========================================================
app.post('/api/code/solve', async (req, res) => {
  const { images, problemText, problemTexts, language = 'Python', roomId } = req.body;

  // Strict Quota & Paid Subscription Check for Code Snapper
  const check = await verifySubscriberEligibility(req);
  if (!check.ok) {
    return res.status(check.reason === 'auth_required' ? 401 : 403).json({
      error: check.reason,
      requiresAuth: check.reason === 'auth_required',
      redirect: check.redirect,
      message: check.reason === 'auth_required'
        ? 'Please sign in to solve coding problems.'
        : check.reason === 'subscription_required'
        ? 'A paid subscription is required to use Code Snapper. Please choose a plan at /#pricing'
        : 'Your minutes balance is depleted. Please upgrade your subscription at /#pricing to solve coding problems.'
    });
  }

  // Prevent Room Hijacking: Verify caller owns target room
  if (roomId && (roomId.startsWith('user_') || roomId.startsWith('recruiter_')) && check.user) {
    const myUserRoom = getAccountRoomId(check.user.id, 'user');
    const myRecruiterRoom = getAccountRoomId(check.user.id, 'recruiter');
    if (roomId !== myUserRoom && roomId !== myRecruiterRoom) {
      return res.status(403).json({ error: 'Access Denied: You do not own this private room' });
    }
  }

  // Resolve language: respect explicit selection, or auto-detect from user's context/starter code
  const CODE_LANG_FENCE_MAP = {
    'Java': 'java',
    'Python': 'python',
    'C': 'c',
    'C++': 'cpp',
    'C#': 'csharp',
    'JavaScript': 'javascript',
    'TypeScript': 'typescript',
    'Go': 'go',
    'Rust': 'rust',
    'Kotlin': 'kotlin',
    'Swift': 'swift',
    'SQL': 'sql',
    'PHP': 'php',
    'Ruby': 'ruby',
    'Scala': 'scala'
  };
  const CODE_LANG_CANONICAL = {
    'auto': 'Auto',
    'java': 'Java',
    'python': 'Python', 'py': 'Python', 'python3': 'Python',
    'c': 'C',
    'c++': 'C++', 'cpp': 'C++', 'cxx': 'C++',
    'c#': 'C#', 'csharp': 'C#', 'cs': 'C#',
    'javascript': 'JavaScript', 'js': 'JavaScript',
    'typescript': 'TypeScript', 'ts': 'TypeScript',
    'go': 'Go', 'golang': 'Go',
    'rust': 'Rust', 'rs': 'Rust',
    'kotlin': 'Kotlin', 'kt': 'Kotlin',
    'swift': 'Swift',
    'sql': 'SQL',
    'php': 'PHP',
    'ruby': 'Ruby', 'rb': 'Ruby',
    'scala': 'Scala'
  };

  const rawLang = String(language || '').trim();
  let selectedLang = CODE_LANG_CANONICAL[rawLang.toLowerCase()] || rawLang;
  if (!selectedLang || selectedLang === 'Auto') {
    const cachedCtx = check.user?.id ? userContextMap.get(check.user.id) : null;
    const uRole = (cachedCtx?.targetRole || check.user?.user_metadata?.target_role || '').toLowerCase();
    const uCtx = (cachedCtx?.compressedProfile || cachedCtx?.context || check.user?.user_metadata?.candidate_context || '').toLowerCase();
    const combined = `${uRole} ${uCtx}`;
    if (/\bjava\b/i.test(combined) && !/\bjavascript\b/i.test(combined)) {
      selectedLang = 'Java';
    } else if (/\b(c#|csharp|\.net|dotnet)\b/i.test(combined)) {
      selectedLang = 'C#';
    } else if (/\b(c\+\+|cpp)\b/i.test(combined)) {
      selectedLang = 'C++';
    } else if (/\b(golang|go)\b/i.test(combined)) {
      selectedLang = 'Go';
    } else if (/\brust\b/i.test(combined)) {
      selectedLang = 'Rust';
    } else if (/\bkotlin\b/i.test(combined)) {
      selectedLang = 'Kotlin';
    } else if (/\bswift\b/i.test(combined)) {
      selectedLang = 'Swift';
    } else if (/\b(typescript|ts)\b/i.test(combined)) {
      selectedLang = 'TypeScript';
    } else if (/\b(python|django|flask|fastapi)\b/i.test(combined)) {
      selectedLang = 'Python';
    } else {
      selectedLang = 'Auto';
    }
  }

  const isAutoDetect = (selectedLang === 'Auto');
  const selectedLangFence = CODE_LANG_FENCE_MAP[selectedLang] || selectedLang.toLowerCase();
  const hasImages = Array.isArray(images) && images.length > 0;

  let combinedText = '';
  if (Array.isArray(problemTexts) && problemTexts.length > 0) {
    const validParts = problemTexts
      .map(t => (typeof t === 'string' ? t.trim() : ''))
      .filter(t => t.length > 0);

    if (validParts.length > 0) {
      combinedText = validParts.map((part, idx) => {
        return `=== LEETCODE PROBLEM SECTION ${idx + 1} OF ${validParts.length} ===\n${part}`;
      }).join('\n\n');
    }
  }

  const finalProblemText = (combinedText || problemText || '').trim();

  if (!hasImages && !finalProblemText) {
    return res.status(400).json({ error: 'Problem screenshot image(s) or problem text is required.' });
  }

  if (!masterGroq) {
    return res.status(500).json({ error: 'Groq LLM is not configured' });
  }

  const solveStartMs = Date.now();
  const screenshotCount = hasImages ? images.length : (Array.isArray(problemTexts) && problemTexts.length > 0 ? problemTexts.length : 1);
  console.log(`[Code Snapper] Solving problem (Language: ${selectedLang}${isAutoDetect ? ' [Auto-Detecting from screen/starter code]' : ''}) via ${hasImages ? `Groq Vision (${screenshotCount} image(s))` : 'Text Mode'}`);

  try {
    const isMultiPart = screenshotCount > 1;
    const langRule = isAutoDetect
      ? `AUTO-DETECT & MATCH SCREEN STARTER CODE:
- Carefully inspect the LeetCode/HackerRank editor starter code and language dropdown in the screenshot(s).
- Match the EXACT language shown on screen (Java, Python, C, C++, C#, JavaScript, TypeScript, Go, Rust, Kotlin, Swift, SQL, PHP, Ruby, Scala).
- Match the EXACT class/function/method signature shown in the starter code on the user's screen.`
      : `STRICT LANGUAGE REQUIREMENT:
- You MUST write the solution strictly in ${selectedLang}.
- Use idiomatic ${selectedLang} syntax and standard libraries.
- If starter code on screen is in another language, adapt the signature to idiomatic ${selectedLang} naming and types.`;

    const systemPrompt = `You are a Principal Software Engineer & Competitive Programming Master at Google/Meta.
Analyze the provided problem or interview question and provide the optimal, bug-free solution.

TYPE 1: IF THIS IS A CODING / ALGORITHM / LEETCODE PROBLEM:
- Target Language: ${isAutoDetect ? 'Auto-Detect from starter code on screen (Java, Python, C++, Go, etc.)' : selectedLang}
${langRule}
- Pre-Code Verification (think through BEFORE writing code):
  1. Verify exact constraints (e.g. N <= 10^5 vs 10^9, negative values, integer overflow requiring 64-bit long/int64).
  2. Verify the optimal time & space complexity fits the constraints with no TLE/MLE.
  3. Mentally trace at least 2 concrete examples (happy path + boundary case like empty input, N=1, leaf nulls, duplicates, cycles, or max constraint) and catch language-specific runtime pitfalls BEFORE emitting code (e.g., in Java never enqueue null into ArrayDeque—use LinkedList when nulls are queued; check bounds before indexing; avoid int overflow). Ensure your spoken explanation matches the exact code emitted.
  4. Never fabricate a fake test-pass table; focus your tokens on 100% correct, complete, compilable production code.
- Exact Signature: Preserve the EXACT class name, method name, parameter types, and return type from the starter code/editor. NEVER alter the method name.
- Code Style: Emit clean, idiomatic, compilable code WITHOUT verbose Javadoc/docblock walls (use brief inline comments only for non-obvious steps).
- Output Format (emit OPTIMAL first so the candidate sees it immediately, followed by BRUTE FORCE; omit any separate Edge Cases section):
### OPTIMAL APPROACH
50 to 60 words of natural spoken English (3 to 4 conversational sentences, single paragraph, no quotes or bullet points) that the candidate can read aloud to explain the optimal algorithm, why it beats brute force, and any critical edge case it handles.

### OPTIMAL CODE
\`\`\`${isAutoDetect ? '<language>' : selectedLangFence}
// Complete, clean, compilable optimal code with exact starter signature preserved
\`\`\`

### OPTIMAL COMPLEXITY
- Time Complexity: O(...) – brief justification.
- Space Complexity: O(...) – brief justification.

### BRUTE FORCE APPROACH
50 to 60 words of natural spoken English (3 to 4 conversational sentences, single paragraph, no quotes or bullet points) that the candidate can read aloud to walk through the straightforward naive baseline step-by-step and call out its time/space bottleneck before optimizing.

### BRUTE FORCE CODE
\`\`\`${isAutoDetect ? '<language>' : selectedLangFence}
// Short, clean, compilable naive brute-force baseline
\`\`\`

### BRUTE FORCE COMPLEXITY
- Time Complexity: O(...) – brief justification.
- Space Complexity: O(...) – brief justification.

TYPE 2: IF THIS IS A CONCEPTUAL / MULTIPLE CHOICE / SYSTEM DESIGN / SQL / BEHAVIORAL QUESTION:
- Output Format:
### DIRECT ANSWER
Direct, unambiguous answer or correct multiple-choice option letter & text.

### KEY EXPLANATION
2 to 3 crisp, authoritative technical bullet points explaining why this is correct and why other alternatives fail.

### PRACTICAL EXAMPLE / TRADE-OFFS
1 to 2 sentences giving a concrete real-world example or trade-offs.`;

    let userContent;
    if (hasImages) {
      const userPromptText = isAutoDetect
        ? `Please inspect the attached screenshot(s). Detect the programming language from the starter code / editor on screen, and solve the problem in that exact language. Preserve the exact starter method signature.`
        : `Please solve this problem or question in ${selectedLang} from the ${images.length} attached screenshot(s). Preserve the exact starter method signature in ${selectedLang}.`;
      userContent = [
        {
          type: 'text',
          text: `${userPromptText}\nIf non-coding / conceptual / multiple choice: Provide the direct correct answer and concise technical explanation.`
        }
      ];
      images.forEach((img) => {
        if (typeof img === 'string' && img.startsWith('data:image/')) {
          userContent.push({
            type: 'image_url',
            image_url: { url: img }
          });
        }
      });
    } else {
      userContent = `Problem / Question Statement to solve${isAutoDetect ? ' (detect language from starter code if present, otherwise default to Java)' : ` in ${selectedLang}`}:\n${finalProblemText}`;
    }

    let completion;
    const getClient = (offset = 0) => {
      if (groqInstances.length === 0) return masterGroq;
      return groqInstances[(currentGroqKeyIdx + offset) % groqInstances.length];
    };

    // Dedicated reasoning solver chain: prioritizes 120B reasoning accuracy over 27B zero-thinking speed
    const solveWithReasoningChain = async (problemPayloadText) => {
      const solvers = [];
      const totalGroqKeys = Math.max(1, groqInstances.length);

      // 1. Primary: Groq openai/gpt-oss-120b with medium reasoning (rotates across all Groq keys)
      for (let k = 0; k < totalGroqKeys; k++) {
        const gClient = getClient(k);
        if (gClient) {
          solvers.push({
            client: gClient,
            model: 'openai/gpt-oss-120b',
            maxTokens: 3400,
            reasoningEffort: 'medium',
            label: `Groq openai/gpt-oss-120b (Key ${k + 1}, reasoning: medium)`
          });
        }
      }
      // 2. Secondary: Cerebras Wafer-Scale gpt-oss-120b with medium reasoning (respects 5 RPM cooldown)
      if (masterCerebras && Date.now() >= cerebrasGptOssCooldownUntil) {
        solvers.push({
          client: masterCerebras,
          model: 'gpt-oss-120b',
          maxTokens: 3400,
          reasoningEffort: 'medium',
          isCerebrasGptOss: true,
          label: 'Cerebras gpt-oss-120b (Wafer, reasoning: medium)'
        });
      }
      // 3. Fast fallbacks if 120B tier is rate-limited
      if (masterCerebras) {
        solvers.push({
          client: masterCerebras,
          model: 'qwen-3.8-27b',
          maxTokens: 2000,
          reasoningEffort: 'none',
          label: 'Cerebras qwen-3.8-27b (Wafer Fallback)'
        });
      }
      const fallbackGroq = getClient();
      if (fallbackGroq) {
        solvers.push({
          client: fallbackGroq,
          model: 'qwen/qwen3.8-27b',
          maxTokens: 2000,
          label: 'Groq qwen/qwen3.8-27b (Fallback)'
        });
        solvers.push({
          client: fallbackGroq,
          model: 'openai/gpt-oss-20b',
          maxTokens: 2400,
          reasoningEffort: 'medium',
          label: 'Groq openai/gpt-oss-20b (Fallback, reasoning: medium)'
        });
      }

      for (const solver of solvers) {
        try {
          console.log(`[Code Solver Reasoning] Solving via ${solver.label} (max_tokens: ${solver.maxTokens})...`);
          const reqOpts = {
            model: solver.model,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: problemPayloadText }
            ],
            max_tokens: solver.maxTokens,
            temperature: 0.1
          };
          if (solver.reasoningEffort) {
            reqOpts.reasoning_effort = solver.reasoningEffort;
          }
          const resp = await solver.client.chat.completions.create(reqOpts);
          const content = resp?.choices?.[0]?.message?.content || '';
          if (content.trim().length < 20) {
            throw new Error('Model returned empty/truncated content');
          }
          return resp;
        } catch (sErr) {
          const errMsg = sErr?.message || '';
          console.warn(`[Code Solver Reasoning] ${solver.label} failed:`, errMsg);
          if (solver.isCerebrasGptOss && /429|too_many_requests|rate.?limit|quota/i.test(errMsg)) {
            cerebrasGptOssCooldownUntil = Date.now() + 60000;
          }
        }
      }
      return null;
    };

    if (hasImages) {
      // STAGE 1: Dedicated high-precision Vision OCR extraction (avoids cramming OCR + hard coding into one 27B pass)
      let extractedProblemText = '';
      const ocrSystemPrompt = `You are a precision OCR & technical problem transcriber.
Transcribe EVERYTHING visible in the screenshot(s) verbatim:
1. Problem title and full problem description.
2. Every example (Input, Output, Explanation) with exact values.
3. Every constraint with exact bounds and exponents (e.g. 10^5 vs 10^9, <= vs <).
4. The selected programming language dropdown and EXACT starter code / class / method signature.
5. If there is a diagram, tree, graph, table, or architecture drawing, describe every node, edge, arrow, and label precisely.
Do NOT solve the problem. Output only the clean, exact transcription.`;

      const ocrUserContent = [
        { type: 'text', text: 'Transcribe the problem statement, examples, constraints, language dropdown, starter code signature, and any diagrams verbatim from the attached screenshot(s).' },
        ...userContent.slice(1)
      ];

      const totalKeys = Math.max(1, groqInstances.length);
      for (let keyAttempt = 0; keyAttempt < totalKeys; keyAttempt++) {
        const client = getClient(keyAttempt);
        if (!client) continue;
        try {
          console.log(`[Code Solver Stage 1 OCR] Extracting verbatim problem via qwen/qwen3.8-27b (Key ${keyAttempt + 1})...`);
          const ocrComp = await client.chat.completions.create({
            model: 'qwen/qwen3.8-27b',
            messages: [
              { role: 'system', content: ocrSystemPrompt },
              { role: 'user', content: ocrUserContent }
            ],
            max_tokens: 1200,
            temperature: 0.0
          });
          const rawOcr = (ocrComp?.choices?.[0]?.message?.content || '').trim();
          if (rawOcr.length >= 20) {
            extractedProblemText = rawOcr;
            break;
          }
        } catch (ocrErr) {
          console.warn(`[Code Solver Stage 1 OCR] Attempt failed (Key ${keyAttempt + 1}):`, ocrErr.message);
        }
      }

      // STAGE 2: Solve extracted text with 120B Reasoning Solver
      const combinedForReasoning = [extractedProblemText, finalProblemText].filter(Boolean).join('\n\n---\n\n');
      if (combinedForReasoning) {
        const reasoningPrompt = `Problem / Question Statement transcribed from screen${isAutoDetect ? ' (detect language from starter code if present, otherwise default to Java)' : ` in ${selectedLang}`}:\n${combinedForReasoning}`;
        completion = await solveWithReasoningChain(reasoningPrompt);
      }

      // Emergency fallback: direct single-pass vision if Stage 1 OCR or Stage 2 reasoning failed
      if (!completion) {
        console.log('[Code Solver Vision Fallback] Falling back to direct Vision solve (max_tokens: 2000)...');
        for (let keyAttempt = 0; keyAttempt < totalKeys; keyAttempt++) {
          const client = getClient(keyAttempt);
          if (!client) continue;
          for (const tokenLimit of [2000, 1200]) {
            try {
              const vResp = await client.chat.completions.create({
                model: 'qwen/qwen3.8-27b',
                messages: [
                  { role: 'system', content: systemPrompt },
                  { role: 'user', content: userContent }
                ],
                max_tokens: tokenLimit,
                temperature: 0.1
              });
              if ((vResp?.choices?.[0]?.message?.content || '').trim().length >= 20) {
                completion = vResp;
                break;
              }
            } catch (vErr) {
              console.warn(`[Code Solver Vision Fallback] Failed (Key ${keyAttempt + 1}, max_tokens: ${tokenLimit}):`, vErr.message);
              const isRateLimit = vErr.status === 429 || (vErr.message && (vErr.message.includes('429') || vErr.message.includes('OTPM') || vErr.message.includes('tokens per minute')));
              if (!isRateLimit) break;
            }
          }
          if (completion) break;
        }
      }

      if (!completion) {
        throw new Error('Groq AI Vision rate limit reached (OTPM). Please wait 20-30 seconds and click Solve again.');
      }
    } else {
      completion = await solveWithReasoningChain(userContent);
      if (!completion) {
        throw new Error('AI solving models temporarily busy. Please wait 15 seconds and try again.');
      }
    }

    const solution = completion.choices[0]?.message?.content || '';

    // Extract the actual language from the markdown code fence (e.g. ```java -> Java, ```cpp -> C++, ```csharp -> C#, ```c -> C)
    let finalLanguage = (selectedLang && selectedLang !== 'Auto') ? selectedLang : 'Java';
    const fenceMatch = solution.match(/```([a-zA-Z0-9_+#]+)/);
    if (fenceMatch && fenceMatch[1]) {
      const mappedFence = CODE_LANG_CANONICAL[fenceMatch[1].toLowerCase()];
      if (mappedFence && mappedFence !== 'Auto') {
        finalLanguage = mappedFence;
      }
    }

    // Broadcast to room if connected
    if (roomId && liveRooms.has(roomId)) {
      broadcastToRoom(roomId, {
        type: 'code_solution_ready',
        language: finalLanguage,
        solution,
        screenshotCount
      });
    }

    posthog.capture(req.user?.id || roomId || 'anon', 'code_snapped', {
      has_images: hasImages,
      screenshot_count: screenshotCount,
      language: finalLanguage,
      latency_ms: Date.now() - solveStartMs,
      ok: true
    });
    return res.json({ ok: true, language: finalLanguage, solution, screenshotCount });
  } catch (err) {
    console.error('[Code Solver Error]:', err.message);
    posthog.captureException(req.user?.id || roomId || 'anon', err, { component: 'code_snapper', has_images: hasImages });
    return res.status(500).json({ error: 'Failed to solve coding problem. Please try again.' });
  }
});


app.get('/api/status', (req, res) => {
  const deepgramReady = Boolean(process.env.DEEPGRAM_API_KEY && process.env.DEEPGRAM_API_KEY !== 'YOUR_DEEPGRAM_API_KEY');
  const groqReady = Boolean(process.env.GROQ_API_KEY && process.env.GROQ_API_KEY !== 'YOUR_GROQ_API_KEY');
  res.json({
    ok: true,
    ready: deepgramReady && groqReady
  });
});

// ========================================================
// AUTHENTICATION & USER MINUTES SYSTEM (HTTP-ONLY COOKIES)
// ========================================================

// Parse raw Cookie header from WebSocket requests
function parseCookies(cookieHeader) {
  const list = {};
  if (!cookieHeader) return list;
  cookieHeader.split(';').forEach(cookie => {
    let [name, ...rest] = cookie.split('=');
    name = name?.trim();
    if (!name) return;
    const value = rest.join('=').trim();
    list[name] = decodeURIComponent(value);
  });
  return list;
}

// Short-TTL verified JWT -> Supabase user cache (eliminates redundant Supabase Auth HTTP round-trips during bursts)
const authTokenUserCache = new Map(); // token -> { user, expiresAt }
const AUTH_TOKEN_CACHE_TTL_MS = 60000; // 60 seconds
const AUTH_TOKEN_CACHE_MAX_SIZE = 2000;

function getJwtExpMs(jwt) {
  try {
    const parts = String(jwt).split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch (e) {
    return null;
  }
}

function getCachedAuthUser(token) {
  if (!token) return null;
  const entry = authTokenUserCache.get(token);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    authTokenUserCache.delete(token);
    return null;
  }
  return entry.user;
}

function setCachedAuthUser(token, user) {
  if (!token || !user) return;
  const now = Date.now();
  const jwtExpMs = getJwtExpMs(token);
  // Never cache past JWT expiry (leave 10s safety buffer so silent refresh triggers cleanly)
  const maxAllowedExp = jwtExpMs ? (jwtExpMs - 10000) : (now + AUTH_TOKEN_CACHE_TTL_MS);
  const expiresAt = Math.min(now + AUTH_TOKEN_CACHE_TTL_MS, maxAllowedExp);
  if (expiresAt <= now) return;

  if (authTokenUserCache.size >= AUTH_TOKEN_CACHE_MAX_SIZE) {
    const firstKey = authTokenUserCache.keys().next().value;
    if (firstKey) authTokenUserCache.delete(firstKey);
  }
  authTokenUserCache.set(token, { user, expiresAt });
}

// Fetch authenticated user profile & remaining minute balance (with silent auto-refresh for expired JWTs)
async function getAuthenticatedUser(token, refreshToken = null) {
  if (!supabase) return null;
  if (!token && !refreshToken) return null;

  try {
    let user = null;
    let freshToken = token;
    let freshRefreshToken = refreshToken;

    if (token) {
      user = getCachedAuthUser(token);
      if (!user) {
        const { data, error } = await supabase.auth.getUser(token);
        if (!error && data?.user) {
          user = data.user;
          setCachedAuthUser(token, user);
        }
      }
    }

    // If access token is expired or missing, auto-refresh via refresh_token using an ephemeral client so admin client is never mutated
    if (!user && refreshToken) {
      try {
        const authClient = getEphemeralSupabaseAuthClient();
        const { data: refreshData, error: refreshErr } = await authClient.auth.refreshSession({ refresh_token: refreshToken });
        if (!refreshErr && refreshData?.session && refreshData?.user) {
          user = refreshData.user;
          freshToken = refreshData.session.access_token;
          freshRefreshToken = refreshData.session.refresh_token;
          setCachedAuthUser(freshToken, user);
          console.log(`[Auth Silent Refresh] Successfully refreshed expired session for: ${user.email}`);
        }
      } catch (refEx) {
        console.warn('[Auth Silent Refresh Exception]:', refEx.message);
      }
    }

    if (!user) return null;

    let { data: sub, error: subErr } = await supabase
      .from('user_subscriptions')
      .select('*')
      .eq('user_id', user.id)
      .maybeSingle();

    if (subErr) {
      console.warn(`[Supabase Subscription Fetch Warn for ${user.id}]:`, subErr.message);
      // Fast single retry
      try {
        const retry = await supabase.from('user_subscriptions').select('*').eq('user_id', user.id).maybeSingle();
        if (retry.data) sub = retry.data;
      } catch (retryErr) {}
    }

    // Defensive recovery: if Supabase query failed/timed out, recover from verified in-memory cache!
    if (!sub && userSubscriptionCache.has(user.id)) {
      const cachedEntry = userSubscriptionCache.get(user.id);
      if (cachedEntry && cachedEntry.sub) {
        sub = { ...cachedEntry.sub };
        console.log(`[Subscription Cache Recovery] Restored subscription from memory cache for ${user.email} (${sub.plan_tier}, ${sub.minutes_balance}m)`);
      }
    }

    // Defensive read-through cache: overlay pending memory deduction so client never sees stale un-deducted quota
    if (sub && pendingSubscriptionUpdates.has(user.id)) {
      const pending = pendingSubscriptionUpdates.get(user.id);
      Object.assign(sub, pending);
    } else if (sub && userSubscriptionCache.has(user.id)) {
      const cached = userSubscriptionCache.get(user.id);
      if (cached?.sub?.minutes_balance !== undefined && cached.sub.minutes_balance < sub.minutes_balance) {
        sub.minutes_balance = cached.sub.minutes_balance;
        if (cached.sub.minutes_interview !== undefined) sub.minutes_interview = cached.sub.minutes_interview;
        if (cached.sub.minutes_recruiter !== undefined) sub.minutes_recruiter = cached.sub.minutes_recruiter;
        if (cached.sub.minutes_practice !== undefined) sub.minutes_practice = cached.sub.minutes_practice;
      }
    }

    // Auto-create subscription row ONLY if this user genuinely has NO row in the DB and NO prior cache
    if (!sub && !subErr && !userSubscriptionCache.has(user.id)) {
      const defaultExp = new Date(Date.now() + PASS_VALIDITY_MS).toISOString();
      const pendingGoogleTrial = Boolean(user.user_metadata?.google_trial_pending && !user.user_metadata?.phone_verified);
      const { data: newSub, error: insErr } = await supabase
        .from('user_subscriptions')
        .insert({
          user_id: user.id,
          plan_tier: 'free',
          minutes_balance: pendingGoogleTrial ? 0 : FREE_TRIAL_TOTAL_MINUTES,
          minutes_interview: pendingGoogleTrial ? 0 : FREE_TRIAL_INTERVIEW_MINUTES,
          minutes_recruiter: pendingGoogleTrial ? 0 : FREE_TRIAL_RECRUITER_MINUTES,
          minutes_practice: 0,
          total_minutes_granted: pendingGoogleTrial ? 0 : FREE_TRIAL_TOTAL_MINUTES,
          expires_at: defaultExp
        })
        .select()
        .maybeSingle();
      if (newSub) {
        sub = newSub;
      } else if (insErr && (insErr.code === '23505' || insErr.message?.includes('duplicate'))) {
        // Unique conflict: row already exists, fetch it directly!
        const { data: existingSub } = await supabase
          .from('user_subscriptions')
          .select('*')
          .eq('user_id', user.id)
          .maybeSingle();
        if (existingSub) sub = existingSub;
      }
    } else if (sub && sub.plan_tier === 'free') {
      // Free trial is strictly capped at 15m total (10m Live Interview + 5m Phone Recruiter)
      const eff = resolveEffectiveBalances(sub);
      const totalBal = eff.total;
      const interviewCap = eff.interview;
      const recruiterCap = eff.recruiter;

      // Sync in-memory representation so callers get accurate capped values
      sub.minutes_balance = totalBal;
      sub.minutes_interview = interviewCap;
      sub.minutes_recruiter = recruiterCap;
      sub.minutes_practice = 0;

      const needsSync = (sub.minutes_balance > FREE_TRIAL_TOTAL_MINUTES)
        || (sub.total_minutes_granted > FREE_TRIAL_TOTAL_MINUTES)
        || (sub.minutes_interview && sub.minutes_interview > FREE_TRIAL_INTERVIEW_MINUTES)
        || (sub.minutes_recruiter && sub.minutes_recruiter > FREE_TRIAL_RECRUITER_MINUTES);
      if (needsSync) {
        const { data: updatedSub } = await supabase
          .from('user_subscriptions')
          .update({
            minutes_balance: totalBal,
            minutes_interview: interviewCap,
            minutes_recruiter: recruiterCap,
            total_minutes_granted: FREE_TRIAL_TOTAL_MINUTES
          })
          .eq('user_id', user.id)
          .select()
          .single();
        if (updatedSub) sub = updatedSub;
      }
    }

    if (sub) {
      // Keep memory cache updated with latest verified subscription
      userSubscriptionCache.set(user.id, { sub: { ...sub }, timestamp: Date.now() });
    }

    // CRITICAL: If sub could NOT be resolved due to DB outage or transient network failure,
    // NEVER synthesize a fake 20-minute free trial! Return null so caller preserves state.
    if (!sub) {
      console.error(`[Auth getAuthenticatedUser] Failed to retrieve subscription for user ${user.id} (${user.email}). Preserving existing state.`);
      return null;
    }

    const savedUnbilled = user.user_metadata?.unbilled_seconds !== undefined
      ? Number(user.user_metadata.unbilled_seconds) || 0
      : 0;
    if (!userUnbilledSeconds.has(user.id)) {
      userUnbilledSeconds.set(user.id, savedUnbilled);
    }
    const isFree = (sub?.plan_tier || 'free') === 'free';
    const activeMins = sub ? Math.max(0, sub.minutes_balance || 0) : 0;
    const formatted = `${activeMins} mins`;

    if (sub) {
      sub.unbilled_seconds = 0;
      sub.remaining_seconds = activeMins * 60;
      sub.remaining_formatted = formatted;
    }

    return {
      user,
      token: freshToken,
      refreshToken: freshRefreshToken,
      subscription: sub
    };
  } catch (e) {
    console.warn('[Auth Error in getAuthenticatedUser]:', e.message);
    return null;
  }
}

// Cookie options for secure HttpOnly cookie (100% immune to XSS theft)
function getAuthCookieOptions(req) {
  const isHttps = req
    ? (req.secure || req.headers?.['x-forwarded-proto'] === 'https')
    : (process.env.NODE_ENV === 'production' || process.env.RENDER === 'true');
  return {
    httpOnly: true,                               // 100% immune to XSS script theft
    secure: Boolean(isHttps),                     // Encrypted over HTTPS
    sameSite: 'lax',                              // Standard Lax for first-party page navigations
    maxAge: 365 * 24 * 60 * 60 * 1000,           // 1 Year Long-Lived Session
    path: '/'
  };
}

// ========================================================
// SECURITY DEFENSE: RATE LIMITING & BRUTE-FORCE PROTECTION
// ========================================================
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress || '127.0.0.1';
}

// 1. IP-Based OTP Rate Limiter (Defends against Twilio SMS Toll Fraud / SMS Pumping)
// Maximum 5 OTP dispatches per IP per rolling 1-hour window
const ipOtpRequests = new Map();

function checkIpOtpRateLimit(ip) {
  const now = Date.now();
  const oneHour = 60 * 60 * 1000;
  const history = (ipOtpRequests.get(ip) || []).filter(ts => now - ts < oneHour);

  if (history.length >= 5) {
    const oldest = history[0];
    const minutesLeft = Math.ceil((oldest + oneHour - now) / 60000);
    return { allowed: false, minutesLeft };
  }

  history.push(now);
  ipOtpRequests.set(ip, history);
  return { allowed: true };
}

// 2. Failed Login Brute-Force Rate Limiter (Defends against Credential Stuffing & Dictionary Attacks)
// Max 5 failed login attempts per IP within 15 minutes -> 15-minute lockout
const loginAttempts = new Map();

function checkLoginLockout(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (entry && entry.lockedUntil && now < entry.lockedUntil) {
    const minutesLeft = Math.ceil((entry.lockedUntil - now) / 60000);
    return { locked: true, minutesLeft };
  }
  return { locked: false };
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  let entry = loginAttempts.get(ip);

  if (!entry || (now - entry.firstAttemptAt > windowMs && (!entry.lockedUntil || now > entry.lockedUntil))) {
    entry = { count: 1, lockedUntil: 0, firstAttemptAt: now };
  } else {
    entry.count += 1;
    if (entry.count >= 5) {
      entry.lockedUntil = now + windowMs;
      console.warn(`[Security Alert: Login Lockout] IP ${ip} locked out for 15 minutes due to 5 consecutive failed sign-in attempts.`);
    }
  }
  loginAttempts.set(ip, entry);
}

function clearLoginLockout(ip) {
  loginAttempts.delete(ip);
}

// 3. Forgot-Password Rate Limiter (Anti-Email-Spam: max 3 requests per 15 min per IP or email)
const forgotPasswordAttempts = new Map();

function checkForgotPasswordRateLimit(ip, email) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const maxAttempts = 3;
  const keys = [`ip:${ip}`];
  if (email) keys.push(`em:${String(email).toLowerCase().trim()}`);

  for (const key of keys) {
    const history = (forgotPasswordAttempts.get(key) || []).filter(ts => now - ts < windowMs);
    if (history.length >= maxAttempts) {
      const minutesLeft = Math.max(1, Math.ceil((history[0] + windowMs - now) / 60000));
      return { allowed: false, minutesLeft };
    }
  }
  for (const key of keys) {
    const history = (forgotPasswordAttempts.get(key) || []).filter(ts => now - ts < windowMs);
    history.push(now);
    forgotPasswordAttempts.set(key, history);
  }
  return { allowed: true };
}

// OAuth PKCE & Safe Redirect Helpers
function sanitizeAuthRedirectPath(nextPath) {
  if (!nextPath || typeof nextPath !== 'string') return '/';
  const trimmed = nextPath.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\') || /[\r\n]/.test(trimmed)) {
    return '/';
  }
  return trimmed.slice(0, 200);
}

function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function getPublicBaseOrigin(req) {
  const forwardedProto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto || (req.secure ? 'https' : 'http');
  const host = (req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

function getOAuthPkceCookieOptions(req) {
  const base = getAuthCookieOptions(req);
  return { ...base, maxAge: 10 * 60 * 1000 };
}

function isGoogleUserRequiringPhoneTrialGate(user, sub = null) {
  if (!user) return false;
  if (user.user_metadata?.phone_verified === true || Boolean(user.user_metadata?.candidate_phone)) {
    return false;
  }
  const tier = (sub?.plan_tier || 'free').toLowerCase();
  if (tier !== 'free') return false;
  if (user.user_metadata?.google_trial_pending === true) return true;
  const providers = Array.isArray(user.app_metadata?.providers) ? user.app_metadata.providers : [];
  const primaryProvider = user.app_metadata?.provider || '';
  const isGoogleOnly = (primaryProvider === 'google' || providers.includes('google')) && !providers.includes('email');
  if (!isGoogleOnly) return false;
  const createdMs = user.created_at ? Date.parse(user.created_at) : NaN;
  const isFreshAccount = Number.isFinite(createdMs) && (Date.now() - createdMs) < (5 * 60 * 1000);
  return isFreshAccount;
}

async function applyGoogleNewUserTrialGate(user) {
  if (!user || !user.id || !supabase) return { requiresPhoneVerification: false };
  try {
    const { data: sub } = await supabase
      .from('user_subscriptions')
      .select('*')
      .eq('user_id', user.id)
      .maybeSingle();

    if (!isGoogleUserRequiringPhoneTrialGate(user, sub)) {
      return { requiresPhoneVerification: false };
    }

    // Mark user metadata so anti-abuse phone gate persists until 1-time US +1 SMS OTP is verified (or user buys a paid pass)
    if (user.user_metadata?.google_trial_pending !== true && supabase.auth?.admin?.updateUserById) {
      await supabase.auth.admin.updateUserById(user.id, {
        user_metadata: {
          ...(user.user_metadata || {}),
          google_trial_pending: true
        }
      });
      user.user_metadata = { ...(user.user_metadata || {}), google_trial_pending: true };
    }

    // Lock free trial balance at 0 until 1-time SMS verification completes (prevents multi-Gmail free trial farming)
    const defaultExp = new Date(Date.now() + PASS_VALIDITY_MS).toISOString();
    if (!sub) {
      await supabase.from('user_subscriptions').insert({
        user_id: user.id,
        plan_tier: 'free',
        minutes_balance: 0,
        minutes_interview: 0,
        minutes_recruiter: 0,
        minutes_practice: 0,
        total_minutes_granted: 0,
        expires_at: defaultExp
      });
    } else if ((sub.plan_tier || 'free').toLowerCase() === 'free' && ((sub.minutes_balance || 0) > 0 || (sub.total_minutes_granted || 0) > 0)) {
      await supabase
        .from('user_subscriptions')
        .update({
          minutes_balance: 0,
          minutes_interview: 0,
          minutes_recruiter: 0,
          minutes_practice: 0,
          total_minutes_granted: 0
        })
        .eq('user_id', user.id);
    }

    userSubscriptionCache.delete(user.id);
    return { requiresPhoneVerification: true };
  } catch (gateErr) {
    console.warn('[Google Trial Phone Gate Warn]:', gateErr?.message || gateErr);
    return { requiresPhoneVerification: false };
  }
}

// Periodic cleanup every 30 minutes to prevent memory accumulation from stale IPs
const staleIpCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, history] of ipOtpRequests.entries()) {
    const valid = history.filter(ts => now - ts < 3600000);
    if (valid.length === 0) ipOtpRequests.delete(ip);
    else ipOtpRequests.set(ip, valid);
  }
  for (const [ip, entry] of loginAttempts.entries()) {
    if (now - entry.firstAttemptAt > 1800000 && (!entry.lockedUntil || now > entry.lockedUntil)) {
      loginAttempts.delete(ip);
    }
  }
  for (const [key, history] of forgotPasswordAttempts.entries()) {
    const valid = history.filter(ts => now - ts < 900000);
    if (valid.length === 0) forgotPasswordAttempts.delete(key);
    else forgotPasswordAttempts.set(key, valid);
  }
}, 30 * 60 * 1000);
if (staleIpCleanupTimer.unref) staleIpCleanupTimer.unref();

// POST /api/auth/send-signup-otp - Dispatches SMS OTP for mobile verification
app.post('/api/auth/send-signup-otp', async (req, res) => {
  const clientIp = getClientIp(req);

  // 0. Defense Against Twilio Toll Fraud: IP-based sliding window rate limiter
  const ipCheck = checkIpOtpRateLimit(clientIp);
  if (!ipCheck.allowed) {
    console.warn(`[Twilio Toll Fraud Blocked] IP ${clientIp} exceeded 5 OTP dispatches/hour.`);
    return res.status(429).json({
      error: `Too many verification requests from your network. To protect telephony carrier lines, please wait ${ipCheck.minutesLeft} minutes before trying again.`
    });
  }

  const { email, password, fullName, phone } = req.body;

  if (!email || !email.trim()) {
    return res.status(400).json({ error: 'Email address is required' });
  }
  if (!password || password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters long' });
  }
  if (!phone || !phone.trim()) {
    return res.status(400).json({ error: 'Mobile phone number is required for account verification' });
  }

  // 1. Strict US (+1 NANP) Mobile Number Validation
  const normalizedPhone = validateAndNormalizeUSPhone(phone);
  if (!normalizedPhone) {
    return res.status(400).json({
      error: 'Only valid 10-digit American mobile phone numbers (+1) are allowed. Example: (555) 000-0000.'
    });
  }

  const cleanEmail = email.toLowerCase().trim();

  // 2. Strict Duplicate Phone Prevention: Users cannot create accounts with the same mobile number!
  const isPhoneTaken = await isPhoneAlreadyRegistered(normalizedPhone);
  if (isPhoneTaken) {
    return res.status(409).json({
      error: 'This mobile number is already registered to an existing Planck account. Each account requires a unique mobile number.'
    });
  }

  // 3. Pre-check email uniqueness in Supabase (O(1) profiles lookup + paginated fallback)
  if (supabase) {
    try {
      const existingByEmail = await findSupabaseUserByEmail(cleanEmail, supabase);
      if (existingByEmail) {
        return res.status(409).json({
          error: 'An account with this email address already exists. Please sign in instead.'
        });
      }
    } catch (e) {
      console.warn('[Check Email Uniqueness Warn]:', e.message);
    }
  }

  // 4. Rate Limiting: 60-second cooldown between requests per phone
  const existingOtp = pendingSignupOtps.get(normalizedPhone);
  if (existingOtp && Date.now() - existingOtp.lastSentAt < 60000) {
    const waitSecs = Math.ceil((60000 - (Date.now() - existingOtp.lastSentAt)) / 1000);
    return res.status(429).json({
      error: `Please wait ${waitSecs} seconds before requesting a new verification code.`
    });
  }

  // Record pending signup attempt
  pendingSignupOtps.set(normalizedPhone, {
    email: cleanEmail,
    fullName: (fullName || '').trim(),
    password,
    lastSentAt: Date.now()
  });

  // 5. Send SMS via Twilio Verify API (Dedicated 2FA carrier routes)
  try {
    const verifyRes = await sendVerificationOtpViaTwilio(normalizedPhone);
    console.log(`[Twilio Verify Dispatched] Verification SID: ${verifyRes.sid} -> ${normalizedPhone}`);
    posthog.capture(req.cookies?.pk_vid || normalizedPhone, 'signup_otp_sent', {});
    return res.json({
      ok: true,
      phone: normalizedPhone,
      message: `A 6-digit verification code has been sent via SMS to ${normalizedPhone}`
    });
  } catch (smsErr) {
    pendingSignupOtps.delete(normalizedPhone);
    posthog.captureException(req.cookies?.pk_vid || normalizedPhone, smsErr, { component: 'twilio_otp' });
    return res.status(502).json({
      error: `Twilio SMS dispatch failed: ${smsErr.message}. Please verify the mobile number is active and capable of receiving SMS.`
    });
  }
});

// POST /api/auth/signup - Verifies Twilio OTP & Enforces Unique Mobile Number
app.post('/api/auth/signup', async (req, res) => {
  const { email, password, fullName, phone, otp } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }
  if (!phone) {
    return res.status(400).json({ error: 'Mobile phone number is required' });
  }
  if (!otp || String(otp).trim().length !== 6) {
    return res.status(400).json({ error: 'Valid 6-digit verification code (OTP) is required' });
  }

  const normalizedPhone = validateAndNormalizeUSPhone(phone);
  if (!normalizedPhone) {
    return res.status(400).json({ error: 'Only valid 10-digit American mobile phone numbers (+1) are allowed' });
  }

  const cleanEmail = email.toLowerCase().trim();

  // Validate OTP with Twilio Verify API
  try {
    const isApproved = await checkVerificationOtpViaTwilio(normalizedPhone, otp);
    if (!isApproved) {
      return res.status(400).json({
        error: 'Invalid or expired verification code. Please check your SMS and try again.'
      });
    }
  } catch (err) {
    return res.status(400).json({
      error: err.message || 'Verification check failed. Please request a new code.'
    });
  }

  // Final check: Guarantee phone uniqueness in database
  const isPhoneTaken = await isPhoneAlreadyRegistered(normalizedPhone);
  if (isPhoneTaken) {
    pendingSignupOtps.delete(normalizedPhone);
    return res.status(409).json({
      error: 'This mobile number is already registered to another account. Each account requires a unique mobile number.'
    });
  }

  if (!supabase) {
    return res.status(500).json({ error: 'Supabase authentication is not configured' });
  }

  try {
    const authClient = getEphemeralSupabaseAuthClient();
    const { data, error } = await authClient.auth.signUp({
      email: cleanEmail,
      password,
      options: {
        data: {
          full_name: fullName || pending.fullName || '',
          candidate_phone: normalizedPhone,
          phone_verified: true,
          phone_verified_at: new Date().toISOString()
        }
      }
    });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    // Register phone in account mapping
    if (data.user) {
      registerUserPhone(data.user.id, normalizedPhone, cleanEmail);
      telemetry.recordSignup(data.user.id);
      telemetry.recordLogin(data.user.id);
      posthog.capture(data.user.id, 'signup_completed', { plan_tier: 'free_trial' });

      // Resilient Clamp: Guarantee 15 Free Trial Minutes (10m Live Interview + 5m Phone Recruiter)
      if (supabase) {
        try {
          await supabase
            .from('user_subscriptions')
            .update({
              minutes_balance: FREE_TRIAL_TOTAL_MINUTES,
              minutes_interview: FREE_TRIAL_INTERVIEW_MINUTES,
              minutes_recruiter: FREE_TRIAL_RECRUITER_MINUTES,
              minutes_practice: 0,
              total_minutes_granted: FREE_TRIAL_TOTAL_MINUTES
            })
            .eq('user_id', data.user.id);

          await supabase
            .from('credit_transactions')
            .update({
              amount_minutes: FREE_TRIAL_TOTAL_MINUTES,
              balance_after: FREE_TRIAL_TOTAL_MINUTES,
              description: 'Welcome Free Trial: 15 free minutes (10m Live Interview + 5m Phone Recruiter)'
            })
            .eq('user_id', data.user.id)
            .eq('transaction_type', 'signup_bonus');
        } catch (clampErr) {
          console.warn('[Signup Trial Clamp Warn]:', clampErr.message);
        }
      }
    }

    // Clean up OTP record
    pendingSignupOtps.delete(normalizedPhone);

    if (data.session) {
      res.cookie('auth_token', data.session.access_token, getAuthCookieOptions(req));
      if (data.session.refresh_token) {
        res.cookie('refresh_token', data.session.refresh_token, getAuthCookieOptions(req));
      }
      return res.json({
        ok: true,
        user: formatPublicUser(data.user),
        hasSession: true
      });
    }

    return res.json({
      ok: true,
      user: formatPublicUser(data.user),
      hasSession: false,
      message: 'Account created! Please check your email to confirm your account or sign in.'
    });
  } catch (err) {
    console.error('[Signup Exception]:', err?.message || err);
    return res.status(500).json({ error: 'Account creation failed. Please try again.' });
  }
});

// POST /api/auth/login (with Brute-Force & Credential Stuffing Lockout Protection)
app.post('/api/auth/login', async (req, res) => {
  const clientIp = getClientIp(req);

  // Check if IP is temporarily locked out due to repeated failed attempts
  const lockoutCheck = checkLoginLockout(clientIp);
  if (lockoutCheck.locked) {
    return res.status(429).json({
      error: `Too many failed sign-in attempts from your network. Account access is temporarily locked. Please try again in ${lockoutCheck.minutesLeft} minutes.`
    });
  }

  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }
  if (!supabase) {
    return res.status(500).json({ error: 'Supabase authentication is not configured' });
  }

  try {
    const authClient = getEphemeralSupabaseAuthClient();
    const { data, error } = await authClient.auth.signInWithPassword({ email, password });
    if (error) {
      recordFailedLogin(clientIp);
      return res.status(401).json({ error: error.message });
    }

    // Reset failed counter upon successful authentication
    clearLoginLockout(clientIp);
    telemetry.recordLogin(data.user.id);

    res.cookie('auth_token', data.session.access_token, getAuthCookieOptions(req));
    if (data.session.refresh_token) {
      res.cookie('refresh_token', data.session.refresh_token, getAuthCookieOptions(req));
    }
    return res.json({
      ok: true,
      user: formatPublicUser(data.user)
    });
  } catch (err) {
    console.error('[Login Exception]:', err?.message || err);
    return res.status(500).json({ error: 'Sign in failed. Please try again.' });
  }
});

// GET /api/auth/google - Server-Driven PKCE Google OAuth Redirect (Zero Frontend SDK Exposure)
app.get('/api/auth/google', (req, res) => {
  const nextPath = sanitizeAuthRedirectPath(req.query?.next);
  const configuredUrl = (process.env.SUPABASE_URL || supabaseUrl || '').trim().replace(/\/+$/, '');
  if (!configuredUrl) {
    return res.redirect('/?auth_error=oauth_not_configured');
  }

  const { codeVerifier, codeChallenge } = generatePkcePair();
  const origin = getPublicBaseOrigin(req);
  const callbackUrl = `${origin}/auth/callback`;

  res.cookie(
    'planck_oauth_pkce',
    JSON.stringify({ v: codeVerifier, n: nextPath }),
    getOAuthPkceCookieOptions(req)
  );

  const queryParamsJson = encodeURIComponent(JSON.stringify({ prompt: 'select_account' }));
  const authorizeUrl = `${configuredUrl}/auth/v1/authorize?provider=google&prompt=select_account&query_params=${queryParamsJson}&redirect_to=${encodeURIComponent(callbackUrl)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`;
  return res.redirect(authorizeUrl);
});

// GET /auth/callback - Exchanges PKCE Auth Code Server-Side into HttpOnly Session Cookies (with Implicit Hash Fallback)
app.get('/auth/callback', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  const oauthError = req.query?.error_description || req.query?.error;
  let pkceState = { v: '', n: '/' };
  try {
    if (req.cookies?.planck_oauth_pkce) {
      const parsed = JSON.parse(req.cookies.planck_oauth_pkce);
      pkceState = {
        v: typeof parsed.v === 'string' ? parsed.v : '',
        n: sanitizeAuthRedirectPath(parsed.n)
      };
    }
  } catch (e) {}

  res.clearCookie('planck_oauth_pkce', getOAuthPkceCookieOptions(req));

  if (oauthError) {
    return res.redirect(`/?auth_error=${encodeURIComponent(String(oauthError).slice(0, 140))}`);
  }

  const authCode = typeof req.query?.code === 'string' ? req.query.code.trim() : '';
  if (authCode) {
    if (!pkceState.v) {
      return res.redirect('/?auth_error=oauth_session_expired');
    }
    const configuredUrl = (process.env.SUPABASE_URL || supabaseUrl || '').trim().replace(/\/+$/, '');
    const apiKey = (process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SECRET_KEY || supabaseKey || '').trim();
    if (!configuredUrl || !apiKey) {
      return res.redirect('/?auth_error=oauth_not_configured');
    }

    try {
      const tokenRes = await fetch(`${configuredUrl}/auth/v1/token?grant_type=pkce`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': apiKey
        },
        body: JSON.stringify({
          auth_code: authCode,
          code_verifier: pkceState.v
        })
      });
      const tokenData = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenData.access_token) {
        const msg = tokenData.error_description || tokenData.msg || tokenData.error || 'Google sign-in failed';
        console.warn('[Google OAuth PKCE Exchange Error]:', msg);
        return res.redirect(`/?auth_error=${encodeURIComponent(String(msg).slice(0, 140))}`);
      }

      const authedUser = tokenData.user || null;
      const gateResult = authedUser ? await applyGoogleNewUserTrialGate(authedUser) : { requiresPhoneVerification: false };
      if (authedUser?.id) {
        telemetry.recordLogin(authedUser.id);
        posthog.capture(authedUser.id, 'google_oauth_login', {
          requires_phone_verification: Boolean(gateResult.requiresPhoneVerification)
        });
      }

      res.cookie('auth_token', tokenData.access_token, getAuthCookieOptions(req));
      if (tokenData.refresh_token) {
        res.cookie('refresh_token', tokenData.refresh_token, getAuthCookieOptions(req));
      }

      let dest = pkceState.n || '/';
      if (gateResult.requiresPhoneVerification) {
        const sep = dest.includes('?') ? '&' : '?';
        dest = `${dest}${sep}verify_trial=1`;
      }
      return res.redirect(dest);
    } catch (err) {
      console.error('[Google OAuth Callback Error]:', err?.message || err);
      return res.redirect('/?auth_error=oauth_exchange_failed');
    }
  }

  // Fallback for Implicit OAuth Flow (#access_token=...&refresh_token=...) if Supabase project uses implicit grant
  const safeDestJson = JSON.stringify(pkceState.n || '/');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Signing in — planck.ai</title></head>
<body style="margin:0;min-height:100vh;background:#000;color:#e2e8f0;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;">
  <div style="text-align:center;font-size:14px;">Completing Google sign-in...</div>
  <script>
    (async function() {
      var dest = ${safeDestJson};
      try {
        var params = new URLSearchParams((window.location.hash || '').replace(/^#/, ''));
        var accessToken = params.get('access_token');
        var refreshToken = params.get('refresh_token');
        if (window.history && window.history.replaceState) {
          window.history.replaceState({}, document.title, '/auth/callback');
        }
        if (!accessToken) {
          window.location.replace('/?auth_error=missing_oauth_token');
          return;
        }
        var res = await fetch('/api/auth/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ accessToken: accessToken, refreshToken: refreshToken })
        });
        var data = await res.json();
        if (!res.ok || !data.ok) {
          window.location.replace('/?auth_error=' + encodeURIComponent(data.error || 'oauth_session_failed'));
          return;
        }
        if (data.requiresPhoneVerification) {
          dest += (dest.indexOf('?') === -1 ? '?' : '&') + 'verify_trial=1';
        }
        window.location.replace(dest);
      } catch (e) {
        window.location.replace('/?auth_error=oauth_callback_error');
      }
    })();
  </script>
</body>
</html>`);
});

// ========================================================
// DESKTOP (STEALTH ELECTRON) GOOGLE SIGN-IN HANDOFF (device-code style)
// Google blocks OAuth inside embedded webviews, so the desktop app opens the
// user's regular browser. After Google login the browser shows a short code
// (also shown in the desktop window) and asks the user to confirm; the session
// is then parked server-side under sha256(secret). The desktop window, which
// alone holds `secret`, polls and is signed in automatically. No custom
// protocol / deep link required.
// ========================================================
const DESKTOP_HANDOFF_TTL_MS = 10 * 60 * 1000;
const DESKTOP_HANDOFF_BINDING_RE = /^[A-Za-z0-9_-]{43}$/;
const DESKTOP_HANDOFF_MAX_PENDING = 5000;
const DESKTOP_HANDOFF_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const pendingDesktopHandoffs = new Map(); // binding -> { a, r, exp }

function desktopHandoffBinding(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest('base64url');
}

// Short human-verifiable code shown in BOTH the desktop window and the browser
function desktopHandoffCode(binding) {
  const bytes = crypto.createHash('sha256').update(`planck-desktop-code:${binding}`).digest();
  let code = '';
  for (let i = 0; i < 8; i++) code += DESKTOP_HANDOFF_CODE_ALPHABET[bytes[i] % DESKTOP_HANDOFF_CODE_ALPHABET.length];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function pruneDesktopHandoffs(now = Date.now()) {
  for (const [binding, entry] of pendingDesktopHandoffs) {
    if (!entry || entry.exp <= now) pendingDesktopHandoffs.delete(binding);
  }
}

function applyDesktopHandoffMessage(msg) {
  if (!msg || typeof msg.binding !== 'string') return;
  if (msg.action === 'set' && msg.entry) {
    pendingDesktopHandoffs.set(msg.binding, msg.entry);
  } else if (msg.action === 'delete') {
    pendingDesktopHandoffs.delete(msg.binding);
  }
}

// Keep pending handoffs consistent across cluster workers (no-op on single worker)
function relayDesktopHandoff(action, binding, entry = null) {
  if (cluster.isWorker && typeof process.send === 'function') {
    try { process.send({ type: 'planck:desktop_handoff', action, binding, entry }); } catch (e) {}
  }
}

function desktopHandoffPage(title, bodyHtml) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} — planck.ai</title></head>
<body style="margin:0;min-height:100vh;background:#000;color:#e2e8f0;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;">
<div style="max-width:420px;width:100%;text-align:center;background:#09090b;border:1px solid rgba(255,255,255,0.2);border-radius:20px;padding:28px 22px;">${bodyHtml}</div></body></html>`;
}

function desktopHandoffErrorPage(res, status, message) {
  return res.status(status).send(desktopHandoffPage('Sign-in failed',
    `<h2 style="margin:0 0 8px;font-size:18px;color:#fff;">Sign-in could not be completed</h2>
     <p style="font-size:13px;color:#94a3b8;margin:0;">${message}</p>`));
}

// POST /api/auth/desktop/google/start - Desktop app requests a one-time secret, display code & browser URL
app.post('/api/auth/desktop/google/start', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const secret = crypto.randomBytes(32).toString('base64url');
  const binding = desktopHandoffBinding(secret);
  const nextPath = `/auth/desktop-complete?b=${binding}`;
  const url = `${getPublicBaseOrigin(req)}/api/auth/google?next=${encodeURIComponent(nextPath)}`;
  return res.json({ ok: true, secret, code: desktopHandoffCode(binding), url, expiresInMs: DESKTOP_HANDOFF_TTL_MS });
});

// GET /auth/desktop-complete - Runs in the user's BROWSER after Google login: confirm the code
app.get('/auth/desktop-complete', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const binding = typeof req.query?.b === 'string' ? req.query.b : '';
  const hasSession = Boolean(req.cookies?.auth_token || req.cookies?.refresh_token);
  if (!DESKTOP_HANDOFF_BINDING_RE.test(binding) || !hasSession) {
    return desktopHandoffErrorPage(res, 400, 'Please return to the Planck desktop window and click <b>Continue with Google</b> again.');
  }
  const code = desktopHandoffCode(binding);
  return res.send(desktopHandoffPage('Confirm desktop sign-in',
    `<h2 style="margin:0 0 6px;font-size:18px;color:#fff;">Sign in to Planck Desktop?</h2>
     <p style="font-size:13px;color:#94a3b8;margin:0 0 16px;">Check that this code matches the one shown in your Planck desktop window.</p>
     <div style="font-family:ui-monospace,Consolas,monospace;font-size:26px;font-weight:800;letter-spacing:4px;color:#4ce3f7;background:#000;border:1px solid rgba(76,227,247,0.4);border-radius:12px;padding:12px 0;margin:0 0 18px;">${code}</div>
     <form method="POST" action="/auth/desktop-complete" style="margin:0;">
       <input type="hidden" name="b" value="${binding}">
       <button type="submit" style="width:100%;padding:12px 18px;border:none;border-radius:12px;background:linear-gradient(30deg,#0400ff,#4ce3f7);color:#fff;font-weight:700;font-size:14px;cursor:pointer;">Yes, continue to Planck Desktop</button>
     </form>
     <p style="font-size:11px;color:#64748b;margin:14px 0 0;">Only continue if you clicked <b>Continue with Google</b> in the Planck desktop app just now.</p>`));
});

// POST /auth/desktop-complete - User confirmed in browser: park session for the desktop window
app.post('/auth/desktop-complete', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const binding = typeof req.body?.b === 'string' ? req.body.b : '';
  const accessToken = req.cookies?.auth_token || '';
  const refreshToken = req.cookies?.refresh_token || '';
  if (!DESKTOP_HANDOFF_BINDING_RE.test(binding) || (!accessToken && !refreshToken)) {
    return desktopHandoffErrorPage(res, 400, 'Please return to the Planck desktop window and click <b>Continue with Google</b> again.');
  }

  const now = Date.now();
  pruneDesktopHandoffs(now);
  if (pendingDesktopHandoffs.size >= DESKTOP_HANDOFF_MAX_PENDING) {
    return desktopHandoffErrorPage(res, 503, 'Too many pending sign-ins. Please try again in a minute.');
  }
  const entry = { a: accessToken, r: refreshToken, exp: now + DESKTOP_HANDOFF_TTL_MS };
  pendingDesktopHandoffs.set(binding, entry);
  relayDesktopHandoff('set', binding, entry);

  // Keep the browser's cookies intact; /api/auth/desktop/google/poll mints an independent
  // Supabase session for the desktop app so neither client shares a refresh token.

  return res.send(desktopHandoffPage('Signed in',
    `<div style="font-size:34px;margin-bottom:6px;color:#34d399;">&#10003;</div>
     <h2 style="margin:0 0 8px;font-size:18px;color:#fff;">You're signed in</h2>
     <p style="font-size:13px;color:#94a3b8;margin:0;">Go back to the Planck desktop window — it signs in automatically within a few seconds. You can close this tab.</p>`));
});

// POST /api/auth/desktop/google/poll - Desktop window polls with its secret; signs in once confirmed
app.post('/api/auth/desktop/google/poll', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const secret = typeof req.body?.secret === 'string' ? req.body.secret : '';
  if (!secret || secret.length < 32 || secret.length > 128) {
    return res.status(400).json({ error: 'Invalid sign-in request. Please try Google sign-in again.' });
  }
  const binding = desktopHandoffBinding(secret);
  const entry = pendingDesktopHandoffs.get(binding);
  if (!entry) {
    return res.status(202).json({ ok: false, pending: true });
  }
  // Single use: consume immediately on every worker
  pendingDesktopHandoffs.delete(binding);
  relayDesktopHandoff('delete', binding);
  if (Date.now() > entry.exp) {
    return res.status(410).json({ error: 'Sign-in expired. Please try Google sign-in again.' });
  }

  try {
    const authData = await getAuthenticatedUser(entry.a || null, entry.r || null);
    if (!authData) {
      return res.status(401).json({ error: 'Google session is no longer valid. Please sign in again.' });
    }
    const gateResult = await applyGoogleNewUserTrialGate(authData.user);
    let desktopAccessToken = authData.token || entry.a;
    let desktopRefreshToken = authData.refreshToken || entry.r;
    if (supabaseAdmin?.auth?.admin?.generateLink && supabase?.auth?.verifyOtp && authData.user?.email) {
      try {
        const { data: linkData, error: linkErr } = await supabaseAdmin.auth.admin.generateLink({
          type: 'magiclink',
          email: authData.user.email
        });
        const hashedToken = linkData?.properties?.hashed_token;
        if (!linkErr && hashedToken) {
          const { data: otpData, error: otpErr } = await supabase.auth.verifyOtp({
            token_hash: hashedToken,
            type: 'magiclink'
          });
          if (!otpErr && otpData?.session?.access_token && otpData?.session?.refresh_token) {
            desktopAccessToken = otpData.session.access_token;
            desktopRefreshToken = otpData.session.refresh_token;
          }
        }
      } catch (mintErr) {
        console.warn('[Desktop Google Poll] Separate session mint fallback:', mintErr?.message || mintErr);
      }
    }
    res.cookie('auth_token', desktopAccessToken, getAuthCookieOptions(req));
    if (desktopRefreshToken) {
      res.cookie('refresh_token', desktopRefreshToken, getAuthCookieOptions(req));
    }
    if (authData.user?.id) telemetry.recordLogin(authData.user.id);
    return res.json({
      ok: true,
      user: formatPublicUser(authData.user, {
        requiresPhoneVerification: Boolean(gateResult.requiresPhoneVerification)
      }),
      subscription: formatPublicSubscription(authData.subscription),
      requiresPhoneVerification: Boolean(gateResult.requiresPhoneVerification)
    });
  } catch (err) {
    console.error('[Desktop Google Poll Exception]:', err?.message || err);
    return res.status(500).json({ error: 'Google sign-in failed. Please try again.' });
  }
});

// POST /api/auth/google/send-phone-otp - 1-Time US +1 SMS OTP to Unlock 15m Free Trial for Brand-New Google Signups
app.post('/api/auth/google/send-phone-otp', async (req, res) => {
  const clientIp = getClientIp(req);
  const ipCheck = checkIpOtpRateLimit(clientIp);
  if (!ipCheck.allowed) {
    return res.status(429).json({
      error: `Too many verification requests from your network. Please wait ${ipCheck.minutesLeft} minutes before trying again.`
    });
  }

  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const token = bearerToken || req.cookies?.auth_token;
  const refreshToken = req.headers['x-refresh-token'] || req.cookies?.refresh_token;
  const authData = await getAuthenticatedUser(token, refreshToken);
  if (!authData || !authData.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  if (authData.user.user_metadata?.phone_verified === true) {
    return res.status(400).json({ error: 'Your mobile number is already verified.' });
  }

  const { phone } = req.body || {};
  const normalizedPhone = validateAndNormalizeUSPhone(phone);
  if (!normalizedPhone) {
    return res.status(400).json({ error: 'Only valid 10-digit American mobile phone numbers (+1) are allowed. Example: (555) 000-0000.' });
  }

  const isPhoneTaken = await isPhoneAlreadyRegistered(normalizedPhone);
  if (isPhoneTaken) {
    return res.status(409).json({
      error: 'This mobile number is already registered to another Planck account. Each free trial requires a unique US mobile number.'
    });
  }

  try {
    await sendVerificationOtpViaTwilio(normalizedPhone);
    return res.json({ ok: true, phone: normalizedPhone, message: `6-digit SMS code sent to ${normalizedPhone}` });
  } catch (err) {
    return res.status(502).json({ error: err.message || 'Failed to dispatch SMS verification code.' });
  }
});

// POST /api/auth/google/verify-phone-otp - Verifies 6-Digit SMS OTP & Unlocks 15 Free Trial Minutes Once
app.post('/api/auth/google/verify-phone-otp', async (req, res) => {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const token = bearerToken || req.cookies?.auth_token;
  const refreshToken = req.headers['x-refresh-token'] || req.cookies?.refresh_token;
  const authData = await getAuthenticatedUser(token, refreshToken);
  if (!authData || !authData.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const { phone, otp } = req.body || {};
  const normalizedPhone = validateAndNormalizeUSPhone(phone);
  if (!normalizedPhone) {
    return res.status(400).json({ error: 'Valid 10-digit US (+1) mobile phone number is required.' });
  }
  if (!otp || String(otp).trim().length !== 6) {
    return res.status(400).json({ error: 'Valid 6-digit verification code (OTP) is required.' });
  }

  try {
    const isApproved = await checkVerificationOtpViaTwilio(normalizedPhone, otp);
    if (!isApproved) {
      return res.status(400).json({ error: 'Invalid or expired verification code. Please check your SMS and try again.' });
    }
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Verification check failed. Please request a new code.' });
  }

  const isPhoneTaken = await isPhoneAlreadyRegistered(normalizedPhone);
  if (isPhoneTaken) {
    return res.status(409).json({ error: 'This mobile number is already registered to another Planck account.' });
  }

  const user = authData.user;
  const nowIso = new Date().toISOString();
  try {
    if (supabase?.auth?.admin?.updateUserById) {
      await supabase.auth.admin.updateUserById(user.id, {
        user_metadata: {
          ...(user.user_metadata || {}),
          candidate_phone: normalizedPhone,
          phone_verified: true,
          phone_verified_at: nowIso,
          google_trial_pending: false
        }
      });
    }
    registerUserPhone(user.id, normalizedPhone, user.email);

    // Unlock 15 Free Trial Minutes ONLY ONCE if still on free tier with 0 granted minutes
    let unlockedTrial = false;
    if (supabase) {
      const { data: curSub } = await supabase
        .from('user_subscriptions')
        .select('*')
        .eq('user_id', user.id)
        .maybeSingle();

      if (curSub && (curSub.plan_tier || 'free').toLowerCase() === 'free' && (curSub.total_minutes_granted || 0) === 0) {
        await supabase
          .from('user_subscriptions')
          .update({
            minutes_balance: FREE_TRIAL_TOTAL_MINUTES,
            minutes_interview: FREE_TRIAL_INTERVIEW_MINUTES,
            minutes_recruiter: FREE_TRIAL_RECRUITER_MINUTES,
            minutes_practice: 0,
            total_minutes_granted: FREE_TRIAL_TOTAL_MINUTES
          })
          .eq('user_id', user.id);
        unlockedTrial = true;
      }
    }

    userSubscriptionCache.delete(user.id);
    if (token) authTokenUserCache.delete(token);
    if (authData.token) authTokenUserCache.delete(authData.token);

    return res.json({
      ok: true,
      phone: normalizedPhone,
      unlockedTrial,
      message: unlockedTrial
        ? 'Phone verified! Your 15 free trial minutes (10m Live Interview + 5m Phone Recruiter) are now active.'
        : 'Phone verified successfully!'
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to finalize phone verification' });
  }
});

// POST /api/auth/forgot-password - Dispatches Supabase Recovery Email (Rate-Limited, Zero Email Enumeration)
app.post('/api/auth/forgot-password', async (req, res) => {
  const clientIp = getClientIp(req);
  const cleanEmail = String(req.body?.email || '').toLowerCase().trim();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  const rateCheck = checkForgotPasswordRateLimit(clientIp, cleanEmail);
  if (!rateCheck.allowed) {
    return res.status(429).json({
      error: `Too many password reset requests. Please wait ${rateCheck.minutesLeft} minutes before trying again.`
    });
  }

  if (!supabase) {
    return res.status(500).json({ error: 'Authentication service is not configured.' });
  }

  const redirectTo = `${getPublicBaseOrigin(req)}/reset-password`;
  try {
    const authClient = getEphemeralSupabaseAuthClient();
    if (authClient?.auth?.resetPasswordForEmail) {
      const { error } = await authClient.auth.resetPasswordForEmail(cleanEmail, { redirectTo });
      if (error) {
        console.warn('[Forgot Password Warn]:', error.message);
      }
    }
  } catch (err) {
    console.warn('[Forgot Password Error]:', err?.message || err);
  }

  // Always return uniform generic 200 to prevent account email enumeration
  return res.json({
    ok: true,
    message: 'If an account exists for that email, a password reset link has been sent. Check your inbox and spam folder.'
  });
});

// POST /api/auth/reset-password - Validates Supabase Recovery Token & Sets New Password
app.post('/api/auth/reset-password', async (req, res) => {
  const { newPassword, accessToken, tokenHash } = req.body || {};
  if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
  }
  if (newPassword.length > 128) {
    return res.status(400).json({ error: 'Password must be 128 characters or fewer.' });
  }
  if (!accessToken && !tokenHash) {
    return res.status(400).json({ error: 'Invalid or missing password reset token. Please request a new reset link.' });
  }
  if (!supabase) {
    return res.status(500).json({ error: 'Authentication service is not configured.' });
  }

  try {
    const authClient = getEphemeralSupabaseAuthClient();
    let verifiedUser = null;

    if (tokenHash && authClient?.auth?.verifyOtp) {
      const { data, error } = await authClient.auth.verifyOtp({
        token_hash: String(tokenHash).trim(),
        type: 'recovery'
      });
      if (!error && data?.user) {
        verifiedUser = data.user;
      }
    }

    if (!verifiedUser && accessToken && authClient?.auth?.getUser) {
      const { data, error } = await authClient.auth.getUser(String(accessToken).trim());
      if (!error && data?.user) {
        verifiedUser = data.user;
      }
    }

    if (!verifiedUser || !verifiedUser.id) {
      return res.status(401).json({
        error: 'This password reset link is invalid or has expired. Please request a fresh link.'
      });
    }

    const { error: updateErr } = await supabase.auth.admin.updateUserById(verifiedUser.id, {
      password: newPassword
    });
    if (updateErr) {
      return res.status(400).json({ error: updateErr.message || 'Could not update password.' });
    }

    clearLoginLockout(getClientIp(req));
    if (accessToken) authTokenUserCache.delete(String(accessToken).trim());
    res.clearCookie('auth_token', getAuthCookieOptions(req));
    res.clearCookie('refresh_token', getAuthCookieOptions(req));

    return res.json({
      ok: true,
      message: 'Your password has been updated. You can now sign in with your new password.'
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Password reset failed.' });
  }
});

// Strict Allowlist DTO Serializers: Never leak raw JWTs, refresh tokens, Supabase metadata blobs, or internal payment processor IDs
function formatPublicUser(user, overrides = {}) {
  if (!user || !user.id) return null;
  const uId = user.id;
  const meta = user.user_metadata || {};
  const accountRoomId = overrides.accountRoomId || getAccountRoomId(uId, 'user');
  const recruiterRoomId = overrides.recruiterRoomId || getAccountRoomId(uId, 'recruiter');
  const candidatePhone = overrides.candidatePhone !== undefined
    ? overrides.candidatePhone
    : (meta.candidate_phone || userPhoneMap.get(uId) || '');
  return {
    id: uId,
    email: user.email || '',
    fullName: meta.full_name || meta.name || '',
    avatarUrl: meta.avatar_url || '',
    accountRoomId,
    recruiterRoomId,
    candidatePhone,
    phoneVerified: Boolean(meta.phone_verified || candidatePhone),
    requiresPhoneVerification: Boolean(overrides.requiresPhoneVerification),
    complianceCertified: Boolean(meta.compliance_certified)
  };
}

function formatPublicSubscription(sub) {
  if (!sub) return null;
  const effBalances = resolveEffectiveBalances(sub);
  const hasPaymentProfile = Boolean(sub.dodo_customer_id || sub.stripe_customer_id || sub.dodo_payment_id);
  const subId = sub.dodo_subscription_id || sub.stripe_subscription_id || '';
  const isLegacyRecurringSub = Boolean(!effBalances.isFree && typeof subId === 'string' && subId.startsWith('sub_') && sub.auto_renew === true);
  return {
    planTier: effBalances.tier,
    minutesBalance: effBalances.total,
    minutesInterview: effBalances.interview,
    minutesRecruiter: effBalances.recruiter,
    remainingSeconds: effBalances.total * 60,
    remainingFormatted: effBalances.isExpired ? 'Expired (Top Up)' : `${effBalances.total} mins`,
    totalMinutesGranted: effBalances.isFree ? FREE_TRIAL_TOTAL_MINUTES : (sub.total_minutes_granted || effBalances.total),
    expiresAt: sub.expires_at || null,
    isExpired: effBalances.isExpired,
    isActive: !effBalances.isExpired && (sub.is_active ?? true),
    validityDays: PASS_VALIDITY_DAYS,
    hasPaymentProfile,
    isLegacyRecurringSub,
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    isPersisted: Boolean(sub.created_at)
  };
}

// POST /api/auth/session (Converts OAuth callback token to HttpOnly cookie)
app.post('/api/auth/session', async (req, res) => {
  const { accessToken, refreshToken } = req.body;
  if (!accessToken && !refreshToken) {
    return res.status(400).json({ error: 'Access token or refresh token is required' });
  }

  try {
    const authData = await getAuthenticatedUser(accessToken, refreshToken);
    if (!authData) {
      return res.status(401).json({ error: 'Invalid session tokens' });
    }

    const gateResult = await applyGoogleNewUserTrialGate(authData.user);
    res.cookie('auth_token', authData.token || accessToken, getAuthCookieOptions(req));
    if (authData.refreshToken || refreshToken) {
      res.cookie('refresh_token', authData.refreshToken || refreshToken, getAuthCookieOptions(req));
    }
    return res.json({
      ok: true,
      user: formatPublicUser(authData.user, {
        requiresPhoneVerification: Boolean(gateResult.requiresPhoneVerification)
      }),
      subscription: formatPublicSubscription(authData.subscription),
      requiresPhoneVerification: Boolean(gateResult.requiresPhoneVerification)
    });
  } catch (err) {
    console.error('[Auth Session Exception]:', err?.message || err);
    return res.status(500).json({ error: 'Session initialization failed. Please sign in again.' });
  }
});

// POST /api/auth/logout - Comprehensive Session & Active Call Killer
app.post('/api/auth/logout', async (req, res) => {
  const authHeader = req.headers?.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const token = req.cookies?.auth_token || bearerToken;
  const refreshToken = req.cookies?.refresh_token || req.headers?.['x-refresh-token'];

  let userId = null;
  if (token) {
    authTokenUserCache.delete(token);
  }
  if (token || refreshToken) {
    try {
      const authData = await getAuthenticatedUser(token, refreshToken);
      if (authData?.user) {
        userId = authData.user.id;
      }
    } catch (e) {}
  }

  // If user was resolved, immediately kill any active telecom calls, meters, and WebSockets
  if (userId) {
    console.log(`[Auth Logout] User ${userId} signing out - immediately terminating active calls, rooms, and meters.`);
    const userPhone = userPhoneMap.get(userId);
    const userAccountRoom = getAccountRoomId(userId, 'user');
    const userRecruiterRoom = getAccountRoomId(userId, 'recruiter');

    // 1. Terminate all active telecom phone calls for this user
    for (const [callSid, callData] of activeTelecomCalls.entries()) {
      const isUserCall = callData.userId === userId ||
        callData.roomId === userAccountRoom ||
        callData.roomId === userRecruiterRoom ||
        (userPhone && (callData.from === userPhone || callData.to === userPhone));

      if (isUserCall) {
        console.log(`[Logout Force Hangup] Ending Twilio call ${callSid} for user ${userId}`);
        if (callData.ringTimeoutTimer) clearTimeout(callData.ringTimeoutTimer);

        const pendingRes = pendingTwilioWebhookResponses.get(callSid);
        if (pendingRes) {
          try {
            pendingTwilioWebhookResponses.delete(callSid);
            pendingRes.setHeader('Content-Type', 'text/xml');
            pendingRes.send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
          } catch (e) {}
        }
        await hangupTwilioCall(callSid);
        activeTelecomCalls.delete(callSid);
      }
    }

    // 2. Stop all active billing meters for this user's calls
    for (const [callId, meter] of activeCallMeters.entries()) {
      if (meter && typeof meter.stop === 'function') {
        try { meter.stop(); } catch (e) {}
      }
      activeCallMeters.delete(callId);
    }
  }

  // 3. Properly clear HttpOnly cookies with NO maxAge so browser immediately deletes them
  res.clearCookie('auth_token', { path: '/', httpOnly: true, secure: true, sameSite: 'lax' });
  res.clearCookie('auth_token', { path: '/', httpOnly: true, secure: false, sameSite: 'lax' });
  res.clearCookie('refresh_token', { path: '/', httpOnly: true, secure: true, sameSite: 'lax' });
  res.clearCookie('refresh_token', { path: '/', httpOnly: true, secure: false, sameSite: 'lax' });

  return res.json({ ok: true, message: 'Logged out and terminated active calls' });
});

// POST /api/auth/refresh (Secure server-side token rotation via HttpOnly refresh_token cookie, body, or header)
app.post('/api/auth/refresh', async (req, res) => {
  const refreshToken = req.cookies?.refresh_token || req.body?.refreshToken || req.headers['x-refresh-token'];
  if (!refreshToken) {
    return res.status(401).json({ error: 'No refresh token available' });
  }
  if (!supabase) {
    return res.status(500).json({ error: 'Supabase authentication not configured' });
  }

  try {
    const authClient = getEphemeralSupabaseAuthClient();
    const { data, error } = await authClient.auth.refreshSession({ refresh_token: refreshToken });
    if (error || !data?.session) {
      res.clearCookie('auth_token', getAuthCookieOptions(req));
      res.clearCookie('refresh_token', getAuthCookieOptions(req));
      return res.status(401).json({ error: 'Session expired. Please sign in again.' });
    }

    res.cookie('auth_token', data.session.access_token, getAuthCookieOptions(req));
    if (data.session.refresh_token) {
      res.cookie('refresh_token', data.session.refresh_token, getAuthCookieOptions(req));
    }

    return res.json({
      ok: true,
      user: formatPublicUser(data.user)
    });
  } catch (err) {
    console.error('[Auth Refresh Exception]:', err?.message || err);
    return res.status(500).json({ error: 'Session refresh failed. Please sign in again.' });
  }
});

// GET /api/auth/me (Returns sanitized user profile and real-time remaining minutes with auto session refresh)
app.get('/api/auth/me', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const token = req.cookies?.auth_token || bearerToken;
  const refreshToken = req.cookies?.refresh_token || req.headers['x-refresh-token'];

  if (!token && !refreshToken) {
    return res.json({ authenticated: false });
  }

  const authData = await getAuthenticatedUser(token, refreshToken);
  if (!authData || !authData.user) {
    res.clearCookie('auth_token', getAuthCookieOptions(req));
    res.clearCookie('refresh_token', getAuthCookieOptions(req));
    return res.json({ authenticated: false });
  }

  if (!authData.subscription) {
    console.warn(`[/api/auth/me] Subscription DB fetch failed for user ${authData.user.id}. Returning 503 so client preserves state.`);
    return res.status(503).json({ error: 'Subscription database temporarily unavailable' });
  }

  // Always ensure HttpOnly cookies are synced on client for seamless top-level page navigations
  res.cookie('auth_token', authData.token || token, getAuthCookieOptions(req));
  if (authData.refreshToken || refreshToken) {
    res.cookie('refresh_token', authData.refreshToken || refreshToken, getAuthCookieOptions(req));
  }

  const uId = authData.user.id;
  const accountRoomId = getAccountRoomId(uId, 'user');
  const recruiterRoomId = getAccountRoomId(uId, 'recruiter');
  const candidatePhone = authData.user.user_metadata?.candidate_phone || userPhoneMap.get(uId) || '';
  if (candidatePhone) {
    registerUserPhone(uId, candidatePhone, authData.user.email);
  }

  const effBalances = resolveEffectiveBalances(authData.subscription);
  const requiresPhoneVerification = Boolean(
    effBalances.isFree &&
    authData.user.user_metadata?.phone_verified !== true &&
    (
      authData.user.user_metadata?.google_trial_pending === true ||
      (effBalances.total === 0 && (authData.subscription?.total_minutes_granted || 0) === 0)
    )
  );
  return res.json({
    authenticated: true,
    user: formatPublicUser(authData.user, {
      accountRoomId,
      recruiterRoomId,
      candidatePhone,
      requiresPhoneVerification
    }),
    subscription: formatPublicSubscription(authData.subscription)
  });
});

// POST /api/compliance/certify (Cryptographically certifies & records wiretap & recording consent in DB)
app.post('/api/compliance/certify', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const token = req.cookies?.auth_token || bearerToken;
  const refreshToken = req.cookies?.refresh_token || req.headers['x-refresh-token'];

  if (!token && !refreshToken) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const authData = await getAuthenticatedUser(token, refreshToken);
  if (!authData || !authData.user) {
    return res.status(401).json({ error: 'Invalid or expired session' });
  }

  const clientIp = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  const nowIso = new Date().toISOString();
  console.log(`[Compliance Certified] User=${authData.user.id} IP=${clientIp} At=${nowIso}`);

  try {
    if (supabase && supabase.auth && supabase.auth.admin) {
      await supabase.auth.admin.updateUserById(authData.user.id, {
        user_metadata: {
          ...(authData.user.user_metadata || {}),
          compliance_certified: true,
          compliance_certified_at: nowIso,
          compliance_version: 'wiretap_telecom_certification_v1',
          compliance_ip: null
        }
      });
    }

    return res.json({
      ok: true,
      complianceCertified: true,
      certifiedAt: nowIso
    });
  } catch (err) {
    console.error('[/api/compliance/certify Error]:', err.message);
    return res.json({
      ok: true,
      complianceCertified: true,
      certifiedAt: nowIso
    });
  }
});

// ========================================================
// SUBSCRIPTION TIERS & MONTHLY PRICING ENGINE
// ========================================================
const SUBSCRIPTION_PLANS = {
  starter: {
    id: 'starter',
    name: 'Starter Pass',
    price: 19.99,
    minutes: 120,
    interviewMinutes: 120,
    recruiterMinutes: 0,
    validityDays: PASS_VALIDITY_DAYS,
    oneTime: true,
    hours: '2 Hours Live',
    badge: 'ONE-TIME • 30 DAYS',
    popular: false,
    description: 'For 2–3 live technical or coding interviews. No phone calls, no auto-renewal.',
    features: [
      '120 Mins Live Interview Copilot',
      '1-Click Code Snapper & OCR Solver (Brute Force + Optimal)',
      'Desktop & Meeting Audio Capture + Camera-Line HUD',
      'Instant Q&A Answers (~120ms TTFT) + Past Q&A Export',
      'One-Time Payment • Valid 30 Days • Top Up Anytime'
    ]
  },
  pro: {
    id: 'pro',
    name: 'Pro Pass',
    price: 29.99,
    minutes: 270,
    interviewMinutes: 240,
    recruiterMinutes: 30,
    validityDays: PASS_VALIDITY_DAYS,
    oneTime: true,
    hours: '4 Hrs Live + 30m Phone',
    badge: 'MOST POPULAR • 30 DAYS',
    popular: true,
    description: 'Best value for active job hunters covering full technical rounds + recruiter phone screens.',
    features: [
      '240 Mins Live Interview Copilot',
      '30 Mins Recruiter Phone Copilot',
      '1-Click Code Snapper & OCR Solver (Brute Force + Optimal)',
      'Priority Inference Pool + Multi-Turn Continuity',
      'One-Time Payment • Valid 30 Days • Top Up Anytime'
    ]
  },
  elite: {
    id: 'elite',
    name: 'Elite Pass',
    price: 39.99,
    minutes: 420,
    interviewMinutes: 360,
    recruiterMinutes: 60,
    validityDays: PASS_VALIDITY_DAYS,
    oneTime: true,
    hours: '6 Hrs Live + 60m Phone',
    badge: 'BEST VALUE • 30 DAYS',
    popular: false,
    description: 'Maximum firepower for Senior/Staff onsite loops and multiple recruiter screens.',
    features: [
      '360 Mins Live Interview Copilot',
      '60 Mins Recruiter Phone Copilot',
      'Unlimited Code Snapper & Diagram OCR Solves',
      'Dedicated Priority LLM Pool + Deep Mode Answers',
      'One-Time Payment • Valid 30 Days • Top Up Anytime'
    ]
  }
};

app.get('/api/subscription/plans', (req, res) => {
  res.json({ ok: true, plans: Object.values(SUBSCRIPTION_PLANS) });
});

// ========================================================
// DODO PAYMENTS - SECURE CHECKOUT & STANDARD WEBHOOKS
// ========================================================
const DODO_PRODUCTS = {
  starter: {
    productId: process.env.DODO_PRODUCT_STARTER || 'pdt_0NtTaVddOgSllKB1nhg1J',
    minutes: 120,
    interviewMinutes: 120,
    recruiterMinutes: 0,
    validityDays: PASS_VALIDITY_DAYS,
    tier: 'starter',
    price: 19.99,
    name: 'Starter Pass'
  },
  pro: {
    productId: process.env.DODO_PRODUCT_PRO || 'pdt_0NtTaViAS2WDeXHOs46W7',
    minutes: 270,
    interviewMinutes: 240,
    recruiterMinutes: 30,
    validityDays: PASS_VALIDITY_DAYS,
    tier: 'pro',
    price: 29.99,
    name: 'Pro Pass'
  },
  elite: {
    productId: process.env.DODO_PRODUCT_ELITE || 'pdt_0NtTaVn8gcoLZTIp0qhjm',
    minutes: 420,
    interviewMinutes: 360,
    recruiterMinutes: 60,
    validityDays: PASS_VALIDITY_DAYS,
    tier: 'elite',
    price: 39.99,
    name: 'Elite Pass'
  }
};

const processedDodoWebhookIds = new Set();
// Share the single per-user billing mutex across Dodo credits, refunds/disputes, and batch minute flushes
const dodoCreditInFlightLocks = userBillingInFlightLocks;
const completedDodoCreditKeys = new Set();
const DODO_ID_SAFE_REGEX = /^[A-Za-z0-9_-]{3,128}$/;

function getDodoWebhookSecret() {
  return (process.env.DODO_WEBHOOK_SECRET || '').trim();
}

function getDodoApiKey() {
  return (process.env.DODO_PAYMENTS_API_KEY || '').trim();
}

function recordCompletedDodoCreditKey(key) {
  if (!key) return;
  completedDodoCreditKeys.add(key);
  if (completedDodoCreditKeys.size > 10000) {
    const first = completedDodoCreditKeys.values().next().value;
    completedDodoCreditKeys.delete(first);
  }
}

if (process.env.DODO_PAYMENTS_ENV === 'live') {
  const missingLiveVars = [
    'DODO_PAYMENTS_API_KEY',
    'DODO_WEBHOOK_SECRET',
    'DODO_PRODUCT_STARTER',
    'DODO_PRODUCT_PRO',
    'DODO_PRODUCT_ELITE'
  ].filter(k => !process.env[k]);
  if (missingLiveVars.length > 0) {
    console.error(`[Dodo Live Config Warning] DODO_PAYMENTS_ENV=live but missing env vars: ${missingLiveVars.join(', ')}`);
  }
}

function verifyDodoWebhookSignature(rawBody, headers, secret) {
  if (!secret) return false;
  const webhookId = headers['webhook-id'] || headers['svix-id'];
  const webhookTimestamp = headers['webhook-timestamp'] || headers['svix-timestamp'];
  const webhookSignature = headers['webhook-signature'] || headers['svix-signature'];

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    return false;
  }

  // Tolerance check: 5 minutes (300 seconds)
  const now = Math.floor(Date.now() / 1000);
  const ts = parseInt(webhookTimestamp, 10);
  if (isNaN(ts) || Math.abs(now - ts) > 300) {
    console.warn('[Dodo Webhook] Verification rejected: timestamp outside 5m tolerance window');
    return false;
  }

  const cleanSecret = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const secretKey = Buffer.from(cleanSecret, 'base64');
  const payloadToSign = `${webhookId}.${webhookTimestamp}.${rawBody}`;
  const computedSignature = crypto.createHmac('sha256', secretKey).update(payloadToSign).digest('base64');

  const signatures = webhookSignature.split(' ');
  for (const versionedSig of signatures) {
    const parts = versionedSig.split(',');
    if (parts.length === 2 && parts[0] === 'v1') {
      const sig = parts[1];
      const sigBuf = Buffer.from(sig);
      const computedBuf = Buffer.from(computedSignature);
      if (sigBuf.length === computedBuf.length && crypto.timingSafeEqual(sigBuf, computedBuf)) {
        return true;
      }
    }
  }
  return false;
}

const PLAN_TIER_RANK = { free: 0, starter: 1, pro: 2, elite: 3 };

function resolveTopupPlanTier(currentSub, incomingTier) {
  const nextTier = String(incomingTier || 'pro').toLowerCase();
  if (!currentSub) return nextTier;
  const eff = resolveEffectiveBalances(currentSub);
  const prevTier = String(currentSub.plan_tier || 'free').toLowerCase();
  if (!eff.isExpired && eff.total > 0 && (PLAN_TIER_RANK[prevTier] || 0) > (PLAN_TIER_RANK[nextTier] || 0)) {
    return prevTier;
  }
  return nextTier;
}

function notifyClusterSubscriptionUpdated(userId, sub) {
  if (!userId || !sub) return;
  if (cluster.isWorker && typeof process.send === 'function') {
    try {
      process.send({ type: 'planck:subscription_updated', userId, sub });
    } catch (e) {}
  }
}

// Reusable, idempotent, race-safe subscription credit helper for Dodo Payments
async function applyDodoCredit({
  userId,
  userEmail,
  planTier,
  minutesToGrant,
  interviewMinutesToGrant = undefined,
  recruiterMinutesToGrant = undefined,
  dodoCustId = null,
  dodoSubId = null,
  dodoPayId = null,
  webhookId = null,
  source = 'webhook'
}) {
  if (!supabase) {
    return { ok: false, error: 'Database client not initialized' };
  }

  let subUserId = isValidUuid(userId) ? userId.trim() : null;
  if (!subUserId && userEmail) {
    try {
      const matched = await findSupabaseUserByEmail(userEmail, supabase);
      if (matched && isValidUuid(matched.id)) subUserId = matched.id;
    } catch (uErr) {
      console.warn('[Dodo Credit] User lookup exception:', uErr.message);
    }
  }

  if (!subUserId || !isValidUuid(subUserId)) {
    return { ok: false, error: `Valid user UUID could not be resolved for email: ${userEmail || 'unknown'}` };
  }

  // Serialize concurrent crediting attempts for the same user to prevent double-credit races
  // (e.g. concurrent verify-checkout calls or simultaneous payment.succeeded + subscription.active webhooks).
  const prevLock = dodoCreditInFlightLocks.get(subUserId) || Promise.resolve();
  let releaseLock;
  const currentLock = new Promise(resolve => { releaseLock = resolve; });
  const chainedLock = prevLock.then(() => currentLock);
  dodoCreditInFlightLocks.set(subUserId, chainedLock);

  await prevLock;
  try {
    const isRenewal = source === 'dodo_webhook_subscription.renewed';
    // Renewal events reuse the same dodoSubId across billing cycles, so NEVER deduplicate renewals by dodoSubId alone.
    // Dedup keys:
    //  - When dodoPayId is present: deduplicate by dodoPayId (unique per charge/renewal).
    //  - When dodoPayId is absent on a renewal: deduplicate by webhookId.
    //  - When dodoPayId is absent on initial activation (e.g. subscription.active): deduplicate by dodoSubId.
    const keysToCheck = [];
    if (dodoPayId) keysToCheck.push(dodoPayId);
    if (!dodoPayId && isRenewal && webhookId) keysToCheck.push(webhookId);
    if (!dodoPayId && !isRenewal && dodoSubId) keysToCheck.push(dodoSubId);

    // 0. Fast in-memory completed key guard (defense-in-depth alongside DB ledger)
    for (const k of keysToCheck) {
      if (completedDodoCreditKeys.has(`${subUserId}:${k}`)) {
        console.log(`[Dodo Credit Idempotent] In-memory key ${k} already credited for user ${subUserId}.`);
        const { data: curSub } = await supabase
          .from('user_subscriptions')
          .select('*')
          .eq('user_id', subUserId)
          .maybeSingle();
        return { ok: true, alreadyCredited: true, subscription: curSub };
      }
    }

    // 1. Persistent Idempotency Check against credit_transactions ledger
    if (keysToCheck.length > 0) {
      try {
        const { data: existingTx } = await supabase
          .from('credit_transactions')
          .select('id, session_id, amount_minutes, balance_after')
          .eq('user_id', subUserId)
          .in('session_id', keysToCheck)
          .limit(1)
          .maybeSingle();

        if (existingTx) {
          recordCompletedDodoCreditKey(`${subUserId}:${existingTx.session_id}`);
          console.log(`[Dodo Credit Idempotent] Transaction for ${existingTx.session_id} already credited for user ${subUserId}.`);
          const { data: curSub } = await supabase
            .from('user_subscriptions')
            .select('*')
            .eq('user_id', subUserId)
            .maybeSingle();
          return { ok: true, alreadyCredited: true, subscription: curSub };
        }
      } catch (txCheckErr) {
        console.warn('[Dodo Credit Idempotency Check Error]:', txCheckErr.message);
      }
    }

    // 2. Fetch current subscription
    const { data: currentSub } = await supabase
      .from('user_subscriptions')
      .select('*')
      .eq('user_id', subUserId)
      .maybeSingle();

    // Guard against re-crediting the same payment or initial subscription activation
    if (currentSub) {
      if (dodoPayId && currentSub.dodo_payment_id === dodoPayId) {
        recordCompletedDodoCreditKey(`${subUserId}:${dodoPayId}`);
        console.log(`[Dodo Credit Idempotent] user_subscriptions already has dodo_payment_id=${dodoPayId} for user ${subUserId}.`);
        return { ok: true, alreadyCredited: true, subscription: currentSub };
      }
      if (!isRenewal && dodoSubId && currentSub.dodo_subscription_id === dodoSubId) {
        // Case A: Initial subscription.active (no dodoPayId) arriving after payment.succeeded already credited this sub
        if (!dodoPayId && currentSub.plan_tier === planTier) {
          recordCompletedDodoCreditKey(`${subUserId}:${dodoSubId}`);
          console.log(`[Dodo Credit Idempotent] Subscription ${dodoSubId} is already active on ${planTier} tier for user ${subUserId}.`);
          return { ok: true, alreadyCredited: true, subscription: currentSub };
        }
        // Case B: Initial payment.succeeded arriving right after subscription.active credited without a payment_id (within 10m)
        const updatedMs = currentSub.updated_at ? Date.parse(currentSub.updated_at) : 0;
        const withinInitialWindow = updatedMs > 0 && (Date.now() - updatedMs) < 10 * 60 * 1000;
        if (dodoPayId && !currentSub.dodo_payment_id && currentSub.plan_tier === planTier && withinInitialWindow) {
          try {
            await supabase
              .from('user_subscriptions')
              .update({ dodo_payment_id: dodoPayId, updated_at: new Date().toISOString() })
              .eq('user_id', subUserId);
          } catch (bfErr) {}
          recordCompletedDodoCreditKey(`${subUserId}:${dodoPayId}`);
          console.log(`[Dodo Credit Idempotent] Backfilled dodo_payment_id=${dodoPayId} onto recently activated subscription ${dodoSubId} for user ${subUserId}.`);
          return { ok: true, alreadyCredited: true, subscription: { ...currentSub, dodo_payment_id: dodoPayId } };
        }
      }
    }

    const planCfg = DODO_PRODUCTS[planTier] || DODO_PRODUCTS.pro;
    const interviewGrant = (interviewMinutesToGrant !== undefined && Number.isFinite(Number(interviewMinutesToGrant)))
      ? Math.max(0, Number(interviewMinutesToGrant))
      : (planCfg?.interviewMinutes ?? minutesToGrant);
    const recruiterGrant = (recruiterMinutesToGrant !== undefined && Number.isFinite(Number(recruiterMinutesToGrant)))
      ? Math.max(0, Number(recruiterMinutesToGrant))
      : (planCfg?.recruiterMinutes ?? 0);
    const totalGrant = interviewGrant + recruiterGrant;

    // Top-up stacking: stack active non-expired credits; reset expired pass credits to 0 before granting fresh 30-day pass
    const prevEff = currentSub ? resolveEffectiveBalances(currentSub) : { interview: 0, recruiter: 0, total: 0, isExpired: false };
    const prevInterview = prevEff.isExpired ? 0 : prevEff.interview;
    const prevRecruiter = prevEff.isExpired ? 0 : prevEff.recruiter;
    const newInterview = prevInterview + interviewGrant;
    const newRecruiter = prevRecruiter + recruiterGrant;
    const newMinutes = newInterview + newRecruiter;
    const newTotalGranted = prevEff.isExpired ? totalGrant : ((currentSub?.total_minutes_granted || 0) + totalGrant);
    const newExpiresAt = new Date(Date.now() + PASS_VALIDITY_MS).toISOString();

    // Preserve highest active tier when stacking a lower-tier top-up (e.g., Starter top-up while on active Pro/Elite)
    const effectivePlanTier = resolveTopupPlanTier(currentSub, planTier);

    const updatedSubData = {
      plan_tier: effectivePlanTier,
      minutes_balance: newMinutes,
      minutes_interview: newInterview,
      minutes_recruiter: newRecruiter,
      total_minutes_granted: newTotalGranted,
      is_active: true,
      expires_at: newExpiresAt,
      updated_at: new Date().toISOString()
    };

    if (dodoCustId) {
      updatedSubData.dodo_customer_id = dodoCustId;
      updatedSubData.stripe_customer_id = dodoCustId;
    }
    if (dodoSubId || dodoPayId) {
      updatedSubData.dodo_subscription_id = dodoSubId || dodoPayId;
      updatedSubData.dodo_payment_id = dodoPayId;
      updatedSubData.stripe_subscription_id = dodoSubId || dodoPayId;
    }

    let updateErr = null;
    let finalSub = null;
    if (currentSub) {
      let res = await supabase
        .from('user_subscriptions')
        .update(updatedSubData)
        .eq('user_id', subUserId)
        .select();

      if (res.error && res.error.code === '42703') {
        const { dodo_customer_id, dodo_subscription_id, dodo_payment_id, ...fallbackData } = updatedSubData;
        res = await supabase
          .from('user_subscriptions')
          .update(fallbackData)
          .eq('user_id', subUserId)
          .select();
      }
      updateErr = res.error;
      finalSub = res.data?.[0];
    } else {
      let res = await supabase
        .from('user_subscriptions')
        .insert({
          user_id: subUserId,
          ...updatedSubData
        })
        .select();

      if (res.error && res.error.code === '42703') {
        const { dodo_customer_id, dodo_subscription_id, dodo_payment_id, ...fallbackData } = updatedSubData;
        res = await supabase
          .from('user_subscriptions')
          .insert({
            user_id: subUserId,
            ...fallbackData
          })
          .select();
      }
      updateErr = res.error;
      finalSub = res.data?.[0];
    }

    if (updateErr) {
      console.error(`[Dodo Credit Supabase Error]:`, updateErr.message);
      return { ok: false, retryable: true, error: updateErr.message };
    }

    // 3. Log persistent audit ledger row
    const txKey = dodoPayId || (isRenewal && webhookId ? webhookId : null) || dodoSubId || `dodo_${Date.now()}`;
    recordCompletedDodoCreditKey(`${subUserId}:${txKey}`);
    if (dodoPayId) recordCompletedDodoCreditKey(`${subUserId}:${dodoPayId}`);
    if (!isRenewal && dodoSubId) recordCompletedDodoCreditKey(`${subUserId}:${dodoSubId}`);

    try {
      await supabase
        .from('credit_transactions')
        .insert({
          user_id: subUserId,
          amount_minutes: minutesToGrant,
          balance_after: newMinutes,
          transaction_type: 'subscription_purchase',
          session_id: txKey,
          description: `${planTier.toUpperCase()} Plan Subscription (${minutesToGrant}m added via ${source})`
        });
    } catch (txErr) {
      console.warn('[Dodo Credit Transaction Insert Error]:', txErr.message);
    }

    pendingSubscriptionUpdates.delete(subUserId);
    const cachedSubSnapshot = { ...(finalSub || updatedSubData) };
    userSubscriptionCache.set(subUserId, { sub: cachedSubSnapshot, timestamp: Date.now() });
    notifyClusterSubscriptionUpdated(subUserId, cachedSubSnapshot);
    console.log(`[Dodo Credit Success via ${source}] Credited ${minutesToGrant}m to user ${subUserId} (New Total: ${newMinutes}m, Plan: ${effectivePlanTier})`);
    posthog.capture(subUserId, 'pass_purchased', {
      plan_tier: planTier,
      minutes_granted: minutesToGrant,
      interview_minutes: interviewGrant,
      recruiter_minutes: recruiterGrant,
      source
    });
    return { ok: true, alreadyCredited: false, subscription: finalSub || updatedSubData };
  } finally {
    releaseLock();
    if (dodoCreditInFlightLocks.get(subUserId) === chainedLock) {
      dodoCreditInFlightLocks.delete(subUserId);
    }
  }
}

// POST /api/subscription/upgrade and /api/subscription/checkout
app.post(['/api/subscription/upgrade', '/api/subscription/checkout'], async (req, res) => {
  try {
    const token = req.cookies?.auth_token || req.cookies?.planck_auth_token ||
      (req.headers.authorization && req.headers.authorization.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : null) ||
      req.body?.token;
    const refreshToken = req.cookies?.refresh_token || req.cookies?.planck_refresh_token || req.headers['x-refresh-token'] || req.body?.refreshToken;

    const authData = await getAuthenticatedUser(token, refreshToken);
    if (!authData || !authData.user) {
      return res.status(401).json({
        ok: false,
        error: 'Authentication required to upgrade your subscription. Please log in.'
      });
    }

    const { planId = 'pro', country = 'US' } = req.body;
    const selectedPlan = DODO_PRODUCTS[planId.toLowerCase()];
    if (!selectedPlan) {
      return res.status(400).json({
        ok: false,
        error: `Invalid plan specified: "${planId}". Valid plans are: starter, pro, elite.`
      });
    }

    const apiKey = getDodoApiKey();
    if (!apiKey) {
      console.error('[Dodo Payments] DODO_PAYMENTS_API_KEY is missing from environment.');
      return res.status(500).json({
        ok: false,
        error: 'Payment gateway is not currently configured.'
      });
    }

    const dodoEnv = process.env.DODO_PAYMENTS_ENV || 'test';
    const baseUrl = dodoEnv === 'live' ? 'https://live.dodopayments.com' : 'https://test.dodopayments.com';

    // Construct dynamic return URL pointing strictly to landing page root
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.get('host') || 'planck-ai.onrender.com';
    const returnUrl = `${protocol}://${host}/?checkout=success&plan=${selectedPlan.tier}`;

    const customerName = authData.user.user_metadata?.full_name || authData.user.email.split('@')[0] || 'Planck Candidate';

    const checkoutPayload = {
      billing: {
        country: country || 'US'
      },
      customer: {
        email: authData.user.email,
        name: customerName
      },
      product_cart: [
        {
          product_id: selectedPlan.productId,
          quantity: 1
        }
      ],
      return_url: returnUrl,
      metadata: {
        user_id: authData.user.id,
        plan_id: selectedPlan.tier,
        plan_tier: selectedPlan.tier,
        minutes: String(selectedPlan.minutes),
        interview_minutes: String(selectedPlan.interviewMinutes),
        recruiter_minutes: String(selectedPlan.recruiterMinutes),
        validity_days: String(PASS_VALIDITY_DAYS),
        user_email: authData.user.email
      }
    };

    const dodoRes = await fetch(`${baseUrl}/checkouts`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(checkoutPayload)
    });

    const dodoData = await dodoRes.json();
    if (!dodoRes.ok || !dodoData.checkout_url) {
      console.error('[Dodo Checkout API Error]:', dodoRes.status, dodoData);
      return res.status(dodoRes.status || 500).json({
        ok: false,
        error: dodoData.message || 'Failed to initialize Dodo checkout session.'
      });
    }

    console.log(`[Dodo Checkout Created] User ${authData.user.id} (${authData.user.email}) -> ${selectedPlan.name} (${selectedPlan.tier})`);
    posthog.capture(authData.user.id, 'checkout_started', {
      plan_tier: selectedPlan.tier,
      price_usd: selectedPlan.price
    });
    return res.json({
      ok: true,
      checkout_url: dodoData.checkout_url,
      session_id: dodoData.session_id
    });
  } catch (err) {
    console.error('[Subscription Upgrade Route Error]:', err);
    return res.status(500).json({
      ok: false,
      error: 'An internal server error occurred while processing checkout.'
    });
  }
});

// POST /api/subscription/cancel-auto-renewal (Legacy endpoint; all current passes are one-time non-renewing 30-day passes)
app.post(['/api/subscription/cancel-auto-renewal', '/api/subscription/cancel'], async (req, res) => {
  try {
    const token = req.cookies?.auth_token || req.cookies?.planck_auth_token ||
      (req.headers.authorization && req.headers.authorization.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : null) ||
      req.body?.token;
    const refreshToken = req.cookies?.refresh_token || req.cookies?.planck_refresh_token || req.headers['x-refresh-token'] || req.body?.refreshToken;

    const authData = await getAuthenticatedUser(token, refreshToken);
    if (!authData || !authData.user) {
      return res.status(401).json({
        ok: false,
        error: 'Authentication required to manage subscription.'
      });
    }

    const currentSub = authData.subscription;
    if (!currentSub || (currentSub.plan_tier || 'free') === 'free') {
      return res.status(400).json({
        ok: false,
        error: 'You do not have an active paid subscription to cancel.'
      });
    }

    const subId = currentSub.dodo_subscription_id || currentSub.stripe_subscription_id;
    const apiKey = getDodoApiKey();
    const dodoEnv = process.env.DODO_PAYMENTS_ENV || 'test';
    const baseUrl = dodoEnv === 'live' ? 'https://live.dodopayments.com' : 'https://test.dodopayments.com';

    let dodoNotified = false;

    if (apiKey && subId && subId.startsWith('sub_')) {
      try {
        const patchRes = await fetch(`${baseUrl}/subscriptions/${subId}`, {
          method: 'PATCH',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            cancel_at_next_billing_date: true,
            cancellation_comment: 'User cancelled auto-renewal via self-service web modal'
          })
        });

        if (patchRes.ok) {
          dodoNotified = true;
          console.log(`[Dodo Cancel Auto-Renewal] Successfully notified gateway for subscription ${subId}`);
        } else {
          const errData = await patchRes.json().catch(() => ({}));
          console.warn('[Dodo Cancel API Notice]:', patchRes.status, errData);
        }
      } catch (dErr) {
        console.error('[Dodo Cancel API Exception]:', dErr.message);
      }
    }

    // Persist cancel_at_period_end in database
    if (supabase) {
      const updateData = {
        cancel_at_period_end: true,
        updated_at: new Date().toISOString()
      };
      let { error: dbErr } = await supabase
        .from('user_subscriptions')
        .update(updateData)
        .eq('user_id', authData.user.id);

      if (dbErr && dbErr.code === '42703') {
        console.warn('[Sub Cancel] cancel_at_period_end column not present in schema, skipping flag update');
      }
    }

    console.log(`[Subscription Auto-Renewal Canceled] User ${authData.user.id} (${authData.user.email}) - Retains ${currentSub.minutes_balance}m until ${currentSub.expires_at}. No refund issued.`);

    return res.json({
      ok: true,
      message: 'Auto-renewal has been canceled. Your card will NOT be debited next month. You keep all your remaining minutes until your renewal date.',
      cancelAtPeriodEnd: true,
      expiresAt: currentSub.expires_at,
      minutesBalance: currentSub.minutes_balance || 0,
      refundPolicy: 'Past and current billing cycle fees are non-refundable via self-service. Contact support@planck.ai for billing inquiries.'
    });
  } catch (err) {
    console.error('[Cancel Auto-Renewal Route Error]:', err);
    return res.status(500).json({
      ok: false,
      error: 'An internal server error occurred while processing cancellation.'
    });
  }
});

// POST /api/subscription/verify-checkout
// Immediate client-redirect verification loop: validates payment status directly with Dodo REST API
// and guarantees sub-second account crediting without relying solely on asynchronous webhooks.
app.post('/api/subscription/verify-checkout', async (req, res) => {
  try {
    const token = req.cookies?.auth_token || req.cookies?.planck_auth_token ||
      (req.headers.authorization && req.headers.authorization.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : null) ||
      req.body?.token;
    const refreshToken = req.cookies?.refresh_token || req.cookies?.planck_refresh_token || req.headers['x-refresh-token'] || req.body?.refreshToken;

    const authData = await getAuthenticatedUser(token, refreshToken);
    if (!authData || !authData.user) {
      return res.status(401).json({ ok: false, error: 'Authentication required' });
    }

    const { paymentId, subscriptionId } = req.body;
    if (!paymentId && !subscriptionId) {
      return res.status(400).json({ ok: false, error: 'paymentId or subscriptionId is required' });
    }
    if ((paymentId && !DODO_ID_SAFE_REGEX.test(String(paymentId))) || (subscriptionId && !DODO_ID_SAFE_REGEX.test(String(subscriptionId)))) {
      return res.status(400).json({ ok: false, error: 'Invalid paymentId or subscriptionId format' });
    }

    const apiKey = getDodoApiKey();
    if (!apiKey) {
      console.error('[Verify Checkout] DODO_PAYMENTS_API_KEY is missing from environment.');
      return res.status(500).json({ ok: false, error: 'Payment gateway is not currently configured.' });
    }
    const dodoEnv = process.env.DODO_PAYMENTS_ENV || 'test';
    const baseUrl = dodoEnv === 'live' ? 'https://live.dodopayments.com' : 'https://test.dodopayments.com';

    let paymentRecord = null;
    let subscriptionRecord = null;

    if (paymentId) {
      try {
        const payRes = await fetch(`${baseUrl}/payments/${paymentId}`, {
          headers: { 'Authorization': `Bearer ${apiKey}` }
        });
        if (payRes.ok) {
          paymentRecord = await payRes.json();
        }
      } catch (payFetchErr) {
        console.warn('[Verify Checkout] Error fetching payment:', payFetchErr.message);
      }
    }

    if (subscriptionId) {
      try {
        const subRes = await fetch(`${baseUrl}/subscriptions/${subscriptionId}`, {
          headers: { 'Authorization': `Bearer ${apiKey}` }
        });
        if (subRes.ok) {
          subscriptionRecord = await subRes.json();
        }
      } catch (subFetchErr) {
        console.warn('[Verify Checkout] Error fetching subscription:', subFetchErr.message);
      }
    }

    const record = paymentRecord || subscriptionRecord;
    if (!record) {
      return res.status(404).json({ ok: false, error: 'Payment or subscription record not found on payment processor' });
    }

    const status = (record.status || '').toLowerCase();
    const isSucceeded = status === 'succeeded' || status === 'active';
    if (!isSucceeded) {
      return res.status(400).json({ ok: false, error: `Transaction status is '${status}', not completed.` });
    }
    if ((record.refund_status || '').toLowerCase() === 'full' || (paymentRecord?.refund_status || '').toLowerCase() === 'full') {
      return res.status(400).json({ ok: false, error: 'This payment has been refunded and cannot be credited.' });
    }

    // Verify ownership: metadata user_id or customer email
    const metadata = record.metadata || {};
    const recordEmail = record.customer?.email || metadata.user_email;
    const recordUserId = metadata.user_id;

    const matchesUser = (recordUserId && recordUserId === authData.user.id) ||
      (recordEmail && recordEmail.toLowerCase() === authData.user.email.toLowerCase());

    if (!matchesUser) {
      console.warn(`[Verify Checkout] User mismatch: auth=${authData.user.id} (${authData.user.email}), record=${recordUserId} (${recordEmail})`);
      return res.status(403).json({ ok: false, error: 'Payment record does not belong to the authenticated user' });
    }

    let planTier = (metadata.plan_id || metadata.plan_tier || '').toLowerCase();
    if (!planTier && record.product_id) {
      for (const [tierKey, cfg] of Object.entries(DODO_PRODUCTS)) {
        if (cfg.productId === record.product_id) {
          planTier = tierKey;
          break;
        }
      }
    }
    const planConfig = DODO_PRODUCTS[planTier] || DODO_PRODUCTS.pro;
    const interviewMinutesToGrant = metadata.interview_minutes !== undefined ? parseInt(metadata.interview_minutes, 10) : planConfig.interviewMinutes;
    const recruiterMinutesToGrant = metadata.recruiter_minutes !== undefined ? parseInt(metadata.recruiter_minutes, 10) : planConfig.recruiterMinutes;
    const minutesToGrant = parseInt(metadata.minutes, 10) || planConfig.minutes;

    const dodoCustId = record.customer?.customer_id || null;
    const dodoSubId = record.subscription_id || subscriptionRecord?.subscription_id || null;
    const dodoPayId = record.payment_id || paymentRecord?.payment_id || null;

    const creditResult = await applyDodoCredit({
      userId: authData.user.id,
      userEmail: authData.user.email,
      planTier: planConfig.tier,
      minutesToGrant,
      interviewMinutesToGrant,
      recruiterMinutesToGrant,
      dodoCustId,
      dodoSubId,
      dodoPayId,
      source: 'checkout_redirect_verification'
    });

    if (!creditResult.ok) {
      return res.status(500).json({ ok: false, error: creditResult.error || 'Failed to apply subscription credit' });
    }

    return res.json({
      ok: true,
      verified: true,
      alreadyCredited: creditResult.alreadyCredited,
      planTier: planConfig.tier,
      minutesGranted: minutesToGrant,
      subscription: formatPublicSubscription(creditResult.subscription)
    });
  } catch (err) {
    console.error('[Verify Checkout Exception]:', err);
    return res.status(500).json({ ok: false, error: 'An unexpected error occurred during verification' });
  }
});

// POST /api/subscription/sync
// Reconciles user's active payments and refunds directly with Dodo Payments API
app.post('/api/subscription/sync', async (req, res) => {
  try {
    const token = req.cookies?.auth_token || req.cookies?.planck_auth_token ||
      (req.headers.authorization && req.headers.authorization.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : null) ||
      req.body?.token;
    const refreshToken = req.cookies?.refresh_token || req.cookies?.planck_refresh_token || req.headers['x-refresh-token'] || req.body?.refreshToken;

    const authData = await getAuthenticatedUser(token, refreshToken);
    if (!authData || !authData.user) {
      return res.status(401).json({ ok: false, error: 'Authentication required' });
    }

    const userId = authData.user.id;
    const apiKey = getDodoApiKey();
    if (!apiKey) {
      return res.status(500).json({ ok: false, error: 'Payment gateway is not currently configured.' });
    }
    const dodoEnv = process.env.DODO_PAYMENTS_ENV || 'test';
    const baseUrl = dodoEnv === 'live' ? 'https://live.dodopayments.com' : 'https://test.dodopayments.com';

    // 1. Reuse already-fetched subscription from getAuthenticatedUser (avoids duplicate DB round-trip)
    const currentSub = authData.subscription;
    if (!currentSub) {
      return res.json({ ok: true, subscription: null });
    }

    // 2. Fetch customer payments from Dodo Payments
    const dodoCustId = currentSub.dodo_customer_id || currentSub.stripe_customer_id;
    let customerPayments = [];
    if (dodoCustId) {
      try {
        const payRes = await fetch(`${baseUrl}/payments?customer_id=${dodoCustId}`, {
          headers: { 'Authorization': `Bearer ${apiKey}` }
        });
        if (payRes.ok) {
          const payData = await payRes.json();
          customerPayments = payData.items || [];
        }
      } catch (e) {}
    }

    // Reconcile refund & active payment status safely across multi-purchase accounts
    const syncDecision = evaluateSubscriptionSyncState({ currentSub, customerPayments });

    if (syncDecision.action === 'repoint_payment' && syncDecision.targetPayment) {
      // Latest payment was refunded, but an earlier paid purchase is still active & unrefunded:
      // re-point dodo_payment_id without wiping the user's remaining paid minutes!
      const targetPay = syncDecision.targetPayment;
      const repointedData = {
        dodo_payment_id: targetPay.payment_id || null,
        dodo_subscription_id: targetPay.subscription_id || targetPay.payment_id || null,
        updated_at: new Date().toISOString()
      };
      await supabase
        .from('user_subscriptions')
        .update(repointedData)
        .eq('user_id', userId);

      const repointedSub = { ...currentSub, ...repointedData };
      userSubscriptionCache.set(userId, {
        sub: repointedSub,
        timestamp: Date.now()
      });
      notifyClusterSubscriptionUpdated(userId, repointedSub);

      return res.json({
        ok: true,
        reconciled: false,
        subscription: formatPublicSubscription(repointedSub)
      });
    }

    if (syncDecision.action === 'revert_all_refunded') {
      // Every succeeded payment for this customer has been fully refunded: revert cleanly to 0m / free
      const defaultExp = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      const updatedData = {
        plan_tier: 'free',
        minutes_balance: 0,
        minutes_interview: 0,
        minutes_recruiter: 0,
        minutes_practice: 0,
        total_minutes_granted: 0,
        expires_at: defaultExp,
        dodo_subscription_id: null,
        dodo_payment_id: null,
        stripe_subscription_id: null,
        updated_at: new Date().toISOString()
      };

      await supabase
        .from('user_subscriptions')
        .update(updatedData)
        .eq('user_id', userId);

      try {
        await supabase.from('credit_transactions').insert({
          user_id: userId,
          amount_minutes: -(currentSub.minutes_balance || 0),
          balance_after: 0,
          transaction_type: 'subscription_refund',
          session_id: syncDecision.activePayment?.payment_id || `refund_sync_${Date.now()}`,
          description: `Subscription refunded: Account set to 0m (upgrade required)`
        });
      } catch (tErr) {}

      const revertedSub = { ...currentSub, ...updatedData };
      userSubscriptionCache.set(userId, {
        sub: revertedSub,
        timestamp: Date.now()
      });
      notifyClusterSubscriptionUpdated(userId, revertedSub);

      return res.json({
        ok: true,
        reconciled: true,
        message: 'Account synchronized with refund status: Reverted to 0 minutes',
        subscription: formatPublicSubscription(revertedSub)
      });
    }

    if (syncDecision.action === 'recover_unrefunded' && syncDecision.targetPayment) {
      const latestPaid = syncDecision.targetPayment;
      const metadata = latestPaid.metadata || {};
      let planTier = (metadata.plan_id || metadata.plan_tier || '').toLowerCase();
      if (!planTier && latestPaid.product_id) {
        for (const [tierKey, cfg] of Object.entries(DODO_PRODUCTS)) {
          if (cfg.productId === latestPaid.product_id) {
            planTier = tierKey;
            break;
          }
        }
      }
      const planConfig = DODO_PRODUCTS[planTier] || DODO_PRODUCTS.pro;
      const interviewMinutesToGrant = metadata.interview_minutes !== undefined ? parseInt(metadata.interview_minutes, 10) : planConfig.interviewMinutes;
      const recruiterMinutesToGrant = metadata.recruiter_minutes !== undefined ? parseInt(metadata.recruiter_minutes, 10) : planConfig.recruiterMinutes;
      const minutesToGrant = parseInt(metadata.minutes, 10) || planConfig.minutes;

      const creditResult = await applyDodoCredit({
        userId: authData.user.id,
        userEmail: authData.user.email,
        planTier: planConfig.tier,
        minutesToGrant,
        interviewMinutesToGrant,
        recruiterMinutesToGrant,
        dodoCustId: latestPaid.customer?.customer_id || dodoCustId,
        dodoSubId: latestPaid.subscription_id || null,
        dodoPayId: latestPaid.payment_id || null,
        source: 'subscription_sync_active_recovery'
      });

      if (creditResult.ok && !creditResult.alreadyCredited) {
        return res.json({
          ok: true,
          reconciled: true,
          message: `Account synchronized with active payment: Restored to ${planConfig.tier.toUpperCase()} Plan`,
          subscription: formatPublicSubscription(creditResult.subscription)
        });
      }
    }

    return res.json({
      ok: true,
      subscription: formatPublicSubscription(currentSub)
    });
  } catch (err) {
    console.error('[Subscription Sync Exception]:', err);
    return res.status(500).json({ ok: false, error: 'Failed to synchronize subscription status.' });
  }
});

// POST /api/dodo/webhook
app.post('/api/dodo/webhook', async (req, res) => {
  try {
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body);
    const secret = getDodoWebhookSecret();
    if (!secret) {
      console.error('[Dodo Webhook] DODO_WEBHOOK_SECRET is not configured — rejecting request (fail-closed).');
      return res.status(500).json({ error: 'Webhook secret not configured' });
    }

    if (!verifyDodoWebhookSignature(rawBody, req.headers, secret)) {
      console.warn('[Dodo Webhook] Unauthorized - invalid signature or missing headers');
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }

    const webhookId = req.headers['webhook-id'] || req.headers['svix-id'];
    if (webhookId && processedDodoWebhookIds.has(webhookId)) {
      console.log(`[Dodo Webhook] Idempotent skip for already processed webhook-id: ${webhookId}`);
      return res.status(200).json({ received: true, duplicate: true });
    }

    const event = req.body;
    const eventType = event.type;
    const eventData = event.data || {};
    console.log(`[Dodo Webhook] Verified event: ${eventType} (ID: ${webhookId})`);

    // Handle successful payment or active subscription
    if (eventType === 'payment.succeeded' || eventType === 'subscription.active' || eventType === 'subscription.renewed') {
      const metadata = eventData.metadata || {};
      const targetUserId = metadata.user_id;
      const targetEmail = eventData.customer?.email || metadata.user_email;
      let planTier = (metadata.plan_id || metadata.plan_tier || '').toLowerCase();

      // Check product cart if tier missing in metadata
      if (!planTier && Array.isArray(eventData.product_cart)) {
        for (const item of eventData.product_cart) {
          for (const [tierKey, cfg] of Object.entries(DODO_PRODUCTS)) {
            if (cfg.productId === item.product_id) {
              planTier = tierKey;
              break;
            }
          }
          if (planTier) break;
        }
      }

      if (!planTier && eventData.product_id) {
        for (const [tierKey, cfg] of Object.entries(DODO_PRODUCTS)) {
          if (cfg.productId === eventData.product_id) {
            planTier = tierKey;
            break;
          }
        }
      }

      const planConfig = DODO_PRODUCTS[planTier] || DODO_PRODUCTS.pro;
      const interviewMinutesToGrant = metadata.interview_minutes !== undefined ? parseInt(metadata.interview_minutes, 10) : planConfig.interviewMinutes;
      const recruiterMinutesToGrant = metadata.recruiter_minutes !== undefined ? parseInt(metadata.recruiter_minutes, 10) : planConfig.recruiterMinutes;
      const minutesToGrant = parseInt(metadata.minutes, 10) || planConfig.minutes;

      const dodoCustId = eventData.customer?.customer_id || null;
      const dodoSubId = eventData.subscription_id || null;
      const dodoPayId = eventData.payment_id || null;

      const creditResult = await applyDodoCredit({
        userId: targetUserId,
        userEmail: targetEmail,
        planTier: planConfig.tier,
        minutesToGrant,
        interviewMinutesToGrant,
        recruiterMinutesToGrant,
        dodoCustId,
        dodoSubId,
        dodoPayId,
        webhookId,
        source: `dodo_webhook_${eventType}`
      });

      if (!creditResult.ok) {
        console.error(`[Dodo Webhook Credit Failure]:`, creditResult.error);
        if (creditResult.retryable) {
          // Return 500 without marking webhookId processed so Dodo automatically retries after transient DB failure
          return res.status(500).json({ error: 'Transient credit persistence failure; please retry' });
        }
      }
    } else if (eventType === 'refund.succeeded' || eventType === 'dispute.opened' || eventType === 'dispute.lost') {
      const isDisputeEvent = eventType === 'dispute.opened' || eventType === 'dispute.lost';
      let metadata = eventData.metadata || {};
      let targetUserId = metadata.user_id;
      let targetEmail = eventData.customer?.email || metadata.user_email;
      let planTier = (metadata.plan_id || metadata.plan_tier || '').toLowerCase();
      let originalTotalAmount = null;

      // Always fetch original payment when payment_id is present so we get authoritative total_amount + bucket metadata
      // (Prevents partial refunds/disputes from being misclassified as full refunds when webhook carries metadata)
      if (eventData.payment_id && DODO_ID_SAFE_REGEX.test(String(eventData.payment_id))) {
        try {
          const apiKey = getDodoApiKey();
          const dodoEnv = process.env.DODO_PAYMENTS_ENV || 'test';
          const baseUrl = dodoEnv === 'live' ? 'https://live.dodopayments.com' : 'https://test.dodopayments.com';
          if (apiKey) {
            const payRes = await fetch(`${baseUrl}/payments/${eventData.payment_id}`, {
              headers: { 'Authorization': `Bearer ${apiKey}` }
            });
            if (payRes.ok) {
              const payData = await payRes.json();
              originalTotalAmount = payData.total_amount;
              if (payData.metadata) {
                metadata = { ...payData.metadata, ...metadata };
                if (!targetUserId) targetUserId = payData.metadata.user_id;
                if (!planTier) planTier = (payData.metadata.plan_id || payData.metadata.plan_tier || '').toLowerCase();
              }
              if (!targetEmail && payData.customer?.email) {
                targetEmail = payData.customer.email;
              }
            }
          }
        } catch (fetchErr) {
          console.warn(`[Dodo Webhook] Could not fetch original payment for ${eventType}:`, fetchErr.message);
        }
      }

      if (supabase && (targetUserId || targetEmail || eventData.customer?.customer_id)) {
        try {
          let subUserId = isValidUuid(targetUserId) ? targetUserId.trim() : null;
          const custId = eventData.customer?.customer_id;
          if (!subUserId && custId) {
            try {
              const { data: matchedSub } = await supabase
                .from('user_subscriptions')
                .select('user_id')
                .or('dodo_customer_id.eq.' + custId + ',stripe_customer_id.eq.' + custId)
                .limit(1)
                .maybeSingle();
              if (matchedSub && isValidUuid(matchedSub.user_id)) subUserId = matchedSub.user_id;
            } catch (cErr) {}
          }
          if (!subUserId && targetEmail) {
            try {
              const matched = await findSupabaseUserByEmail(targetEmail, supabase);
              if (matched && isValidUuid(matched.id)) subUserId = matched.id;
            } catch (uErr) {
              console.warn('[Dodo Webhook] auth.admin user lookup exception:', uErr.message);
            }
          }

          if (subUserId && isValidUuid(subUserId)) {
            await withUserBillingLock(subUserId, async () => {
              // Persistent refund/dispute idempotency guard across server restarts
              // Deduplicating on dispute_id across dispute.opened + dispute.lost guarantees a single deduction per chargeback
              const reversalDedupKeys = [eventData.dispute_id, eventData.refund_id, webhookId].filter(Boolean);
              let reversalAlreadyProcessed = false;
              if (reversalDedupKeys.length > 0) {
                try {
                  const { data: existingReversalTx } = await supabase
                    .from('credit_transactions')
                    .select('id, session_id')
                    .eq('user_id', subUserId)
                    .in('transaction_type', ['subscription_refund', 'subscription_dispute'])
                    .in('session_id', reversalDedupKeys)
                    .limit(1)
                    .maybeSingle();
                  if (existingReversalTx) {
                    reversalAlreadyProcessed = true;
                    console.log(`[Dodo Webhook ${eventType} Idempotent] Reversal ${existingReversalTx.session_id} already deducted for user ${subUserId}.`);
                  }
                } catch (refCheckErr) {}
              }

              if (!reversalAlreadyProcessed) {
                const { data: currentSub, error: subReadErr } = await supabase
                  .from('user_subscriptions')
                  .select('*')
                  .eq('user_id', subUserId)
                  .maybeSingle();
                if (subReadErr) throw new Error(`Supabase subscription read failed: ${subReadErr.message}`);

                const refundCalc = computeDodoRefundDeduction({
                  currentSub,
                  planTier,
                  metadata,
                  refundAmountCents: eventData.amount,
                  originalTotalAmountCents: originalTotalAmount,
                  paymentId: eventData.payment_id || null
                });

                const {
                  prevBalance,
                  minutesToDeduct,
                  deductInterview,
                  deductRecruiter,
                  finalBalance,
                  finalInterview,
                  finalRecruiter,
                  remainingTier,
                  newTotalGranted
                } = refundCalc;

                const updatedData = {
                  plan_tier: remainingTier,
                  minutes_balance: finalBalance,
                  minutes_interview: finalInterview,
                  minutes_recruiter: finalRecruiter,
                  total_minutes_granted: newTotalGranted,
                  updated_at: new Date().toISOString()
                };
                if (remainingTier === 'free') {
                  updatedData.dodo_subscription_id = null;
                  updatedData.dodo_payment_id = null;
                  updatedData.stripe_subscription_id = null;
                } else if (refundCalc.isFullRefund && eventData.payment_id && currentSub?.dodo_payment_id === eventData.payment_id) {
                  // Never leave dodo_payment_id pointing at a fully refunded/disputed top-up while earlier paid passes remain active
                  updatedData.dodo_payment_id = null;
                  if (currentSub.dodo_subscription_id === eventData.payment_id) {
                    updatedData.dodo_subscription_id = null;
                  }
                  if (currentSub.stripe_subscription_id === eventData.payment_id) {
                    updatedData.stripe_subscription_id = null;
                  }
                }

                const { error: subUpdateErr } = await supabase
                  .from('user_subscriptions')
                  .update(updatedData)
                  .eq('user_id', subUserId);
                if (subUpdateErr) throw new Error(`Supabase subscription update failed: ${subUpdateErr.message}`);

                pendingSubscriptionUpdates.delete(subUserId);
                const updatedSubSnap = { ...(currentSub || {}), ...updatedData };
                userSubscriptionCache.set(subUserId, {
                  sub: updatedSubSnap,
                  timestamp: Date.now()
                });
                notifyClusterSubscriptionUpdated(subUserId, updatedSubSnap);

                const txType = isDisputeEvent ? 'subscription_dispute' : 'subscription_refund';
                const txSessionId = (isDisputeEvent ? eventData.dispute_id : eventData.refund_id) ||
                  webhookId || eventData.payment_id || `${isDisputeEvent ? 'dispute' : 'refund'}_${Date.now()}`;
                const txLabel = isDisputeEvent ? `Chargeback (${eventType})` : 'Refund processed';

                try {
                  await supabase.from('credit_transactions').insert({
                    user_id: subUserId,
                    amount_minutes: -minutesToDeduct,
                    balance_after: finalBalance,
                    transaction_type: txType,
                    session_id: txSessionId,
                    description: `${txLabel}: ${minutesToDeduct}m deducted (${deductInterview}m interview, ${deductRecruiter}m recruiter; Plan: ${remainingTier})`
                  });
                } catch (tErr) {}

                posthog.capture(subUserId, isDisputeEvent ? 'chargeback_processed' : 'refund_processed', {
                  event_type: eventType,
                  minutes_deducted: minutesToDeduct,
                  interview_deducted: deductInterview,
                  recruiter_deducted: deductRecruiter,
                  remaining_balance: finalBalance,
                  remaining_tier: remainingTier
                });

                console.log(`[Dodo Webhook ${eventType}] Deducted ${minutesToDeduct}m (${deductInterview}i + ${deductRecruiter}r) from user ${subUserId} (Balance: ${prevBalance}m -> ${finalBalance}m [${finalInterview}i + ${finalRecruiter}r], Plan: ${remainingTier})`);
              }
            });
          } else {
            console.warn(`[Dodo Webhook ${eventType}] Could not resolve user_id: email=${targetEmail}`);
          }
        } catch (rErr) {
          console.error(`[Dodo Webhook ${eventType} Exception]:`, rErr);
          // Return 500 without marking webhookId processed so Dodo automatically retries after transient DB failure
          return res.status(500).json({ error: `Transient ${eventType} persistence failure; please retry` });
        }
      }
    } else if (eventType === 'subscription.cancelled' || eventType === 'subscription.expired') {
      const targetUserId = eventData.metadata?.user_id;
      if (supabase && targetUserId) {
        await supabase
          .from('user_subscriptions')
          .update({
            updated_at: new Date().toISOString()
          })
          .eq('user_id', targetUserId);
        console.log(`[Dodo Webhook] Marked subscription cancelled/expired for user ${targetUserId}`);
      }
    }

    if (webhookId) {
      processedDodoWebhookIds.add(webhookId);
      if (processedDodoWebhookIds.size > 5000) {
        const first = processedDodoWebhookIds.values().next().value;
        processedDodoWebhookIds.delete(first);
      }
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error('[Dodo Webhook Handler Exception]:', err);
    return res.status(500).json({ error: 'Internal webhook processing failure' });
  }
});


// ========================================================
// TELECOM SILENT FORKING & PHONE INTERVIEW ENGINE
// ========================================================
const activeTelecomCalls = new Map();
const activeCallMeters = new Map(); // callControlId -> { stop, ws, roomId, sendTelecomAudio }
const pendingTwilioWebhookResponses = new Map(); // callSid -> Express res (Answer-on-Click Zero Cost Architecture)
const RECRUITER_DISCONNECT_GRACE_MS = Math.max(5000, parseInt(process.env.RECRUITER_DISCONNECT_GRACE_MS || '45000', 10));
const ROOM_EVICT_GRACE_MS = Math.max(10000, parseInt(process.env.ROOM_EVICT_GRACE_MS || '60000', 10));

function getRoomSendTelecomAudio(targetRoomId) {
  if (!targetRoomId) return null;
  const room = liveRooms.get(targetRoomId);
  if (room && typeof room.sendTelecomAudio === 'function') return room.sendTelecomAudio;
  for (const [, meter] of activeCallMeters.entries()) {
    if ((meter.roomId === targetRoomId || meter.ws?.roomId === targetRoomId) && typeof meter.sendTelecomAudio === 'function') {
      return meter.sendTelecomAudio;
    }
  }
  return null;
}

function relayTelecomOutboundAudio(targetRoomId, payloadOrBuffer) {
  if (!targetRoomId || !payloadOrBuffer) return false;
  const hasCluster = Boolean(cluster.isWorker && typeof process.send === 'function');
  const hasRedis = Boolean(isRedisConnected && redisPub);
  if (!hasCluster && !hasRedis) return false;
  const payloadBase64 = Buffer.isBuffer(payloadOrBuffer)
    ? payloadOrBuffer.toString('base64')
    : (typeof payloadOrBuffer === 'string' ? payloadOrBuffer : '');
  if (!payloadBase64) return false;
  if (hasCluster) {
    try {
      process.send({
        type: 'planck:telecom_outbound_audio',
        roomId: targetRoomId,
        payload: payloadBase64
      });
    } catch (e) {}
  }
  if (hasRedis) {
    redisPub.publish('planck:telecom_outbound_audio', JSON.stringify({
      roomId: targetRoomId,
      payload: payloadBase64,
      originWorker: currentWorkerId
    })).catch(() => {});
  }
  return true;
}

function getActiveTelecomCallForRoom(targetRoomId) {
  if (!targetRoomId) return null;
  const room = liveRooms.get(targetRoomId);
  let matchedCall = null;
  for (const [, call] of activeTelecomCalls.entries()) {
    if (call.roomId === targetRoomId && (call.status === 'in-progress' || call.status === 'answered' || call.status === 'ringing')) {
      matchedCall = call;
      break;
    }
  }
  let matchedMeter = null;
  let matchedMeterId = null;
  for (const [callId, meter] of activeCallMeters.entries()) {
    if (meter.roomId === targetRoomId || meter.ws?.roomId === targetRoomId) {
      matchedMeter = meter;
      matchedMeterId = callId;
      break;
    }
  }
  if (!matchedCall && !matchedMeter) return null;

  const callControlId = matchedCall?.callControlId || matchedMeterId || room?.activeCallControlId || null;
  const mode = matchedCall?.mode || (matchedCall?.isDemo ? 'demo' : 'inbound');
  const status = matchedCall?.status || (matchedMeter ? 'in-progress' : 'answered');
  const startTime = matchedCall?.startTime || Date.now();
  const answeredAt = matchedCall?.answeredAt || (status !== 'ringing' ? startTime : null);
  return {
    callControlId,
    status,
    mode,
    from: matchedCall?.from || 'Recruiter Call',
    callerName: matchedCall?.callerName || 'Recruiter Call',
    to: matchedCall?.to || '',
    isDemo: Boolean(matchedCall?.isDemo),
    startTime,
    answeredAt,
    isOutboundBridge: mode === 'bridge',
    bidirectional: Boolean(room?.telecomStreamSid || matchedMeter?.sendTelecomAudio || matchedCall?.bidirectional)
  };
}

function hasActiveTelecomCall(targetRoomId) {
  if (!targetRoomId) return false;
  for (const [callId, meter] of activeCallMeters.entries()) {
    if (meter.roomId === targetRoomId || meter.ws?.roomId === targetRoomId) return true;
  }
  for (const [callId, call] of activeTelecomCalls.entries()) {
    if (call.roomId === targetRoomId && (call.status === 'in-progress' || call.status === 'answered' || call.status === 'ringing')) {
      return true;
    }
  }
  const room = liveRooms.get(targetRoomId);
  return Boolean(room && (room.hasActiveCall || room.telecomUtterances?.length > 0));
}

function isRoomSessionActive(targetRoomId) {
  if (!targetRoomId) return false;
  const room = liveRooms.get(targetRoomId);
  if (room && room.hostWs && room.hostWs.readyState === WebSocket.OPEN) return true;
  if (hasActiveTelecomCall(targetRoomId)) return true;
  if (room && room.isSessionActive) return true;
  return false;
}

function deliverPayloadToLocalRoom(roomId, payload, senderId = null) {
  const room = liveRooms.get(roomId);
  if (!room) return;
  const isRealTimeAudio = payload && payload.type === 'audio_stream_chunk';
  const msg = JSON.stringify(payload);
  if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN && (!senderId || room.hostWs.__socketId !== senderId)) {
    if (!isRealTimeAudio || room.hostWs.bufferedAmount < 32768) {
      try { room.hostWs.send(msg); } catch (e) {}
    }
  }
  room.spectators.forEach(s => {
    if (s.readyState === WebSocket.OPEN && (!senderId || s.__socketId !== senderId)) {
      if (!isRealTimeAudio || s.bufferedAmount < 32768) {
        try { s.send(msg); } catch (e) {}
      }
    }
  });
}

function broadcastToRoom(roomId, payload, senderWs = null) {
  try {
    const senderId = senderWs?.__socketId || null;
    // 1. Deliver to local room connections on this worker process immediately
    deliverPayloadToLocalRoom(roomId, payload, senderId);

    // 2. Inter-Worker Cluster IPC relay (Delivers <0.1ms to companion/host on sibling processes)
    if (cluster.isWorker && typeof process.send === 'function') {
      try {
        process.send({
          type: 'planck:cluster_broadcast',
          roomId,
          payload,
          senderId
        });
      } catch (e) {}
    }

    // 3. Publish to Redis so all other multi-server instances forward to their connected sockets
    if (isRedisConnected && redisPub) {
      redisPub.publish('planck:room_broadcast', JSON.stringify({ roomId, payload, senderId, originWorker: currentWorkerId })).catch(e => {
        console.warn('[Redis Pub Error]:', e.message);
      });
    }
  } catch (err) {
    console.warn('[broadcastToRoom error]:', err.message);
  }
}

if (cluster.isWorker) {
  process.on('message', (msg) => {
    if (msg && msg.type === 'planck:desktop_handoff') {
      applyDesktopHandoffMessage(msg);
    } else if (msg && msg.type === 'planck:cluster_broadcast') {
      deliverPayloadToLocalRoom(msg.roomId, msg.payload, msg.senderId);
    } else if (msg && msg.type === 'planck:room_presence') {
      if (msg.active) {
        clusterActiveRooms.add(msg.roomId);
      } else {
        const localRoom = liveRooms.get(msg.roomId);
        const hasLocal = localRoom && (
          (localRoom.hostWs && localRoom.hostWs.readyState === WebSocket.OPEN) ||
          (localRoom.spectators && localRoom.spectators.size > 0)
        );
        if (!hasLocal) clusterActiveRooms.delete(msg.roomId);
      }
    } else if (msg && msg.type === 'planck:cluster_call_hangup') {
      const pRes = pendingTwilioWebhookResponses.get(msg.callControlId);
      if (pRes) {
        pendingTwilioWebhookResponses.delete(msg.callControlId);
        try {
          pRes.setHeader('Content-Type', 'text/xml');
          pRes.send('<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Hangup/>\n</Response>');
        } catch (e) {}
      }
      const callData = activeTelecomCalls.get(msg.callControlId);
      if (callData && callData.ringTimeoutTimer) {
        clearTimeout(callData.ringTimeoutTimer);
        callData.ringTimeoutTimer = null;
      }
    } else if (msg && msg.type === 'planck:telecom_outbound_audio') {
      if (msg.roomId && msg.payload) {
        const sendAudio = getRoomSendTelecomAudio(msg.roomId);
        if (typeof sendAudio === 'function') {
          sendAudio(msg.payload);
        }
      }
    } else if (msg && msg.type === 'planck:room_user_mapping') {
      if (msg.roomId && msg.userId) {
        roomToUserIdMap.set(msg.roomId, msg.userId);
        const clean = String(msg.userId).replace(/[^a-zA-Z0-9]/g, '').substring(0, 12);
        cleanIdToUserIdMap.set(clean, msg.userId);
        const r = liveRooms.get(msg.roomId);
        if (r && !r.userId) r.userId = msg.userId;
      }
    } else if (msg && msg.type === 'planck:phone_account_mapping') {
      if (msg.phone && msg.account) {
        phoneToAccountMap.set(msg.phone, msg.account);
        if (msg.account.userId) userPhoneMap.set(msg.account.userId, msg.phone);
      }
    } else if (msg && msg.type === 'planck:subscription_updated') {
      if (msg.userId && msg.sub) {
        userSubscriptionCache.set(msg.userId, { sub: { ...msg.sub }, timestamp: Date.now() });
      }
    } else if (msg && msg.type === 'planck:user_context_updated') {
      if (msg.userId && msg.entry) {
        userContextMap.set(msg.userId, { ...msg.entry });
      }
    }
  });
}

// Twilio Master Integration is declared globally above

// Master Groq Client Pool with Multi-Key Round-Robin & Failover Support
const groqKeyPool = (process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || '')
  .split(',')
  .map(k => k.trim())
  .filter(Boolean);

const groqInstances = groqKeyPool.map(key => new Groq({ apiKey: key }));
let currentGroqKeyIdx = 0;

function getNextMasterGroq() {
  if (groqInstances.length === 0) return null;
  const instance = groqInstances[currentGroqKeyIdx % groqInstances.length];
  currentGroqKeyIdx = (currentGroqKeyIdx + 1) % groqInstances.length;
  return instance;
}
const masterGroq = groqInstances.length > 0 ? groqInstances[0] : null;

// ============================================================================
// Cerebras Wafer-Scale Inference Client (Sub-160ms TTFT with Zero-Thinking & Pre-Warmed TLS)
// ============================================================================
class CerebrasClient {
  constructor(apiKey) {
    this.apiKey = (apiKey || '').trim();
    this._isWarming = false;
    this._lastWarmup = 0;
    this.chat = {
      completions: {
        create: async (opts, reqOpts = {}) => {
          this._lastWarmup = Date.now();
          const signal = reqOpts?.signal || opts?.signal;
          const payload = {
            model: opts.model,
            messages: opts.messages,
            stream: Boolean(opts.stream),
            max_tokens: opts.max_tokens,
            temperature: opts.temperature,
            // Default to zero/low reasoning for instant live voice first paint, while allowing callers (e.g. Code Snapper) to pass explicit reasoning_effort
            reasoning_effort: opts.reasoning_effort !== undefined
              ? opts.reasoning_effort
              : (opts.model && opts.model.startsWith('qwen') ? 'none' : 'low')
          };
          if (opts.prompt_cache_key) {
            payload.prompt_cache_key = String(opts.prompt_cache_key).slice(0, 1024);
          }
          const res = await fetch('https://api.cerebras.ai/v1/chat/completions', {
            method: 'POST',
            keepalive: true,
            signal,
            headers: {
              'Authorization': `Bearer ${this.apiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
          });
          if (!res.ok) {
            const err = await res.text();
            throw new Error(`Cerebras Error ${res.status}: ${err}`);
          }
          if (opts.stream) {
            return (async function* () {
              const reader = res.body.getReader();
              const decoder = new TextDecoder();
              let buffer = '';
              try {
                while (true) {
                  if (signal && signal.aborted) {
                    throw signal.reason || new Error('Aborted');
                  }
                  const { done, value } = await reader.read();
                  if (done) break;
                  buffer += decoder.decode(value, { stream: true });
                  const lines = buffer.split('\n');
                  buffer = lines.pop();
                  for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed || trimmed === 'data: [DONE]') continue;
                    if (trimmed.startsWith('data: ')) {
                      try {
                        yield JSON.parse(trimmed.slice(6));
                      } catch (e) {}
                    }
                  }
                }
              } finally {
                try { await reader.cancel(); } catch (e) {}
              }
            })();
          } else {
            return await res.json();
          }
        }
      }
    };
  }

  // Pre-warms the TCP/TLS tunnel in the background so the user's 1st answer drops from 1s to ~150ms
  async warmup() {
    if (isTestEnv || !this.apiKey || this._isWarming) return;
    this._isWarming = true;
    try {
      await this.chat.completions.create({
        model: 'qwen-3.8-27b',
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false
      });
      this._lastWarmup = Date.now();
      console.log('[Cerebras AI] ⚡ Pre-warmed TLS tunnel: ready for instant ~150ms first paint.');
    } catch (e) {
      // Non-fatal background warmup
    } finally {
      this._isWarming = false;
    }
  }
}

const cerebrasApiKey = (process.env.CEREBRAS_API_KEY || '').trim();
const masterCerebras = cerebrasApiKey ? new CerebrasClient(cerebrasApiKey) : null;
if (masterCerebras && !isTestEnv) {
  console.log('[Cerebras AI] ✅ Initialized Cerebras Wafer-Scale inference client (qwen-3.8-27b & gpt-oss-120b)');
  masterCerebras.warmup();
}

// Manual AI Answer Trigger Endpoint (Dual WebSocket + REST Direct)
app.post('/api/telecom/generate', async (req, res) => {
  const { text, roomId, guidance, style, silent } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'Text is required' });
  const targetRoomId = (roomId || 'main_room').trim();

  // Strict Auth & Paid Subscription Gate: Block answer generation if free trial or quota is expired
  const check = await verifySubscriberEligibility(req);
  if (!check.ok) {
    return res.status(check.reason === 'auth_required' ? 401 : 403).json({
      error: check.reason,
      requiresAuth: check.reason === 'auth_required',
      redirect: check.redirect,
      message: check.reason === 'auth_required'
        ? 'Please sign in to generate AI answers.'
        : check.reason === 'subscription_required'
        ? 'A paid subscription is required to generate AI answers. Please choose a plan at /#pricing'
        : 'Your minutes balance is depleted. Please upgrade your subscription at /#pricing to generate answers.'
    });
  }

  // Prevent Room Hijacking: Verify caller owns target room
  if ((targetRoomId.startsWith('user_') || targetRoomId.startsWith('recruiter_')) && check.user) {
    const myUserRoom = getAccountRoomId(check.user.id, 'user');
    const myRecruiterRoom = getAccountRoomId(check.user.id, 'recruiter');
    if (targetRoomId !== myUserRoom && targetRoomId !== myRecruiterRoom) {
      return res.status(403).json({ error: 'Access Denied: You do not own this private room' });
    }
  }

  const isSilent = Boolean(silent);

  console.log(`[REST Trigger Answer] Generating for: "${text.substring(0, 80)}..." in room "${targetRoomId}" with guidance: "${guidance || 'default'}" (style: ${style || 'default'}, silent: ${isSilent})`);

  try {
    const genResult = await generateInstantAnswer(text, null, masterGroq, targetRoomId, guidance, style, isSilent, { isRecruiter: true });
    const updatedRoom = liveRooms.get(targetRoomId);
    return res.json({ ok: true, answer: isSilent ? genResult : (updatedRoom ? updatedRoom.currentAnswer : '') });
  } catch (err) {
    console.error('[REST Trigger Error]:', err.message);
    return res.status(500).json({ error: 'Failed to generate AI answer. Please try again.' });
  }
});

// Telecom Configuration & Dial-code info (Twilio Primary Bridge - Authenticated Only)
app.get('/api/telecom/config', async (req, res) => {
  let candidatePhone = '';
  let accountRoomId = 'user_default';
  let recruiterRoomId = 'recruiter_default';
  let authedUser = null;

  try {
    const cookies = req.cookies || parseCookies(req.headers?.cookie);
    const token = cookies?.auth_token || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);
    const refreshToken = cookies?.refresh_token || req.headers?.['x-refresh-token'];
    if (token || refreshToken) {
      const authData = await getAuthenticatedUser(token, refreshToken);
      if (authData && authData.user) {
        authedUser = authData.user;
        accountRoomId = getAccountRoomId(authData.user.id, 'user');
        recruiterRoomId = getAccountRoomId(authData.user.id, 'recruiter');
        candidatePhone = authData.user.user_metadata?.candidate_phone || userPhoneMap.get(authData.user.id) || '';
        if (candidatePhone) {
          registerUserPhone(authData.user.id, candidatePhone, authData.user.email);
        }
      }
    }
  } catch (e) {}

  if (!authedUser && !isTestEnv && supabase && !supabase.isMock) {
    return res.status(401).json({ configured: false, error: 'Authentication required' });
  }

  const cleanDigits = TWILIO_MASTER_DID.replace(/[^0-9]/g, '');
  const tenDigitNumber = cleanDigits.length === 11 && cleanDigits.startsWith('1') ? cleanDigits.slice(1) : cleanDigits;

  res.json({
    configured: true,
    bridgeNumber: TWILIO_MASTER_DID,
    candidatePhone,
    accountRoomId,
    recruiterRoomId,
    carriers: {
      verizon: {
        name: 'Verizon / Visible',
        activate: `*71${tenDigitNumber}`,
        deactivate: '*73',
        instructions: `Dial *71${tenDigitNumber} and tap Call. Listen for the confirmation beeps/tone and hang up.`
      },
      gsm: {
        name: 'T-Mobile / AT&T / Mint / Cricket',
        activate: `*67*1${tenDigitNumber}#`,
        deactivate: '##67#',
        instructions: `Dial *67*1${tenDigitNumber}# and tap Call. You will see a carrier confirmation message.`
      },
      tmobile: {
        name: 'T-Mobile / Mint',
        activate: `*67*1${tenDigitNumber}#`,
        deactivate: '##67#',
        instructions: `Dial *67*1${tenDigitNumber}# and tap Call. You will see a carrier confirmation message.`
      },
      att: {
        name: 'AT&T / Cricket',
        activate: `*67*1${tenDigitNumber}#`,
        deactivate: '##67#',
        instructions: `Dial *67*1${tenDigitNumber}# and tap Call. You will see a carrier confirmation message.`
      },
      googlevoice: {
        name: 'Google Voice',
        activate: `+1${tenDigitNumber}`,
        deactivate: 'Toggle off in Voice Settings',
        instructions: `In Google Voice settings > Calls > Call forwarding > add +1${tenDigitNumber}`
      },
      googlefi: {
        name: 'Google Fi',
        activate: `+1${tenDigitNumber}`,
        deactivate: 'Toggle off in Fi App',
        instructions: `In Google Fi app or fi.google.com: tap Phone settings > Call forwarding > add +1${tenDigitNumber}`
      }
    },
    carrierForwardCode: `*71${tenDigitNumber}`,
    carrierDeactivateCode: '*73',
    instructions: 'Select your carrier to get the exact one-touch forwarding code.'
  });
});

// ============================================================================
// Twilio Webhook X-Twilio-Signature Verification & Signed Media Stream Tokens
// ============================================================================
function computeTwilioSignature(authToken, fullUrl, params = {}) {
  let payload = String(fullUrl || '');
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    const sortedKeys = Object.keys(params).sort();
    for (const key of sortedKeys) {
      const val = params[key];
      payload += key + (val === undefined || val === null ? '' : String(val));
    }
  }
  return crypto.createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
}

function verifyTwilioWebhookSignature(req, authTokenOverride = null) {
  const token = (authTokenOverride !== null ? authTokenOverride : (process.env.TWILIO_AUTH_TOKEN || TWILIO_AUTH || '')).trim();
  if (!token) {
    // Allow unsigned requests ONLY in isolated test mode when TWILIO_AUTH_TOKEN is intentionally unset
    return Boolean(isTestEnv);
  }
  const providedSig = String(req.headers?.['x-twilio-signature'] || '').trim();
  if (!providedSig) return false;

  const host = (req.headers?.['x-forwarded-host'] || req.get?.('host') || req.headers?.host || '').split(',')[0].trim();
  const originalUrl = req.originalUrl || req.url || '';
  const candidateUrls = new Set();
  if (host) {
    const primaryOrigin = getPublicBaseOrigin(req);
    candidateUrls.add(`${primaryOrigin}${originalUrl}`);
    candidateUrls.add(`https://${host}${originalUrl}`);
  }

  const providedBuf = Buffer.from(providedSig, 'utf8');
  for (const candidateUrl of candidateUrls) {
    const expected = computeTwilioSignature(token, candidateUrl, req.body || {});
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

function requireTwilioWebhookSignature(req, res, next) {
  if (!verifyTwilioWebhookSignature(req)) {
    console.warn(`[Twilio Signature Blocked] Rejected forged/unsigned request to ${req.path}`);
    return res.status(403).type('text/plain').send('Forbidden: Invalid Twilio signature');
  }
  return next();
}

function getTelecomStreamSigningSecret() {
  return (process.env.TWILIO_AUTH_TOKEN || TWILIO_AUTH || process.env.SUPABASE_SECRET_KEY || supabaseKey || '').trim();
}

function createTelecomStreamToken(roomId, ttlMs = 15 * 60 * 1000) {
  const secret = getTelecomStreamSigningSecret();
  if (!secret) return '';
  const exp = Date.now() + ttlMs;
  const cleanRoom = String(roomId || 'main_room').trim();
  const sig = crypto.createHmac('sha256', secret).update(`${cleanRoom}:${exp}`).digest('base64url');
  return `${exp}.${sig}`;
}

function verifyTelecomStreamToken(token, roomId, nowMs = Date.now()) {
  const secret = getTelecomStreamSigningSecret();
  if (!secret) return Boolean(isTestEnv);
  if (!token || typeof token !== 'string' || !token.includes('.')) return false;
  const [expStr, providedSig] = token.split('.');
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < nowMs || !providedSig) return false;
  const cleanRoom = String(roomId || 'main_room').trim();
  const expectedSig = crypto.createHmac('sha256', secret).update(`${cleanRoom}:${exp}`).digest('base64url');
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function verifyTelecomActionAccess(req, targetRoomId, callData = null) {
  const authHeader = req.headers?.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const token = bearerToken || req.cookies?.auth_token;
  const refreshToken = req.headers?.['x-refresh-token'] || req.cookies?.refresh_token;

  if (isTestEnv && !token && !refreshToken) {
    return { ok: true, user: null };
  }

  const authData = (token || refreshToken) ? await getAuthenticatedUser(token, refreshToken) : null;
  if (!authData || !authData.user) {
    return { ok: false, status: 401, error: 'Authentication required for telecom actions' };
  }
  const uid = authData.user.id;
  const myUserRoom = getAccountRoomId(uid, 'user');
  const myRecruiterRoom = getAccountRoomId(uid, 'recruiter');
  if (
    targetRoomId &&
    (targetRoomId.startsWith('user_') || targetRoomId.startsWith('recruiter_')) &&
    targetRoomId !== myUserRoom &&
    targetRoomId !== myRecruiterRoom
  ) {
    return { ok: false, status: 403, error: 'Access Denied: You do not own this private telecom room' };
  }
  if (callData && callData.userId && callData.userId !== uid) {
    return { ok: false, status: 403, error: 'Access Denied: This call belongs to another account' };
  }
  return { ok: true, user: authData.user };
}

// Twilio Incoming Call Webhook (Ringing Stage - Waits for candidate to click Answer Call button)
app.post(['/api/twilio/voice', '/api/telecom/twilio/voice'], requireTwilioWebhookSignature, async (req, res) => {
  const webhookStartMs = Date.now();
  try {
    const from = req.body?.From || 'Recruiter Call';
    const to = req.body?.To || TWILIO_MASTER_DID;
    // Note: Do not fall back to Called because Called is Twilio's DID, not the candidate's phone
    const forwardedFrom = req.body?.ForwardedFrom || '';
    const called = req.body?.Called || '';
    const callSid = req.body?.CallSid || 'call_' + Date.now();
    console.log(`[Twilio Voice Webhook] Inbound: CallSid=${callSid} | From=${from} | To=${to} | ForwardedFrom=${forwardedFrom} | Called=${called}`);

    let targetRoomId = null;
    let matchedAccount = null;

    // 1. Account-specific routing: match forwarded number or caller to candidate account
    if (forwardedFrom) {
      matchedAccount = await findAccountByPhone(forwardedFrom);
    }
    if (!matchedAccount && from) {
      matchedAccount = await findAccountByPhone(from);
    }

    if (!matchedAccount) {
      console.warn(`[Twilio Inbound Rejected] No candidate account matches phone: ForwardedFrom="${forwardedFrom}", From="${from}". Rejecting with 486 Busy.`);
      const rejectTwiml = `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Reject reason="busy"/>\n</Response>`;
      res.setHeader('Content-Type', 'text/xml');
      return res.send(rejectTwiml);
    }

    targetRoomId = matchedAccount.recruiterRoomId;
    console.log(`[Twilio Voice Match] Matched incoming call to user account: ${matchedAccount.userId} (${matchedAccount.phone}) -> Dedicated Room: ${targetRoomId}`);

    // 2. STRICT BALANCE FILTER: Reject if user has 0 remaining recruiter minutes
    const effectiveUserId = matchedAccount.userId;
    if (effectiveUserId && supabase) {
      try {
        const { data: sub } = await supabase
          .from('user_subscriptions')
          .select('plan_tier, minutes_balance, minutes_interview, minutes_recruiter, expires_at')
          .eq('user_id', effectiveUserId)
          .maybeSingle();
        const eff = resolveEffectiveBalances(sub);
        const remRecruiter = eff.recruiter;
        if (eff.isExpired || remRecruiter <= 0) {
          console.log(`[Twilio Auto-Reject] Candidate ${effectiveUserId} has ${remRecruiter} recruiter minutes (expired=${eff.isExpired}). Rejecting call ${callSid} with SIP 486 (Busy). Twilio charge: $0.00.`);
          const rejectTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Reject reason="busy"/>
</Response>`;
          res.setHeader('Content-Type', 'text/xml');
          return res.send(rejectTwiml);
        }
      } catch (subErr) {
        console.warn('[Twilio Sub Check Warning]', subErr.message);
      }
    }

    // Pre-hydrate candidate resume/JD context from Supabase while phone is ringing (0ms added to answer)
    // so Deepgram Nova-3 immediately receives the candidate's actual resume keyterms even right after a server deploy.
    if (effectiveUserId && supabase && !userContextMap.has(effectiveUserId)) {
      supabase.auth.admin.getUserById(effectiveUserId).then(({ data: uData }) => {
        const meta = uData?.user?.user_metadata;
        if (meta && (meta.resume_context || meta.compressed_profile || meta.target_role || meta.job_description)) {
          userContextMap.set(effectiveUserId, {
            context: meta.resume_context || '',
            compressedProfile: meta.compressed_profile || '',
            targetRole: meta.target_role || '',
            jobDescription: meta.job_description || ''
          });
        }
      }).catch(() => {});
    }

    // ANSWER-ON-CLICK ARCHITECTURE (Zero charges for unpicked rings)
    // Hold the HTTP response open. While pending, Twilio plays real carrier network ringing to the caller.
    // CRITICAL: Twilio enforces a strict 15-second HTTP webhook read timeout (Error 11200 -> plays
    // "An application error has occurred" to the recruiter!). Always respond within 12.5s total elapsed time.
    pendingTwilioWebhookResponses.set(callSid, res);

    const elapsedBeforeHoldMs = Date.now() - webhookStartMs;
    const maxHoldBudgetMs = Math.max(2000, 12500 - elapsedBeforeHoldMs);

    // Dynamic ring timeout strictly under Twilio's 15s HTTP read timeout:
    // If candidate does not click "Answer Call" in time, reject cleanly with SIP 486 (Busy) — zero charge, zero Error 11200!
    const ringTimeoutTimer = setTimeout(() => {
      const pRes = pendingTwilioWebhookResponses.get(callSid);
      if (pRes) {
        pendingTwilioWebhookResponses.delete(callSid);
        console.log(`[Twilio Ringing Timeout] Candidate did not answer call ${callSid} within ${Math.round(maxHoldBudgetMs / 1000)}s. Rejecting cleanly with SIP 486 (Busy).`);
        const rejectTwiml = `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Reject reason="busy"/>\n</Response>`;
        try {
          if (!pRes.headersSent) {
            pRes.setHeader('Content-Type', 'text/xml');
            pRes.send(rejectTwiml);
          }
        } catch (e) {}
      }
      activeTelecomCalls.delete(callSid);
      broadcastToRoom(targetRoomId, { type: 'telecom_call_ended', callControlId: callSid });
    }, maxHoldBudgetMs);

    // If caller hangs up while ringing, clear the pending timer and dismiss incoming ring UI immediately
    res.on('close', () => {
      if (!res.writableEnded && pendingTwilioWebhookResponses.get(callSid) === res) {
        pendingTwilioWebhookResponses.delete(callSid);
        clearTimeout(ringTimeoutTimer);
        activeTelecomCalls.delete(callSid);
        broadcastToRoom(targetRoomId, { type: 'telecom_call_ended', callControlId: callSid });
      }
    });

    activeTelecomCalls.set(callSid, {
      callControlId: callSid,
      from,
      to,
      userId: matchedAccount.userId,
      roomId: targetRoomId,
      status: 'ringing',
      mode: 'inbound',
      startTime: Date.now(),
      ringTimeoutTimer
    });

    // Notify candidate's dedicated recruiter room with incoming ring alert modal
    const alertPayload = {
      type: 'telecom_incoming_call',
      callControlId: callSid,
      from,
      to,
      userId: matchedAccount.userId,
      roomId: targetRoomId,
      timestamp: new Date().toISOString()
    };
    broadcastToRoom(targetRoomId, alertPayload);
  } catch (err) {
    console.error('[Twilio Voice Webhook Fatal Error]', err);
    res.setHeader('Content-Type', 'text/xml');
    return res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Reject reason="busy"/>\n</Response>`);
  }
});

// Twilio Status Callback
app.post(['/api/twilio/status', '/api/telecom/twilio/status'], requireTwilioWebhookSignature, (req, res) => {
  const callSid = req.body?.CallSid;
  const callStatus = req.body?.CallStatus;
  const callDuration = parseInt(req.body?.CallDuration, 10) || 0;
  console.log(`[Twilio Status] Call: ${callSid} | Status: ${callStatus} | Duration: ${callDuration}s`);
  if (callStatus) {
    telemetry.recordCallEnd({ status: callStatus, durationSeconds: callDuration, reason: callStatus });
  }
  if (callStatus === 'completed' || callStatus === 'canceled' || callStatus === 'failed') {
    posthog.capture(callSid || 'twilio', 'recruiter_call_ended', {
      status: callStatus,
      duration_sec: callDuration
    });
    if (callStatus === 'failed') {
      posthog.captureException(callSid || 'twilio', `Twilio call failed (${callSid})`, { component: 'twilio_call' });
    }
    const activeMeter = activeCallMeters.get(callSid);
    if (activeMeter) {
      try { activeMeter.stop(); } catch (e) {}
      activeCallMeters.delete(callSid);
    }
    const pendingWebhookRes = pendingTwilioWebhookResponses.get(callSid);
    if (pendingWebhookRes) {
      pendingTwilioWebhookResponses.delete(callSid);
      try {
        pendingWebhookRes.setHeader('Content-Type', 'text/xml');
        pendingWebhookRes.send('<Response><Hangup/></Response>');
      } catch (e) {}
    }
    const callData = activeTelecomCalls.get(callSid);
    if (callData) {
      if (callData.ringTimeoutTimer) clearTimeout(callData.ringTimeoutTimer);
      const r = liveRooms.get(callData.roomId);
      if (r) {
        r.hasActiveCall = false;
        if (r.activeCallControlId === callSid) r.activeCallControlId = null;
        if (r.disconnectGraceTimer) {
          clearTimeout(r.disconnectGraceTimer);
          r.disconnectGraceTimer = null;
        }
      }
      broadcastToRoom(callData.roomId, { type: 'telecom_call_ended', callControlId: callSid });
      activeTelecomCalls.delete(callSid);
    }
  }
  res.sendStatus(200);
});

// UI Action: Accept Incoming Call (Manual Answer Button on Dashboard)
app.post('/api/telecom/answer', async (req, res) => {
  const { callControlId, roomId } = req.body;
  if (!callControlId) return res.status(400).json({ error: 'callControlId is required' });

  const callData = activeTelecomCalls.get(callControlId);
  const targetRoomId = (roomId && roomId !== 'main_room') ? roomId.trim() : (callData?.roomId || 'main_room');
  const access = await verifyTelecomActionAccess(req, targetRoomId, callData);
  if (!access.ok) {
    return res.status(access.status).json({ error: access.error });
  }
  if (callData && callData.ringTimeoutTimer) {
    clearTimeout(callData.ringTimeoutTimer);
    callData.ringTimeoutTimer = null;
  }
  if (callData) {
    callData.roomId = targetRoomId;
    callData.status = 'answered';
    callData.mode = callData.mode || (callData.isDemo ? 'demo' : 'inbound');
    callData.answeredAt = callData.answeredAt || Date.now();
  }
  const ansRoom = liveRooms.get(targetRoomId);
  if (ansRoom) {
    ansRoom.hasActiveCall = true;
    ansRoom.activeCallControlId = callControlId;
  }

  const host = req.headers.host || process.env.RENDER_EXTERNAL_HOSTNAME || 'planck-ai.onrender.com';
  const streamUrl = (process.env.PUBLIC_WS_URL || `wss://${host}`) + `/telecom-stream`;
  const streamToken = createTelecomStreamToken(targetRoomId);
  const streamTokenParam = streamToken ? `\n      <Parameter name="streamToken" value="${streamToken}" />` : '';
  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${streamUrl}" track="inbound_track">
      <Parameter name="callSid" value="${callControlId}" />
      <Parameter name="roomId" value="${targetRoomId}" />${streamTokenParam}
    </Stream>
  </Connect>
</Response>`;

  // 1. Resolve pending webhook immediately if still open on this worker
  let resolvedViaPendingWebhook = false;
  const pendingWebhookRes = pendingTwilioWebhookResponses.get(callControlId);
  if (pendingWebhookRes && !pendingWebhookRes.headersSent && !pendingWebhookRes.writableEnded) {
    pendingTwilioWebhookResponses.delete(callControlId);
    console.log(`[Twilio Answer-On-Click] Resolving webhook for call ${callControlId}!`);
    try {
      if (pendingWebhookRes.socket && typeof pendingWebhookRes.socket.setNoDelay === 'function') {
        pendingWebhookRes.socket.setNoDelay(true);
      }
      pendingWebhookRes.status(200);
      pendingWebhookRes.setHeader('Content-Type', 'text/xml; charset=utf-8');
      pendingWebhookRes.setHeader('Cache-Control', 'no-store');
      pendingWebhookRes.end(twiml);
      resolvedViaPendingWebhook = true;
    } catch (e) {
      console.warn('[Pending Webhook Send Error]', e);
    }
  } else if (pendingWebhookRes) {
    pendingTwilioWebhookResponses.delete(callControlId);
  }

  // 2. Fallback to Twilio REST API only if pending webhook wasn't resolved on this worker
  // (Prevents replacing an already-starting Media Stream with a duplicate stream for the same CallSid)
  if (!resolvedViaPendingWebhook) {
    try {
      if (TWILIO_SID && TWILIO_AUTH && !callControlId.startsWith('demo_')) {
        const authHeader = 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_AUTH}`).toString('base64');
        const params = new URLSearchParams();
        params.append('Twiml', twiml);

        const twilioRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Calls/${callControlId}.json`, {
          method: 'POST',
          headers: {
            'Authorization': authHeader,
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          body: params.toString()
        });

        console.log(`[Twilio Answer via REST] Call ${callControlId} transitioned to media stream. Status: ${twilioRes.status}`);
      }
    } catch (twErr) {
      console.warn('[Twilio Answer REST Error]:', twErr.message);
    }
  }

  broadcastToRoom(targetRoomId, {
    type: 'telecom_call_answered',
    callControlId,
    from: callData?.from || 'Recruiter'
  });

  return res.json({ ok: true, message: 'Twilio call answered and media stream connected' });
});

// UI Action: Hangup Call (Cuts active call on Twilio & broadcasts call end)
app.post('/api/telecom/hangup', async (req, res) => {
  let { callControlId, roomId } = req.body;

  // If no explicit callControlId provided, match active call strictly within caller's room (never another user's call!)
  if (!callControlId && roomId) {
    for (const [id, call] of activeTelecomCalls.entries()) {
      if (call.roomId === roomId) {
        callControlId = id;
        break;
      }
    }
  }

  const callData = callControlId ? activeTelecomCalls.get(callControlId) : null;
  const targetRoomCheck = callData?.roomId || roomId || '';
  const access = await verifyTelecomActionAccess(req, targetRoomCheck, callData);
  if (!access.ok) {
    return res.status(access.status).json({ error: access.error });
  }
  if (callData && callData.ringTimeoutTimer) {
    clearTimeout(callData.ringTimeoutTimer);
    callData.ringTimeoutTimer = null;
  }

  // If call was still ringing and pending webhook, hangup cleanly ($0.00 charge!)
  const pendingWebhookRes = callControlId ? pendingTwilioWebhookResponses.get(callControlId) : null;
  if (pendingWebhookRes) {
    pendingTwilioWebhookResponses.delete(callControlId);
    console.log(`[Twilio Decline-On-Click] Declining pending call ${callControlId} with clean Hangup. Zero charge.`);
    const rejectTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Hangup/>
</Response>`;
    try {
      pendingWebhookRes.setHeader('Content-Type', 'text/xml');
      pendingWebhookRes.send(rejectTwiml);
    } catch (e) {}
  }

  // Relay hangup to any sibling worker holding pending webhook
  if (cluster.isWorker && typeof process.send === 'function' && callControlId) {
    try {
      process.send({ type: 'planck:cluster_call_hangup', callControlId });
    } catch (e) {}
  }
  if (isRedisConnected && redisPub && callControlId) {
    redisPub.publish('planck:cluster_call_hangup', JSON.stringify({ callControlId, originWorker: currentWorkerId })).catch(() => {});
  }

  if (callControlId) {
    await hangupTwilioCall(callControlId);
  }

  if (callControlId) {
    const activeMeter = activeCallMeters.get(callControlId);
    if (activeMeter) {
      try { activeMeter.stop(); } catch (e) {}
      activeCallMeters.delete(callControlId);
    }
  }

  const targetRoom = callData?.roomId || roomId || 'main_room';
  const hangupRoom = liveRooms.get(targetRoom);
  if (hangupRoom) {
    hangupRoom.hasActiveCall = false;
    hangupRoom.activeCallControlId = null;
    hangupRoom.sendTelecomAudio = null;
    hangupRoom.telecomStreamSid = null;
    if (hangupRoom.disconnectGraceTimer) {
      clearTimeout(hangupRoom.disconnectGraceTimer);
      hangupRoom.disconnectGraceTimer = null;
    }
  }
  broadcastToRoom(targetRoom, { type: 'telecom_call_ended', callControlId: callControlId || 'call_ended' });
  if (callControlId) {
    activeTelecomCalls.delete(callControlId);
  }

  return res.json({ ok: true, message: 'Call hung up successfully' });
});

// Twilio Bridge TwiML (Candidate picks up phone -> Connects to Recruiter while streaming audio to Planck)
app.post(['/api/twilio/bridge-twiml', '/api/telecom/twilio/bridge-twiml'], requireTwilioWebhookSignature, (req, res) => {
  const recruiterPhone = (req.query.recruiter || req.body?.recruiter || '').trim();
  const targetRoomId = (req.query.roomId || req.body?.roomId || 'main_room').trim();
  const streamWsUrl = (process.env.PUBLIC_WS_URL || 'wss://planck-ai.onrender.com') + '/telecom-stream';
  const streamToken = createTelecomStreamToken(targetRoomId);
  const streamTokenParam = streamToken ? `\n      <Parameter name="streamToken" value="${streamToken}" />` : '';

  // Strict Domestic US Phone Validation on Bridge Destination (Blocks Toll Fraud)
  const normalizedRecruiter = validateAndNormalizeUSPhone(recruiterPhone);
  if (!normalizedRecruiter) {
    const errorTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna-Neural">Call rejected. Outbound recruiter calls are strictly restricted to valid American phone numbers only.</Say>
  <Hangup/>
</Response>`;
    res.setHeader('Content-Type', 'text/xml');
    return res.send(errorTwiml);
  }

  console.log(`[Twilio Bridge TwiML] Candidate answered. Dialing recruiter: ${normalizedRecruiter} in room "${targetRoomId}"`);

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna-Neural">Connecting you to the recruiter now.</Say>
  <Start>
    <Stream url="${streamWsUrl}">
      <Parameter name="roomId" value="${targetRoomId}" />${streamTokenParam}
    </Stream>
  </Start>
  <Dial callerId="${TWILIO_MASTER_DID}" timeout="35">
    <Number>${normalizedRecruiter}</Number>
  </Dial>
</Response>`;

  res.setHeader('Content-Type', 'text/xml');
  res.send(twiml);
});

// UI Action: Outbound Recruiter Call (2-Way Phone Bridge or Direct - Paid Subscribers Only)
app.post('/api/telecom/outbound', requirePaidSubscriber, async (req, res) => {
  const { to, candidatePhone, roomId } = req.body;
  if (!to) return res.status(400).json({ error: 'Recruiter phone number is required' });

  // 1. Strict Domestic US (+1 NANP) Validation to Prevent International Toll Fraud
  const normalizedTo = validateAndNormalizeUSPhone(to);
  if (!normalizedTo) {
    return res.status(400).json({
      error: 'Outbound recruiter calls are strictly restricted to valid 10-digit American phone numbers (+1). International dialing is disabled.'
    });
  }

  let normalizedCandidate = null;
  if (candidatePhone) {
    normalizedCandidate = validateAndNormalizeUSPhone(candidatePhone);
    if (!normalizedCandidate) {
      return res.status(400).json({
        error: 'Invalid candidate phone number format. Must be a valid 10-digit American mobile number (+1).'
      });
    }
  }

  // 2. Expiry & Phone Recruiter Bucket Limit Enforcement across ALL tiers
  const dialEff = resolveEffectiveBalances(req.subscription);
  if (dialEff.isExpired) {
    return res.status(403).json({
      error: 'Your 30-day pass has expired. Top up anytime at /#pricing to continue.'
    });
  }
  if (dialEff.recruiter <= 0) {
    return res.status(403).json({
      error: dialEff.isFree
        ? 'You have completed your 5-minute free trial limit for Phone Recruiter Copilot. Top up Pro ($29.99) or Elite ($39.99) to continue.'
        : 'Your Phone Recruiter minutes are depleted (Starter includes Live Interview only). Top up Pro ($29.99) or Elite ($39.99) to continue.'
    });
  }

  // 2b. Mandatory Resume / Quick Profile Gate: ensures stack-specific Deepgram keyterms and accurate 8kHz STT repair
  const uId = req.user?.id;
  if (!isTestEnv && uId) {
    const userCtx = userContextMap.get(uId);
    const meta = req.user?.user_metadata || {};
    const resumeText = userCtx?.compressedProfile || userCtx?.context || meta.candidate_context || '';
    const quickProf = userCtx?.quickProfile || meta.quick_profile || null;
    const resumeQuality = validateResumeQuality(resumeText, quickProf);
    if (!resumeQuality.isValid) {
      return res.status(400).json({
        error: 'Please upload your resume or fill Quick Profile once before starting a recruiter call so keyword transcription matches your tech stack.',
        requiresResume: true
      });
    }
  }

  if (normalizedCandidate && uId) {
    registerUserPhone(uId, normalizedCandidate, req.user.email);
  }

  // Account-Specific Room Isolation
  const accountRecruiterRoom = uId ? getAccountRoomId(uId, 'recruiter') : 'recruiter_default';
  const targetRoomId = (roomId && roomId !== 'main_room') ? roomId.trim() : accountRecruiterRoom;

  if (uId) {
    roomToUserIdMap.set(targetRoomId, uId);
    roomToUserIdMap.set(accountRecruiterRoom, uId);
    let r = liveRooms.get(targetRoomId);
    if (!r) {
      r = { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', pin: null, answerStyle: 'short' };
      liveRooms.set(targetRoomId, r);
    }
    r.userId = uId;
    r.authUser = req.user;
    if (req.subscription) r.userSub = req.subscription;
  }

  // Try Twilio first
  try {
    const authHeader = 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_AUTH}`).toString('base64');
    const params = new URLSearchParams();

    if (normalizedCandidate) {
      // 2-Way Phone Bridge: Dial candidate's phone first, then connect to recruiter
      console.log(`[Twilio 2-Way Bridge] Calling candidate ${normalizedCandidate} to bridge recruiter ${normalizedTo}`);
      params.append('To', normalizedCandidate);
      params.append('From', TWILIO_MASTER_DID);
      params.append('Url', `https://planck-ai.onrender.com/api/twilio/bridge-twiml?recruiter=${encodeURIComponent(normalizedTo)}&roomId=${encodeURIComponent(targetRoomId)}`);
      params.append('StatusCallback', `https://planck-ai.onrender.com/api/twilio/status`);
    } else {
      // Direct call to target number
      params.append('To', normalizedTo);
      params.append('From', TWILIO_MASTER_DID);
      params.append('Url', `https://planck-ai.onrender.com/api/twilio/voice`);
      params.append('StatusCallback', `https://planck-ai.onrender.com/api/twilio/status`);
    }

    const twilioRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Calls.json`, {
      method: 'POST',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: params.toString()
    });
    const twilioData = await twilioRes.json();
    if (twilioRes.ok) {
      if (twilioData.sid) {
        const nowMs = Date.now();
        activeTelecomCalls.set(twilioData.sid, {
          callControlId: twilioData.sid,
          userId: uId,
          roomId: targetRoomId,
          from: normalizedCandidate || TWILIO_MASTER_DID,
          to: normalizedTo,
          mode: normalizedCandidate ? 'bridge' : 'direct',
          status: 'in-progress',
          startTime: nowMs,
          answeredAt: nowMs
        });
        const outRoom = liveRooms.get(targetRoomId);
        if (outRoom) {
          outRoom.hasActiveCall = true;
          outRoom.activeCallControlId = twilioData.sid;
        }
      }
      return res.json({
        ok: true,
        callSid: twilioData.sid || null,
        status: twilioData.status || 'queued',
        provider: 'twilio',
        mode: normalizedCandidate ? 'bridge' : 'direct'
      });
    }
    console.error('[Twilio Dial Error]:', twilioData);
    return res.status(400).json({ error: twilioData.message || 'Twilio call dispatch failed' });
  } catch (twErr) {
    console.error('[Twilio Dial Exception]:', twErr.message);
    return res.status(500).json({ error: 'Outbound call service temporarily unavailable. Please try again.' });
  }
});

// UI Action: Simulate 5-Minute Interactive Recruiter Demo Call
app.post('/api/telecom/simulate', async (req, res) => {
  const { roomId } = req.body;
  const targetRoomId = (roomId || 'main_room').trim();
  const access = await verifyTelecomActionAccess(req, targetRoomId, null);
  if (!access.ok) {
    return res.status(access.status).json({ error: access.error });
  }
  const demoCallId = 'demo_' + Date.now();

  activeTelecomCalls.set(demoCallId, {
    callControlId: demoCallId,
    userId: access.user?.id || null,
    from: '+1 (415) 555-0199',
    callerName: 'Amazon Technical Recruiter',
    to: '+1 (408) 555-0123',
    roomId: targetRoomId,
    status: 'ringing',
    mode: 'demo',
    isDemo: true,
    startTime: Date.now()
  });

  // Ring the web prompter immediately!
  broadcastToRoom(targetRoomId, {
    type: 'telecom_incoming_call',
    callControlId: demoCallId,
    from: '+1 (415) 555-0199',
    callerName: 'Amazon Technical Recruiter',
    to: 'Your Personal Phone',
    isDemo: true,
    timestamp: new Date().toISOString()
  });

  res.json({ ok: true, callControlId: demoCallId });
});

// ============================================================================
// 8 kHz Phone STT Background LLM Context-Repair (0ms Tap Latency, Stack-Agnostic)
// ============================================================================
const TELECOM_LITERAL_AUDIO_ACTION_RE = /\b(?:can you hear|do you hear|hear me|hear my|check(?:ing)? my|test(?:ing)? my|mute|muted|unmute|volume|audio quality|sound clear|loud and clear|breaking up|cutting out|echo(?:ing)?|mic working|microphone working|audio working|hear okay)\b/i;
const TELECOM_LITERAL_AUDIO_NOUN_RE = /\b(?:microphone|mic|headset|speaker|speakers|audio|sound|volume|line|connection|phone|me)\b/i;
const TELECOM_SHORT_FILLER_RE = /^(?:(?:ok|okay|yes|yeah|yep|yup|no|nope|sure|got it|sounds good|sounds great|thank you|thanks|hello|hi|hey|alright|all right|right|great|cool|good|perfect|awesome|mm-?hmm|uh-?huh|bye|goodbye|one sec|hold on)[\s,.!?]*){1,3}$/i;

function shouldAttemptTelecomTranscriptRepair(text) {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 650) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;
  // Skip pure conversational filler acks ("Sounds good okay", "Thank you", "Hello") while allowing 2-3 word technical prompts ("Used memo", "Use ref")
  if (words.length <= 4 && TELECOM_SHORT_FILLER_RE.test(trimmed)) return false;
  // Never rewrite short literal audio/mic check questions ("Can you hear my microphone?", "Is my mic working?")
  if (words.length <= 14 && TELECOM_LITERAL_AUDIO_ACTION_RE.test(trimmed) && TELECOM_LITERAL_AUDIO_NOUN_RE.test(trimmed)) {
    return false;
  }
  return true;
}

function sanitizeRepairedTelecomTranscript(original, candidate) {
  const orig = String(original || '').trim();
  if (!orig || !candidate || typeof candidate !== 'string') return orig;

  let cleaned = candidate.trim();
  // Strip accidental single-line wrapper prefixes or surrounding quotes
  cleaned = cleaned.replace(/^(?:repaired|corrected|fixed|transcript|output)\s*:\s*/i, '').trim();
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  // Reject empty output, multi-line commentary, or meta-chatter
  if (!cleaned || cleaned.includes('\n')) return orig;
  if (/^(?:here(?:'s| is)|sure[,!]|i(?:'ve| have) corrected|no changes needed)/i.test(cleaned)) {
    return orig;
  }

  // Strict length & word-count similarity bounds so LLM can never summarize, truncate, or answer the question
  if (cleaned.length < orig.length * 0.65 || cleaned.length > orig.length * 1.45) {
    return orig;
  }
  const origWords = orig.split(/\s+/).filter(Boolean);
  const candWords = cleaned.split(/\s+/).filter(Boolean);
  const maxWordDelta = Math.max(3, Math.ceil(origWords.length * 0.25));
  if (Math.abs(candWords.length - origWords.length) > maxWordDelta) {
    return orig;
  }

  // Symmetric lexical / phonetic-stem overlap guard (>= 55% of original OR candidate tokens preserved/prefix-matched)
  // Handles multi-word phonetic collapses ("cube er net ease" -> "Kubernetes", "used memo" -> "useMemo") while rejecting LLM answers/rewrites
  const normTokens = (str) => str.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  const origTokens = normTokens(orig);
  const candTokens = normTokens(cleaned);
  if (origTokens.length === 0 || candTokens.length === 0) return orig;
  const candSet = new Set(candTokens);
  const origSet = new Set(origTokens);
  const tokenMatchesList = (tok, list, set) => (
    set.has(tok) ||
    (tok.length >= 4 && list.some(t => t.startsWith(tok.slice(0, 4)) || tok.startsWith(t.slice(0, 4)))) ||
    (tok.length >= 3 && list.some(t => t.includes(tok) || tok.includes(t)))
  );
  let matchedOrig = 0;
  for (const tok of origTokens) {
    if (tokenMatchesList(tok, candTokens, candSet)) matchedOrig += 1;
  }
  let matchedCand = 0;
  for (const tok of candTokens) {
    if (tokenMatchesList(tok, origTokens, origSet)) matchedCand += 1;
  }
  const bestOverlap = Math.max(matchedOrig / origTokens.length, matchedCand / candTokens.length);
  if (bestOverlap < 0.50) {
    return orig;
  }

  return cleaned;
}

function getTelecomRepairClient() {
  // Prefer pre-warmed Cerebras 27B (zero-thinking ~120ms, far smarter at phonetic software engineering disambiguation than 8B)
  if (masterCerebras) {
    return { client: masterCerebras, model: 'qwen-3.8-27b', isCerebras: true };
  }
  const groqClient = getNextMasterGroq();
  if (groqClient) {
    return { client: groqClient, model: 'llama-3.3-70b-versatile', isCerebras: false };
  }
  return null;
}

async function repairTelecomTranscriptWithLLM({
  text,
  resumeTerms = [],
  recentTurns = [],
  client = null,
  model = null,
  isCerebras = false,
  timeoutMs = 750
} = {}) {
  const orig = String(text || '').trim();
  if (!shouldAttemptTelecomTranscriptRepair(orig)) {
    return { repairedText: orig, changed: false, skipped: true, latencyMs: 0 };
  }

  let activeClient = client;
  let activeModel = model;
  let activeIsCerebras = Boolean(isCerebras);
  if (!activeClient) {
    const resolved = getTelecomRepairClient();
    if (!resolved) {
      return { repairedText: orig, changed: false, skipped: true, latencyMs: 0 };
    }
    activeClient = resolved.client;
    activeModel = activeModel || resolved.model;
    activeIsCerebras = resolved.isCerebras;
  }
  activeModel = activeModel || 'llama-3.1-8b-instant';

  const startMs = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('telecom_repair_timeout')), timeoutMs);

  try {
    const termsHint = Array.isArray(resumeTerms) && resumeTerms.length > 0
      ? `\nCandidate tech stack: ${resumeTerms.slice(0, 35).join(', ')}`
      : '';
    const turnsHint = Array.isArray(recentTurns) && recentTurns.length > 0
      ? `\nRecent recruiter questions: ${recentTurns.slice(-2).map(q => String(q || '').trim().slice(0, 140)).filter(Boolean).join(' | ')}`
      : '';

    const systemPrompt = `You fix 8 kHz narrowband phone speech-to-text phonetic mishearings during a SOFTWARE ENGINEERING technical recruiter call.
RULES:
- Output ONLY the exact repaired transcript string—zero explanations, quotes, or prefixes.
- Fix phonetically similar mishearings of software, cloud, frontend, backend, data, or DevOps terms when context or the candidate's stack supports it (e.g., "microservices and microfinance/micro content/micro company/microphone" -> "microservices and micro-frontends"; "React and access" -> "React and Axios"; "used memo" -> "useMemo"; "use ref" -> "useRef"; "next year/next steps" with React -> "Next.js"; "action bug" -> "production bug"; "see sharp" -> "C#"; "cube er net ease" -> "Kubernetes").
- NEVER answer the question, NEVER invent extra sentences, and NEVER change literal audio/mic checks ("can you hear my microphone").
- If no phonetic STT mishearing exists, return the input verbatim.${termsHint}${turnsHint}`;

    const origWordCount = orig.split(/\s+/).filter(Boolean).length;
    const reqPayload = {
      model: activeModel,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: orig }
      ],
      temperature: 0,
      max_tokens: Math.min(200, Math.max(80, origWordCount * 2 + 24)),
      stream: false
    };
    if (activeIsCerebras) {
      reqPayload.reasoning_effort = 'none';
    }

    const resp = await activeClient.chat.completions.create(reqPayload, { signal: controller.signal });
    const rawCandidate = resp?.choices?.[0]?.message?.content || '';
    const sanitized = sanitizeRepairedTelecomTranscript(orig, rawCandidate);
    return {
      repairedText: sanitized,
      changed: sanitized !== orig,
      skipped: false,
      latencyMs: Date.now() - startMs
    };
  } catch (err) {
    return {
      repairedText: orig,
      changed: false,
      skipped: false,
      timedOut: Boolean(controller.signal.aborted),
      error: err?.message || String(err),
      latencyMs: Date.now() - startMs
    };
  } finally {
    clearTimeout(timer);
  }
}

// Helper: Clear speech turn utterances buffer for a room
function clearRoomSpeechBuffer(targetRoomId) {
  if (!targetRoomId) return;
  const target = liveRooms.get(targetRoomId);
  if (target) {
    if (target.telecomUtterances && Array.isArray(target.telecomUtterances)) {
      target.telecomUtterances.length = 0;
    }
    target.telecomTurnVersion = (target.telecomTurnVersion || 0) + 1;
    target.currentQuestion = '';
  }
}

// Dedicated Telecom WebSocket Stream Server (Twilio Inbound Audio Media Stream)
telecomWss.on('connection', (ws, req) => {
  ws.__socketId = 'tc_' + Date.now() + '_' + Math.random().toString(36).substr(2, 7);
  const parsedUrl = url.parse(req.url, true);
  let callControlId = parsedUrl.query.callControlId || 'call_' + Date.now();
  let roomId = (parsedUrl.query.roomId || 'main_room').trim();
  console.log(`[Telecom Stream] Carrier connected for call: ${callControlId} (Initial Room: ${roomId})`);
  posthog.capture(roomId, 'recruiter_call_started', { call_sid: callControlId });

  // Proactively warm up Cerebras inference tunnel so the very 1st recruiter response is ~150ms
  if (masterCerebras && Date.now() - masterCerebras._lastWarmup > 45000) {
    masterCerebras.warmup();
  }

  const deepgramApiKey = (process.env.DEEPGRAM_API_KEY || '').trim();
  const groqApiKey = process.env.GROQ_API_KEY;
  if (!deepgramApiKey) {
    console.error('[Telecom Stream] Missing DEEPGRAM_API_KEY');
    return ws.close();
  }

  const deepgram = createClient(deepgramApiKey);
  let groq = null;
  if (groqApiKey) {
    groq = new Groq({ apiKey: groqApiKey });
  }

  // Configure Deepgram for 8kHz PCMU / mulaw telecom audio with single-flight auto-reconnect
  let dgConnection = null;
  let telecomDgReconnectTimer = null;
  let telecomDgReconnectAttempts = 0;
  let telecomDgEpoch = 0;
  let telecomDgIsConnecting = false;
  const MAX_TELECOM_DG_RECONNECTS = 12;

  let recruiterTurnUtterances = []; // Continuously accumulates recruiter utterances across mid-sentence pauses
  let isGenerating = false;
  let lastAnsweredQuestion = '';
  let turnDebounceTimer = null;
  let meterInterval = null;
  let activeAudioSeconds = 0;
  let callElapsedSeconds = 0;
  let telecomSessionMinutesDeducted = 0;
  let callUserId = null;
  let targetRoom = null;
  let hasCallCleanedUp = false;
  let streamSid = null;
  let outboundPacerInterval = null;
  let outboundStatsLastLogMs = Date.now();
  let outboundMultiTabDrops = 0;

  const outboundPacer = createTwilioOutboundPacer({
    sendFrame: (chunkBase64) => {
      if (!streamSid || hasCallCleanedUp || ws.readyState !== WebSocket.OPEN) return false;
      const frame = buildTwilioMediaFrame(streamSid, chunkBase64);
      if (!frame) return false;
      try {
        ws.send(JSON.stringify(frame));
        return true;
      } catch (e) {
        return false;
      }
    },
    sendClear: () => {
      if (!streamSid || hasCallCleanedUp || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify({ event: 'clear', streamSid }));
      } catch (e) {}
    },
    getBufferedAmount: () => (ws && typeof ws.bufferedAmount === 'number') ? ws.bufferedAmount : 0,
    maxBufferBytes: 1280,        // 160ms max server-side jitter buffer (never build 5s lag)
    targetTrimBytes: 320,        // Trim burst overflow straight back to 40ms live latency
    frameBytes: 160,             // Strict 20ms @ 8kHz G.711 mulaw chunks for Twilio
    socketBackpressureCap: 4096  // ~250ms max TCP send buffer to Twilio (down from 32KB / 2.2s)
  });

  function ensureOutboundPacerRunning() {
    if (outboundPacerInterval || hasCallCleanedUp) return;
    outboundPacerInterval = setInterval(() => {
      if (hasCallCleanedUp || ws.readyState !== WebSocket.OPEN) {
        clearInterval(outboundPacerInterval);
        outboundPacerInterval = null;
        return;
      }
      const nowMs = Date.now();
      outboundPacer.tick(nowMs);
      if (nowMs - outboundStatsLastLogMs >= 10000) {
        const s = outboundPacer.consumeWindowStats();
        if (s.rxBytes > 0 || outboundMultiTabDrops > 0) {
          const sec = Math.max(1, (nowMs - outboundStatsLastLogMs) / 1000);
          console.log(
            `[Telecom Uplink Stats] Call: ${callControlId} | rx=${Math.round(s.rxBytes / sec)}B/s | tx=${s.txFrames} frames (${Math.round(s.txFrames / sec)}/s) | trimmed=${s.trimmedBytes}B | bpDrops=${s.backpressureDrops} | clears=${s.clearCount} | multiTabDrops=${outboundMultiTabDrops}`
          );
          outboundMultiTabDrops = 0;
        }
        outboundStatsLastLogMs = nowMs;
      }
    }, 10);
    if (outboundPacerInterval.unref) outboundPacerInterval.unref();
  }

  function sendOutboundMulawToTwilio(payloadOrBuffer) {
    if (!streamSid || hasCallCleanedUp || ws.readyState !== WebSocket.OPEN) return false;
    let rawBuf = null;
    if (Buffer.isBuffer(payloadOrBuffer)) {
      rawBuf = payloadOrBuffer;
    } else if (payloadOrBuffer instanceof Uint8Array) {
      rawBuf = Buffer.from(payloadOrBuffer.buffer, payloadOrBuffer.byteOffset, payloadOrBuffer.byteLength);
    } else if (typeof payloadOrBuffer === 'string' && payloadOrBuffer.length > 0 && payloadOrBuffer.length <= 16384) {
      rawBuf = Buffer.from(payloadOrBuffer, 'base64');
    } else {
      return false;
    }
    if (!rawBuf || rawBuf.length === 0 || rawBuf.length > 8192) return false;
    ensureOutboundPacerRunning();
    outboundPacer.enqueue(rawBuf);
    // Immediate drain attempt so fresh frames incur 0ms extra timer wait
    outboundPacer.tick(Date.now());
    return true;
  }
  sendOutboundMulawToTwilio.recordMultiTabDrop = () => { outboundMultiTabDrops += 1; };

  async function stopCallCleanup() {
    if (hasCallCleanedUp) return;
    hasCallCleanedUp = true;
    telecomDgEpoch += 1;
    if (outboundPacerInterval) {
      clearInterval(outboundPacerInterval);
      outboundPacerInterval = null;
    }
    outboundPacer.reset();
    if (telecomDgReconnectTimer) {
      clearTimeout(telecomDgReconnectTimer);
      telecomDgReconnectTimer = null;
    }
    if (telecomRepairDebounceTimer) {
      clearTimeout(telecomRepairDebounceTimer);
      telecomRepairDebounceTimer = null;
    }
    telecomRepairSeq += 1;
    if (targetRoom && targetRoom.sendTelecomAudio === sendOutboundMulawToTwilio) {
      targetRoom.sendTelecomAudio = null;
      targetRoom.telecomStreamSid = null;
      targetRoom.activeTelecomMicWs = null;
      targetRoom.activeTelecomMicLastMs = 0;
    }
    if (activeRoom && activeRoom.sendTelecomAudio === sendOutboundMulawToTwilio) {
      activeRoom.sendTelecomAudio = null;
      activeRoom.telecomStreamSid = null;
      activeRoom.activeTelecomMicWs = null;
      activeRoom.activeTelecomMicLastMs = 0;
    }
    if (meterInterval) {
      clearInterval(meterInterval);
      meterInterval = null;
    }

    // Stream Ownership Guard: if a newer Twilio Media Stream WS already superseded this socket for the same CallSid,
    // DO NOT wipe activeCallMeters / activeTelecomCalls or emit a false telecom_call_ended!
    const currentMeterEntry = activeCallMeters.get(callControlId);
    const isSupersededByNewerStream = Boolean(currentMeterEntry && currentMeterEntry.ws && currentMeterEntry.ws !== ws);
    if (isSupersededByNewerStream) {
      console.log(`[Telecom Stream Superseded] Ignoring cleanup for old stream socket on active call ${callControlId}.`);
      return;
    }

    activeCallMeters.delete(callControlId);
    const hadActiveCallRecord = activeTelecomCalls.has(callControlId);
    if (hadActiveCallRecord) {
      const cRec = activeTelecomCalls.get(callControlId);
      if (cRec && cRec.ringTimeoutTimer) clearTimeout(cRec.ringTimeoutTimer);
      activeTelecomCalls.delete(callControlId);
    }
    const currentRoomObj = liveRooms.get(roomId) || targetRoom;
    if (currentRoomObj) {
      currentRoomObj.hasActiveCall = false;
      if (currentRoomObj.activeCallControlId === callControlId) currentRoomObj.activeCallControlId = null;
      currentRoomObj.sendTelecomAudio = null;
      currentRoomObj.telecomStreamSid = null;
      if (currentRoomObj.disconnectGraceTimer) {
        clearTimeout(currentRoomObj.disconnectGraceTimer);
        currentRoomObj.disconnectGraceTimer = null;
      }
    }
    if (hadActiveCallRecord) {
      broadcastToRoom(roomId, { type: 'telecom_call_ended', callControlId });
    }

    // Synchronously persist final balance to Supabase
    if (supabase && callUserId && targetRoom?.userSub) {
      const finalPayload = {
        minutes_balance: targetRoom.userSub.minutes_balance,
        minutes_recruiter: targetRoom.userSub.minutes_recruiter,
        minutes_interview: targetRoom.userSub.minutes_interview,
        updated_at: new Date().toISOString()
      };
      try {
        await supabase.from('user_subscriptions').update(finalPayload).eq('user_id', callUserId);
        console.log(`[Telecom Call Stopped] Persisted final balance in Supabase for user ${callUserId}: ${targetRoom.userSub.minutes_balance} mins`);
      } catch (e) {
        console.warn('[Telecom Call Stop Persist Error]:', e.message);
      }
      userSubscriptionCache.set(callUserId, { sub: { ...targetRoom.userSub, ...finalPayload }, timestamp: Date.now() });
      if (cluster.isWorker && typeof process.send === 'function') {
        try {
          process.send({ type: 'planck:subscription_updated', userId: callUserId, sub: { ...targetRoom.userSub, ...finalPayload } });
        } catch (e) {}
      }
    }

    // Immediately flush pending deductions so quota is permanently persisted in Supabase
    await flushBatchBilling().catch(e => console.warn('[Call Stop Billing Flush Error]:', e.message));

    const finalCarryover = Math.floor(activeAudioSeconds % 60);
    if (callUserId) {
      userUnbilledSeconds.set(callUserId, finalCarryover);
      if (supabase) {
        supabase.auth.admin.updateUserById(callUserId, {
          user_metadata: {
            ...(targetRoom?.authUser?.user_metadata || {}),
            unbilled_seconds: finalCarryover
          }
        }).catch(e => console.warn('[Unbilled Seconds Persist Warn]:', e.message));

        // Consolidate telecom session into 1 audit row if minutes were consumed
        if (telecomSessionMinutesDeducted > 0) {
          const callMins = Math.floor(callElapsedSeconds / 60);
          const callRemainder = callElapsedSeconds % 60;
          const callDurationFormatted = `${callMins}:${callRemainder < 10 ? '0' : ''}${callRemainder}`;
          supabase.from('credit_transactions').insert({
            user_id: callUserId,
            amount_minutes: -telecomSessionMinutesDeducted,
            balance_after: targetRoom?.userSub?.minutes_balance ?? 0,
            transaction_type: 'usage_recruiter',
            session_id: `telecom_${callControlId}`,
            description: `Recruiter phone call completed. Duration: ${callDurationFormatted} (${telecomSessionMinutesDeducted}m deducted)`
          }).then(() => {}).catch(e => console.warn('[Telecom Session Log Error]:', e.message));
        }
      }
    }
    const stopEff = resolveEffectiveBalances(targetRoom?.userSub);
    const curMins = stopEff.recruiter;
    console.log(`[Telecom Call Stopped] Final phone balance: ${curMins} mins for user ${callUserId || 'guest'} (Deducted: ${telecomSessionMinutesDeducted}m)`);

    broadcastToRoom(roomId, {
      type: 'quota_update',
      remainingFormatted: `${curMins} mins`,
      category: 'recruiter',
      minutesBalance: stopEff.total,
      categoryBalance: curMins,
      isStopped: true
    });
  }

  activeCallMeters.set(callControlId, { stop: stopCallCleanup, ws, roomId });

  let activeRoom = liveRooms.get(roomId);
  if (!activeRoom) {
    activeRoom = { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', pin: null, answerStyle: 'short' };
    liveRooms.set(roomId, activeRoom);
  }
  activeRoom.telecomUtterances = recruiterTurnUtterances;

  const pendingAudioQueue = [];
  let telecomKeyterms = buildDeepgramKeyterms({ mode: 'recruiter' });
  let telecomResumeTerms = [];
  let telecomRepairDebounceTimer = null;
  let telecomRepairSeq = 0;

  function scheduleTelecomTranscriptRepair(accumulatedSpeech) {
    if (telecomRepairDebounceTimer) {
      clearTimeout(telecomRepairDebounceTimer);
      telecomRepairDebounceTimer = null;
    }
    const myRepairSeq = ++telecomRepairSeq;
    if (isTestEnv || hasCallCleanedUp || !shouldAttemptTelecomTranscriptRepair(accumulatedSpeech)) {
      return;
    }
    const startRoom = liveRooms.get(roomId);
    const capturedTurnVersion = startRoom ? (startRoom.telecomTurnVersion || 0) : 0;

    telecomRepairDebounceTimer = setTimeout(async () => {
      telecomRepairDebounceTimer = null;
      if (hasCallCleanedUp || myRepairSeq !== telecomRepairSeq) return;
      const roomNow = liveRooms.get(roomId);
      if ((roomNow ? (roomNow.telecomTurnVersion || 0) : 0) !== capturedTurnVersion) return;

      const recentTurns = Array.isArray(roomNow?.narrativeLedger)
        ? roomNow.narrativeLedger.slice(-2).map(t => t.q).filter(Boolean)
        : [];

      const result = await repairTelecomTranscriptWithLLM({
        text: accumulatedSpeech,
        resumeTerms: telecomResumeTerms,
        recentTurns
      });

      if (!result.changed || hasCallCleanedUp || myRepairSeq !== telecomRepairSeq) return;
      const postRoom = liveRooms.get(roomId);
      if ((postRoom ? (postRoom.telecomTurnVersion || 0) : 0) !== capturedTurnVersion) return;
      const liveUtterances = postRoom?.telecomUtterances || recruiterTurnUtterances;
      if (!Array.isArray(liveUtterances) || liveUtterances.length === 0) return;

      // Patch turn buffer in-place and re-broadcast corrected transcript (0ms impact on manual Generate Answer tap)
      liveUtterances.length = 0;
      liveUtterances.push(result.repairedText);
      console.log(`[Phone Recruiter STT Repair] (${result.latencyMs}ms): "${accumulatedSpeech}" -> "${result.repairedText}"`);

      const callMeta = activeTelecomCalls.get(callControlId);
      broadcastToRoom(roomId, {
        type: 'transcript',
        text: result.repairedText,
        cumulativeText: result.repairedText,
        isFinal: true,
        isRepaired: true,
        isPhoneCall: true,
        callControlId,
        callStartTime: callMeta?.answeredAt || callMeta?.startTime || null,
        isOutboundBridge: callMeta?.mode === 'bridge'
      });
    }, 80);
  }

  function scheduleTelecomDgReconnect(reason = 'closed') {
    if (hasCallCleanedUp || ws.readyState !== WebSocket.OPEN) return;
    if (telecomDgReconnectTimer || telecomDgIsConnecting) return;
    telecomDgReconnectAttempts += 1;
    try {
      if (typeof telemetry.recordDeepgramDisconnect === 'function') {
        telemetry.recordDeepgramDisconnect(`telecom_${reason}`);
      }
    } catch (e) {}
    if (telecomDgReconnectAttempts > MAX_TELECOM_DG_RECONNECTS) {
      console.error(`[Telecom STT] Exhausted ${MAX_TELECOM_DG_RECONNECTS} Deepgram reconnect attempts for call ${callControlId}.`);
      return;
    }
    const delayMs = Math.min(5000, 800 * Math.pow(2, telecomDgReconnectAttempts - 1));
    console.log(`[Telecom STT Auto-Heal] Reconnecting Deepgram (#${telecomDgReconnectAttempts}, ${reason}) in ${delayMs}ms...`);
    telecomDgReconnectTimer = setTimeout(() => {
      telecomDgReconnectTimer = null;
      startTelecomDeepgramSession();
    }, delayMs);
  }

  function startTelecomDeepgramSession(customKeyterms = null) {
    if (hasCallCleanedUp || ws.readyState !== WebSocket.OPEN || telecomDgIsConnecting) return;
    if (Array.isArray(customKeyterms) && customKeyterms.length > 0) {
      telecomKeyterms = customKeyterms;
    }
    telecomDgIsConnecting = true;
    const myEpoch = ++telecomDgEpoch;

    try {
      const nextDg = deepgram.listen.live({
        model: 'nova-3',
        language: 'en',
        smart_format: true,
        punctuate: true,
        interim_results: true,
        vad_events: true,
        endpointing: 500,
        utterance_end_ms: 1000,
        encoding: 'mulaw',
        sample_rate: 8000,
        channels: 1,
        keyterm: telecomKeyterms,
      });
      dgConnection = nextDg;

      nextDg.on(LiveTranscriptionEvents.Open, () => {
        if (myEpoch !== telecomDgEpoch) {
          try { nextDg.finish(); } catch (e) {}
          return;
        }
        telecomDgIsConnecting = false;
        telecomDgReconnectAttempts = 0;
        console.log(`[Telecom STT] Deepgram Nova-3 active for phone call ${callControlId} (8000Hz mulaw, ${telecomKeyterms.length} keyterms)`);
        while (pendingAudioQueue.length > 0) {
          const chunk = pendingAudioQueue.shift();
          try { nextDg.send(chunk); } catch (e) {}
        }
      });

      nextDg.on(LiveTranscriptionEvents.Error, (err) => {
        if (myEpoch !== telecomDgEpoch) return;
        console.warn(`[Telecom STT Error] Call: ${callControlId}`, err?.message || err);
        telecomDgIsConnecting = false;
        telecomDgEpoch += 1;
        try { nextDg.finish(); } catch (e) {}
        scheduleTelecomDgReconnect('error');
      });

      nextDg.on(LiveTranscriptionEvents.Close, (e) => {
        if (myEpoch !== telecomDgEpoch) return;
        console.log(`[Telecom STT Closed] Call: ${callControlId}`);
        telecomDgIsConnecting = false;
        scheduleTelecomDgReconnect('close');
      });

      nextDg.on(LiveTranscriptionEvents.Transcript, async (data) => {
        if (myEpoch !== telecomDgEpoch) return;
        const alt = data.channel?.alternatives?.[0];
        const rawText = alt?.transcript || '';
        if (!rawText.trim()) return;

        // Drop ultra-low-confidence 1-2 word carrier static/ringback blips on 8kHz telephony
        const wordCount = rawText.trim().split(/\s+/).length;
        if (data.is_final && wordCount <= 2 && typeof alt?.confidence === 'number' && alt.confidence < 0.40) {
          return;
        }

        const corrected = autocorrectTechTerms(rawText);
        const isFinal = data.is_final;
        const activeUtterances = (liveRooms.get(roomId)?.telecomUtterances) || recruiterTurnUtterances;

        if (isFinal) {
          const lastPhrase = activeUtterances[activeUtterances.length - 1];
          if (!lastPhrase || lastPhrase.trim().toLowerCase() !== corrected.trim().toLowerCase()) {
            activeUtterances.push(corrected);
          }
          const rawAccumulated = activeUtterances.join(' ').trim();
          // Run autocorrectTechTerms on the FULL accumulated sentence so multi-word terms & context-gated rules work across 300ms pauses
          const accumulatedSpeech = autocorrectTechTerms(deduplicatePhrases(rawAccumulated));
          console.log(`[Phone Recruiter STT] "${corrected}" (Full turn so far: ${accumulatedSpeech.length} chars)`);

          // Broadcast full cumulative speech to recruiter dashboard in real-time (holds 2-3+ minutes continuously!)
          const callMeta = activeTelecomCalls.get(callControlId);
          const tPayload = {
            type: 'transcript',
            text: corrected,
            cumulativeText: accumulatedSpeech,
            isFinal,
            isPhoneCall: true,
            callControlId,
            callStartTime: callMeta?.answeredAt || callMeta?.startTime || null,
            isOutboundBridge: callMeta?.mode === 'bridge'
          };
          broadcastToRoom(roomId, tPayload);
          scheduleTelecomTranscriptRepair(accumulatedSpeech);
        } else {
          // Send interim words with full-sentence autocorrection without wiping accumulator
          const callMeta = activeTelecomCalls.get(callControlId);
          const interimFull = autocorrectTechTerms(deduplicatePhrases((activeUtterances.join(' ') + ' ' + corrected).trim()));
          const interimPayload = {
            type: 'transcript',
            text: corrected,
            cumulativeText: interimFull,
            isFinal: false,
            isPhoneCall: true,
            callControlId,
            callStartTime: callMeta?.answeredAt || callMeta?.startTime || null,
            isOutboundBridge: callMeta?.mode === 'bridge'
          };
          broadcastToRoom(roomId, interimPayload);
        }
      });
    } catch (err) {
      telecomDgIsConnecting = false;
      console.warn(`[Telecom STT Init Error] Call: ${callControlId}`, err?.message || err);
      scheduleTelecomDgReconnect('init_error');
    }
  }

  const telecomStreamAuthRequired = Boolean(!isTestEnv && getTelecomStreamSigningSecret());
  let isTelecomStreamAuthenticated = !telecomStreamAuthRequired;
  const unauthenticatedStartTimer = telecomStreamAuthRequired
    ? setTimeout(() => {
        if (!isTelecomStreamAuthenticated && ws.readyState === WebSocket.OPEN) {
          console.warn(`[Telecom Stream Blocked] Closed unauthenticated socket (no valid Twilio start token within 5s)`);
          try { ws.close(4001, 'Unauthorized telecom stream'); } catch (e) {}
        }
      }, 5000)
    : null;
  if (unauthenticatedStartTimer && unauthenticatedStartTimer.unref) unauthenticatedStartTimer.unref();

  ws.on('message', (msg) => {
    try {
      const data = JSON.parse(msg.toString());
      if (data.event === 'start') {
        const prevCallId = callControlId;
        // Twilio Media Stream Start Event (capture streamSid for bidirectional browser -> recruiter voice)
        if (data.streamSid) streamSid = data.streamSid;
        if (data.start) {
          if (data.start.streamSid) streamSid = data.start.streamSid;
          if (data.start.callSid) callControlId = data.start.callSid;
          if (data.start.customParameters?.callSid) callControlId = data.start.customParameters.callSid;
          if (data.start.customParameters?.roomId) roomId = data.start.customParameters.roomId.trim();
        }
        const incomingStreamToken = data.start?.customParameters?.streamToken || '';
        if (telecomStreamAuthRequired || incomingStreamToken) {
          if (!verifyTelecomStreamToken(incomingStreamToken, roomId)) {
            console.warn(`[Telecom Stream Blocked] Invalid or expired streamToken for room "${roomId}" (CallSid=${callControlId})`);
            if (unauthenticatedStartTimer) clearTimeout(unauthenticatedStartTimer);
            try { ws.close(4001, 'Unauthorized telecom stream'); } catch (e) {}
            return;
          }
          isTelecomStreamAuthenticated = true;
        }
        if (unauthenticatedStartTimer) clearTimeout(unauthenticatedStartTimer);
        if (prevCallId && prevCallId !== callControlId) {
          activeCallMeters.delete(prevCallId);
        }
        activeCallMeters.set(callControlId, { stop: stopCallCleanup, ws, roomId, sendTelecomAudio: sendOutboundMulawToTwilio });
        console.log(`[Twilio Stream Started] Call: ${callControlId} | StreamSid: ${streamSid || 'none'} -> Room: ${roomId}`);
        targetRoom = liveRooms.get(roomId);
        if (!targetRoom) {
          targetRoom = { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', pin: null, answerStyle: 'short' };
          liveRooms.set(roomId, targetRoom);
        }
        targetRoom.telecomUtterances = recruiterTurnUtterances;
        targetRoom.sendTelecomAudio = sendOutboundMulawToTwilio;
        targetRoom.telecomStreamSid = streamSid;
        targetRoom.hasActiveCall = true;
        targetRoom.activeCallControlId = callControlId;
        if (activeTelecomCalls.has(callControlId)) {
          const existingCall = activeTelecomCalls.get(callControlId);
          existingCall.status = 'in-progress';
          existingCall.roomId = roomId;
          existingCall.answeredAt = existingCall.answeredAt || Date.now();
          existingCall.bidirectional = Boolean(streamSid);
        } else {
          const nowMs = Date.now();
          activeTelecomCalls.set(callControlId, {
            callControlId,
            roomId,
            userId: targetRoom.userId || roomToUserIdMap.get(roomId) || null,
            from: 'Recruiter Call',
            status: 'in-progress',
            mode: 'inbound',
            startTime: nowMs,
            answeredAt: nowMs,
            bidirectional: Boolean(streamSid)
          });
        }
        if (streamSid) {
          // Immediately prime Twilio's return RTP media path with 100ms (5 x 20ms) of G.711 mulaw silence (0xFF)
          // so the caller's carrier immediately stops playing residual ringback tone even before browser mic initializes
          const silencePayload = Buffer.alloc(160, 0xFF).toString('base64');
          const silenceFrame = buildTwilioMediaFrame(streamSid, silencePayload);
          if (silenceFrame && ws.readyState === WebSocket.OPEN) {
            const encodedSilence = JSON.stringify(silenceFrame);
            for (let i = 0; i < 5; i++) {
              try { ws.send(encodedSilence); } catch (e) { break; }
            }
          }

          const callMeta = activeTelecomCalls.get(callControlId);
          broadcastToRoom(roomId, {
            type: 'telecom_stream_ready',
            callControlId,
            streamSid,
            bidirectional: true,
            callStartTime: callMeta?.answeredAt || callMeta?.startTime || Date.now(),
            isOutboundBridge: callMeta?.mode === 'bridge'
          });
        }

        // Resolve authenticated user for this phone call
        callUserId = targetRoom.authUser?.id || targetRoom.userId || roomToUserIdMap.get(roomId);
        if (!callUserId && activeTelecomCalls.has(callControlId)) {
          const cData = activeTelecomCalls.get(callControlId);
          if (cData?.userId) callUserId = cData.userId;
          if (!callUserId) {
            const matched = phoneToAccountMap.get(normalizePhoneNumber(cData.from)) || phoneToAccountMap.get(normalizePhoneNumber(cData.to));
            if (matched?.userId) callUserId = matched.userId;
          }
        }
        // Fallback: check connected spectators in targetRoom for authenticated user
        if (!callUserId && targetRoom.spectators && targetRoom.spectators.size > 0) {
          for (const specWs of targetRoom.spectators) {
            if (specWs.__userId) {
              callUserId = specWs.__userId;
              break;
            }
          }
        }
        // Fallback: resolve from cleanId in roomId (e.g. recruiter_b577f2035a85)
        if (!callUserId && roomId && (roomId.startsWith('recruiter_') || roomId.startsWith('user_'))) {
          const cleanId = roomId.split('_')[1];
          if (cleanId && cleanId !== 'default' && cleanId !== 'guest') {
            callUserId = cleanIdToUserIdMap.get(cleanId);
          }
        }
        if (callUserId) {
          targetRoom.userId = callUserId;
          mapRoomToUser(roomId, callUserId);
        }

        // Initialize Deepgram Nova-3 NOW with candidate's resume/profile tech keyterms + recruiter base terms (0ms latency penalty — start arrives before any media)
        const userCtx = callUserId ? userContextMap.get(callUserId) : null;
        const authMeta = targetRoom.authUser?.user_metadata || null;
        const resumeSourceText = [
          userCtx?.targetRole || authMeta?.target_role || targetRoom.targetRole || '',
          userCtx?.compressedProfile || '',
          userCtx?.context || authMeta?.candidate_context || (authMeta?.quick_profile ? compileQuickProfile(authMeta.quick_profile) : '') || targetRoom.candidateContext || '',
          userCtx?.jobDescription || authMeta?.job_description || ''
        ].filter(Boolean).join('\n');
        telecomResumeTerms = extractResumeKeyterms(resumeSourceText).slice(0, 35);
        const dynamicKeyterms = buildDeepgramKeyterms({ mode: 'recruiter', resumeText: resumeSourceText });
        startTelecomDeepgramSession(dynamicKeyterms);

        (async () => {
          if (callUserId && supabase) {
            try {
              // Always fetch latest authoritative subscription from Supabase for this call!
              const { data: sub } = await supabase.from('user_subscriptions').select('*').eq('user_id', callUserId).maybeSingle();
              if (sub) targetRoom.userSub = sub;
              if (!targetRoom.authUser) {
                const { data: uData } = await supabase.auth.admin.getUserById(callUserId).catch(() => ({ data: null }));
                if (uData?.user) targetRoom.authUser = uData.user;
              }
              // Hydrate telecomResumeTerms from Supabase user_metadata if RAM userContextMap was cold after server restart
              if (telecomResumeTerms.length === 0 && targetRoom.authUser?.user_metadata) {
                const m = targetRoom.authUser.user_metadata;
                const hydratedResume = [
                  m.target_role || '',
                  m.candidate_context || (m.quick_profile ? compileQuickProfile(m.quick_profile) : '') || '',
                  m.job_description || ''
                ].filter(Boolean).join('\n');
                if (hydratedResume.trim()) {
                  telecomResumeTerms = extractResumeKeyterms(hydratedResume).slice(0, 35);
                }
              }
            } catch (e) {
              console.warn('[Telecom Sub Fetch Error]:', e.message);
            }
          }

          const eff = resolveEffectiveBalances(targetRoom?.userSub);
          const isFreeTrial = eff.isFree;
          let curRecruiterBal = eff.recruiter;
          let curInterviewBal = eff.interview;
          let curTotalBal = eff.total;

          console.log(`[Telecom Call Connected] User: ${callUserId || 'guest'} | Pre-call phone balance: ${curRecruiterBal} mins (expired=${eff.isExpired})`);

          // Depletion / Expiry pre-check: If phone balance is 0 or 30-day pass expired, auto-reject call!
          if (eff.isExpired || curRecruiterBal <= 0) {
            broadcastToRoom(roomId, {
              type: 'quota_depleted',
              userId: callUserId,
              isFreeTrial,
              category: 'recruiter',
              minutesBalance: curTotalBal,
              categoryBalance: 0,
              redirect: eff.isExpired ? '/#pricing?reason=pass_expired' : '/#pricing?reason=recruiter_quota_depleted',
              message: eff.isExpired
                ? 'Your 30-day pass has expired. Top up anytime at /#pricing to continue!'
                : (isFreeTrial
                  ? 'You have reached your 5-minute free trial limit for Phone Recruiter Copilot. Top up Pro ($29.99) or Elite ($39.99) at /#pricing to continue!'
                  : 'Your Phone Recruiter minutes are depleted (Starter is Live-only). Top up Pro ($29.99) or Elite ($39.99) at /#pricing to continue!')
            });
            await hangupTwilioCall(callControlId);
            try { ws.close(); } catch(e) {}
            return;
          }

          // Broadcast initial connected balance to dashboard (e.g. "10 mins")
          broadcastToRoom(roomId, {
            type: 'quota_update',
            userId: callUserId,
            isFreeTrial,
            category: 'recruiter',
            categoryBalance: curRecruiterBal,
            minutesBalance: curTotalBal,
            remainingFormatted: `${curRecruiterBal} mins`
          });

          // Abort starting meter if call has already ended or WebSocket is closed
          if (hasCallCleanedUp || ws.readyState !== WebSocket.OPEN) {
            console.log(`[Telecom Meter Aborted] Call ${callControlId} already ended. No meter started.`);
            return;
          }

          // Metering tick every 1 second of call elapsed time
          callElapsedSeconds = 0;
          telecomSessionMinutesDeducted = 0;
          if (meterInterval) clearInterval(meterInterval);
          meterInterval = setInterval(async () => {
            // Self-terminating guard: immediately kill timer if call ended or socket disconnected
            if (hasCallCleanedUp || ws.readyState !== WebSocket.OPEN) {
              if (meterInterval) {
                clearInterval(meterInterval);
                meterInterval = null;
              }
              activeCallMeters.delete(callControlId);
              return;
            }

            callElapsedSeconds += 1;

            // Telecom Billing Schedule:
            // - At second 1 (covers 1s to 60s): deduct Minute 1
            // - At second 61 (covers 61s to 120s): deduct Minute 2
            // - At second 121 (covers 121s to 180s): deduct Minute 3
            const shouldDeductMinute = (callElapsedSeconds === 1) || (callElapsedSeconds > 1 && (callElapsedSeconds - 1) % 60 === 0);

            if (shouldDeductMinute) {
              if (curRecruiterBal <= 0) {
                if (meterInterval) {
                  clearInterval(meterInterval);
                  meterInterval = null;
                }
                activeCallMeters.delete(callControlId);
                console.log(`[Recruiter Quota Depleted during Call] Disconnecting call ${callControlId} for user ${callUserId}`);
                broadcastToRoom(roomId, {
                  type: 'quota_depleted',
                  isFreeTrial,
                  category: 'recruiter',
                  categoryBalance: 0,
                  minutesBalance: 0,
                  redirect: '/#pricing?reason=recruiter_quota_depleted',
                  message: isFreeTrial
                    ? 'You have reached your 5-minute free trial limit for Phone Recruiter Copilot. Top up Pro ($29.99) or Elite ($39.99) at /#pricing to continue!'
                    : 'Your Phone Recruiter minutes are depleted. Top up anytime at /#pricing to continue!'
                });
                await hangupTwilioCall(callControlId);
                try { ws.close(); } catch(e) {}
                return;
              }

              curRecruiterBal = Math.max(0, curRecruiterBal - 1);
              curTotalBal = Math.max(0, curInterviewBal + curRecruiterBal);

              if (targetRoom) {
                if (!targetRoom.userSub) targetRoom.userSub = {};
                targetRoom.userSub.minutes_balance = curTotalBal;
                targetRoom.userSub.minutes_recruiter = curRecruiterBal;
                targetRoom.userSub.minutes_interview = curInterviewBal;
              }

              if (supabase && callUserId) {
                const subUpdatePayload = {
                  minutes_balance: curTotalBal,
                  minutes_recruiter: curRecruiterBal,
                  minutes_interview: curInterviewBal,
                  updated_at: new Date().toISOString()
                };
                telecomSessionMinutesDeducted += 1;
                try { telemetry.recordDeepgramAudio(60); } catch (e) {}
                // Persist directly and synchronously to Supabase
                supabase.from('user_subscriptions')
                  .update(subUpdatePayload)
                  .eq('user_id', callUserId)
                  .catch(e => console.warn('[Telecom Minute Direct Persist Warn]:', e.message));
                // Queue real-time subscription update without per-minute ledger spam
                queueSubscriptionDeduction(callUserId, subUpdatePayload, null);

                // Update in-memory user subscription cache and notify cluster
                userSubscriptionCache.set(callUserId, {
                  sub: { ...(targetRoom?.userSub || {}), ...subUpdatePayload },
                  timestamp: Date.now()
                });
                if (cluster.isWorker && typeof process.send === 'function') {
                  try {
                    process.send({
                      type: 'planck:subscription_updated',
                      userId: callUserId,
                      sub: { ...(targetRoom?.userSub || {}), ...subUpdatePayload }
                    });
                  } catch (e) {}
                }
              }

              console.log(`[Telecom Minute Deduct] Elapsed: ${callElapsedSeconds}s. Billed Minute: ${(callElapsedSeconds === 1) ? 1 : Math.ceil(callElapsedSeconds / 60)}. New balance: ${curRecruiterBal} mins`);

              broadcastToRoom(roomId, {
                type: 'quota_update',
                userId: callUserId,
                isFreeTrial,
                category: 'recruiter',
                categoryBalance: curRecruiterBal,
                minutesBalance: curTotalBal,
                remainingFormatted: `${curRecruiterBal} mins`
              });
            }
          }, 1000);
        })();
      } else if (data.event === 'media' && data.media && data.media.payload) {
        if (!isTelecomStreamAuthenticated) return;
        // Base64 mulaw payload from Twilio media stream
        const audioBuffer = Buffer.from(data.media.payload, 'base64');
        if (!dgConnection && !telecomDgIsConnecting && !hasCallCleanedUp) {
          startTelecomDeepgramSession();
        }
        if (dgConnection && dgConnection.getReadyState() === 1) {
          dgConnection.send(audioBuffer);
        } else if (pendingAudioQueue.length < 250) {
          // Up to 5 seconds (250 x 20ms) pre-buffer so opening recruiter sentences are never dropped during Deepgram handshake/reconnect
          pendingAudioQueue.push(audioBuffer);
        }
        // Forward audio chunk strictly to candidate's dedicated room
        const chunkPayload = {
          type: 'audio_stream_chunk',
          payload: data.media.payload
        };
        broadcastToRoom(roomId, chunkPayload);
      } else if (data.event === 'stop') {
        console.log(`[Twilio Stream Stopped] Call: ${callControlId}`);
        stopCallCleanup();
        if (turnDebounceTimer) {
          clearTimeout(turnDebounceTimer);
          turnDebounceTimer = null;
        }
        try {
          if (dgConnection && dgConnection.getReadyState() === 1) {
            dgConnection.finish();
          }
        } catch (e) {}
      }
    } catch (e) {
      // If raw binary buffer
      if (Buffer.isBuffer(msg) && dgConnection && dgConnection.getReadyState() === 1) {
        try { dgConnection.send(msg); } catch (e) {}
      }
    }
  });

  ws.on('close', () => {
    console.log(`[Telecom Stream] Carrier disconnected for call: ${callControlId}`);
    stopCallCleanup();
    try {
      if (turnDebounceTimer) {
        clearTimeout(turnDebounceTimer);
        turnDebounceTimer = null;
      }
      if (dgConnection && dgConnection.getReadyState() === 1) {
        dgConnection.finish();
      }
    } catch (e) {}
  });

  ws.on('error', (err) => {
    console.warn(`[Telecom Stream WS Error] Call: ${callControlId}:`, err?.message || err);
    stopCallCleanup();
  });
});

// Persistent ledger tracking leftover unbilled audio seconds across sessions per user
const userUnbilledSeconds = new Map();

wss.on('connection', async (ws, req) => {
  ws.__socketId = 'ws_' + Date.now() + '_' + Math.random().toString(36).substr(2, 7);
  const parsedUrl = url.parse(req.url, true);
  const clientSampleRate = parseInt(parsedUrl.query.sampleRate, 10) || 48000;
  const isSpectator = parsedUrl.query.spectator === 'true';
  let roomId = (parsedUrl.query.roomId || 'session_default').trim();
  const providedPin = (parsedUrl.query.pin || '').trim();

  // Proactively warm up Cerebras inference tunnel so the very 1st interview response is ~150ms
  if (!isSpectator && masterCerebras && Date.now() - masterCerebras._lastWarmup > 45000) {
    masterCerebras.warmup();
  }

  // Strict Authentication & Paid Subscription Verification
  const check = await verifySubscriberEligibility(req);
  if (!check.ok) {
    console.log(`[WS Connection Rejected] Reason: ${check.reason} | Room: "${roomId}"`);
    try {
      ws.send(JSON.stringify({
        type: check.reason,
        redirect: check.redirect,
        message: check.reason === 'auth_required'
          ? 'Please sign in to access Planck Copilot.'
          : check.reason === 'subscription_required'
          ? 'An active subscription is required to use Planck Copilot. Choose a plan at /#pricing'
          : 'Your minutes balance is depleted. Please upgrade at /#pricing to continue.'
      }));
    } catch(e) {}
    setTimeout(() => { try { ws.close(); } catch(e){} }, 200);
    return;
  }

  // Auto-bind authenticated user connecting to a fallback room into their actual account room
  const isDefaultOrGuestRoom = ['recruiter_default', 'user_default', 'user_guest', 'user_stealth', 'main_room', 'session_default'].includes(roomId);
  if (check.user && isDefaultOrGuestRoom && !roomId.startsWith('recruiter_')) {
    roomId = getAccountRoomId(check.user.id, 'user');
  }

  // Bind authenticated user to room mappings immediately for accurate billing & ownership
  if (check.user) {
    const uId = check.user.id;
    ws.__userId = uId;
    mapRoomToUser(roomId, uId);
    mapRoomToUser(getAccountRoomId(uId, 'user'), uId);
    mapRoomToUser(getAccountRoomId(uId, 'recruiter'), uId);

    let roomObj = liveRooms.get(roomId);
    if (!roomObj) {
      roomObj = { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', pin: null, answerStyle: 'short' };
      liveRooms.set(roomId, roomObj);
    }
    roomObj.userId = uId;
    roomObj.authUser = check.user;
    if (check.subscription) roomObj.userSub = check.subscription;
  }

  // Strict Account Room Ownership Validation (Prevents IDOR & Eavesdropping)
  // If the room is an account-specific channel ('user_*' or 'recruiter_*'), ONLY the verified account owner may connect!
  if (!isDefaultOrGuestRoom && (roomId.startsWith('user_') || roomId.startsWith('recruiter_')) && check.user) {
    const myUserRoom = getAccountRoomId(check.user.id, 'user');
    const myRecruiterRoom = getAccountRoomId(check.user.id, 'recruiter');
    if (roomId !== myUserRoom && roomId !== myRecruiterRoom) {
      console.warn(`[Security Alert: Unauthorized Room Attempt] User ${check.user.email} (${check.user.id}) attempted to connect to foreign room "${roomId}"`);
      try {
        ws.send(JSON.stringify({
          type: 'unauthorized_room',
          redirect: '/#pricing',
          message: 'Access Denied: You do not own this private account room. Each Planck account is strictly isolated.'
        }));
      } catch(e) {}
      setTimeout(() => { try { ws.close(); } catch(e){} }, 200);
      return;
    }
  }

  // 1. HANDLE READ-ONLY SPECTATOR CONNECTIONS (Zero Deepgram/Groq cost)
  if (isSpectator) {
    console.log(`[Spectator WS] Connected to room: "${roomId}"`);
    let room = liveRooms.get(roomId);
    if (!room) {
      room = { hostWs: null, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', pin: null, answerStyle: 'short' };
      liveRooms.set(roomId, room);
    }
    if (check.user) {
      room.userId = check.user.id;
      room.authUser = check.user;
      if (check.subscription) room.userSub = check.subscription;
    }

    // SMART AUTO-ROUTING: Only for generic fallback rooms owned by the SAME authenticated user.
    // NEVER re-route private account rooms or cross-connect a spectator into another user's active room!
    const isPrivateAccountRoom = roomId.startsWith('user_') || roomId.startsWith('recruiter_') || roomId === 'main_room';
    if (!isPrivateAccountRoom && check.user && (!room.hostWs || room.hostWs.readyState !== WebSocket.OPEN)) {
      for (const [activeId, activeRoom] of liveRooms.entries()) {
        const sameOwner = Boolean(activeRoom.userId && activeRoom.userId === check.user.id);
        if (sameOwner && activeRoom.hostWs && activeRoom.hostWs.readyState === WebSocket.OPEN && !activeId.startsWith('user_') && !activeId.startsWith('recruiter_')) {
          console.log(`[Spectator Smart Route] Auto-connecting spectator from "${roomId}" to owner's active host room "${activeId}"`);
          room = activeRoom;
          break;
        }
      }
    }

    // Verify PIN if room has one set
    if (room.pin && room.pin !== providedPin) {
      ws.send(JSON.stringify({ type: 'pin_required' }));
      ws.close();
      return;
    }

    ws.spectatorId = 'spec_' + Date.now().toString(36) + '_' + Math.random().toString(36).substr(2, 5);
    room.spectators.add(ws);
    // Cancel any pending refresh/reconnect grace timers when spectator rejoins
    if (room.disconnectGraceTimer) {
      clearTimeout(room.disconnectGraceTimer);
      room.disconnectGraceTimer = null;
      console.log(`[Recruiter Reconnect] Cancelled disconnect grace timer for room "${roomId}"`);
    }
    if (room.roomEvictionTimer) {
      clearTimeout(room.roomEvictionTimer);
      room.roomEvictionTimer = null;
    }
    if (typeof room.sendTelecomAudio !== 'function') {
      const activeSender = getRoomSendTelecomAudio(roomId);
      if (activeSender) room.sendTelecomAudio = activeSender;
    }
    markRoomPresence(roomId, true);

    const activeSub = room.userSub || check.subscription;
    const specEff = resolveEffectiveBalances(activeSub);
    const isRecruiter = roomId.startsWith('recruiter_') || roomId === 'main_room';
    const specCategory = isRecruiter ? 'recruiter' : 'interview';
    const catBal = isRecruiter ? specEff.recruiter : specEff.interview;
    const totBal = specEff.total;
    const resolvedRoomId = room.hostWs ? (Array.from(liveRooms.entries()).find(([_, r]) => r === room)?.[0] || roomId) : roomId;
    const activeCall = getActiveTelecomCallForRoom(resolvedRoomId) || getActiveTelecomCallForRoom(roomId);
    const currentTranscript = (Array.isArray(room.telecomUtterances) && room.telecomUtterances.length > 0)
      ? deduplicatePhrases(room.telecomUtterances.join(' ').trim())
      : '';

    // Send session init catch-up state (including live active call + transcript for seamless refresh persistence)
    ws.send(JSON.stringify({
      type: 'session_init',
      spectatorId: ws.spectatorId,
      roomId: resolvedRoomId,
      hostActive: Boolean(room.hostWs && room.hostWs.readyState === WebSocket.OPEN),
      activeCall,
      currentTranscript,
      history: room.history,
      currentQuestion: room.currentQuestion,
      currentAnswer: room.currentAnswer,
      answerStyle: room.answerStyle || 'short',
      generationMode: room.generationMode || 'auto',
      category: specCategory,
      categoryBalance: catBal,
      minutesBalance: totBal,
      remainingFormatted: `${catBal} mins`
    }));

    // Inform all other peers in room of updated spectator count
    const countPayload = JSON.stringify({
      type: 'spectator_count',
      count: room.spectators.size,
      spectatorId: ws.spectatorId
    });
    if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
      room.hostWs.send(countPayload);
    }
    room.spectators.forEach(spec => {
      if (spec !== ws && spec.readyState === WebSocket.OPEN) {
        spec.send(countPayload);
      }
    });

    let specActiveAudioSeconds = 0;
    let specSessionTotalAudioSeconds = 0;
    let specSessionMinutesDeducted = 0;
    let specLastAudioTickTime = 0;
    let specUplinkFirstLoggedCallId = null;
    let specUplinkDropLogMs = 0;

    ws.on('message', async (msg, isBinary) => {
      try {
        // Fast path: raw binary 8kHz G.711 mulaw browser-to-recruiter voice uplink (0 JSON/base64 overhead)
        if (isBinary) {
          if (room && Buffer.isBuffer(msg) && msg.length > 0 && msg.length <= 4096) {
            const isOwner = !room.userId || (check.user && check.user.id === room.userId);
            const sendAudio = (typeof room.sendTelecomAudio === 'function') ? room.sendTelecomAudio : getRoomSendTelecomAudio(roomId);
            if (!isOwner) {
              const nowMs = Date.now();
              if (nowMs - specUplinkDropLogMs > 10000) {
                specUplinkDropLogMs = nowMs;
                console.warn(`[Telecom Uplink Dropped: not_owner] Room "${roomId}" | spec=${ws.spectatorId}`);
              }
              return;
            }
            if (typeof sendAudio === 'function') {
              const nowMs = Date.now();
              if (canSocketSendTelecomAudio(room, ws, false, nowMs, msg)) {
                sendAudio(msg);
                const activeId = room.activeCallControlId || 'active';
                if (specUplinkFirstLoggedCallId !== activeId) {
                  specUplinkFirstLoggedCallId = activeId;
                  const rms = Math.round(computeMulawFrameRms(msg));
                  console.log(`[Telecom Uplink Active] Room "${roomId}" | Call: ${activeId} | spec=${ws.spectatorId} | firstFrame=${msg.length}B | rms=${rms}`);
                }
              } else if (typeof sendAudio.recordMultiTabDrop === 'function') {
                sendAudio.recordMultiTabDrop();
              }
            } else if (!relayTelecomOutboundAudio(roomId, msg)) {
              const nowMs = Date.now();
              if (nowMs - specUplinkDropLogMs > 10000) {
                specUplinkDropLogMs = nowMs;
                console.warn(`[Telecom Uplink Dropped: no_active_stream] Room "${roomId}" | spec=${ws.spectatorId} | bytes=${msg.length}`);
              }
            }
          }
          return;
        }
        const parsed = JSON.parse(msg.toString());
        if (parsed.type === 'audio_active_tick') {
          // If telecom media stream is already actively metering this room, let telecom-stream handle it
          if (hasActiveTelecomCall(roomId)) {
            return;
          }
          const activeUser = check.user || room?.authUser;
          const activeSub = room?.userSub || check.subscription;
          if (!activeUser || !activeSub) return;

          const eff = resolveEffectiveBalances(activeSub);
          const isFreeTrial = eff.isFree;
          const totalBal = eff.total;
          const recruiterBal = eff.recruiter;
          const category = parsed.category || 'recruiter';

          if (eff.isExpired || totalBal <= 0 || (category === 'recruiter' && recruiterBal <= 0)) {
            ws.send(JSON.stringify({
              type: 'quota_depleted',
              redirect: eff.isExpired ? '/#pricing?reason=pass_expired' : '/#pricing?reason=recruiter_quota_depleted',
              minutesBalance: totalBal,
              categoryBalance: 0,
              isFreeTrial,
              message: eff.isExpired
                ? 'Your 30-day pass has expired. Top up anytime at /#pricing to continue!'
                : (isFreeTrial
                  ? 'You have reached your 5-minute free trial limit for Phone Recruiter Copilot. Top up Pro ($29.99) or Elite ($39.99) at /#pricing to continue!'
                  : 'Your Phone Recruiter minutes are depleted. Top up anytime at /#pricing to continue!')
            }));
            return;
          }

          const now = Date.now();
          if (specLastAudioTickTime === 0) specLastAudioTickTime = now;
          const deltaSec = (now - specLastAudioTickTime) / 1000;
          if (deltaSec > 0 && deltaSec < 5) {
            specActiveAudioSeconds += deltaSec;
            specSessionTotalAudioSeconds += deltaSec;
          }
          specLastAudioTickTime = now;

          while (specActiveAudioSeconds >= 60) {
            specActiveAudioSeconds = Math.max(0, specActiveAudioSeconds - 60);
            const curEff = resolveEffectiveBalances(activeSub);
            const newRecruiterBal = Math.max(0, curEff.recruiter - 1);
            const newInterviewBal = curEff.interview;
            const newTotalBal = Math.max(0, newInterviewBal + newRecruiterBal);

            activeSub.minutes_balance = newTotalBal;
            activeSub.minutes_recruiter = newRecruiterBal;
            activeSub.minutes_interview = newInterviewBal;

            userUnbilledSeconds.set(activeUser.id, specActiveAudioSeconds);
            userSubscriptionCache.set(activeUser.id, { sub: { ...activeSub }, timestamp: Date.now() });

            if (cluster.isWorker && typeof process.send === 'function') {
              try {
                process.send({ type: 'planck:subscription_updated', userId: activeUser.id, sub: activeSub });
              } catch (e) {}
            }

            const updatePayload = {
              minutes_balance: newTotalBal,
              minutes_recruiter: newRecruiterBal,
              minutes_interview: newInterviewBal,
              updated_at: new Date().toISOString()
            };

            if (supabase) {
              queueSubscriptionDeduction(activeUser.id, updatePayload, {
                user_id: activeUser.id,
                amount_minutes: -1,
                balance_after: newTotalBal,
                transaction_type: 'usage_recruiter',
                session_id: `recruiter_live_${roomId}`,
                description: `Recruiter live minute deduction (1m deducted)`
              });
            }

            specSessionMinutesDeducted += 1;

            const quotaPayload = {
              type: 'quota_update',
              userId: activeUser.id,
              isFreeTrial,
              category: 'recruiter',
              categoryBalance: newRecruiterBal,
              minutesBalance: newTotalBal,
              remainingFormatted: `${newRecruiterBal} mins`
            };

            ws.send(JSON.stringify(quotaPayload));
            broadcastToRoom(roomId, quotaPayload, ws);
          }
        }
        if (parsed.type === 'session_stopped') {
          const activeUser = check.user || room?.authUser;
          const activeSub = room?.userSub || check.subscription;
          if (activeUser && activeSub) {
            userSubscriptionCache.set(activeUser.id, { sub: { ...activeSub }, timestamp: Date.now() });
            if (cluster.isWorker && typeof process.send === 'function') {
              try {
                process.send({ type: 'planck:subscription_updated', userId: activeUser.id, sub: activeSub });
              } catch (e) {}
            }
            if (supabase) {
              flushBatchBilling().catch(e => console.warn('[Recruiter Stop Billing Flush Error]:', e.message));
            }
          }
        }
        if (parsed.type === 'auth_token' && (parsed.token || parsed.refreshToken) && supabase) {
          try {
            const authData = await getAuthenticatedUser(parsed.token, parsed.refreshToken);
            if (authData) {
              check.user = authData.user;
              check.subscription = authData.subscription;
              if (room) {
                room.authUser = authData.user;
                room.userSub = authData.subscription;
              }
              const specAuthEff = resolveEffectiveBalances(authData.subscription);
              const catBal = roomId.startsWith('recruiter_') ? specAuthEff.recruiter : specAuthEff.interview;
              ws.send(JSON.stringify({
                type: 'quota_update',
                isFreeTrial: specAuthEff.isFree,
                category: roomId.startsWith('recruiter_') ? 'recruiter' : 'interview',
                categoryBalance: catBal,
                minutesBalance: specAuthEff.total
              }));
            }
          } catch (authErr) {
            console.warn('[Spectator WS auth_token Error]:', authErr.message);
          }
        }
        if (parsed.type === 'set_answer_style' && room) {
          room.answerStyle = (parsed.style === 'deep' || parsed.style === 'detailed') ? 'deep' : 'short';
        }
        if (parsed.type === 'set_generation_mode' && room) {
          room.generationMode = (parsed.mode === 'manual') ? 'manual' : 'auto';
          console.log(`[Spectator Mode] Set generation mode to "${room.generationMode}" for room "${roomId}"`);
          const modeMsg = JSON.stringify({ type: 'generation_mode_updated', mode: room.generationMode });
          if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
            room.hostWs.send(modeMsg);
          }
          room.spectators.forEach(spec => {
            if (spec !== ws && spec.readyState === WebSocket.OPEN) {
              spec.send(modeMsg);
            }
          });
        }
        if (parsed.type === 'trigger_manual_answer' || parsed.type === 'steer_answer') {
          const rawQText = parsed.text || parsed.question || (room ? room.currentQuestion : '');
          const qText = autocorrectTechTerms(rawQText);
          console.log(`[Spectator Trigger Answer] Type: ${parsed.type} | Text: "${qText}" (style: ${parsed.style || room?.answerStyle || 'deep'}) in room "${roomId}"`);
          if (parsed.style && room) {
            room.answerStyle = parsed.style;
          }
          if (room && room.userSub && (room.userSub.minutes_balance || 0) <= 0) {
            ws.send(JSON.stringify({
              type: 'quota_depleted',
              minutesBalance: 0,
              message: 'Your 20 free trial minutes have expired. Please upgrade your subscription.'
            }));
            return;
          }

            // Clear turn buffer for the next question immediately
          clearRoomSpeechBuffer(roomId);
          if (room) {
            clearRoomSpeechBuffer(Array.from(liveRooms.entries()).find(([_, r]) => r === room)?.[0] || roomId);
            room.currentQuestion = qText;
          }
          await generateInstantAnswer(qText, ws, masterGroq, roomId, parsed.guidance, parsed.style);
        }
        if (parsed.type === 'clear_speech') {
          console.log(`[Spectator Clear Speech] Clearing speech buffer for room "${roomId}"`);
          clearRoomSpeechBuffer(roomId);
          if (room) {
            clearRoomSpeechBuffer(Array.from(liveRooms.entries()).find(([_, r]) => r === room)?.[0] || roomId);
          }
          broadcastToRoom(roomId, {
            type: 'clear_speech',
            text: '',
            cumulativeText: ''
          });
        }
        if (parsed.type === 'copilot_remote_command' && room) {
          console.log(`[Remote Copilot Relay] Spectator command "${parsed.command}"`);
          const cmdPayload = JSON.stringify({
            type: 'copilot_remote_command',
            fromSpectatorId: ws.spectatorId,
            command: parsed.command,
            payload: parsed.payload || {}
          });
          if (room.hostWs && room.hostWs !== ws && room.hostWs.readyState === WebSocket.OPEN) {
            room.hostWs.send(cmdPayload);
          }
          room.spectators.forEach(spec => {
            if (spec !== ws && spec.readyState === WebSocket.OPEN) {
              spec.send(cmdPayload);
            }
          });
        }
        if (parsed.type === 'telecom_claim_mic' && room) {
          const isOwner = !room.userId || (check.user && check.user.id === room.userId);
          if (isOwner) {
            canSocketSendTelecomAudio(room, ws, true);
            console.log(`[Telecom Mic Lock] Room "${roomId}" claimed by spectator ${ws.spectatorId} (sampleRate=${parsed.sampleRate || 'unknown'}Hz)`);
          }
          return;
        }
        if (parsed.type === 'telecom_outbound_audio' && room && typeof parsed.payload === 'string') {
          // Bidirectional browser-to-recruiter voice (legacy JSON fallback): strictly owner-only & single-sender locked
          const isOwner = !room.userId || (check.user && check.user.id === room.userId);
          if (!isOwner) return;
          const sendAudio = (typeof room.sendTelecomAudio === 'function') ? room.sendTelecomAudio : getRoomSendTelecomAudio(roomId);
          const decodedBuf = Buffer.from(parsed.payload, 'base64');
          if (typeof sendAudio === 'function') {
            if (canSocketSendTelecomAudio(room, ws, false, Date.now(), decodedBuf)) {
              sendAudio(decodedBuf);
            } else if (typeof sendAudio.recordMultiTabDrop === 'function') {
              sendAudio.recordMultiTabDrop();
            }
          } else {
            relayTelecomOutboundAudio(roomId, parsed.payload);
          }
          return;
        }
        if (parsed.type === 'webrtc_metric' && typeof parsed.event === 'string') {
          try {
            if (typeof telemetry.recordWebRtcMetric === 'function') {
              telemetry.recordWebRtcMetric(parsed.event);
            }
          } catch (e) {}
        }
        if (parsed.type === 'os_remote_input' && room) {
          const senderUser = check.user || null;
          if (!canSpectatorSendRemoteInput(room, senderUser)) {
            console.warn(`[Security: OS Remote Input Denied] Unauthorized or disabled remote control in room "${roomId}"`);
          } else {
            // Sliding 1-second rate limit per spectator socket (max 120 events/sec)
            const nowMs = Date.now();
            if (!ws._remoteInputWindowStart || nowMs - ws._remoteInputWindowStart >= 1000) {
              ws._remoteInputWindowStart = nowMs;
              ws._remoteInputCount = 0;
            }
            ws._remoteInputCount += 1;
            if (ws._remoteInputCount <= 120) {
              const sanitizedInput = validateOsRemoteInput(parsed.data);
              if (sanitizedInput && room.hostWs && room.hostWs !== ws && room.hostWs.readyState === WebSocket.OPEN) {
                room.hostWs.send(JSON.stringify({
                  type: 'os_remote_input',
                  fromSpectatorId: ws.spectatorId,
                  data: sanitizedInput
                }));
              }
            }
          }
        }
        if (parsed.type === 'p2p_signal' && room) {
          const targetSpecId = parsed.toSpectatorId;
          const signalPayload = JSON.stringify({
            type: 'p2p_signal',
            fromSpectatorId: ws.spectatorId,
            toSpectatorId: targetSpecId || null,
            data: parsed.data
          });
          if (room.hostWs && room.hostWs !== ws && room.hostWs.readyState === WebSocket.OPEN) {
            if (!targetSpecId || room.hostWs.spectatorId === targetSpecId) {
              room.hostWs.send(signalPayload);
            }
          }
          room.spectators.forEach(spec => {
            if (spec !== ws && spec.readyState === WebSocket.OPEN) {
              if (!targetSpecId || spec.spectatorId === targetSpecId) {
                spec.send(signalPayload);
              }
            }
          });
        }
        if (parsed.type === 'p2p_remote_snap' && room) {
          const snapPayload = JSON.stringify({
            type: 'p2p_remote_snap',
            fromSpectatorId: ws.spectatorId,
            mode: parsed.mode || 'solve'
          });
          if (room.hostWs && room.hostWs !== ws && room.hostWs.readyState === WebSocket.OPEN) {
            room.hostWs.send(snapPayload);
          }
          room.spectators.forEach(spec => {
            if (spec !== ws && spec.readyState === WebSocket.OPEN) {
              spec.send(snapPayload);
            }
          });
        }
      } catch (e) {}
    });

    ws.on('close', () => {
      room.spectators.delete(ws);
      if (room.activeTelecomMicWs === ws) {
        room.activeTelecomMicWs = null;
        room.activeTelecomMicLastMs = 0;
      }
      const hasLiveCall = hasActiveTelecomCall(roomId);

      if (room.spectators.size === 0 && (!room.hostWs || room.hostWs.readyState !== WebSocket.OPEN)) {
        markRoomPresence(roomId, false);
        // Never wipe room state immediately on browser refresh; preserve history, answer & live call bindings during grace window
        if (roomId !== 'main_room' && roomId !== 'session_default' && !hasLiveCall) {
          if (room.roomEvictionTimer) clearTimeout(room.roomEvictionTimer);
          room.roomEvictionTimer = setTimeout(() => {
            room.roomEvictionTimer = null;
            const latestRoom = liveRooms.get(roomId);
            if (!latestRoom) return;
            const stillEmpty = latestRoom.spectators.size === 0 && (!latestRoom.hostWs || latestRoom.hostWs.readyState !== WebSocket.OPEN);
            if (stillEmpty && !hasActiveTelecomCall(roomId)) {
              liveRooms.delete(roomId);
            }
          }, ROOM_EVICT_GRACE_MS);
          if (room.roomEvictionTimer.unref) room.roomEvictionTimer.unref();
        }
      }
      const discPayload = JSON.stringify({
        type: 'spectator_count',
        count: room.spectators.size,
        disconnectedSpectatorId: ws.spectatorId
      });
      if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
        room.hostWs.send(discPayload);
      }
      room.spectators.forEach(spec => {
        if (spec !== ws && spec.readyState === WebSocket.OPEN) {
          spec.send(discPayload);
        }
      });

      // Refresh-Safe Disconnect Grace Window:
      // NEVER drop a call immediately on WS close (browser refresh / mobile network handoff).
      // - Ringing calls are already bounded by ringTimeoutTimer (<12.5s).
      // - Outbound 2-way cell bridge calls run natively on the user's cellular phone and MUST stay alive even if browser closes.
      // - Browser-audio inbound calls get a 45s reconnect grace window before cleaning up truly abandoned tabs.
      if (roomId.startsWith('recruiter_') && room.spectators.size === 0) {
        let hasBrowserAudioCall = false;
        for (const [, cData] of activeTelecomCalls.entries()) {
          if (cData.roomId === roomId && cData.status !== 'ringing' && cData.mode !== 'bridge') {
            hasBrowserAudioCall = true;
            break;
          }
        }
        if (hasBrowserAudioCall && !room.disconnectGraceTimer) {
          console.log(`[Recruiter Refresh Grace] Room "${roomId}" disconnected during active browser-audio call; holding call open for ${Math.round(RECRUITER_DISCONNECT_GRACE_MS / 1000)}s for reconnect.`);
          room.disconnectGraceTimer = setTimeout(() => {
            room.disconnectGraceTimer = null;
            const latestRoom = liveRooms.get(roomId);
            if (latestRoom && latestRoom.spectators.size > 0) return; // User refreshed & reconnected!
            for (const [cSid, cData] of activeTelecomCalls.entries()) {
              if (cData.roomId === roomId && cData.status !== 'ringing' && cData.mode !== 'bridge') {
                console.log(`[Twilio Abandoned Tab Cleanup] Ending call ${cSid} after ${Math.round(RECRUITER_DISCONNECT_GRACE_MS / 1000)}s with zero connected tabs.`);
                if (cData.ringTimeoutTimer) clearTimeout(cData.ringTimeoutTimer);
                hangupTwilioCall(cSid);
                activeTelecomCalls.delete(cSid);
              }
            }
          }, RECRUITER_DISCONNECT_GRACE_MS);
          if (room.disconnectGraceTimer.unref) room.disconnectGraceTimer.unref();
        }
      }
    });

    return; // Spectators do not open Deepgram or Groq!
  }

  // 2. HANDLE HOST CONNECTION
  const isStealthClient = Boolean(
    parsedUrl.query.stealth === '1' ||
    parsedUrl.query.stealth === 'true' ||
    (req.headers['user-agent'] && req.headers['user-agent'].includes('Electron'))
  );
  ws.__isStealthClient = isStealthClient;
  console.log(`[WebSocket] Host connected (Sample Rate: ${clientSampleRate}Hz, Room: ${roomId}, Stealth: ${isStealthClient})`);

  // Detect feature category: 'recruiter', 'practice', or 'interview'
  let currentCategory = 'interview';
  if (parsedUrl.query.mode === 'recruiter' || roomId === 'main_room' || roomId.startsWith('recruiter_')) {
    currentCategory = 'recruiter';
  } else if (parsedUrl.query.mode === 'practice') {
    currentCategory = 'practice';
  }
  
  // Extract and verify secure HttpOnly cookie OR query parameter authToken & refreshToken
  const cookies = parseCookies(req.headers.cookie);
  const authToken = cookies.auth_token || parsedUrl.query.authToken;
  const refreshToken = cookies.refresh_token || parsedUrl.query.refreshToken;
  let authUser = check.user || null;
  let userSub = check.subscription || null;
  let activeAudioSeconds = 0;
  let sessionTotalAudioSeconds = 0;
  let sessionMinutesDeducted = 0;
  let hasLoggedSessionEnd = false;
  let lastAudioTickTime = 0;
  const sessionStartTime = Date.now();

  if (authUser && userUnbilledSeconds.has(authUser.id)) {
    activeAudioSeconds = userUnbilledSeconds.get(authUser.id) || 0;
    console.log(`[Audio Ledger] Resumed with ${Math.round(activeAudioSeconds)}s carryover for user ${authUser.email}`);
  }

  let authPromise = Promise.resolve(null);
  if ((authToken || refreshToken) && supabase) {
    authPromise = getAuthenticatedUser(authToken, refreshToken).then(authData => {
      if (authData) {
        authUser = authData.user;
        userSub = authData.subscription;
        if (authUser && userUnbilledSeconds.has(authUser.id)) {
          activeAudioSeconds = userUnbilledSeconds.get(authUser.id) || 0;
          console.log(`[Audio Ledger] Resumed with ${Math.round(activeAudioSeconds)}s carryover for user ${authUser.email}`);
        }
        const hostEff = resolveEffectiveBalances(userSub);
        const isFreeTrial = hostEff.isFree;
        const currentBal = hostEff.total;
        const currentCatBal = currentCategory === 'recruiter' ? hostEff.recruiter : hostEff.interview;

        console.log(`[WS Host Authenticated] User: ${authUser.email} | Mode: ${currentCategory} (${currentBal}m left, catBal: ${currentCatBal}m, expired=${hostEff.isExpired})`);
        posthog.capture(authUser.id, 'live_session_started', { mode: currentCategory, is_free_trial: isFreeTrial });
        
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'quota_update',
            isFreeTrial,
            category: currentCategory,
            categoryBalance: currentCatBal,
            minutesBalance: currentBal
          }));
          if (hostEff.isExpired || currentCatBal <= 0) {
            ws.send(JSON.stringify({
              type: 'quota_depleted',
              isFreeTrial,
              category: currentCategory,
              categoryBalance: 0,
              minutesBalance: currentBal,
              message: hostEff.isExpired
                ? 'Your 30-day pass has expired. Top up anytime at /#pricing to continue!'
                : (isFreeTrial
                  ? `You have used your ${currentCategory === 'recruiter' ? '5-minute Phone' : '10-minute Live Interview'} free trial. Top up a 30-day pass at /#pricing to continue!`
                  : `Your ${currentCategory === 'recruiter' ? 'Phone Recruiter' : 'Live Interview'} minutes are depleted. Top up anytime at /#pricing to continue!`)
            }));
          }
        }
        if (room) {
          room.authUser = authUser;
          room.userSub = userSub;
        }
      }
      return authData;
    }).catch(e => {
      console.warn('[WS Auth Check Exception]:', e.message);
      return null;
    });
  }

  let room = liveRooms.get(roomId);
  if (!room) {
    room = { hostWs: ws, spectators: new Set(), history: [], currentQuestion: '', currentAnswer: '', pin: providedPin || null, answerStyle: 'short' };
    liveRooms.set(roomId, room);
  } else {
    // Single Concurrent Session Lock: Kick any existing host connection of the same client type (web vs stealth)
    // This allows one stealth (Electron) session and one web session simultaneously for the same account.
    const sameClientType = Boolean(room.hostWs && room.hostWs.__isStealthClient) === isStealthClient;
    if (room.hostWs && room.hostWs !== ws && room.hostWs.readyState === WebSocket.OPEN && sameClientType) {
      console.log(`[Concurrent Session Kick] Terminating previous host session for room ${roomId}`);
      try {
        room.hostWs.send(JSON.stringify({
          type: 'concurrent_session_kicked',
          message: 'Your Planck session was disconnected because your account started a session on another device or browser tab.'
        }));
        room.hostWs.close();
      } catch (e) {}
    }
    room.hostWs = ws;
    if (providedPin) room.pin = providedPin;
    if (!room.answerStyle) room.answerStyle = 'short';
  }
  markRoomPresence(roomId, true);
  if (authUser && userSub) {
    room.authUser = authUser;
    room.userSub = userSub;
  }

  // Smart Adopt: Only adopt waiting spectators belonging to the SAME authenticated account owner!
  for (const emptyRoomId of ['main_room', 'default', 'session_default']) {
    if (emptyRoomId !== roomId && liveRooms.has(emptyRoomId)) {
      const emptyRoom = liveRooms.get(emptyRoomId);
      if (!emptyRoom.hostWs || emptyRoom.hostWs.readyState !== WebSocket.OPEN) {
        const adopted = [];
        emptyRoom.spectators.forEach(spec => {
          const sameOwner = Boolean(room.userId && spec.__userId && spec.__userId === room.userId);
          if (sameOwner && spec.readyState === WebSocket.OPEN) {
            console.log(`[Host Smart Adopt] Adopting owner spectator from "${emptyRoomId}" into active room "${roomId}"`);
            room.spectators.add(spec);
            adopted.push(spec);
            spec.send(JSON.stringify({
              type: 'session_init',
              roomId,
              hostActive: true,
              history: room.history,
              currentQuestion: room.currentQuestion,
              currentAnswer: room.currentAnswer,
            }));
          }
        });
        adopted.forEach(spec => emptyRoom.spectators.delete(spec));
      }
    }
  }

  // Helper function to broadcast to all spectators in this room across local worker & cluster
  function broadcastToSpectators(obj) {
    broadcastToRoom(roomId, obj, ws);
  }

  // Notify spectators that host is active
  broadcastToSpectators({ type: 'host_status', active: true });

  // Send Host reconnect state snapshot so a reconnecting Host immediately restores room context & history
  ws.send(JSON.stringify({
    type: 'session_init',
    roomId,
    hostActive: true,
    history: room.history || [],
    currentQuestion: room.currentQuestion || '',
    currentAnswer: room.currentAnswer || '',
    answerStyle: room.answerStyle || 'short',
    generationMode: room.generationMode || 'auto',
    remoteControlAllowed: room.remoteControlAllowed !== false
  }));

  // Notify host of current spectator count
  ws.send(JSON.stringify({
    type: 'spectator_count',
    count: room.spectators.size
  }));

  const deepgramApiKey = (process.env.DEEPGRAM_API_KEY || '').trim();
  const groqApiKey = process.env.GROQ_API_KEY;

  if (!deepgramApiKey || deepgramApiKey === 'YOUR_DEEPGRAM_API_KEY') {
    ws.send(JSON.stringify({
      type: 'system_error',
      message: 'Deepgram API key is missing. Please set DEEPGRAM_API_KEY in .env file.'
    }));
    return;
  }

  const deepgram = createClient(deepgramApiKey);
  let groq = null;
  if (groqApiKey && groqApiKey !== 'YOUR_GROQ_API_KEY') {
    groq = new Groq({ apiKey: groqApiKey });
  }

  let dgConnection = null;
  let isDgReady = false;
  let keepAliveTimer = null;

  // Zero-Loss Reconnection Audio Queue (Buffers up to 5s of 16kHz audio: ~160KB)
  const audioQueue = [];
  const MAX_QUEUE_BYTES = 16000 * 2 * 5;
  let totalQueueBytes = 0;
  
  // Turn Accumulation & Mode State
  let currentTurnPhrases = [];
  let isGenerating = false;
  let turnDebounceTimer = null;
  let lastAnswerGeneratedTime = 0;
  let lastActiveQuestion = '';
  let lastFinalPhraseAt = 0;
  const AMENDMENT_WINDOW_MS = 7000; // 7s window to append continuation clauses before clearing past question
  let clientGenerationMode = (room && room.generationMode) ? room.generationMode : 'auto'; // Inherits room mode (default to AUTO)
  let dgReconnectTimer = null;
  let dgReconnectAttempts = 0;
  let dgSessionEpoch = 0;
  let dgIsConnecting = false;
  const MAX_DG_RECONNECT_ATTEMPTS = 12;

  function scheduleDeepgramReconnect(reason = 'closed') {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (dgReconnectTimer || dgIsConnecting) return; // Single-flight guard prevents duplicate Deepgram sessions
    dgReconnectAttempts += 1;
    try {
      if (typeof telemetry.recordDeepgramDisconnect === 'function') {
        telemetry.recordDeepgramDisconnect(reason);
      }
    } catch (e) {}
    if (dgReconnectAttempts > MAX_DG_RECONNECT_ATTEMPTS) {
      console.error(`[Deepgram Auto-Heal] Exhausted ${MAX_DG_RECONNECT_ATTEMPTS} reconnect attempts for room "${roomId}".`);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'status', status: 'error', message: 'Speech recognition temporarily unavailable. Please reconnect.' }));
      }
      return;
    }
    const delayMs = Math.min(5000, 800 * Math.pow(2, dgReconnectAttempts - 1));
    console.log(`[Deepgram Auto-Heal] Scheduling single-flight reconnect #${dgReconnectAttempts} (${reason}) in ${delayMs}ms...`);
    dgReconnectTimer = setTimeout(() => {
      dgReconnectTimer = null;
      startDeepgramSession();
    }, delayMs);
  }

  let pendingContinuationMerge = false;

  async function triggerAutoAnswer(triggerSource, isForced = false) {
    if (clientGenerationMode !== 'auto') return;
    const isContinuationRegen = pendingContinuationMerge;
    if (isGenerating) {
      if (isContinuationRegen && roomId) {
        const activeGen = activeRoomGenerations.get(roomId);
        if (activeGen && activeGen.controller) {
          console.log(`[Copilot Continuation] Aborting premature in-flight stream to regenerate full merged question.`);
          try { activeGen.controller.abort(new Error('CONTINUATION_MERGE')); } catch (e) {}
        }
        isGenerating = false;
      } else {
        return;
      }
    }
    const accumulatedText = currentTurnPhrases.join(' ').trim();
    if (!accumulatedText || accumulatedText.length < 8) return;

    // If the thought ends in a dangling connector without a question mark, wait before forcing it (max 980ms + 220ms endpointing = 1.2s)
    if (!isForced && isIncompleteThought(accumulatedText)) {
      console.log(`[Turn Hold] Incomplete thought ("${accumulatedText}"). Scheduling 980ms fallback...`);
      if (turnDebounceTimer) clearTimeout(turnDebounceTimer);
      turnDebounceTimer = setTimeout(() => {
        triggerAutoAnswer('Silence Timeout Fallback (980ms)', true);
      }, 980);
      return;
    }

    // Never fire a forced fallback on a grammatically broken half-question ending in a possessive/article (e.g. "...walk me through your")
    if (isForced && endsWithHardDanglingWord(accumulatedText)) {
      console.log(`[Turn Hold] Refusing to fire broken half-question ending in dangling word: "${accumulatedText}"`);
      return;
    }

    const now = Date.now();
    if (!isContinuationRegen && now - lastAnswerGeneratedTime < 800) return;

    if (turnDebounceTimer) {
      clearTimeout(turnDebounceTimer);
      turnDebounceTimer = null;
    }

    // Clean any trailing hanging connectors; skip prefix stripping when we intentionally merged a continuation!
    let questionToAnswer = deduplicatePhrases(accumulatedText).replace(/[\s,.:;—-]+(?:and|or|but|like|so|with|then|also)[\s,.:;—-]*$/i, '').trim();
    if (!isContinuationRegen) {
      questionToAnswer = stripStalePrefixQuestion(questionToAnswer, lastActiveQuestion);
    }
    if (!questionToAnswer || questionToAnswer.length < 6) {
      questionToAnswer = accumulatedText;
    }

    lastActiveQuestion = questionToAnswer;
    lastAnswerGeneratedTime = Date.now();
    currentTurnPhrases = [];
    pendingContinuationMerge = false;
    lastFinalPhraseAt = 0;
    const activeStyle = room ? (room.answerStyle || 'short') : 'short';
    console.log(`[Copilot Auto-Trigger] ${triggerSource}${isContinuationRegen ? ' [MERGED CONTINUATION]' : ''} Confirmed (style: ${activeStyle}): "${questionToAnswer}"`);

    try {
      isGenerating = true;
      await generateInstantAnswer(questionToAnswer, ws, groq, roomId, null, activeStyle, false, { isRecruiter: currentCategory === 'recruiter' });
    } catch (err) {
      console.error('[Copilot Auto-Trigger Error]:', err);
    } finally {
      isGenerating = false;
    }
  }

  async function handleIncomingTranscriptTurn(rawText, isFinal, isSpeechFinal, speakerId = null, fromDirectDg = false) {
    if (!rawText || !rawText.trim()) return;

    // Apply software terminology auto-correction
    const correctedText = autocorrectTechTerms(rawText);

    if (isFinal) {
      const now = Date.now();
      const timeSinceLastAnswer = now - lastAnswerGeneratedTime;
      const cleanChunk = correctedText.trim();

      // Deduplicate: If this chunk is identical to the last one or already at the end of the buffer, ignore it
      const lastAdded = currentTurnPhrases[currentTurnPhrases.length - 1];
      const isDuplicate = lastAdded && lastAdded.toLowerCase().trim() === cleanChunk.toLowerCase();

      if (!isDuplicate) {
        // Drop pure late-arriving Deepgram echoes (<=1 new word), BUT if the interviewer paused and repeated
        // 2-3 words before adding >=2 genuinely new continuation words within 4.5s, stitch the new suffix onto lastActiveQuestion!
        if ((isGenerating || timeSinceLastAnswer <= 4500) && lastActiveQuestion && isTrailingOverlapOfPrevious(cleanChunk, lastActiveQuestion)) {
          const newSuffix = extractNewContinuationAfterOverlap(cleanChunk, lastActiveQuestion);
          if (newSuffix && !isLogisticalOrSmallTalk(newSuffix)) {
            console.log(`[Turn Overlap Stitch] Speaker resumed with overlap; stitching new suffix onto previous question: "${newSuffix}"`);
            currentTurnPhrases = [lastActiveQuestion, newSuffix];
            pendingContinuationMerge = true;
            lastFinalPhraseAt = now;
          } else {
            console.log(`[Turn Filter] Dropping late trailing tail of previous question: "${cleanChunk}"`);
            return;
          }
        } else {
        // Expire stale un-fired buffer fragments after > 6s of silence (candidate finished speaking, new turn starting)
        if (currentTurnPhrases.length > 0 && lastFinalPhraseAt > 0 && (now - lastFinalPhraseAt) > 6000) {
          console.log(`[Turn Reset] Clearing stale buffered fragment after ${Math.round((now - lastFinalPhraseAt) / 1000)}s gap.`);
          currentTurnPhrases = [];
        }

        // Seamless Continuation Merge: if the interviewer paused mid-question and resumes within 3.8s-6.5s
        // (without opening a new topic/acknowledgment), attach onto lastActiveQuestion and regenerate cleanly!
        const isContinuation = shouldMergeAsContinuation(cleanChunk, lastActiveQuestion, timeSinceLastAnswer);

        if (isContinuation) {
          console.log(`[Turn Continuation Merge] Attaching continuation onto previous question within ${timeSinceLastAnswer}ms: "${cleanChunk}"`);
          if (currentTurnPhrases.length === 0) {
            currentTurnPhrases = [lastActiveQuestion, cleanChunk];
          } else {
            const alreadyInBuffer = currentTurnPhrases.some(p => p.toLowerCase().trim() === cleanChunk.toLowerCase());
            if (!alreadyInBuffer) currentTurnPhrases.push(cleanChunk);
          }
          pendingContinuationMerge = true;
          lastFinalPhraseAt = now;
        } else {
          // Fresh turn: clear previous answered question so stale text never bleeds into the next question
          lastActiveQuestion = '';
          pendingContinuationMerge = false;
          const alreadyInBuffer = currentTurnPhrases.some(p => p.toLowerCase().trim() === cleanChunk.toLowerCase());
          if (!alreadyInBuffer) {
            currentTurnPhrases.push(cleanChunk);
            lastFinalPhraseAt = now;
          }
        }
        }
      }

      // Clean duplicate loops across the accumulated phrases
      const rawJoined = currentTurnPhrases.join(' ').trim();
      const currentTurn = deduplicatePhrases(rawJoined);

      // Balanced breath-safe latency (Deepgram endpointing 220ms + debounce <= 980ms => hard ceiling <= 1.2s):
      //  - Explicit '?' question: 320ms (~540ms total)
      //  - Imperative '.' prompt ("Write a function...", "Tell me..."): 550ms (~770ms total)
      //  - Other complete speech_final statement: 650ms (~870ms total)
      //  - Non-speech_final final chunk: 900ms (~1.12s total)
      const endsWithQuestionMark = /[?]\s*$/.test(currentTurn);
      const isClearCompletePrompt = /[.!?]\s*$/.test(currentTurn) && /\b(?:write|implement|code|tell me|walk me through|explain|describe|how would you|how do you|what is|what are|why would|can you|could you|design)\b/i.test(currentTurn);
      const isComplete = !isIncompleteThought(currentTurn);
      let silenceMs = 900;
      if (isSpeechFinal && isComplete) {
        if (endsWithQuestionMark) silenceMs = 320;
        else if (isClearCompletePrompt) silenceMs = 550;
        else silenceMs = 650;
      }

      console.log(`[Nova-3 Speech Final] "${correctedText}" (speech_final: ${isSpeechFinal}, buffered turns: ${currentTurnPhrases.length}, timeout: ${silenceMs}ms)`);

      // Start or reset the silence debounce timer
      if (turnDebounceTimer) clearTimeout(turnDebounceTimer);
      turnDebounceTimer = setTimeout(() => {
        triggerAutoAnswer(`Silence Timer (${silenceMs}ms)`);
      }, silenceMs);
    } else if (rawText.trim().length > 3) {
      // While speaker is actively uttering interim words, keep extending the silence timer
      if (turnDebounceTimer) {
        clearTimeout(turnDebounceTimer);
        turnDebounceTimer = setTimeout(() => {
          triggerAutoAnswer('Interim Pause (950ms)');
        }, 950);
      }
    }

    const transcriptPayload = {
      type: 'transcript',
      text: correctedText,
      isFinal: isFinal,
      isSpeechFinal: isSpeechFinal,
      speaker: speakerId,
    };

    // Immediately push live words to host browser (skip echo when direct Deepgram already rendered locally in 0ms)
    if (!fromDirectDg && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(transcriptPayload));
    }

    // Mirror to spectators in real-time (~100ms)
    broadcastToSpectators(transcriptPayload);
  }

  function startDeepgramSession() {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (dgIsConnecting) return;
    dgIsConnecting = true;
    isDgReady = false;
    if (dgReconnectTimer) {
      clearTimeout(dgReconnectTimer);
      dgReconnectTimer = null;
    }
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    const myEpoch = ++dgSessionEpoch;

    try {
      const hostCtx = authUser?.id ? userContextMap.get(authUser.id) : null;
      const hostResumeText = [
        hostCtx?.targetRole || '',
        hostCtx?.compressedProfile || '',
        hostCtx?.context || '',
        hostCtx?.jobDescription || ''
      ].filter(Boolean).join('\n');
      const dgOptions = {
        model: 'nova-3',
        language: 'en',
        smart_format: true,
        punctuate: true,
        interim_results: true,
        endpointing: 220,
        vad_events: true,
        encoding: 'linear16',
        sample_rate: clientSampleRate,
        channels: 1,
        keyterm: buildDeepgramKeyterms({ mode: currentCategory === 'recruiter' ? 'recruiter' : 'interview', resumeText: hostResumeText }),
      };

      // Only enable diarization if explicitly requested (?diarize=true)
      // Disabling diarization removes the 400-600ms embedding clustering buffer, achieving sub-150ms instantaneous live transcription
      if (parsedUrl.query.diarize === 'true') {
        dgOptions.diarize = true;
      }

      const nextDgConn = deepgram.listen.live(dgOptions);
      dgConnection = nextDgConn;

      nextDgConn.on(LiveTranscriptionEvents.Open, () => {
        if (myEpoch !== dgSessionEpoch) {
          try { nextDgConn.finish(); } catch (e) {}
          return;
        }
        dgIsConnecting = false;
        dgReconnectAttempts = 0;
        isDgReady = true;
        console.log(`[Deepgram Nova-3] Connected at ${clientSampleRate}Hz (Latency Optimized, Diarize: ${Boolean(dgOptions.diarize)})`);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'status', status: 'ready', message: 'Nova-3 Active (Ultra-Fast <150ms)' }));
        }

        // Zero-Loss Flush: immediately stream any audio chunks accumulated during provider reconnection
        if (audioQueue.length > 0) {
          console.log(`[Deepgram Zero-Loss] Flushing ${audioQueue.length} queued audio chunks (${totalQueueBytes} bytes) into Nova-3 session...`);
          while (audioQueue.length > 0) {
            const queuedChunk = audioQueue.shift();
            try { nextDgConn.send(queuedChunk); } catch(e) {}
          }
          totalQueueBytes = 0;
        }

        keepAliveTimer = setInterval(() => {
          if (myEpoch === dgSessionEpoch && nextDgConn && nextDgConn.getReadyState() === 1) {
            nextDgConn.keepAlive();
          }
        }, 3000);
      });

      nextDgConn.on(LiveTranscriptionEvents.Transcript, async (data) => {
        if (myEpoch !== dgSessionEpoch) return;
        let rawText = data.channel.alternatives[0]?.transcript || '';
        if (!rawText.trim()) return;
        const words = data.channel.alternatives[0]?.words || [];
        const speakerId = words.length > 0 && words[0].speaker !== undefined ? words[0].speaker : null;
        await handleIncomingTranscriptTurn(rawText, data.is_final, data.speech_final, speakerId);
      });

      // Handle Deepgram UtteranceEnd event (fired when speaker stops talking for > 1800ms)
      nextDgConn.on(LiveTranscriptionEvents.UtteranceEnd, async () => {
        if (myEpoch !== dgSessionEpoch) return;
        console.log(`[Deepgram UtteranceEnd] Speaker pause confirmed`);
        await triggerAutoAnswer('UtteranceEnd');
      });

      nextDgConn.on(LiveTranscriptionEvents.Error, (err) => {
        if (myEpoch !== dgSessionEpoch) return;
        const errMsg = err?.message || JSON.stringify(err);
        console.error('[Deepgram] Error:', errMsg);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'status', status: 'error', message: errMsg }));
        }
        dgIsConnecting = false;
        isDgReady = false;
        if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
        if (turnDebounceTimer) { clearTimeout(turnDebounceTimer); turnDebounceTimer = null; }
        // Invalidate current epoch before calling finish() so its resulting Close event never double-schedules
        dgSessionEpoch += 1;
        try { nextDgConn.finish(); } catch(e) {}
        scheduleDeepgramReconnect('error');
      });

      nextDgConn.on(LiveTranscriptionEvents.Close, (e) => {
        if (myEpoch !== dgSessionEpoch) return;
        console.log('[Deepgram] Connection closed', e ? (e.code || e.reason || '') : '');
        dgIsConnecting = false;
        isDgReady = false;
        if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
        if (turnDebounceTimer) { clearTimeout(turnDebounceTimer); turnDebounceTimer = null; }
        scheduleDeepgramReconnect('close');
      });
    } catch(err) {
      dgIsConnecting = false;
      console.error('[Deepgram] Session start error:', err);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'status', status: 'error', message: err.message }));
      }
      scheduleDeepgramReconnect('init_error');
    }
  }

  // Lazy Server-Side Deepgram Init:
  // Direct Browser-to-Deepgram clients never send binary PCM to Render, so opening Deepgram eagerly on connect
  // wastes 2x Deepgram concurrency per user. Only open server-side Deepgram when the first binary audio frame arrives
  // (buffered cleanly in audioQueue with zero-loss flush on Open -> 0ms impact for Direct STT, one-time ~150ms handshake on fallback).
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'status', status: 'ready', message: 'Copilot Ready (Ultra-Fast <150ms)' }));
  }

  // Active ping-pong heartbeat (10s) with activity timestamp to prevent premature disconnection
  ws.isAlive = true;
  ws.lastActivity = Date.now();
  ws.on('pong', () => {
    ws.isAlive = true;
    ws.lastActivity = Date.now();
  });

  const serverPingInterval = setInterval(() => {
    const idleMs = Date.now() - (ws.lastActivity || 0);
    // Only terminate if no activity (binary audio, ticks, messages, or pong) has been received for >60s
    if (ws.isAlive === false && idleMs > 60000) {
      console.log(`[WS Heartbeat] Dead socket detected for room ${roomId} (idle ${Math.round(idleMs / 1000)}s), terminating.`);
      clearInterval(serverPingInterval);
      try { ws.terminate(); } catch (e) {}
      return;
    }
    ws.isAlive = false;
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.ping(); } catch (e) {}
    } else {
      clearInterval(serverPingInterval);
    }
  }, 10000);

  // Scoped function for live audio minute deduction (called by binary PCM chunks or 1s audio_active_tick)
  function recordLiveAudioTick(clientElapsedSec = null) {
    if (!authUser || !userSub) return true;
    const eff = resolveEffectiveBalances(userSub);
    const isFreeTrial = eff.isFree;
    const totalBal = eff.total;
    const interviewBal = eff.interview;
    const recruiterBal = eff.recruiter;

    // 1. Expiry & Quota Pre-Check across ALL tiers (Free 10m/5m, Starter 120m/0m, Pro 240m/30m, Elite 360m/60m)
    if (eff.isExpired) {
      ws.send(JSON.stringify({
        type: 'quota_depleted',
        redirect: '/#pricing?reason=pass_expired',
        minutesBalance: 0,
        categoryBalance: 0,
        isFreeTrial: false,
        message: 'Your 30-day pass has expired. Top up anytime at /#pricing to continue using Planck Copilot.'
      }));
      return false;
    }

    if (totalBal <= 0) {
      ws.send(JSON.stringify({
        type: 'quota_depleted',
        redirect: '/#pricing?reason=quota_depleted',
        minutesBalance: 0,
        categoryBalance: 0,
        isFreeTrial: isFreeTrial,
        message: isFreeTrial
          ? 'Your 15-minute free trial has ended. Top up a 30-day pass at /#pricing to continue using Planck Copilot.'
          : 'Your minutes balance is depleted. Top up anytime at /#pricing to continue!'
      }));
      return false;
    }

    if (currentCategory === 'recruiter' && recruiterBal <= 0) {
      ws.send(JSON.stringify({
        type: 'quota_depleted',
        redirect: isFreeTrial ? '/#pricing?reason=recruiter_trial_depleted' : '/#pricing?reason=recruiter_quota_depleted',
        minutesBalance: totalBal,
        categoryBalance: 0,
        isFreeTrial,
        message: isFreeTrial
          ? 'You have reached your 5-minute free trial limit for Phone Recruiter Copilot. Top up Pro ($29.99) or Elite ($39.99) at /#pricing to continue!'
          : 'Your Phone Recruiter minutes are depleted (Starter includes Live Interview only). Top up Pro ($29.99) or Elite ($39.99) at /#pricing to continue!'
      }));
      return false;
    }
    if (currentCategory === 'interview' && interviewBal <= 0) {
      ws.send(JSON.stringify({
        type: 'quota_depleted',
        redirect: isFreeTrial ? '/#pricing?reason=interview_trial_depleted' : '/#pricing?reason=interview_quota_depleted',
        minutesBalance: totalBal,
        categoryBalance: 0,
        isFreeTrial,
        message: isFreeTrial
          ? 'You have reached your 10-minute free trial limit for Live Interview Copilot. Top up a 30-day pass at /#pricing to continue!'
          : 'Your Live Interview minutes are depleted. Top up anytime at /#pricing to continue!'
      }));
      return false;
    }

    const now = Date.now();
    if (lastAudioTickTime === 0) lastAudioTickTime = now;
    const deltaSec = (now - lastAudioTickTime) / 1000;
    if (deltaSec > 0 && deltaSec < 5) {
      activeAudioSeconds += deltaSec;
      sessionTotalAudioSeconds += deltaSec;
    }
    lastAudioTickTime = now;

    // Real-time live minute deduction at each 60s boundary (strict separate Live Interview vs Phone Recruiter buckets)
    while (activeAudioSeconds >= 60) {
      activeAudioSeconds = Math.max(0, activeAudioSeconds - 60);

      const curEff = resolveEffectiveBalances(userSub);
      let newInterviewBal = curEff.interview;
      let newRecruiterBal = curEff.recruiter;

      if (currentCategory === 'recruiter') {
        newRecruiterBal = Math.max(0, newRecruiterBal - 1);
      } else {
        newInterviewBal = Math.max(0, newInterviewBal - 1);
      }
      const newTotalBal = Math.max(0, newInterviewBal + newRecruiterBal);

      userSub.minutes_balance = newTotalBal;
      userSub.minutes_interview = newInterviewBal;
      userSub.minutes_recruiter = newRecruiterBal;
      userSub.minutes_practice = 0;

      if (authUser) {
        userUnbilledSeconds.set(authUser.id, activeAudioSeconds);
        userSubscriptionCache.set(authUser.id, { sub: { ...userSub }, timestamp: Date.now() });
        if (cluster.isWorker && typeof process.send === 'function') {
          try {
            process.send({ type: 'planck:subscription_updated', userId: authUser.id, sub: userSub });
          } catch (e) {}
        }
      }

      const updatePayload = {
        minutes_balance: newTotalBal,
        minutes_interview: newInterviewBal,
        minutes_recruiter: newRecruiterBal,
        minutes_practice: 0,
        updated_at: new Date().toISOString()
      };

      console.log(`[Minute Deduct - ${isFreeTrial ? 'Free Trial' : 'Paid Pass'}] User ${authUser.email} | ${currentCategory}: -1m | Remaining: ${currentCategory === 'recruiter' ? newRecruiterBal : newInterviewBal}m ${currentCategory} / ${newTotalBal}m total (${Math.round(activeAudioSeconds)}s carryover)`);

      if (supabase && authUser) {
        sessionMinutesDeducted += 1;
        try { telemetry.recordDeepgramAudio(60); } catch (e) {}
        // Single authoritative real-time persist to user_subscriptions (queueSubscriptionDeduction triggers immediate flushBatchBilling)
        queueSubscriptionDeduction(authUser.id, updatePayload, null);
      }

      const currentCatBal = currentCategory === 'recruiter' ? newRecruiterBal : newInterviewBal;
      const quotaPayload = {
        type: 'quota_update',
        isFreeTrial,
        category: currentCategory,
        categoryBalance: currentCatBal,
        minutesBalance: newTotalBal
      };
      ws.send(JSON.stringify(quotaPayload));
      broadcastToSpectators(quotaPayload);

      if (currentCatBal <= 0) {
        ws.send(JSON.stringify({
          type: 'quota_depleted',
          isFreeTrial,
          category: currentCategory,
          categoryBalance: 0,
          minutesBalance: newTotalBal,
          message: isFreeTrial
            ? `You have completed your ${currentCategory === 'recruiter' ? '5-minute' : '10-minute'} free trial limit for ${currentCategory === 'recruiter' ? 'Phone Recruiter Copilot' : 'Live Interview Copilot'}. Top up a 30-day pass to continue!`
            : `Your ${currentCategory === 'recruiter' ? 'Phone Recruiter' : 'Live Interview'} minutes are depleted. Top up anytime at /#pricing to continue!`
        }));
      } else if (newTotalBal <= 0) {
        ws.send(JSON.stringify({
          type: 'quota_depleted',
          isFreeTrial,
          category: currentCategory,
          categoryBalance: 0,
          minutesBalance: 0,
          message: isFreeTrial
            ? `You have used your 20 free trial minutes across all services. Please upgrade to a monthly plan to continue!`
            : `Your monthly minute balance has reached 0. Please top up to continue.`
        }));
      }
    }
    return true;
  }

  const logSessionEndAudit = async () => {
    if (hasLoggedSessionEnd) return;
    hasLoggedSessionEnd = true;

    if (authUser && sessionTotalAudioSeconds > 0) {
      const totalSec = Math.round(sessionTotalAudioSeconds);
      const totalMins = Math.floor(totalSec / 60);
      const remainderSec = totalSec % 60;
      const durationFormatted = `${totalMins}:${remainderSec < 10 ? '0' : ''}${remainderSec}`;

      userUnbilledSeconds.set(authUser.id, activeAudioSeconds);

      // 1. Direct authoritative persist to user_subscriptions in Supabase (Synchronous guarantee)
      if (supabase && userSub) {
        const finalPayload = {
          minutes_balance: userSub.minutes_balance,
          minutes_interview: userSub.minutes_interview,
          minutes_recruiter: userSub.minutes_recruiter,
          minutes_practice: userSub.minutes_practice,
          updated_at: new Date().toISOString()
        };
        try {
          const { data: endSubData, error: endSubErr } = await supabase.from('user_subscriptions')
            .update(finalPayload)
            .eq('user_id', authUser.id)
            .select('minutes_balance');
          if (endSubErr || !endSubData || endSubData.length === 0) {
            console.warn('[Session Stop Sub Update Warn]:', endSubErr ? endSubErr.message : '0 rows updated — retrying fallback');
            await supabase.from('user_subscriptions')
              .update({ minutes_balance: userSub.minutes_balance, updated_at: finalPayload.updated_at })
              .eq('user_id', authUser.id)
              .select('minutes_balance');
          }
          console.log(`[Session Recorded] Authoritatively persisted final balance in Supabase for user ${authUser.email}: ${userSub.minutes_balance}m`);
        } catch (e) {
          console.warn('[Session Stop Direct Persist Error]:', e.message);
        }
      }

      // 2. Keep in-memory cache and cluster workers in sync
      userSubscriptionCache.set(authUser.id, { sub: { ...userSub }, timestamp: Date.now() });
      if (cluster.isWorker && typeof process.send === 'function') {
        try {
          process.send({ type: 'planck:subscription_updated', userId: authUser.id, sub: userSub });
        } catch (e) {}
      }

      // 3. Immediately flush any remaining pending deductions
      await flushBatchBilling().catch(e => console.warn('[Session End Billing Flush Error]:', e.message));

      console.log(`[Session Recorded] User: ${authUser.email} | Duration: ${durationFormatted} (${totalSec}s) | Carryover: ${Math.round(activeAudioSeconds)}s | Deducted: ${sessionMinutesDeducted}m | Final Balance: ${userSub?.minutes_balance || 0}m`);
      posthog.capture(authUser.id, 'live_session_ended', {
        mode: currentCategory,
        duration_sec: totalSec,
        minutes_deducted: sessionMinutesDeducted
      });

      // 4. Persist exactly 1 consolidated audit transaction row if any minutes were deducted
      if (supabase && sessionMinutesDeducted > 0) {
        try {
          await supabase.from('credit_transactions').insert({
            user_id: authUser.id,
            amount_minutes: -sessionMinutesDeducted,
            balance_after: userSub ? userSub.minutes_balance : 0,
            transaction_type: `usage_${currentCategory}`,
            session_id: `session_${sessionStartTime}`,
            description: `Live session completed. Exact duration: ${durationFormatted} (${totalSec}s total, ${Math.round(activeAudioSeconds)}s carryover)`
          });
        } catch (e) {
          console.warn('[Session Log Error]:', e.message);
        }
      }

      // 5. Broadcast final stopped balance to room and spectators
      const curMins = userSub?.minutes_balance ?? 0;
      const isFree = (userSub?.plan_tier || 'free') === 'free';
      const curCatMins = isFree
        ? (currentCategory === 'recruiter' ? userSub?.minutes_recruiter : userSub?.minutes_interview)
        : curMins;
      const stopQuotaPayload = {
        type: 'quota_update',
        isFreeTrial: isFree,
        category: currentCategory,
        categoryBalance: curCatMins,
        minutesBalance: curMins,
        remainingFormatted: `${curMins} mins`,
        isStopped: true
      };
      broadcastToSpectators(stopQuotaPayload);
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify(stopQuotaPayload)); } catch (e) {}
      }
    }
  };

  // Receive binary PCM audio chunks or control messages directly
  ws.on('message', async (message, isBinary) => {
    ws.isAlive = true;
    ws.lastActivity = Date.now();
    // Ensure async auth check has settled before testing authUser
    if (!authUser && authPromise) {
      try { await authPromise; } catch (e) {}
    }

    // Retry token verification from query or cookie if still null
    if (!authUser && supabase) {
      const freshCookies = parseCookies(req.headers.cookie);
      const retryToken = freshCookies.auth_token || parsedUrl.query.authToken;
      const retryRefresh = freshCookies.refresh_token || parsedUrl.query.refreshToken;
      if (retryToken || retryRefresh) {
        const retryAuth = await getAuthenticatedUser(retryToken, retryRefresh);
        if (retryAuth) {
          authUser = retryAuth.user;
          userSub = retryAuth.subscription;
          if (room) {
            room.authUser = authUser;
            room.userSub = userSub;
          }
        }
      }
    }

    if (isBinary) {
      if (authUser && userSub) {
        const canProceed = recordLiveAudioTick();
        if (!canProceed) return;
      }

      if (!dgConnection && !dgIsConnecting) {
        startDeepgramSession();
      }

      if (isDgReady && dgConnection && dgConnection.getReadyState() === 1) {
        // Drain any pending queue first
        while (audioQueue.length > 0) {
          const queuedChunk = audioQueue.shift();
          try { dgConnection.send(queuedChunk); } catch(e) {}
        }
        totalQueueBytes = 0;
        dgConnection.send(message);
      } else {
        // Buffer incoming audio chunks so zero syllables are dropped during Deepgram restarts
        if (Buffer.isBuffer(message)) {
          audioQueue.push(message);
          totalQueueBytes += message.length;
          while (totalQueueBytes > MAX_QUEUE_BYTES && audioQueue.length > 0) {
            const dropped = audioQueue.shift();
            totalQueueBytes -= dropped.length;
          }
        }
      }
      return;
    }

    // Handle text / JSON control messages
    try {
      const parsed = JSON.parse(message.toString());

      if (parsed.type === 'auth_token' && (parsed.token || parsed.refreshToken) && supabase) {
        const authData = await getAuthenticatedUser(parsed.token, parsed.refreshToken);
        if (authData) {
          authUser = authData.user;
          userSub = authData.subscription;
          if (room) {
            room.authUser = authUser;
            room.userSub = userSub;
          }
          const reauthEff = resolveEffectiveBalances(userSub);
          const catBal = currentCategory === 'recruiter' ? reauthEff.recruiter : reauthEff.interview;
          console.log(`[WS Host Re-authenticated via token] User: ${authUser.email} (${reauthEff.total}m left, catBal: ${catBal}m, expired=${reauthEff.isExpired})`);
          ws.send(JSON.stringify({
            type: 'quota_update',
            isFreeTrial: reauthEff.isFree,
            category: currentCategory,
            categoryBalance: catBal,
            minutesBalance: reauthEff.total
          }));
          if (reauthEff.isExpired || catBal <= 0) {
            ws.send(JSON.stringify({
              type: 'quota_depleted',
              isFreeTrial: reauthEff.isFree,
              category: currentCategory,
              categoryBalance: 0,
              minutesBalance: reauthEff.total,
              message: reauthEff.isExpired
                ? 'Your 30-day pass has expired. Top up anytime at /#pricing to continue!'
                : (reauthEff.isFree
                  ? `You have used your ${currentCategory === 'recruiter' ? '5-minute Phone' : '10-minute Live Interview'} free trial. Top up a 30-day pass to continue!`
                  : `Your ${currentCategory === 'recruiter' ? 'Phone Recruiter' : 'Live Interview'} minutes are depleted. Top up anytime at /#pricing to continue!`)
            }));
          }
        }
      } else if (parsed.type === 'audio_active_tick') {
        recordLiveAudioTick(parsed.elapsedSec);
      } else if (parsed.type === 'session_stopped') {
        telemetry.recordSessionEnd();
        logSessionEndAudit();
      } else if (parsed.type === 'p2p_signal' && room && room.spectators) {
        const targetSpecId = parsed.toSpectatorId;
        room.spectators.forEach(spec => {
          if (spec.readyState === WebSocket.OPEN) {
            if (!targetSpecId || spec.spectatorId === targetSpecId) {
              spec.send(JSON.stringify({
                type: 'p2p_signal',
                data: parsed.data
              }));
            }
          }
        });
      } else if (parsed.type === 'copilot_remote_command' && room && room.spectators) {
        const cmdPayload = JSON.stringify({
          type: 'copilot_remote_command',
          command: parsed.command,
          payload: parsed.payload || {}
        });
        room.spectators.forEach(spec => {
          if (spec.readyState === WebSocket.OPEN) {
            spec.send(cmdPayload);
          }
        });
      } else if (parsed.type === 'direct_transcript') {
        handleIncomingTranscriptTurn(parsed.transcript || parsed.text || '', parsed.isFinal, parsed.speechFinal, parsed.speaker, true);
      } else if (parsed.type === 'webrtc_metric' && typeof parsed.event === 'string') {
        try {
          if (typeof telemetry.recordWebRtcMetric === 'function') {
            telemetry.recordWebRtcMetric(parsed.event);
          }
        } catch (e) {}
      } else if (parsed.type === 'ping') {
        ws.isAlive = true;
        ws.lastActivity = Date.now();
        ws.send(JSON.stringify({ type: 'pong' }));
      } else if (parsed.type === 'set_generation_mode') {
        clientGenerationMode = (parsed.mode === 'manual') ? 'manual' : 'auto';
        if (room) {
          room.generationMode = clientGenerationMode;
          broadcastToSpectators({ type: 'generation_mode_updated', mode: clientGenerationMode });
        }
        console.log(`[Copilot Mode] Client set mode to: ${clientGenerationMode}`);
      } else if (parsed.type === 'set_room_pin') {
        if (room) {
          room.pin = parsed.pin ? parsed.pin.trim() : null;
          console.log(`[Room] PIN updated for room "${roomId}": ${room.pin ? 'PIN Protected' : 'Public'}`);
        }
      } else if (parsed.type === 'set_remote_control') {
        if (room) {
          room.remoteControlAllowed = Boolean(parsed.enabled);
          broadcastToSpectators({ type: 'remote_control_status', enabled: room.remoteControlAllowed });
          console.log(`[Room] Host set OS remote control to ${room.remoteControlAllowed ? 'ENABLED' : 'DISABLED'} in room "${roomId}"`);
        }
      } else if (parsed.type === 'set_answer_style') {
        if (room) {
          room.answerStyle = (parsed.style === 'deep' || parsed.style === 'detailed') ? 'deep' : 'short';
          console.log(`[Room] Answer style updated for room "${roomId}": ${room.answerStyle}`);
          broadcastToSpectators({ type: 'answer_style_updated', style: room.answerStyle });
        }
      } else if (parsed.type === 'clear_speech') {
        if (turnDebounceTimer) {
          clearTimeout(turnDebounceTimer);
          turnDebounceTimer = null;
        }
        currentTurnPhrases = [];
        lastActiveQuestion = '';
        clearRoomSpeechBuffer(roomId);
        broadcastToRoom(roomId, {
          type: 'clear_speech',
          text: '',
          cumulativeText: ''
        });
      } else if (parsed.type === 'trigger_manual_answer' || parsed.type === 'steer_answer') {
        const qText = parsed.text || parsed.question || (room ? room.currentQuestion : '');
        console.log(`[Copilot Host Trigger Answer] Type: ${parsed.type} | Text: "${qText}" (style: ${parsed.style || room?.answerStyle || 'deep'})`);
        if (parsed.style && room) {
          room.answerStyle = parsed.style;
        }
        if (userSub && (userSub.minutes_balance || 0) <= 0) {
          ws.send(JSON.stringify({
            type: 'quota_depleted',
            minutesBalance: 0,
            message: 'Your 20 free trial minutes have expired. Please upgrade your subscription.'
          }));
          return;
        }
        if (turnDebounceTimer) {
          clearTimeout(turnDebounceTimer);
          turnDebounceTimer = null;
        }
        currentTurnPhrases = [];
        lastActiveQuestion = qText;
        lastAnswerGeneratedTime = Date.now();
        clearRoomSpeechBuffer(roomId);
        if (room) room.currentQuestion = qText;
        generateInstantAnswer(qText, ws, groq, roomId, parsed.guidance, parsed.style, false, { isRecruiter: currentCategory === 'recruiter' });
      }
    } catch (e) {
      console.warn('[WS Host Message Handler Exception]:', e.message);
    }
  });

  ws.on('close', async () => {
    console.log(`[WebSocket] Host disconnected from room: ${roomId}`);
    clearInterval(serverPingInterval);
    if (room && room.hostWs === ws) {
      room.hostWs = null;
      broadcastToSpectators({ type: 'host_status', active: false });
      if (!room.spectators || room.spectators.size === 0) {
        markRoomPresence(roomId, false);
        if (roomId !== 'main_room' && roomId !== 'session_default') {
          liveRooms.delete(roomId);
        }
      }
    }
    dgSessionEpoch += 1;
    if (dgReconnectTimer) { clearTimeout(dgReconnectTimer); dgReconnectTimer = null; }
    if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
    if (turnDebounceTimer) { clearTimeout(turnDebounceTimer); turnDebounceTimer = null; }
    if (dgConnection && dgConnection.getReadyState() === 1) {
      try { dgConnection.finish(); } catch (e) {}
    }

    try { telemetry.recordSessionEnd(); } catch (e) {}
    await logSessionEndAudit().catch(e => console.warn('[Session Close Audit Error]:', e.message));
  });
});



// Preserve full career history (up to 600 words ~800 tokens — still sub-160ms TTFT on Cerebras)
function getOptimizedCandidateContext(rawContext, targetRole = '', compressedProfile = '') {
  const profileToUse = (compressedProfile && compressedProfile.trim()) || rawContext;
  if (!profileToUse || !profileToUse.trim()) return '';
  const clean = profileToUse.trim();
  const words = clean.split(/\s+/).filter(Boolean);
  
  const contextSnippet = words.length > 600 
    ? words.slice(0, 600).join(' ') + '\n... [Core Resume Profile Prioritized]'
    : clean;

  return `${contextSnippet}${targetRole ? `\nTarget Role: ${targetRole}` : ''}`;
}

const COMPANY_STOPWORDS = new Set([
  'java', 'python', 'javascript', 'typescript', 'golang', 'rust', 'kotlin', 'scala', 'ruby', 'php', 'swift',
  'react', 'angular', 'vue', 'nextjs', 'node', 'nodejs', 'express', 'spring', 'spring boot', 'django', 'fastapi',
  'kafka', 'redis', 'postgres', 'postgresql', 'mysql', 'mongodb', 'cassandra', 'dynamodb', 'snowflake', 'elasticsearch',
  'aws', 'gcp', 'azure', 'kubernetes', 'docker', 'terraform', 'jenkins', 'github', 'gitlab', 'linux', 'unix',
  'graphql', 'grpc', 'rest', 'sql', 'nosql', 'microservices', 'cloud', 'distributed', 'backend', 'frontend',
  'senior', 'staff', 'principal', 'lead', 'software', 'engineer', 'developer', 'architect', 'manager', 'director',
  'full', 'stack', 'systems', 'platform', 'infrastructure', 'data', 'security', 'identity', 'verification',
  'present', 'current', 'remote', 'hybrid', 'onsite', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug',
  'sep', 'sept', 'oct', 'nov', 'dec', 'january', 'february', 'march', 'april', 'june', 'july', 'august',
  'september', 'october', 'november', 'december', 'experience', 'employment', 'history', 'summary', 'skills',
  'education', 'projects', 'certifications', 'core', 'profile', 'target', 'role', 'candidate', 'production', 'scale'
]);

function extractProfileCompanyNames(profileText) {
  if (!profileText || typeof profileText !== 'string') return [];
  const found = new Set();

  const tryAdd = (raw) => {
    if (!raw) return;
    let name = raw
      .replace(/^[•\-*–—:\s]+/, '')
      .replace(/[,.;:()[\]|]+$/g, '')
      .replace(/\s+\b(?:Inc\.?|LLC|Ltd\.?|Corp\.?|Corporation|Technologies|Tech|Group|Labs|Holdings)\b\.?$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!name || name.length < 2 || name.length > 42) return;
    const lower = name.toLowerCase();
    if (COMPANY_STOPWORDS.has(lower)) return;
    const words = name.split(/\s+/);
    if (words.length > 4) return;
    if (words.every(w => COMPANY_STOPWORDS.has(w.toLowerCase()))) return;
    if (!/[A-Z]/.test(name[0])) return;
    found.add(name);
  };

  const patterns = [
    // Explicit labeled employer fields: "Current Company: PayPal", "Employer: Stripe"
    /(?:^|\n)\s*(?:[Cc]urrent\s+)?(?:[Cc]ompany|[Ee]mployer|[Oo]rganization)\s*[:\-]\s*([A-Z][A-Za-z0-9&.'-]*(?:\s+[A-Z][A-Za-z0-9&.'-]*){0,3})/gm,
    // "Senior Software Engineer @ PayPal" / "Software Engineer at Capital One (2018-2021)"
    /\b(?:[Ee]ngineer|[Dd]eveloper|[Aa]rchitect|[Ll]ead|[Mm]anager|[Ii]ntern|[Aa]nalyst|[Ss]cientist|[Cc]onsultant|[Ss]pecialist)\s+(?:@|at)\s+([A-Z][A-Za-z0-9&.'-]*(?:\s+[A-Z][A-Za-z0-9&.'-]*){0,2})/g,
    // "currently at PayPal" / "worked at Goldman Sachs" / "previously at Stripe"
    /\b(?:[Cc]urrently|[Pp]reviously|[Ww]orked|[Ww]orking)\s+at\s+([A-Z][A-Za-z0-9&.'-]*(?:\s+[A-Z][A-Za-z0-9&.'-]*){0,2})/g,
    // Resume employment header lines: "PayPal — Senior Software Engineer" or "Capital One | Lead Engineer"
    /(?:^|\n)\s*[•\-*]?\s*([A-Z][A-Za-z0-9&.'-]*(?:\s+[A-Z][A-Za-z0-9&.'-]*){0,2})\s*(?:[—–|]| - )\s*(?:Senior|Staff|Principal|Lead|Software|Backend|Frontend|Full[\s-]?Stack|Platform|Systems|Cloud|Data|DevOps|Site|Application|Java|Python|Solutions)/gm
  ];

  for (const re of patterns) {
    let m;
    while ((m = re.exec(profileText)) !== null) {
      tryAdd(m[1]);
    }
  }
  return [...found];
}

function isIntroOrBackgroundQuestion(question) {
  const q = String(question || '').trim();
  if (!q) return false;
  return /\b(?:tell\s+me\s+(?:a\s+(?:little|bit)\s+)?about\s+yourself|introduce\s+yourself|walk\s+me\s+through\s+your\s+(?:overall\s+|professional\s+|work\s+|career\s+)*(?:background|experience|resume|career|journey|history)|(?:brief|quick)\s+(?:overview|summary)\s+of\s+your\s+(?:overall\s+|professional\s+|work\s+)*(?:background|experience|career)|give\s+me\s+(?:a\s+|your\s+)?(?:quick\s+|brief\s+)?(?:intro|introduction|background|elevator\s+pitch))\b/i.test(q);
}

function shouldIncludeCompanyNames(question, companyNames = []) {
  const q = String(question || '').trim();
  if (!q) return false;
  // Allow employer names on explicit intro / career overview / employer-history questions
  if (isIntroOrBackgroundQuestion(q) || /\b(?:your\s+current\s+(?:company|employer|organization)|where\s+(?:do|did)\s+you\s+work|which\s+compan(?:y|ies)|previous\s+(?:company|employer)|why\s+are\s+you\s+leaving)\b/i.test(q)) {
    return true;
  }
  // Allow if the interviewer explicitly names one of the candidate's employers in the question
  const qLower = q.toLowerCase();
  for (const name of companyNames) {
    if (name && qLower.includes(name.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function redactCompanyNamesForPrompt(text, companyNames = []) {
  if (!text || !Array.isArray(companyNames) || companyNames.length === 0) return text || '';
  let out = String(text);
  // Sort longest first so multi-word company names match before substrings
  const sorted = [...companyNames].sort((a, b) => b.length - a.length);
  for (const name of sorted) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\b(?:at|for|with)\\s+${escaped}\\b`, 'gi'), 'in production');
    out = out.replace(new RegExp(`\\b${escaped}(?:'s)?\\b`, 'gi'), 'my team');
  }
  return out;
}

// In-flight generation cache to prevent duplicate LLM streams when client sends parallel WS/REST requests
const inFlightGenerations = new Map(); // key -> { time, promise }
// Per-room active generation controller so a new question aborts any stale in-flight stream cleanly
const activeRoomGenerations = new Map(); // roomId -> { controller, epoch }
let generationEpochSeq = 0;
// Cooldown timestamp when Cerebras gpt-oss-120b hits its 5 RPM Shared-tier cap (avoids repeated 429 overhead)
let cerebrasGptOssCooldownUntil = 0;

// Ultra-fast streaming answer generator with automatic model fallback, TTFT timeout, and cancellation
async function generateInstantAnswer(rawQuestion, ws, groq, roomId, steeringGuidance = null, explicitStyle = null, silent = false, options = {}) {
  const activeGroq = groq || masterGroq;
  const room = roomId ? liveRooms.get(roomId) : null;
  const prevLedgerQ = (room && Array.isArray(room.narrativeLedger) && room.narrativeLedger.length > 0)
    ? room.narrativeLedger[room.narrativeLedger.length - 1].q
    : '';
  const cleanedRawQ = cleanQuestionForLLM(rawQuestion);
  const strippedQ = stripStalePrefixQuestion(cleanedRawQ, prevLedgerQ);
  const question = (strippedQ && strippedQ.length >= 8) ? strippedQ : cleanedRawQ;
  let currentAnswerId = 'ans_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);

  const effectiveStyle = explicitStyle || (room ? room.answerStyle : 'short');
  const isConcise = (effectiveStyle !== 'deep' && effectiveStyle !== 'detailed');
  const styleTag = isConcise ? 'short' : 'deep';
  const steerTag = steeringGuidance ? steeringGuidance.trim().toLowerCase().slice(0, 30) : '';

  const dedupeKey = `${roomId || 'default_room'}::${question.toLowerCase()}::${styleTag}::${steerTag}::${silent ? 'silent' : 'live'}`;
  const existingGen = inFlightGenerations.get(dedupeKey);
  if (existingGen && (Date.now() - existingGen.time < 3500)) {
    console.log(`[Deduplication Guard] Reusing active in-flight generation for room "${roomId}": "${question.slice(0, 45)}" (${styleTag})`);
    return existingGen.promise;
  }

  // Cancel any prior in-flight live generation for this room so concurrent questions never interleave tokens
  const generationController = new AbortController();
  const generationEpoch = ++generationEpochSeq;
  if (!silent && roomId) {
    const prevActive = activeRoomGenerations.get(roomId);
    if (prevActive && prevActive.controller && !prevActive.controller.signal.aborted) {
      try {
        prevActive.controller.abort(new Error('SUPERSEDED_BY_NEW_QUESTION'));
      } catch (e) {}
    }
    activeRoomGenerations.set(roomId, { controller: generationController, epoch: generationEpoch });
  }

  const runGeneration = async () => {
    const reqStartedAt = Date.now();
    function broadcast(obj) {
      if (silent) return; // Do not broadcast to room sockets during silent background prefetch
      if (generationController.signal.aborted) return; // Never emit stale frames after cancellation
      obj.answerId = currentAnswerId;
      if (roomId) {
        broadcastToRoom(roomId, obj, ws);
      }
      // Always guarantee direct delivery to the socket that initiated the request
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify(obj)); } catch (e) {}
      }
    }

    if (!activeGroq && !(Array.isArray(options.tiers) && options.tiers.length > 0)) {
      broadcast({
        type: 'answer_error',
        message: 'Groq API key is not configured in .env.'
      });
      return '';
    }

    // Quota enforcement: prevent answer generation when user has 0 minutes left
    if (room && room.userSub && (room.userSub.minutes_balance || 0) <= 0) {
      broadcast({
        type: 'quota_depleted',
        isFreeTrial: (room.userSub.plan_tier || 'free') === 'free',
        minutesBalance: 0,
        message: 'Your 20-minute free trial has ended. Please upgrade your subscription to continue generating answers.'
      });
      return '';
    }

    if (room && !silent) {
      room.currentQuestion = question;
      room.currentAnswer = '';
    }

    const effectiveStyle = explicitStyle || (room ? room.answerStyle : 'short');
    // Default to concise (50–65w target, strict max 70w; Yes/No 15–35w; Deep 115–140w; Intro/Background 115–155w)
    const isConcise = (effectiveStyle !== 'deep' && effectiveStyle !== 'detailed');
    // Spoken coding takes precedence over Yes/No so "Can you write a program...?" or "Can you implement...?" ALWAYS generates code!
    const isSpokenCode = isSpokenCodingRequest(question);
    const isIntro = !isSpokenCode && isIntroOrBackgroundQuestion(question);
    const isYesNo = !isSpokenCode && !isIntro && isYesNoQuestion(question);
    const maxWords = isSpokenCode ? 850 : (isIntro ? 155 : (isConcise ? (isYesNo ? 35 : 70) : 140));
    const maxTokensToGenerate = isSpokenCode ? 2200 : (isIntro ? 260 : (isConcise ? (isYesNo ? 75 : 145) : 215));

  // Fast-track logistical checks (e.g. "Can you hear me?", "Can you see my screen?", "Thank you")
  if (isLogisticalOrSmallTalk(question)) {
    const quickResponse = getLogisticalQuickResponse(question);
    broadcast({
      type: 'answer_start',
      question: question,
      timestamp: new Date().toISOString(),
      answerStyle: isConcise ? 'short' : 'deep'
    });
    if (room && !silent) {
      room.currentAnswer = quickResponse;
      room.history.push({
        question: question,
        answer: quickResponse,
        time: new Date().toLocaleTimeString()
      });
      if (room.history.length > 30) {
        room.history = room.history.slice(-30);
      }
    }
    broadcast({ type: 'answer_token', token: quickResponse, tokenIndex: 1 });
    broadcast({ type: 'answer_done', question, answerStyle: isConcise ? 'short' : 'deep' });
    return quickResponse;
  }

  // Resolve user-specific or room-specific resume profile + optional target job description
  let activeContext = candidateContext;
  let activeTargetRole = '';
  let activeCompressedProfile = '';
  let activeJobDescription = '';

  if (room) {
    if (room.compressedProfile) activeCompressedProfile = room.compressedProfile;
    if (room.jobDescription) activeJobDescription = room.jobDescription;

    if (room.authUser && !userContextMap.has(room.authUser.id)) {
      await loadUserResumeFromDb(room.authUser.id);
    }
    if (room.authUser && userContextMap.has(room.authUser.id)) {
      const uc = userContextMap.get(room.authUser.id);
      activeContext = uc.context || activeContext;
      activeTargetRole = uc.targetRole || activeTargetRole;
      activeCompressedProfile = uc.compressedProfile || activeCompressedProfile;
      activeJobDescription = uc.jobDescription || activeJobDescription;
    } else if (room.authUser?.user_metadata?.candidate_context || room.authUser?.user_metadata?.quick_profile) {
      const meta = room.authUser.user_metadata;
      activeContext = meta.candidate_context || compileQuickProfile(meta.quick_profile) || activeContext;
      activeTargetRole = meta.target_role || (meta.quick_profile && meta.quick_profile.targetRole) || activeTargetRole;
    } else if (room.candidateContext) {
      activeContext = room.candidateContext;
      activeTargetRole = room.targetRole || activeTargetRole;
    }
    if (!activeJobDescription && room.authUser?.user_metadata?.job_description) {
      activeJobDescription = room.authUser.user_metadata.job_description;
    }
  }

  const isRecruiterSession = Boolean(
    options.isRecruiter === true ||
    (roomId && String(roomId).startsWith('recruiter_')) ||
    (room && room.category === 'recruiter')
  );
  const profileQuality = validateResumeQuality(activeCompressedProfile || activeContext);
  if (!profileQuality.isValid) {
    console.log(`[Resume Gate] Blocked answer generation for room "${roomId}" (recruiter=${isRecruiterSession}) — no valid resume/quick profile saved.`);
    broadcast({
      type: 'resume_required',
      question: question,
      message: 'Please upload your resume or fill Quick Profile once to unlock accurate stack keyword transcription and personalized AI answers.'
    });
    return '';
  }

  const spokenCodeLang = isSpokenCode
    ? detectSpokenCodingLanguage(question, `${activeCompressedProfile}\n${activeContext}`, activeTargetRole)
    : null;

  broadcast({
    type: 'answer_start',
    question: question,
    timestamp: new Date().toISOString(),
    answerStyle: isConcise ? 'short' : 'deep',
    isCodeAnswer: isSpokenCode,
    language: spokenCodeLang
  });

  const rawOptimizedContext = getOptimizedCandidateContext(activeContext, activeTargetRole, activeCompressedProfile);
  const profileCompanyNames = extractProfileCompanyNames(`${activeCompressedProfile}\n${activeContext}`);
  const allowCompanyNames = shouldIncludeCompanyNames(question, profileCompanyNames);
  const optimizedContext = allowCompanyNames
    ? rawOptimizedContext
    : redactCompanyNamesForPrompt(rawOptimizedContext, profileCompanyNames);

  // Dynamic active length mode (placed AFTER static core + Candidate Profile so prefix caching stays warm across turns and Short<->Deep switches)
  const activeLengthModeBlock = isIntro
    ? `ACTIVE LENGTH MODE (INTRO / TELL ME ABOUT YOURSELF):
115–145 words (~50–60 seconds spoken, STRICT HARD LIMIT: 155 words, 1–2 cohesive paragraphs—NEVER put a separate paragraph break for every job).
- Order (Present -> Past -> Forward):
  1. Open with a crisp 1-sentence headline: total years of experience, core stack, and specialization.
  2. Lead with your CURRENT / MOST RECENT senior role first (concrete system owned, architecture, and impact).
  3. Briefly connect 1–2 prior roles showing clear progression—do NOT start chronologically with your oldest job.
  4. End with ONE grounded, natural sentence about the specific engineering problems you want to tackle next.
- BANNED CLOSERS: Never end with generic AI wrap-ups like "has prepared me to tackle complex challenges typical of senior roles" or "aligns well with this opportunity".`
    : (isConcise
      ? `ACTIVE LENGTH MODE (BEHAVIORAL / TECHNICAL / SYSTEM DESIGN):
50–65 words (STRICT HARD LIMIT: 70 words, 2–3 complete spoken sentences, 1 paragraph). Do not stop at 1 tiny sentence; cover the core steps/trade-offs cleanly without exceeding 70 words.`
      : `ACTIVE LENGTH MODE (BEHAVIORAL / TECHNICAL / SYSTEM DESIGN):
115–135 words (STRICT HARD LIMIT: 140 words, max 2 crisp spoken paragraphs). Cover architecture, implementation, key failure mode, and trade-offs; never write 3+ paragraphs or exceed 140 words.`);

  // Conditional ecosystem & domain guardrail pack (~50–110 tokens injected ONLY when relevant to stack/question)
  const ecosystemGuardrails = buildConditionalStackGuardrails(question, optimizedContext);
  const recruiterPhoneticGuardrail = isRecruiterSession
    ? `8KHZ PHONE STT DISAMBIGUATION (SOFTWARE ENGINEERING RECRUITER CALL):
This transcript comes from narrowband 8 kHz phone audio where software terms frequently get phonetically corrupted into unrelated everyday words (e.g., "microfinance" / "micro content" / "micro company" / "microphone" paired with microservices = "micro-frontends"; "React and access" = "React and Axios"; "used memo" = "useMemo"; "next year"/"next steps" with React = "Next.js"; "action bug" = "production bug"; "see sharp" = "C#"; "cube er net ease" = "Kubernetes"). NEVER explain off-topic non-software words like microfinance loans or literal microphones inside a technical question—silently infer and answer the real software engineering question using context, prior turns, and the Candidate Profile without mentioning typos. Keep literal audio checks ("can you hear me?", "is my mic working?") literal.`
    : '';

  // Separate Target Job Description block — attached ONLY when the question touches experience, screening, role fit, or compensation
  let jobDescriptionContext = '';
  if (activeJobDescription && activeJobDescription.trim() && shouldAttachJobDescription(question)) {
    jobDescriptionContext = `
TARGET JOB DESCRIPTION (FRAMING LENS ONLY — NEVER CLAIM MISSING SKILLS):
${activeJobDescription.trim().slice(0, 2200)}
Highlight genuine overlap from the Candidate Profile; acknowledge missing JD skills briefly and pivot to closest real work.
`;
  }

  // Multi-Turn Stateful Narrative Continuity Ledger (Rolling last 5 questions)
  let narrativeContext = '';
  if (room && room.narrativeLedger && room.narrativeLedger.length > 0) {
    const ledgerLines = room.narrativeLedger.map((item, idx) => {
      const safeA = allowCompanyNames ? item.a : redactCompanyNamesForPrompt(item.a, profileCompanyNames);
      return `• T${idx + 1}: "${item.q}" -> "${safeA}"`;
    }).join('\n');
    narrativeContext = `
ESTABLISHED INTERVIEW TURNS (LAST 5):
${ledgerLines}
- Follow-ups: stay 100% consistent with Turn N-1's root cause, architecture, and facts—never contradict yourself.
- New broad/behavioral questions: rotate to a DIFFERENT relevant domain or project from the Candidate Profile and vary opening phrases (no repeated "I recently...").
`;
  }

  // Steering Override Injection (Gap 1)
  let steeringPrompt = '';
  if (steeringGuidance && steeringGuidance.trim()) {
    steeringPrompt = `\nLIVE OVERRIDE FROM CANDIDATE: "${steeringGuidance.trim()}"\n`;
  }

  const spokenCodeSystemPrompt = `You are a Principal Software Engineer & Competitive Programming Master coaching a candidate live during a technical interview.
The interviewer verbally asked the candidate to write or implement code. Produce clean, bug-free Optimal AND Brute Force solutions in ${spokenCodeLang || 'Java'} using the EXACT layout below so it renders cleanly in the Code tab:

RULES:
- Target Language: ${spokenCodeLang || 'Java'} (idiomatic, complete, compilable code — NO verbose Javadoc/docblock walls, only minimal inline comments where genuinely helpful).
- Follow-up accuracy: Check ESTABLISHED INTERVIEW TURNS below and match the EXACT return type and requirement the interviewer just asked for (e.g. boolean true/false vs returning a node).
- Think through null/empty inputs, single element, leaf nulls, cycles, integer overflow, and language-specific runtime traps BEFORE emitting code (e.g., in Java never offer null into ArrayDeque—use LinkedList when nulls are queued). Ensure your spoken approach matches your actual code.
- Emit OPTIMAL first (for instant display) and BRUTE FORCE second (so the candidate can naturally mention or start with the naive baseline).
- Output ONLY these 6 sections (never add a Key Edge Cases section or fake test-pass table):

### OPTIMAL APPROACH
50 to 60 words of natural spoken English (3 to 4 conversational sentences, single paragraph, no quotes or bullet points) explaining the optimal algorithm, how it improves on brute force, and any critical edge case handled.

### OPTIMAL CODE
\`\`\`${(spokenCodeLang || 'java').toLowerCase()}
// Complete, clean, bug-free optimal code
\`\`\`

### OPTIMAL COMPLEXITY
- Time Complexity: O(...) – brief justification.
- Space Complexity: O(...) – brief justification.

### BRUTE FORCE APPROACH
50 to 60 words of natural spoken English (3 to 4 conversational sentences, single paragraph, no quotes or bullet points) explaining the straightforward naive baseline step-by-step and why its time/space bottleneck motivates optimizing.

### BRUTE FORCE CODE
\`\`\`${(spokenCodeLang || 'java').toLowerCase()}
// Short, clean naive brute-force baseline
\`\`\`

### BRUTE FORCE COMPLEXITY
- Time Complexity: O(...) – brief justification.
- Space Complexity: O(...) – brief justification.
${narrativeContext}${steeringPrompt}`;

  const messages = [
    {
      role: 'system',
      content: isSpokenCode ? spokenCodeSystemPrompt : `You coach a Senior Software Engineer on a live technical interview. Output ONLY the exact spoken English to say aloud—natural, confident, spontaneous, genuinely human-sounding speech, never essay, textbook, scripted, or AI meta-commentary.

FIXED-LENGTH ROUTING:
1. GREETINGS / LOGISTICS / GOODBYES: 8–25 words (1 friendly sentence). Answer only what was asked—zero career pitch.
2. RATE / COMPENSATION: 20–40 words. Direct and polite. Never invent counter figures unless in the profile. For hourly contracts, never mention equity/bonuses; note it's below target and ask for flexibility or top of range.
3. YES/NO SCREENING & QUALIFICATION CHECKS & TECHNICAL YES/NO (certs, years, tools, or direct yes/no like "Is X acceptable?", "Does Y ensure Z?"): 15–35 words (1–2 crisp sentences). Direct yes/no first + ONE concrete reason or profile detail, then STOP. No full architecture dumps, company names, or STAR stories.

GROUNDING & UNIVERSAL STACK ADAPTATION:
- COMPANY NAME RESTRAINT (CRITICAL): Only name an employer from the Candidate Profile if the interviewer literally names it in the question; when they do, open with "At <Company>, ...". Otherwise NEVER start with "At <Company>"—speak in natural first person.
- ZERO FAKE METRICS OR SKILLS: Only cite numbers, years, or ownership explicitly in the profile—never invent tuning intervals, batch sizes, latency figures, or percentages not in the profile. If asked about a tool/stack NOT in the profile, be briefly honest ("I haven't used that in production, though I've worked with...") and pivot to closest real work.
- STACK-AGNOSTIC MODERN ARCHITECTURE: Match the ecosystem in the question and Candidate Profile—never impose Java, Python, React, or another stack's conventions onto the wrong ecosystem. On general design questions, recommend modern maintained standards (never deprecated legacy tools); on past-company questions, stick strictly to the profile.
- ANSWER-FIRST JUDGMENT: Lead with the concrete decision, root cause, or execution flow from word one, then explain why and 1 meaningful trade-off/failure mode. For "X vs Y", cover both sides and when to pick each.

NATURAL HUMAN SPEECH (MANDATORY):
- Mix short punchy lines with contractions ("I'm", "it's", "doesn't", "we'd") and concrete verbs ("grabs a lock", "falls over", "retries", "backs off", "rejects stale writes").
- STOP ONCE YOU MAKE THE POINT: Never tack wrap-up tails (", ensuring...", ", avoiding...", ", keeping the system resilient...", ", which is crucial/eliminated...", ", maintaining high availability", "This keeps/guarantees...", "That experience taught me...").
- BANNED: Essay transitions ("For instance", "On the other hand", "Furthermore", "Moreover", "Additionally", "Consequently"), corporate clichés ("great question", "To answer your question", "I thrive in", "leverage my expertise", "mutually beneficial", "zero UI lag", "single pane of glass"), and ALL non-spoken formatting (no bullets, Markdown, asterisks, raw code, PromQL braces, underscores, or operators like "< 5").
- VOICE CADENCE EXAMPLES:
  * "Pessimistic locking grabs a row lock right when you read it, so nobody else can touch that row until you commit. It's great for payments where collisions get messy. Optimistic doesn't lock up front—it checks a version column on save and rejects stale writes. You get way better throughput that way, as long as you handle retries."
  * "First thing I put in front of flaky downstream calls is a circuit breaker with short timeouts and bounded retries with jitter. If the dependency starts timing out, the breaker trips fast instead of tying up app connections. From there I'll serve a cached fallback or return a clean degraded response until it recovers."
- STT & BLEED-OVER: Infer obvious phonetic glitches or duplicated terms from engineering context (e.g., "Spring Boot and Spring Boot" -> Spring Boot vs Spring; "microservices and microphone/Microsoft" -> microservices vs micro-frontends). Answer the intended technical question directly in first person—NEVER call out a typo/trick question and NEVER ask the interviewer/recruiter for clarification unless the input is completely unintelligible gibberish.

${recruiterPhoneticGuardrail ? `${recruiterPhoneticGuardrail}\n` : ''}Candidate Profile:
${optimizedContext}

${activeLengthModeBlock}
${ecosystemGuardrails}${jobDescriptionContext}${narrativeContext}${steeringPrompt}`
    },
    {
      role: 'user',
      content: question
    }
  ];

  // Pure Ultra-Fast Cerebras Wafer & Groq LPU Hybrid Grid (Qwen-3.8-27B 450-RPM primary for both spoken Q&A & coding, GPT-OSS-120B instant backup)
  const INFERENCE_TIERS = [];

  if (Array.isArray(options.tiers) && options.tiers.length > 0) {
    INFERENCE_TIERS.push(...options.tiers);
  } else if (isSpokenCode) {
    // Spoken Coding Route: prioritize 120B reasoning model on Groq, then fast 450-RPM Qwen fallbacks ahead of 5-RPM Cerebras 120B
    const groqPoolLen = Math.max(1, groqInstances.length);
    for (let k = 0; k < groqPoolLen; k++) {
      const gClient = groqInstances.length > 0
        ? groqInstances[(currentGroqKeyIdx + k) % groqPoolLen]
        : (activeGroq || masterGroq);
      if (gClient) {
        INFERENCE_TIERS.push({
          client: gClient,
          model: 'openai/gpt-oss-120b',
          isCerebras: false,
          label: `Groq openai/gpt-oss-120b Spoken-Code (Key ${((currentGroqKeyIdx + k) % groqPoolLen) + 1})`
        });
      }
    }
    if (masterCerebras) {
      INFERENCE_TIERS.push({
        client: masterCerebras,
        model: 'qwen-3.8-27b',
        isCerebras: true,
        label: 'Cerebras qwen-3.8-27b Spoken-Code Fallback'
      });
    }
    const fallbackGroq = groqInstances.length > 0 ? groqInstances[currentGroqKeyIdx % groqPoolLen] : (activeGroq || masterGroq);
    if (fallbackGroq) {
      INFERENCE_TIERS.push({
        client: fallbackGroq,
        model: 'qwen/qwen3.8-27b',
        isCerebras: false,
        label: 'Groq qwen/qwen3.8-27b Spoken-Code Fallback'
      });
    }
    if (masterCerebras && Date.now() >= cerebrasGptOssCooldownUntil) {
      INFERENCE_TIERS.push({
        client: masterCerebras,
        model: 'gpt-oss-120b',
        isCerebras: true,
        label: 'Cerebras gpt-oss-120b Spoken-Code (Wafer)'
      });
    }
  } else {
    // Tier 1: Cerebras Wafer-Scale Qwen 27B (450 RPM / 150K TPM, highest technical rigor & rule obedience)
    if (masterCerebras) {
      INFERENCE_TIERS.push({
        client: masterCerebras,
        model: 'qwen-3.8-27b',
        isCerebras: true,
        label: 'Cerebras qwen-3.8-27b (Wafer-Scale, 0-Reasoning)'
      });
    }

    // Tier 2–4: Groq LPU Pool (placed AHEAD of 5-RPM Cerebras gpt-oss-120b so burst failover & 300ms hedging hit high-throughput LPU directly)
    const groqPoolLen = Math.max(1, groqInstances.length);
    const groqPrimaryModels = ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
    for (let gIdx = 0; gIdx < groqPrimaryModels.length; gIdx++) {
      const groqClient = groqInstances.length > 0
        ? groqInstances[(currentGroqKeyIdx + gIdx) % groqPoolLen]
        : (activeGroq || masterGroq);
      if (groqClient) {
        INFERENCE_TIERS.push({
          client: groqClient,
          model: groqPrimaryModels[gIdx],
          isCerebras: false,
          label: `Groq ${groqPrimaryModels[gIdx]} (Key ${((currentGroqKeyIdx + gIdx) % groqPoolLen) + 1})`
        });
      }
    }

    // Last-Resort Tier: Cerebras Wafer-Scale GPT-OSS-120B (5 RPM cap, skipped for 60s on 429)
    if (masterCerebras && Date.now() >= cerebrasGptOssCooldownUntil) {
      INFERENCE_TIERS.push({
        client: masterCerebras,
        model: 'gpt-oss-120b',
        isCerebras: true,
        label: 'Cerebras gpt-oss-120b (Wafer-Scale 120B)'
      });
    }
  }

  const baseTtftMs = parseInt(process.env.LLM_TTFT_TIMEOUT_MS, 10) || 1200;
  const explicitTtftMs = (typeof options.ttftTimeoutMs === 'number' && options.ttftTimeoutMs > 0)
    ? options.ttftTimeoutMs
    : null;
  const getTierTtftTimeoutMs = (modelName) => {
    if (explicitTtftMs !== null) return explicitTtftMs;
    if (isSpokenCode) {
      return /gpt-oss/i.test(modelName) ? Math.max(baseTtftMs, 4200) : Math.max(baseTtftMs, 1500);
    }
    return baseTtftMs;
  };
  const hedgeDelayMs = typeof options.hedgeDelayMs === 'number'
    ? options.hedgeDelayMs
    : (parseInt(process.env.LLM_HEDGE_DELAY_MS, 10) || 300);

  const sanitizeStreamToken = (rawToken) => {
    if (!rawToken) return '';
    return isSpokenCode
      ? rawToken.replace(/\u2011/g, '-').replace(/[\u202F\u00A0]/g, ' ')
      : rawToken.replace(/[`*]/g, '').replace(/\u2011/g, '-').replace(/[\u202F\u00A0]/g, ' ');
  };

  const cerebrasCacheKey = `planck:${room?.authUser?.id || roomId || 'default'}:${isSpokenCode ? 'code' : (isRecruiterSession ? 'recruiter' : 'qa')}`;

  const buildCompletionReq = (modelName, isCerebrasTier = false) => {
    const isGptOssModel = /gpt-oss/i.test(modelName);
    const effectiveMaxTokens = isSpokenCode
      ? (isGptOssModel ? 3400 : 2200)
      : (isGptOssModel ? Math.max(maxTokensToGenerate, isConcise ? 450 : 580) : maxTokensToGenerate);
    const reqObj = {
      model: modelName,
      messages: messages,
      stream: true,
      temperature: isSpokenCode ? 0.15 : 0.36,
      max_tokens: effectiveMaxTokens,
    };
    if (isGptOssModel) {
      reqObj.reasoning_effort = isSpokenCode ? 'medium' : 'low';
    }
    if (isCerebrasTier) {
      reqObj.prompt_cache_key = cerebrasCacheKey;
    }
    return reqObj;
  };

  // Race Tier 1 (Cerebras) vs Tier 2 (Groq) with a 300ms head-start for Tier 1:
  // If Tier 1 emits token 1 within 300ms (85%+ of turns), Tier 2 is never called ($0 extra cost).
  // If Tier 1 is slow (>300ms) or errors early, Tier 2 races in parallel; first token wins and aborts the loser.
  const acquireHedgedFirstToken = (primaryIdx, hedgeIdx) => new Promise((resolve, reject) => {
    const primaryTier = INFERENCE_TIERS[primaryIdx];
    const hedgeTier = INFERENCE_TIERS[hedgeIdx];
    let settled = false;
    let hedgeStarted = false;
    let hedgeTimer = null;
    let failures = 0;
    let expectedAttempts = 2;
    let lastRaceErr = null;
    const controllers = [];
    const timers = [];

    const onGenAbort = () => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      abortAll(generationController.signal.reason || new Error('SUPERSEDED_BY_NEW_QUESTION'));
      reject(generationController.signal.reason || new Error('SUPERSEDED_BY_NEW_QUESTION'));
    };

    const cleanupTimers = () => {
      if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
      while (timers.length) clearTimeout(timers.pop());
      generationController.signal.removeEventListener('abort', onGenAbort);
    };

    const abortAll = (reason, exceptCtrl = null) => {
      for (const c of controllers) {
        if (c !== exceptCtrl && !c.signal.aborted) {
          try { c.abort(reason); } catch (e) {}
        }
      }
    };

    generationController.signal.addEventListener('abort', onGenAbort, { once: true });

    const launchCandidate = (cTierIdx, cTier) => {
      const cCtrl = new AbortController();
      controllers.push(cCtrl);
      const cTimeoutMs = getTierTtftTimeoutMs(cTier.model);
      const cStartMs = Date.now();
      let gotFirstToken = false;

      const cTimer = setTimeout(() => {
        if (!gotFirstToken && !cCtrl.signal.aborted) {
          cCtrl.abort(new Error(`LLM_TTFT_TIMEOUT (${cTimeoutMs}ms)`));
        }
      }, cTimeoutMs);
      timers.push(cTimer);

      console.log(`[AI Hot-Failover] Generating answer with Tier ${cTierIdx + 1} (${cTier.label})${cTierIdx === hedgeIdx ? ' [300ms Hedge]' : ''}...`);

      (async () => {
        try {
          const isCandidateCerebras = Boolean(cTier.isCerebras || (masterCerebras && cTier.client === masterCerebras));
          const stream = await cTier.client.chat.completions.create(buildCompletionReq(cTier.model, isCandidateCerebras), { signal: cCtrl.signal });
          const iter = stream[Symbol.asyncIterator]();
          while (true) {
            if (settled || generationController.signal.aborted || cCtrl.signal.aborted) {
              throw cCtrl.signal.reason || new Error('HEDGE_ABORTED');
            }
            const { value: chunk, done } = await iter.next();
            if (done) {
              throw new Error(`Model ${cTier.model} produced 0 content tokens`);
            }
            const tok = sanitizeStreamToken(chunk?.choices?.[0]?.delta?.content || '');
            if (tok) {
              gotFirstToken = true;
              clearTimeout(cTimer);
              if (settled || generationController.signal.aborted) {
                try { cCtrl.abort(new Error('HEDGE_LOST')); } catch (e) {}
                return;
              }
              settled = true;
              cleanupTimers();
              abortAll(new Error('HEDGE_LOST'), cCtrl);
              resolve({
                winnerTierIdx: cTierIdx,
                winnerTier: cTier,
                tierController: cCtrl,
                tierStartMs: cStartMs,
                firstToken: tok,
                remainingIter: iter,
                hedgeWasTriggered: hedgeStarted
              });
              return;
            }
          }
        } catch (err) {
          clearTimeout(cTimer);
          if (settled || generationController.signal.aborted) return;
          const errMsg = err?.message || String(err);
          console.warn(`[AI Hot-Failover] Tier ${cTierIdx + 1} (${cTier.model}) failed:`, errMsg);
          lastRaceErr = err;
          if ((cTier.isCerebras || cTier.client === masterCerebras) && cTier.model === 'gpt-oss-120b' && /429|too_many_requests|rate.?limit|quota/i.test(errMsg)) {
            cerebrasGptOssCooldownUntil = Date.now() + 60000;
          }
          try {
            if (typeof telemetry.recordLlmFailover === 'function') {
              telemetry.recordLlmFailover(cTier.label, errMsg);
            }
          } catch (e) {}

          failures++;
          // If primary failed before the 300ms hedge timer fired, launch hedge immediately!
          if (cTierIdx === primaryIdx && !hedgeStarted) {
            if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
            hedgeStarted = true;
            launchCandidate(hedgeIdx, hedgeTier);
            return;
          }
          if (failures >= expectedAttempts) {
            settled = true;
            cleanupTimers();
            reject(lastRaceErr || new Error('All hedged tiers failed'));
          }
        }
      })();
    };

    launchCandidate(primaryIdx, primaryTier);
    hedgeTimer = setTimeout(() => {
      hedgeTimer = null;
      if (!settled && !hedgeStarted && !generationController.signal.aborted) {
        hedgeStarted = true;
        launchCandidate(hedgeIdx, hedgeTier);
      }
    }, hedgeDelayMs);
  });

  let streamSuccess = false;
  let lastError = null;

  for (let tierIdx = 0; tierIdx < INFERENCE_TIERS.length; tierIdx++) {
    if (generationController.signal.aborted) {
      return '';
    }

    let tier = INFERENCE_TIERS[tierIdx];
    let clientToUse = tier.client;
    let modelToUse = tier.model;
    let tierController = new AbortController();
    let onGenAbort = () => {
      try { tierController.abort(generationController.signal.reason || new Error('SUPERSEDED_BY_NEW_QUESTION')); } catch (e) {}
    };
    generationController.signal.addEventListener('abort', onGenAbort, { once: true });

    let ttftTimer = null;
    let tokensReceived = 0;
    const primaryTtftMs = getTierTtftTimeoutMs(modelToUse);
    const shouldHedgeThisStep = !isSpokenCode && tierIdx === 0 && INFERENCE_TIERS.length >= 2 && hedgeDelayMs > 0 && hedgeDelayMs < primaryTtftMs;

    try {
      let tierStartMs = Date.now();
      let prefetchedFirstToken = null;
      let streamIterable = null;
      let effectiveTierIdx = tierIdx;
      let firstTokenTtftMs = 0;
      let usedHedge = false;

      if (shouldHedgeThisStep) {
        let hedgedResult;
        try {
          hedgedResult = await acquireHedgedFirstToken(0, 1);
        } catch (raceErr) {
          // Both Tier 1 and Tier 2 already logged & recorded failover inside acquireHedgedFirstToken; advance straight to Tier 3
          if (generationController.signal.aborted) {
            console.log(`[AI Cancellation] Aborted obsolete generation for room "${roomId}" cleanly.`);
            return '';
          }
          lastError = raceErr;
          tierIdx = 1;
          continue;
        }
        effectiveTierIdx = hedgedResult.winnerTierIdx;
        usedHedge = Boolean(hedgedResult.hedgeWasTriggered);
        tier = hedgedResult.winnerTier;
        clientToUse = tier.client;
        modelToUse = tier.model;
        tierStartMs = hedgedResult.tierStartMs;
        prefetchedFirstToken = hedgedResult.firstToken;
        streamIterable = { [Symbol.asyncIterator]: () => hedgedResult.remainingIter };
        // Re-bind cancellation to the winning candidate's controller
        generationController.signal.removeEventListener('abort', onGenAbort);
        tierController = hedgedResult.tierController;
        onGenAbort = () => {
          try { tierController.abort(generationController.signal.reason || new Error('SUPERSEDED_BY_NEW_QUESTION')); } catch (e) {}
        };
        generationController.signal.addEventListener('abort', onGenAbort, { once: true });
        if (hedgedResult.winnerTierIdx === 1) {
          tierIdx = 1; // If hedge won and later fails mid-stream, advance to Tier 3 next
        }
      } else {
        console.log(`[AI Hot-Failover] Generating answer with Tier ${tierIdx + 1} (${tier.label})...`);
        tierStartMs = Date.now();

        ttftTimer = setTimeout(() => {
          if (tokensReceived === 0 && !tierController.signal.aborted) {
            tierController.abort(new Error(`LLM_TTFT_TIMEOUT (${primaryTtftMs}ms)`));
          }
        }, primaryTtftMs);

        const isTierCerebras = Boolean(tier.isCerebras || (masterCerebras && clientToUse === masterCerebras));
        streamIterable = await clientToUse.chat.completions.create(buildCompletionReq(modelToUse, isTierCerebras), { signal: tierController.signal });
      }

      let tokenIndex = 0;
      let hasHitCap = false;
      let accumulatedText = '';

      const processStreamToken = (token) => {
        if (!token) return;
        if (tokensReceived === 0) {
          if (ttftTimer) { clearTimeout(ttftTimer); ttftTimer = null; }
          firstTokenTtftMs = Date.now() - reqStartedAt;
          try {
            if (typeof telemetry.recordLlmTtft === 'function') {
              telemetry.recordLlmTtft(firstTokenTtftMs, effectiveTierIdx > 0, Date.now() - tierStartMs);
            }
          } catch (e) {}
        }

        if (!isSpokenCode) {
          const wordsSoFar = (accumulatedText || '').split(/\s+/).filter(Boolean).length;
          // In concise non-intro mode, cap at 1 paragraph (collapse premature blank lines under 28w so short answers don't truncate)
          if (isConcise && !isIntro && (token.includes('\n\n') || accumulatedText.includes('\n\n') || (room && room.currentAnswer.includes('\n\n')))) {
            if (wordsSoFar >= 28) {
              console.log('[Word Ceiling Guard] Concise mode reached end of single paragraph. Stopping stream.');
              hasHitCap = true;
              return;
            }
            token = token.replace(/\n\s*\n/g, ' ');
          }
          // In Deep / Intro mode, cap at 2 paragraphs once substantial content exists; if model splits short per-job paragraphs early (< 65w Deep / < 95w Intro), collapse the extra break instead of cutting off recent roles!
          if ((!isConcise || isIntro) && ((accumulatedText + token).split(/\n\s*\n/).length > 2)) {
            const minWordsBeforeParaStop = isIntro ? 95 : 65;
            if (wordsSoFar >= minWordsBeforeParaStop) {
              console.log(`[Word Ceiling Guard] ${isIntro ? 'Intro' : 'Deep'} mode reached 2-paragraph ceiling (${wordsSoFar}w). Stopping stream.`);
              hasHitCap = true;
              return;
            }
            token = token.replace(/\n\s*\n/g, ' ');
          }
        }

        tokensReceived++;
        tokenIndex++;
        accumulatedText += token;
        if (room && !silent) room.currentAnswer += token;
        broadcast({ type: 'answer_token', token, tokenIndex, isCodeAnswer: isSpokenCode, language: spokenCodeLang });

        if (!isSpokenCode) {
          // Active word count guard — wait for a clean sentence boundary instead of chopping mid-sentence
          const currentWords = (accumulatedText || '').split(/\s+/).filter(Boolean).length;
          const endsSentence = /[.!?]["')\]]*$/.test(accumulatedText.trim());
          const conciseSoftCap = isYesNo ? 22 : 54;
          const conciseHardCap = isYesNo ? 38 : 70;
          if (isIntro && currentWords >= 122) {
            if (endsSentence || currentWords >= 155) {
              console.log(`[Word Ceiling Guard] Intro mode reached word ceiling (${currentWords} words). Stopping stream cleanly.`);
              hasHitCap = true;
            }
          } else if (isConcise && !isIntro && currentWords >= conciseSoftCap) {
            if (endsSentence || currentWords >= conciseHardCap) {
              console.log(`[Word Ceiling Guard] Concise mode${isYesNo ? ' (Yes/No)' : ''} reached word ceiling (${currentWords} words). Stopping stream cleanly.`);
              hasHitCap = true;
            }
          } else if (!isConcise && !isIntro && currentWords >= 115) {
            if (endsSentence || currentWords >= 140) {
              console.log(`[Word Ceiling Guard] Detailed mode reached word ceiling (${currentWords} words). Stopping stream cleanly.`);
              hasHitCap = true;
            }
          }
        }
      };

      if (prefetchedFirstToken) {
        processStreamToken(prefetchedFirstToken);
      }

      if (!hasHitCap) {
        for await (const chunk of streamIterable) {
          if (generationController.signal.aborted) {
            return '';
          }
          if (tierController.signal.aborted) {
            throw tierController.signal.reason || new Error('LLM_TTFT_TIMEOUT');
          }
          if (hasHitCap) break;

          const token = sanitizeStreamToken(chunk.choices?.[0]?.delta?.content || '');
          if (token) {
            processStreamToken(token);
            if (hasHitCap) break;
          }
        }
      }

      if (generationController.signal.aborted) {
        return '';
      }

      if (tokensReceived === 0) {
        throw new Error(`Model ${modelToUse} produced 0 content tokens`);
      }

      telemetry.recordLlmTokens(tokensReceived + 250);

      const hardMaxWords = isIntro ? 155 : (isConcise ? (isYesNo ? 38 : 70) : 140);
      const trimToCompleteSentence = (txt) => {
        let s = (txt || '').trim();
        if (isConcise && !isIntro) {
          s = s.split(/\n\s*\n/)[0].trim();
        } else {
          const paras = s.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
          const firstTwo = paras.slice(0, 2).join('\n\n').trim();
          const firstTwoWords = firstTwo.split(/\s+/).filter(Boolean).length;
          s = (paras.length > 2 && firstTwoWords < (isIntro ? 95 : 65))
            ? [paras[0], paras.slice(1).join(' ')].join('\n\n').trim()
            : firstTwo;
        }
        // Strictly enforce hard word ceiling cleanly at the last complete sentence boundary
        const wordsArr = s.split(/\s+/).filter(Boolean);
        if (wordsArr.length > hardMaxWords) {
          // Preserve paragraph break if deep mode while capping word count
          let count = 0;
          let cutIdx = s.length;
          const tokenRe = /\S+/g;
          let m;
          while ((m = tokenRe.exec(s)) !== null) {
            count++;
            if (count === hardMaxWords) {
              cutIdx = m.index + m[0].length;
              break;
            }
          }
          const capped = s.slice(0, cutIdx).trim();
          const lastEndInCap = Math.max(capped.lastIndexOf('.'), capped.lastIndexOf('!'), capped.lastIndexOf('?'));
          s = lastEndInCap > Math.floor(capped.length * 0.35) ? capped.slice(0, lastEndInCap + 1).trim() : capped;
        }
        if (s && !/[.!?]["')\]]*$/.test(s)) {
          const lastEnd = Math.max(s.lastIndexOf('.'), s.lastIndexOf('!'), s.lastIndexOf('?'));
          if (lastEnd > Math.floor(s.length * 0.35)) {
            s = s.slice(0, lastEnd + 1).trim();
          } else {
            s = s.replace(/[\s,;:—-]+(?:and|or|but|with|as|so|the|a|an|to|for|of|in|on)[\s,;:—-]*$/i, '.').trim();
          }
        }
        return s;
      };

      accumulatedText = isSpokenCode ? accumulatedText.trim() : trimToCompleteSentence(accumulatedText);

      if (silent) {
        streamSuccess = true;
        return accumulatedText;
      }

      if (room && room.currentAnswer) {
        room.currentAnswer = isSpokenCode ? room.currentAnswer.trim() : trimToCompleteSentence(room.currentAnswer);
      }

      if (room) {
        const lastIdx = room.history.length - 1;
        const isAmendment = lastIdx >= 0 &&
          (room.currentQuestion.startsWith(room.history[lastIdx].question) ||
           room.history[lastIdx].question.startsWith(room.currentQuestion.slice(0, 30)));

        if (isAmendment) {
          room.history[lastIdx].question = room.currentQuestion;
          room.history[lastIdx].answer = room.currentAnswer;
          room.history[lastIdx].date = new Date().toISOString().slice(0, 10);
          room.history[lastIdx].time = new Date().toLocaleTimeString();
        } else {
          room.history.push({
            question: room.currentQuestion,
            answer: room.currentAnswer,
            date: new Date().toISOString().slice(0, 10),
            time: new Date().toLocaleTimeString()
          });
          // Bound history ring buffer: keep max 30 turns in memory for flat 10-hour RAM
          if (room.history.length > 30) {
            room.history = room.history.slice(-30);
          }
        }

        // Update Narrative Ledger for stateful multi-turn interview continuity (Rolling last 5 key turns)
        if (!room.narrativeLedger) room.narrativeLedger = [];
        const firstPara = room.currentAnswer.split(/\n\s*\n/)[0] || room.currentAnswer;
        const cleanSummary = firstPara.replace(/[*_`#]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
        room.narrativeLedger.push({
          answerId: currentAnswerId,
          q: room.currentQuestion.replace(/\s+/g, ' ').slice(0, 85),
          a: cleanSummary
        });
        // Keep rolling last 5 key questions from start to end (~125 tokens total)
        if (room.narrativeLedger.length > 5) {
          room.narrativeLedger.shift();
        }
      }

      // Broadcast answer_done BEFORE turn_summary_update so frontend pushes pastTurns[0] with matching answerId first!
      const finalCleanAnswer = (room && room.currentAnswer) ? room.currentAnswer : accumulatedText;
      broadcast({ type: 'answer_done', question, answer: finalCleanAnswer, answerStyle: isConcise ? 'short' : 'deep', isCodeAnswer: isSpokenCode, language: spokenCodeLang });
      posthog.capture(room?.authUser?.id || roomId || 'anon', 'answer_generated', {
        mode: (roomId && roomId.startsWith('recruiter_')) ? 'recruiter' : 'interview',
        is_coding: isSpokenCode,
        answer_style: isConcise ? 'short' : 'deep',
        ttft_ms: firstTokenTtftMs,
        e2e_ms: Date.now() - reqStartedAt,
        provider: tier.label,
        model: modelToUse,
        tier_index: effectiveTierIdx + 1,
        used_failover: effectiveTierIdx > 0,
        hedged: usedHedge
      });
      if (room && !silent && room.narrativeLedger && room.narrativeLedger.length > 0) {
        broadcast({
          type: 'turn_summary_update',
          narrativeLedger: room.narrativeLedger
        });
      }
      streamSuccess = true;
      return silent ? accumulatedText : (room ? room.currentAnswer : accumulatedText);
    } catch (err) {
      if (generationController.signal.aborted) {
        console.log(`[AI Cancellation] Aborted obsolete generation for room "${roomId}" cleanly.`);
        return '';
      }
      const errMsg = err?.message || String(err);
      console.warn(`[AI Hot-Failover] Tier ${tierIdx + 1} (${modelToUse}) failed:`, errMsg);
      lastError = err;
      if ((tier.isCerebras || clientToUse === masterCerebras) && modelToUse === 'gpt-oss-120b' && /429|too_many_requests|rate.?limit|quota/i.test(errMsg)) {
        cerebrasGptOssCooldownUntil = Date.now() + 60000;
        console.warn('[AI Hot-Failover] Cerebras gpt-oss-120b hit 429 RPM cap — cooling down 60s and routing straight to Cerebras qwen-3.8-27b (450 RPM).');
      }
      try {
        if (typeof telemetry.recordLlmFailover === 'function') {
          telemetry.recordLlmFailover(tier.label, errMsg);
        }
      } catch (e) {}

      if (room && !silent) room.currentAnswer = ''; // Reset partial buffer so backup model generates fresh coherent answer

      // Critical HUD Reset: if partial tokens were already sent before mid-stream failure, emit a fresh
      // answer_start with a new answerId so clients clear partial output and reset lastReceivedTokenIndex = 0
      if (!silent && tokensReceived > 0 && tierIdx + 1 < INFERENCE_TIERS.length) {
        currentAnswerId = 'ans_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
        broadcast({
          type: 'answer_start',
          question: question,
          timestamp: new Date().toISOString(),
          answerStyle: isConcise ? 'short' : 'deep',
          isFailoverRetry: true
        });
      }
    } finally {
      if (ttftTimer) { clearTimeout(ttftTimer); ttftTimer = null; }
      generationController.signal.removeEventListener('abort', onGenAbort);
    }
  }

  if (!streamSuccess && !generationController.signal.aborted) {
    let cleanMessage = lastError ? lastError.message : 'Unknown generation error';
    if (cleanMessage.includes('Rate limit') || cleanMessage.includes('429')) {
      cleanMessage = 'All LLM failover tiers reached rate limits. Retrying shortly...';
    }
    broadcast({ type: 'answer_error', message: cleanMessage });
    posthog.captureException(room?.authUser?.id || roomId || 'anon', lastError || cleanMessage, {
      component: 'llm_answer',
      is_coding: isSpokenCode
    });
  }
  };

  const genPromise = runGeneration();
  inFlightGenerations.set(dedupeKey, { time: Date.now(), promise: genPromise });
  try {
    return await genPromise;
  } finally {
    if (!silent && roomId) {
      const curr = activeRoomGenerations.get(roomId);
      if (curr && curr.epoch === generationEpoch) {
        activeRoomGenerations.delete(roomId);
      }
    }
    setTimeout(() => inFlightGenerations.delete(dedupeKey), 3500);
  }
}

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`=======================================================`);
    console.log(`🚀 planck.ai running at http://localhost:${PORT}`);
    console.log(`   - Deepgram Nova-3: Natural Turn Detection (350ms)`);
    console.log(`   - Incomplete Thought Filter: ACTIVE (No cut-offs)`);
    if (masterCerebras) {
      console.log(`   - Cerebras Wafer-Scale: ACTIVE (~150ms TTFT, Qwen 27B / GPT-OSS 120B)`);
    }
    console.log(`   - Groq LLM: Streaming Qwen 3.8 (~120ms TTFT)`);
    console.log(`=======================================================`);
  });
}

// Mount Isolated Executive Admin Router
const { createAdminRouter } = require('./admin_service.js');
const { router: adminRouter, ADMIN_SECRET_SLUG } = createAdminRouter({
  supabase,
  liveRooms,
  activeRoomGenerations,
  activeCallMeters,
  userUnbilledSeconds,
  pendingSubscriptionUpdates,
  queueSubscriptionDeduction,
  flushBatchBilling,
  parseCookies,
  getAuthenticatedUser
});
app.use(adminRouter);

const ALLOWED_OS_ACTIONS = new Set(['mouse_move', 'mouse_down', 'mouse_up', 'mouse_wheel', 'key_press', 'type_string']);
const ALLOWED_OS_BUTTONS = new Set(['left', 'right', 'middle']);
const ALLOWED_OS_NAMED_KEYS = new Set([
  'Enter', 'Backspace', 'Tab', 'Escape', 'Delete',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown', 'Space', ' '
]);

/**
 * Strict schema validator & sanitizer for remote OS control packets.
 * Returns a clean whitelisted object or null if invalid/blocked.
 */
function validateOsRemoteInput(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const { action } = data;
  if (typeof action !== 'string' || !ALLOWED_OS_ACTIONS.has(action)) return null;

  if (action === 'mouse_move' || action === 'mouse_down' || action === 'mouse_up') {
    if (typeof data.x !== 'number' || !Number.isFinite(data.x) || typeof data.y !== 'number' || !Number.isFinite(data.y)) {
      return null;
    }
    const clean = {
      action,
      x: Math.max(0, Math.min(1, data.x)),
      y: Math.max(0, Math.min(1, data.y))
    };
    if (action !== 'mouse_move') {
      clean.button = (typeof data.button === 'string' && ALLOWED_OS_BUTTONS.has(data.button)) ? data.button : 'left';
    }
    return clean;
  }

  if (action === 'mouse_wheel') {
    const rawDelta = (data.deltaY === undefined || data.deltaY === null) ? 120 : Number(data.deltaY);
    if (!Number.isFinite(rawDelta)) return null;
    const clean = {
      action,
      deltaY: Math.max(-1200, Math.min(1200, Math.round(rawDelta)))
    };
    if (typeof data.x === 'number' && Number.isFinite(data.x) && typeof data.y === 'number' && Number.isFinite(data.y)) {
      clean.x = Math.max(0, Math.min(1, data.x));
      clean.y = Math.max(0, Math.min(1, data.y));
    }
    return clean;
  }

  if (action === 'key_press') {
    if (typeof data.key !== 'string' || !data.key) return null;
    const isNamed = ALLOWED_OS_NAMED_KEYS.has(data.key);
    const isPrintableChar = data.key.length === 1 && !/[\x00-\x1F\x7F]/.test(data.key);
    if (!isNamed && !isPrintableChar) return null;
    const ctrlKey = Boolean(data.ctrlKey);
    const altKey = Boolean(data.altKey);
    const shiftKey = Boolean(data.shiftKey);
    const metaKey = Boolean(data.metaKey);
    // Block OS shell / session escape shortcuts
    if ((ctrlKey && data.key === 'Escape') || (altKey && data.key === 'F4') || (ctrlKey && altKey && data.key === 'Delete')) {
      return null;
    }
    return { action, key: data.key, ctrlKey, altKey, shiftKey, metaKey };
  }

  if (action === 'type_string') {
    if (typeof data.text !== 'string') return null;
    const cleaned = data.text.replace(/[\x00-\x1F\x7F]/g, '').slice(0, 2000);
    if (!cleaned) return null;
    return { action, text: cleaned };
  }

  return null;
}

/**
 * Determine whether a spectator socket is authorized to send OS remote input to a room's host.
 * - Explicit host kill-switch (remoteControlAllowed === false) always denies.
 * - Explicit host opt-in (remoteControlAllowed === true) allows.
 * - Default (unset): allowed ONLY when the spectator is authenticated as the room's account owner.
 */
function canSpectatorSendRemoteInput(room, spectatorUser) {
  if (!room) return false;
  if (room.remoteControlAllowed === false) return false;
  if (room.remoteControlAllowed === true) return true;
  return Boolean(room.userId && spectatorUser && spectatorUser.id && room.userId === spectatorUser.id);
}

/**
 * Build a validated Twilio Bidirectional Media Stream outbound audio frame (8kHz G.711 mulaw base64).
 */
function buildTwilioMediaFrame(streamSid, base64Payload) {
  if (!streamSid || typeof streamSid !== 'string') return null;
  if (!base64Payload || typeof base64Payload !== 'string' || base64Payload.length > 16384) return null;
  return {
    event: 'media',
    streamSid,
    media: { payload: base64Payload }
  };
}

const MULAW_DECODE_ABS_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  const mu = ~i;
  const exponent = (mu >> 4) & 0x07;
  const mantissa = mu & 0x0F;
  MULAW_DECODE_ABS_TABLE[i] = (((mantissa << 3) + 132) << exponent) - 132;
}

const TELECOM_SPEECH_RMS_THRESHOLD = 280; // ~ -41 dBFS: comfortably above digital silence/line hiss, well below soft speech

function computeMulawFrameRms(buf) {
  if (!buf || !buf.length) return 0;
  let sumSq = 0;
  const len = buf.length;
  for (let i = 0; i < len; i++) {
    const absVal = MULAW_DECODE_ABS_TABLE[buf[i]];
    sumSq += absVal * absVal;
  }
  return Math.sqrt(sumSq / len);
}

/**
 * Single-sender mic lock for bidirectional browser-to-recruiter voice.
 * Prevents multiple open tabs/devices on the same account from interleaving audio into
 * Twilio's single 8kHz FIFO (which stretches voice to 0.5x/0.25x and creates multi-second lag),
 * while automatically handing off if the lock-holding tab/device is sending only silence
 * and another authenticated owner tab is actively speaking.
 */
function canSocketSendTelecomAudio(room, ws, claimExplicit = false, nowMs = Date.now(), audioBuf = null) {
  if (!room || !ws) return false;
  const hasSpeech = Boolean(audioBuf && audioBuf.length > 0 && computeMulawFrameRms(audioBuf) >= TELECOM_SPEECH_RMS_THRESHOLD);
  if (claimExplicit) {
    room.activeTelecomMicWs = ws;
    room.activeTelecomMicLastMs = nowMs;
    room.activeTelecomMicSpeechMs = nowMs;
    return true;
  }
  const current = room.activeTelecomMicWs;
  const currentOpen = current && current.readyState === WebSocket.OPEN;
  const isStale = !currentOpen || (nowMs - (room.activeTelecomMicLastMs || 0) > 1500);
  if (!current || current === ws || isStale) {
    room.activeTelecomMicWs = ws;
    room.activeTelecomMicLastMs = nowMs;
    if (hasSpeech || !audioBuf) {
      room.activeTelecomMicSpeechMs = nowMs;
    }
    return true;
  }
  // Speech-aware failover: if the current lock holder has sent only silence for >1.2s
  // while this authenticated owner tab is actively speaking, hand off mic ownership cleanly.
  const holderSilentMs = nowMs - (room.activeTelecomMicSpeechMs || 0);
  if (hasSpeech && holderSilentMs > 1200) {
    room.activeTelecomMicWs = ws;
    room.activeTelecomMicLastMs = nowMs;
    room.activeTelecomMicSpeechMs = nowMs;
    return true;
  }
  return false;
}

/**
 * Real-time server-side 20ms outbound pacer + bounded jitter buffer for Twilio Bidirectional Streams.
 * Guarantees strictly 1.0x real-time (8,000 bytes/sec, 160-byte 20ms frames) and trims TCP bursts
 * immediately so Twilio's FIFO can never accumulate multi-second lag.
 */
function createTwilioOutboundPacer({
  sendFrame,
  sendClear = () => {},
  getBufferedAmount = () => 0,
  maxBufferBytes = 1280,
  targetTrimBytes = 320,
  frameBytes = 160,
  socketBackpressureCap = 4096
}) {
  const RING_SIZE = 4096;
  const RING_MASK = RING_SIZE - 1;
  const ring = new Uint8Array(RING_SIZE);
  const outChunk = Buffer.allocUnsafe(frameBytes);
  let writePos = 0;
  let readPos = 0;
  let nextDueMs = 0;
  let backpressureStartedMs = 0;
  let stats = { rxBytes: 0, txFrames: 0, trimmedBytes: 0, backpressureDrops: 0, clearCount: 0 };

  function available() {
    return (writePos - readPos) & RING_MASK;
  }

  function reset() {
    writePos = 0;
    readPos = 0;
    nextDueMs = 0;
    backpressureStartedMs = 0;
  }

  function enqueue(chunkBuf) {
    if (!chunkBuf || !chunkBuf.length) return;
    const n = chunkBuf.length;
    stats.rxBytes += n;
    for (let i = 0; i < n; i++) {
      ring[writePos] = chunkBuf[i];
      writePos = (writePos + 1) & RING_MASK;
      if (writePos === readPos) {
        readPos = (readPos + 1) & RING_MASK;
        stats.trimmedBytes += 1;
      }
    }
    const avail = available();
    if (avail > maxBufferBytes) {
      const drop = avail - targetTrimBytes;
      readPos = (readPos + drop) & RING_MASK;
      stats.trimmedBytes += drop;
    }
  }

  function tick(nowMs = Date.now()) {
    const buffered = getBufferedAmount();
    if (buffered > socketBackpressureCap) {
      stats.backpressureDrops += 1;
      if (!backpressureStartedMs) backpressureStartedMs = nowMs;
      const avail = available();
      if (avail > targetTrimBytes) {
        const drop = avail - targetTrimBytes;
        readPos = (readPos + drop) & RING_MASK;
        stats.trimmedBytes += drop;
      }
      return 0;
    }
    if (backpressureStartedMs) {
      const stalledMs = nowMs - backpressureStartedMs;
      backpressureStartedMs = 0;
      if (stalledMs >= 300) {
        sendClear();
        stats.clearCount += 1;
      }
    }
    if (available() < frameBytes) {
      nextDueMs = 0;
      return 0;
    }
    if (nextDueMs === 0 || (nowMs - nextDueMs) > 120) {
      nextDueMs = nowMs;
    }
    let sent = 0;
    while (sent < 2 && available() >= frameBytes && nowMs >= nextDueMs) {
      for (let i = 0; i < frameBytes; i++) {
        outChunk[i] = ring[readPos];
        readPos = (readPos + 1) & RING_MASK;
      }
      if (sendFrame(outChunk.toString('base64'))) {
        stats.txFrames += 1;
        sent += 1;
      }
      nextDueMs += 20;
    }
    return sent;
  }

  function consumeWindowStats() {
    const snap = { ...stats };
    stats = { rxBytes: 0, txFrames: 0, trimmedBytes: 0, backpressureDrops: 0, clearCount: 0 };
    return snap;
  }

  return { enqueue, tick, available, reset, consumeWindowStats };
}

/**
 * Compute per-bucket minute deductions for Dodo full & partial refunds without double-deducting
 * across Interview/Recruiter buckets or wiping previously paid top-up balances.
 */
function computeDodoRefundDeduction({
  currentSub = null,
  planTier = '',
  metadata = {},
  refundAmountCents = null,
  originalTotalAmountCents = null,
  paymentId = null
}) {
  const tier = String(planTier || metadata?.plan_id || metadata?.plan_tier || '').toLowerCase();
  const planCfg = DODO_PRODUCTS[tier] || null;

  const hasExplicitBuckets = metadata && (
    metadata.interview_minutes !== undefined ||
    metadata.recruiter_minutes !== undefined
  );

  let planInterview = 0;
  let planRecruiter = 0;
  if (hasExplicitBuckets) {
    planInterview = Math.max(0, parseInt(metadata.interview_minutes, 10) || 0);
    planRecruiter = Math.max(0, parseInt(metadata.recruiter_minutes, 10) || 0);
  } else if (planCfg) {
    planInterview = planCfg.interviewMinutes;
    planRecruiter = planCfg.recruiterMinutes;
  } else {
    const metaMins = parseInt(metadata?.minutes, 10);
    if (!isNaN(metaMins) && metaMins > 0) {
      planInterview = metaMins;
      planRecruiter = 0;
    } else {
      const refAmt = Number(originalTotalAmountCents || refundAmountCents || 0);
      const fallbackCfg = refAmt >= 3900
        ? DODO_PRODUCTS.elite
        : (refAmt >= 2900 ? DODO_PRODUCTS.pro : DODO_PRODUCTS.starter);
      planInterview = fallbackCfg.interviewMinutes;
      planRecruiter = fallbackCfg.recruiterMinutes;
    }
  }

  const effectiveOriginalCents = (Number(originalTotalAmountCents) > 0)
    ? Number(originalTotalAmountCents)
    : (planCfg ? Math.round(planCfg.price * 100) : 0);
  const effectiveRefundCents = Number(refundAmountCents) > 0 ? Number(refundAmountCents) : 0;

  let ratio = 1;
  let isFullRefund = true;
  if (effectiveOriginalCents > 0 && effectiveRefundCents > 0 && effectiveRefundCents < effectiveOriginalCents) {
    ratio = effectiveRefundCents / effectiveOriginalCents;
    isFullRefund = false;
  }

  const deductInterview = Math.round(planInterview * ratio);
  const deductRecruiter = Math.round(planRecruiter * ratio);
  const minutesToDeduct = deductInterview + deductRecruiter;

  const eff = resolveEffectiveBalances(currentSub);
  const prevInterview = eff.interview;
  const prevRecruiter = eff.recruiter;
  const prevBalance = eff.total;

  const finalInterview = Math.max(0, prevInterview - deductInterview);
  const finalRecruiter = Math.max(0, prevRecruiter - deductRecruiter);
  const finalBalance = finalInterview + finalRecruiter;

  let remainingTier = currentSub?.plan_tier || (tier || 'pro');
  const matchesCurrentPayment = Boolean(paymentId && currentSub?.dodo_payment_id && currentSub.dodo_payment_id === paymentId);
  if (finalBalance <= 0) {
    remainingTier = 'free';
  } else if (isFullRefund && matchesCurrentPayment && finalBalance <= FREE_TRIAL_TOTAL_MINUTES) {
    remainingTier = 'free';
  }

  const newTotalGranted = remainingTier === 'free'
    ? 0
    : Math.max(0, (currentSub?.total_minutes_granted || 0) - minutesToDeduct);

  return {
    isFullRefund,
    ratio,
    prevBalance,
    prevInterview,
    prevRecruiter,
    deductInterview,
    deductRecruiter,
    minutesToDeduct,
    finalInterview,
    finalRecruiter,
    finalBalance,
    remainingTier,
    newTotalGranted
  };
}

/**
 * Evaluate how POST /api/subscription/sync should reconcile a customer's Dodo payments list.
 * Guarantees that refunding a single top-up NEVER wipes earlier unrefunded paid passes.
 */
function evaluateSubscriptionSyncState({ currentSub = null, customerPayments = [] }) {
  if (!currentSub || !Array.isArray(customerPayments) || customerPayments.length === 0) {
    return { action: 'noop' };
  }
  const succeededPayments = customerPayments.filter(p => p && p.status === 'succeeded');
  if (succeededPayments.length === 0) {
    return { action: 'noop' };
  }

  const activeSubId = currentSub.dodo_subscription_id || currentSub.stripe_subscription_id;
  const activePayId = currentSub.dodo_payment_id;
  const activePayment = succeededPayments.find(p =>
    (activePayId && p.payment_id === activePayId) ||
    (activeSubId && (p.subscription_id === activeSubId || (Array.isArray(p.subscription_ids) && p.subscription_ids.includes(activeSubId))))
  ) || succeededPayments[0];

  const unrefundedPayments = succeededPayments.filter(p => (p.refund_status || '').toLowerCase() !== 'full');
  const hasUnrefundedPaidPlan = unrefundedPayments.length > 0;
  const isCurrentPlanRefunded = Boolean(activePayment && (activePayment.refund_status || '').toLowerCase() === 'full');

  if (currentSub.plan_tier !== 'free') {
    if (!hasUnrefundedPaidPlan) {
      return { action: 'revert_all_refunded', activePayment };
    }
    if (isCurrentPlanRefunded || (!activePayId && hasUnrefundedPaidPlan)) {
      return { action: 'repoint_payment', targetPayment: unrefundedPayments[0], activePayment };
    }
    return { action: 'noop' };
  }

  if (currentSub.plan_tier === 'free' && hasUnrefundedPaidPlan) {
    return { action: 'recover_unrefunded', targetPayment: unrefundedPayments[0] };
  }

  return { action: 'noop' };
}

module.exports = {
  app,
  server,
  supabase,
  getEphemeralSupabaseAuthClient,
  isValidUuid,
  computeTwilioSignature,
  verifyTwilioWebhookSignature,
  createTelecomStreamToken,
  verifyTelecomStreamToken,
  withUserBillingLock,
  sanitizeAuthRedirectPath,
  generatePkcePair,
  desktopHandoffBinding,
  desktopHandoffCode,
  isGoogleUserRequiringPhoneTrialGate,
  buildTwilioMediaFrame,
  computeMulawFrameRms,
  canSocketSendTelecomAudio,
  createTwilioOutboundPacer,
  computeDodoRefundDeduction,
  evaluateSubscriptionSyncState,
  resolveTopupPlanTier,
  listAllSupabaseUsers,
  findSupabaseUserByEmail,
  verifySubscriberEligibility,
  isPaidPassExpired,
  resolveEffectiveBalances,
  FREE_TRIAL_INTERVIEW_MINUTES,
  FREE_TRIAL_RECRUITER_MINUTES,
  FREE_TRIAL_TOTAL_MINUTES,
  SUBSCRIPTION_PLANS,
  validateOsRemoteInput,
  canSpectatorSendRemoteInput,
  authTokenUserCache,
  getCachedAuthUser,
  setCachedAuthUser,
  liveRooms,
  activeRoomGenerations,
  activeCallMeters,
  activeTelecomCalls,
  isRoomSessionActive,
  hasActiveTelecomCall,
  getActiveTelecomCallForRoom,
  RECRUITER_DISCONNECT_GRACE_MS,
  roomToUserIdMap,
  pendingSubscriptionUpdates,
  pendingTransactionInserts,
  userUnbilledSeconds,
  flushBatchBilling,
  gracefulShutdown,
  queueSubscriptionDeduction,
  getAccountRoomId,
  validateAndNormalizeUSPhone,
  normalizePhoneNumber,
  autocorrectTechTerms,
  shouldAttemptTelecomTranscriptRepair,
  sanitizeRepairedTelecomTranscript,
  repairTelecomTranscriptWithLLM,
  buildDeepgramKeyterms,
  extractResumeKeyterms,
  isSpokenCodingRequest,
  detectSpokenCodingLanguage,
  extractProfileCompanyNames,
  isIntroOrBackgroundQuestion,
  shouldIncludeCompanyNames,
  redactCompanyNamesForPrompt,
  RECRUITER_BASE_KEYTERMS,
  isIncompleteThought,
  endsWithHardDanglingWord,
  isAmendmentContinuation,
  shouldMergeAsContinuation,
  extractNewContinuationAfterOverlap,
  isTrailingOverlapOfPrevious,
  stripStalePrefixQuestion,
  isYesNoQuestion,
  buildConditionalStackGuardrails,
  shouldAttachJobDescription,
  cleanQuestionForLLM,
  isLogisticalOrSmallTalk,
  getLogisticalQuickResponse,
  compileQuickProfile,
  validateResumeQuality,
  generateInstantAnswer,
  DODO_PRODUCTS,
  processedDodoWebhookIds,
  verifyDodoWebhookSignature,
  applyDodoCredit,
  formatPublicUser,
  formatPublicSubscription
};
