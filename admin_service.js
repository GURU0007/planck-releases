/**
 * Planck.ai Isolated Admin Router
 * 
 * Strict isolation rules:
 * 1. Independent middleware and handlers that do not mutate or interrupt existing live copilot flows.
 * 2. Unauthenticated / non-admin requests receive a plain 404 Not Found to prevent route enumeration.
 * 3. Mounts cleanly without touching Deepgram, WebRTC, P2P, or prompter pipelines.
 */

const express = require('express');
const path = require('path');

function createAdminRouter({ supabase, liveRooms, activeCallMeters, userUnbilledSeconds, pendingSubscriptionUpdates, queueSubscriptionDeduction, flushBatchBilling, parseCookies, getAuthenticatedUser }) {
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

  // 3. API: Overview & High-level Metrics
  router.get('/api/isolated-admin/metrics', requireAdmin, async (req, res) => {
    try {
      // Live In-Memory Telemetry
      const activeRoomsList = [];
      if (liveRooms && liveRooms.entries) {
        for (const [roomId, room] of liveRooms.entries()) {
          const isHostConnected = Boolean(room.hostWs && room.hostWs.readyState === 1);
          const spectatorCount = room.spectators ? room.spectators.size : 0;
          if (isHostConnected || spectatorCount > 0) {
            activeRoomsList.push({
              roomId,
              hostActive: isHostConnected,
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

      // Supabase Aggregates (defensive check)
      let totalUsersCount = 0;
      let paidUsersCount = 0;
      let freeTrialsCount = 0;
      let totalMinutesGranted = 0;

      if (supabase) {
        const { count: uCount } = await supabase.from('user_subscriptions').select('*', { count: 'exact', head: true });
        totalUsersCount = uCount || 0;

        const { data: subs } = await supabase.from('user_subscriptions').select('plan_tier, minutes_balance, total_minutes_granted').limit(1000);
        if (subs && subs.length > 0) {
          subs.forEach(s => {
            if (s.plan_tier === 'free') freeTrialsCount++;
            else paidUsersCount++;
            totalMinutesGranted += (s.total_minutes_granted || 0);
          });
        }
      }

      return res.json({
        ok: true,
        timestamp: new Date().toISOString(),
        liveTelemetry: {
          activeRoomsCount: activeRoomsList.length,
          activeCallsCount,
          activeRooms: activeRoomsList
        },
        userMetrics: {
          totalUsers: totalUsersCount,
          paidSubscribers: paidUsersCount,
          freeTrialAccounts: freeTrialsCount,
          totalMinutesGranted
        },
        adminSession: {
          email: req.adminUser.email
        }
      });
    } catch (err) {
      console.warn('[Admin Metrics Error]:', err.message);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 4. API: Search Users & Subscriptions
  router.get('/api/isolated-admin/users', requireAdmin, async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'Database not initialized' });
      const query = (req.query.q || '').trim().toLowerCase();
      const limit = Math.min(50, parseInt(req.query.limit, 10) || 20);

      let subQuery = supabase
        .from('user_subscriptions')
        .select('user_id, plan_tier, minutes_balance, minutes_interview, minutes_recruiter, total_minutes_granted, created_at, updated_at')
        .order('updated_at', { ascending: false })
        .limit(limit);

      const { data: subs, error } = await subQuery;
      if (error) throw error;

      // Augment subscriptions with user emails from auth
      const augmented = await Promise.all((subs || []).map(async (s) => {
        let email = 'Unknown';
        try {
          const { data: uData } = await supabase.auth.admin.getUserById(s.user_id);
          if (uData?.user?.email) email = uData.user.email;
        } catch (e) {}

        const pending = pendingSubscriptionUpdates?.get(s.user_id);
        const effectiveMinutes = pending?.minutes_balance !== undefined ? pending.minutes_balance : s.minutes_balance;

        return {
          ...s,
          email,
          effectiveMinutes,
          carryoverSeconds: userUnbilledSeconds?.get(s.user_id) || 0
        };
      }));

      const filtered = query
        ? augmented.filter(u => u.email.toLowerCase().includes(query) || u.user_id.toLowerCase().includes(query))
        : augmented;

      return res.json({ ok: true, users: filtered });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 5. API: Adjust User Minutes / Reset Trial
  router.post('/api/isolated-admin/adjust-minutes', requireAdmin, async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'Database unavailable' });
      const { userId, deltaMinutes, newTier, resetTrial } = req.body;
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
      }

      const updatePayload = {
        minutes_balance: newBal,
        minutes_interview: newInterview,
        minutes_recruiter: newRecruiter,
        plan_tier: planTier,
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
        description: `Manual adjustment by admin (${req.adminUser.email}): ${resetTrial ? 'Reset to 20m trial' : `${deltaMinutes > 0 ? '+' : ''}${deltaMinutes} mins`}`
      }).catch(e => console.warn('[Admin Audit Log Warn]:', e.message));

      return res.json({
        ok: true,
        message: `Successfully updated user. Balance: ${newBal} mins, Tier: ${planTier}`,
        subscription: updated
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 6. API: Terminate Rogue / Stuck Session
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
