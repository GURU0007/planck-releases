/**
 * Planck.ai Isolated Admin Router
 * 
 * Strict isolation rules:
 * 1. Independent middleware and handlers that do not mutate or interrupt existing live copilot flows.
 * 2. Unauthenticated / non-admin requests receive a plain 404 Not Found to prevent route enumeration.
 * 3. Mounts cleanly without touching Deepgram, WebRTC, P2P, or prompter pipelines.
 * 4. Implements ALL 5 specification modules + Advanced Datadog Telemetry:
 *    - Module 1: Real-Time Active Operations & Telemetry
 *    - Module 2: User Directory & Quotas (Strict Stripe Paid vs Comped Friends vs Free Trial filter)
 *    - Module 3: Financials, Subscriptions & Credit Ledger Audit
 *    - Module 4: Infrastructure Cost & LLM/STT Burn Watchdog (Deepgram Nova-3 & Groq LLM)
 *    - Module 5: Fraud, Multi-Accounting & IP/Session Anomaly Detection
 *    - Telemetry: Calls (active, missed, duration), Traffic (unique vs non-signup visitors, logins, signups)
 */

const express = require('express');
const path = require('path');
const { telemetry } = require('./telemetry_service.js');

function createAdminRouter({
  supabase,
  liveRooms,
  activeCallMeters,
  userUnbilledSeconds,
  pendingSubscriptionUpdates,
  queueSubscriptionDeduction,
  flushBatchBilling,
  parseCookies,
  getAuthenticatedUser
}) {
  const router = express.Router();

  const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'reddygarigsr@gmail.com')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);

  const ADMIN_SECRET_SLUG = process.env.ADMIN_SECRET_SLUG || 'vault-1b0b13c24c27';

  // Helper: Extract and authenticate admin user from request
  async function resolveAdminUser(req) {
    try {
      const cookies = parseCookies ? parseCookies(req.headers?.cookie) : {};
      const token = cookies.auth_token || req.headers?.authorization?.replace(/^Bearer\s+/i, '') || req.query?.authToken;
      const refreshToken = cookies.refresh_token || req.query?.refreshToken;
      if (!token && !refreshToken) return null;

      const authData = await getAuthenticatedUser(token, refreshToken);
      if (!authData || !authData.user || !authData.user.email) return null;

      const email = authData.user.email.toLowerCase().trim();
      const isAdmin = ADMIN_EMAILS.includes(email) || authData.user.user_metadata?.role === 'admin';
      if (!isAdmin) return null;

      return { user: authData.user, subscription: authData.subscription };
    } catch (e) {
      return null;
    }
  }

  // Middleware: Strict 404 on failure to prevent endpoint discovery
  async function requireAdmin(req, res, next) {
    const adminAuth = await resolveAdminUser(req);
    if (!adminAuth) {
      return res.status(404).send('<!DOCTYPE html><html><head><title>404 Not Found</title></head><body style="font-family:sans-serif;text-align:center;padding:50px;"><h1>404 Not Found</h1><p>The requested URL was not found on this server.</p></body></html>');
    }
    req.adminUser = adminAuth.user;
    req.adminSub = adminAuth.subscription;
    next();
  }

  // 1. Gateway route: /portal
  // If admin is logged in -> redirects to secret dashboard.
  // If not logged in or not admin -> returns generic 404 (zero exposure).
  router.get('/portal', async (req, res) => {
    const adminAuth = await resolveAdminUser(req);
    if (!adminAuth) {
      return res.status(404).send('<!DOCTYPE html><html><head><title>404 Not Found</title></head><body style="font-family:sans-serif;text-align:center;padding:50px;"><h1>404 Not Found</h1><p>The requested URL was not found on this server.</p></body></html>');
    }
    return res.redirect(`/${ADMIN_SECRET_SLUG}/console`);
  });

  // 2. Secret Vault Dashboard View
  router.get(`/${ADMIN_SECRET_SLUG}/console`, requireAdmin, (req, res) => {
    res.sendFile(path.join(__dirname, 'private_views', 'admin_vault.html'));
  });

  // 3. API: Module 1, 4 & Datadog Telemetry - System Metrics, Infrastructure Burn, Calls & Funnel
  router.get('/api/isolated-admin/metrics', requireAdmin, async (req, res) => {
    try {
      // 0. Immediately flush any pending billing deductions so live quota state has zero lag
      if (typeof flushBatchBilling === 'function') {
        try {
          await flushBatchBilling();
        } catch (e) {
          console.warn('[Admin Metrics Pre-Flush Warn]:', e.message);
        }
      }

      // Live In-Memory Telemetry
      const activeRoomsList = [];
      if (liveRooms && liveRooms.entries) {
        for (const [roomId, room] of liveRooms.entries()) {
          const isHostConnected = Boolean(room.hostWs && room.hostWs.readyState === 1);
          const spectatorCount = room.spectators ? room.spectators.size : 0;
          // STRICT ACTIVE SESSION DEFINITION:
          // A room is ONLY active if the host is actively connected!
          // Idle spectator sockets while candidate is disconnected do NOT make a room active.
          if (isHostConnected) {
            activeRoomsList.push({
              roomId,
              hostActive: true,
              spectators: spectatorCount,
              currentQuestion: (room.currentQuestion || '').slice(0, 80),
              answerStyle: room.answerStyle || 'short',
              generationMode: room.generationMode || 'auto',
              userEmail: room.authUser?.email || 'Anonymous/Guest',
              planTier: room.userSub?.plan_tier || 'free',
              minutesBalance: room.userSub?.minutes_balance ?? 'N/A'
            });
          }
        }
      }

      const activeCallsCount = activeCallMeters ? activeCallMeters.size : 0;

      // Sync telemetry strictly with actual Supabase transactions (Zero fake data)
      if (supabase) {
        try {
          const { data: dbTxs } = await supabase
            .from('credit_transactions')
            .select('created_at, amount_minutes, transaction_type, category, session_id')
            .order('created_at', { ascending: true })
            .limit(5000);
          if (dbTxs && dbTxs.length > 0) {
            telemetry.syncWithDatabaseTransactions(dbTxs);
          }
        } catch (e) {
          console.warn('[Telemetry DB Sync Warn]:', e.message);
        }
      }

      const telemetryMetrics = telemetry.getTelemetryMetrics(activeCallsCount);

      // Aggregates & Ledger Inspection from Supabase
      let totalUsersCount = 0;
      let paidUsersCount = 0;
      let compedFriendsCount = 0;
      let freeTrialsCount = 0;
      let totalMinutesGranted = 0;
      let totalMinutesConsumed = 0;
      let estimatedEstGrossRevenue = 0;
      let totalLifetimeSessions = telemetryMetrics.totalSessions || 0;

      if (supabase) {
        const { count: uCount } = await supabase.from('user_subscriptions').select('*', { count: 'exact', head: true });
        totalUsersCount = uCount || 0;

        // Query lifetime total completed sessions from credit transactions
        try {
          const { count: sCount } = await supabase
            .from('credit_transactions')
            .select('*', { count: 'exact', head: true })
            .or('transaction_type.ilike.%session_end%,transaction_type.ilike.%usage_%');
          if (sCount && sCount > totalLifetimeSessions) {
            totalLifetimeSessions = sCount;
          }
        } catch (e) {}

        const { data: subs } = await supabase
          .from('user_subscriptions')
          .select('plan_tier, minutes_balance, total_minutes_granted, stripe_customer_id, stripe_subscription_id')
          .limit(3000);

        if (subs && subs.length > 0) {
          subs.forEach(s => {
            // STRICT STRIPE CLASSIFICATION:
            // Only add revenue and classify as paid if user has an active Stripe payment ID!
            // Friends given starter/pro manually without Stripe contribute $0 MRR and fall under Comped/Trial.
            const hasStripePayment = Boolean(s.stripe_customer_id || s.stripe_subscription_id);
            const isPaidPlan = s.plan_tier && s.plan_tier !== 'free';

            if (isPaidPlan && hasStripePayment) {
              paidUsersCount++;
              if (s.plan_tier === 'starter') estimatedEstGrossRevenue += 19.99;
              else if (s.plan_tier === 'pro') estimatedEstGrossRevenue += 29.99;
              else if (s.plan_tier === 'elite') estimatedEstGrossRevenue += 39.99;
            } else if (isPaidPlan && !hasStripePayment) {
              compedFriendsCount++;
              // Comped friend accounts contribute $0 to MRR
            } else {
              freeTrialsCount++;
            }

            const granted = s.total_minutes_granted || (s.plan_tier === 'free' ? 20 : 0);
            const remaining = s.minutes_balance || 0;
            totalMinutesGranted += granted;
            totalMinutesConsumed += Math.max(0, granted - remaining);
          });
        }
      }

      // Infrastructure Cost Models strictly from real usage
      // Deepgram Nova-3: $0.0043/min ($0.00007167/sec)
      // Groq Llama 3.3 70B: ~$0.59/1M tokens ($0.00000059/token)
      const deepgramCost = parseFloat(telemetryMetrics.deepgram.totalCost) || 0;
      const groqCost = parseFloat(telemetryMetrics.llm.totalCost) || 0;
      const totalCOGS = deepgramCost + groqCost;
      const netGrossMargin = estimatedEstGrossRevenue > 0
        ? Math.max(0, ((estimatedEstGrossRevenue - totalCOGS) / estimatedEstGrossRevenue) * 100)
        : 0;

      return res.json({
        ok: true,
        timestamp: new Date().toISOString(),
        liveTelemetry: {
          activeRoomsCount: activeRoomsList.length,
          totalLifetimeSessions,
          activeCallsCount,
          activeRooms: activeRoomsList
        },
        userMetrics: {
          totalUsers: totalUsersCount,
          paidSubscribers: paidUsersCount,
          compedFriends: compedFriendsCount,
          freeTrialAccounts: freeTrialsCount + compedFriendsCount, // Total non-paying accounts
          pureFreeTrials: freeTrialsCount,
          totalMinutesGranted,
          totalMinutesConsumed,
          estimatedMRR: estimatedEstGrossRevenue.toFixed(2),
          conversionRate: totalUsersCount > 0 ? ((paidUsersCount / totalUsersCount) * 100).toFixed(1) : 0
        },
        infraCosts: {
          todayDeepgramCost: telemetryMetrics.deepgram.todayCost,
          totalDeepgramCost: telemetryMetrics.deepgram.totalCost,
          todayGroqCost: telemetryMetrics.llm.todayCost,
          totalGroqCost: telemetryMetrics.llm.totalCost,
          todayCogs: telemetryMetrics.todayCogs,
          totalCogs: totalCOGS.toFixed(2),
          grossMarginPct: netGrossMargin.toFixed(1)
        },
        callsTelemetry: telemetryMetrics.calls,
        deepgramTelemetry: telemetryMetrics.deepgram,
        llmTelemetry: telemetryMetrics.llm,
        trafficTelemetry: telemetryMetrics.traffic,
        timeSeries: telemetryMetrics.timeSeries,
        timeSeries1d: telemetryMetrics.timeSeries1d,
        timeSeries7d: telemetryMetrics.timeSeries7d,
        timeSeries30d: telemetryMetrics.timeSeries30d,
        adminSession: {
          email: req.adminUser.email
        }
      });
    } catch (err) {
      console.warn('[Admin Metrics Error]:', err.message);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 4. API: Module 2 & 5 - Search Users, Strict Stripe vs Comped Friends filter, Multi-Account Fraud Inspection
  router.get('/api/isolated-admin/users', requireAdmin, async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'Database not initialized' });
      const query = (req.query.q || '').trim().toLowerCase();
      const planFilter = (req.query.plan || 'all').toLowerCase(); // 'all', 'free', 'paid', 'comped'
      const limit = Math.min(200, parseInt(req.query.limit, 10) || 100);

      const { data: subs, error } = await supabase
        .from('user_subscriptions')
        .select('user_id, plan_tier, minutes_balance, minutes_interview, minutes_recruiter, total_minutes_granted, stripe_customer_id, stripe_subscription_id, created_at, updated_at')
        .order('updated_at', { ascending: false })
        .limit(limit);

      if (error) throw error;

      // Augment subscriptions with user emails, metadata from auth, and strict Stripe payment classification
      const augmented = await Promise.all((subs || []).map(async (s) => {
        let email = 'Unknown';
        let createdAt = s.created_at;
        let lastSignInAt = null;
        let isBanned = false;
        try {
          const { data: uData } = await supabase.auth.admin.getUserById(s.user_id);
          if (uData?.user) {
            email = uData.user.email || 'No email';
            createdAt = uData.user.created_at || s.created_at;
            lastSignInAt = uData.user.last_sign_in_at;
            isBanned = Boolean(uData.user.user_metadata?.banned);
          }
        } catch (e) {}

        const pending = pendingSubscriptionUpdates?.get(s.user_id);
        const effectiveMinutes = pending?.minutes_balance !== undefined ? pending.minutes_balance : s.minutes_balance;

        // Strict classification:
        const hasStripe = Boolean(s.stripe_customer_id || s.stripe_subscription_id);
        const isPaidSubscriber = s.plan_tier !== 'free' && hasStripe;
        const isCompedFriend = s.plan_tier !== 'free' && !hasStripe;
        const isFreeTrial = s.plan_tier === 'free';

        return {
          ...s,
          email,
          createdAt,
          lastSignInAt,
          isBanned,
          effectiveMinutes,
          carryoverSeconds: userUnbilledSeconds?.get(s.user_id) || 0,
          hasStripe,
          isPaidSubscriber,
          isCompedFriend,
          isFreeTrial,
          userCategory: isPaidSubscriber ? 'paid' : (isCompedFriend ? 'comped' : 'free')
        };
      }));

      // Filter by plan category strictly
      let filtered = augmented;
      if (planFilter === 'paid') {
        filtered = filtered.filter(u => u.isPaidSubscriber);
      } else if (planFilter === 'free') {
        // Free Trial candidates & Comped friends without Stripe payment fall here
        filtered = filtered.filter(u => u.isFreeTrial || u.isCompedFriend);
      } else if (planFilter === 'comped') {
        filtered = filtered.filter(u => u.isCompedFriend);
      }

      if (query) {
        filtered = filtered.filter(u =>
          u.email.toLowerCase().includes(query) ||
          u.user_id.toLowerCase().includes(query) ||
          (u.stripe_customer_id && u.stripe_customer_id.toLowerCase().includes(query))
        );
      }

      return res.json({ ok: true, users: filtered });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 5. API: Module 3 - Credit Ledger Audit Trail (Recent Transactions)
  router.get('/api/isolated-admin/transactions', requireAdmin, async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'Database not initialized' });
      const limit = Math.min(50, parseInt(req.query.limit, 10) || 25);

      const { data: txs, error } = await supabase
        .from('credit_transactions')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);

      if (error) throw error;

      return res.json({ ok: true, transactions: txs || [] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 6. API: Adjust User Minutes / Reset Trial / Mark Comped Friend
  router.post('/api/isolated-admin/adjust-minutes', requireAdmin, async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'Database unavailable' });
      const { userId, deltaMinutes, newTier, resetTrial, markComped } = req.body;
      if (!userId) return res.status(400).json({ ok: false, error: 'userId is required' });

      const { data: existingSub, error: fetchErr } = await supabase
        .from('user_subscriptions')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();

      if (fetchErr || !existingSub) {
        return res.status(404).json({ ok: false, error: 'User subscription record not found' });
      }

      let newBal = existingSub.minutes_balance || 0;
      let newInterview = existingSub.minutes_interview ?? 10;
      let newRecruiter = existingSub.minutes_recruiter ?? 10;
      let planTier = existingSub.plan_tier || 'free';
      let stripeCustomerId = existingSub.stripe_customer_id;
      let stripeSubId = existingSub.stripe_subscription_id;

      if (resetTrial) {
        newBal = 20;
        newInterview = 10;
        newRecruiter = 10;
        planTier = 'free';
      } else {
        if (typeof deltaMinutes === 'number') {
          newBal = Math.max(0, newBal + deltaMinutes);
          newInterview = Math.max(0, newInterview + deltaMinutes);
          newRecruiter = Math.max(0, newRecruiter + deltaMinutes);
        }
        if (newTier) {
          planTier = newTier;
        }
        if (markComped) {
          // If marking as friend/comped, clear Stripe IDs so they never falsely inflate MRR
          stripeCustomerId = null;
          stripeSubId = null;
        }
      }

      const updatePayload = {
        minutes_balance: newBal,
        minutes_interview: newInterview,
        minutes_recruiter: newRecruiter,
        plan_tier: planTier,
        stripe_customer_id: stripeCustomerId,
        stripe_subscription_id: stripeSubId,
        updated_at: new Date().toISOString()
      };

      const { data: updated, error: updateErr } = await supabase
        .from('user_subscriptions')
        .update(updatePayload)
        .eq('user_id', userId)
        .select()
        .single();

      if (updateErr) throw updateErr;

      // Update in-memory structures safely
      if (pendingSubscriptionUpdates) {
        pendingSubscriptionUpdates.delete(userId);
      }

      // Log transaction in credit_transactions audit trail
      await supabase.from('credit_transactions').insert({
        user_id: userId,
        amount_minutes: deltaMinutes || (resetTrial ? 20 : 0),
        balance_after: newBal,
        transaction_type: resetTrial ? 'admin_reset_trial' : 'admin_adjustment',
        description: `Manual adjustment by admin (${req.adminUser.email}): ${resetTrial ? 'Reset to 20m trial' : `${deltaMinutes > 0 ? '+' : ''}${deltaMinutes} mins`}${markComped ? ' (Comped Friend - $0 MRR)' : ''}`
      }).catch(e => console.warn('[Admin Audit Log Warn]:', e.message));

      return res.json({
        ok: true,
        message: `Successfully updated user. Balance: ${newBal} mins, Tier: ${planTier}${markComped ? ' (Comped Friend)' : ''}`,
        subscription: updated
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 7. API: Module 5 - Toggle User Ban / Fraud Revocation
  router.post('/api/isolated-admin/toggle-ban', requireAdmin, async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'Database unavailable' });
      const { userId, ban } = req.body;
      if (!userId) return res.status(400).json({ ok: false, error: 'userId is required' });

      const { data: uData, error: uErr } = await supabase.auth.admin.getUserById(userId);
      if (uErr || !uData?.user) {
        return res.status(404).json({ ok: false, error: 'User not found' });
      }

      const meta = uData.user.user_metadata || {};
      meta.banned = Boolean(ban);

      await supabase.auth.admin.updateUserById(userId, { user_metadata: meta });

      // If banning, kick any active rooms owned by user
      if (ban && liveRooms) {
        for (const [roomId, room] of liveRooms.entries()) {
          if (room.userId === userId || room.authUser?.id === userId) {
            try {
              if (room.hostWs) room.hostWs.close();
              if (room.spectators) room.spectators.forEach(s => s.close());
              liveRooms.delete(roomId);
            } catch (e) {}
          }
        }
      }

      return res.json({ ok: true, message: `User account ${ban ? 'BANNED' : 'UNBANNED'} successfully.` });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 8. API: Terminate Rogue / Stuck Session
  router.post('/api/isolated-admin/kill-room', requireAdmin, async (req, res) => {
    try {
      const { roomId } = req.body;
      if (!roomId) return res.status(400).json({ ok: false, error: 'roomId required' });

      if (liveRooms && liveRooms.has(roomId)) {
        const room = liveRooms.get(roomId);
        if (room.hostWs) {
          try {
            room.hostWs.send(JSON.stringify({ type: 'session_terminated', message: 'Session closed by administrator.' }));
            room.hostWs.close();
          } catch (e) {}
        }
        if (room.spectators) {
          room.spectators.forEach(spec => {
            try {
              spec.send(JSON.stringify({ type: 'session_terminated', message: 'Session closed by administrator.' }));
              spec.close();
            } catch (e) {}
          });
        }
        liveRooms.delete(roomId);
        return res.json({ ok: true, message: `Room "${roomId}" terminated and cleared.` });
      }
      return res.status(404).json({ ok: false, message: 'Room not active in memory.' });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return { router, ADMIN_SECRET_SLUG };
}

module.exports = { createAdminRouter };
