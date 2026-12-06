/**
 * Lightweight zero-dependency PostHog Server-Side Analytics & Error Tracking Service.
 * - Uses PostHog /batch/ HTTP API via native fetch (0 extra npm packages, 0ms request overhead).
 * - Batches events every 5s or 25 events with a bounded queue (max 500) so memory stays flat.
 * - Captures pageviews, funnel milestones, per-answer LLM latency, live sessions, and $exception errors.
 * - Never sends raw interview transcripts, answers, or resume text (metadata + timings + error codes only).
 */

const crypto = require('crypto');

class PostHogService {
  constructor(options = {}) {
    const isTestEnv = process.env.NODE_ENV === 'test' || process.env.TEST === 'true' || process.env.TEST === '1';
    this.apiKey = (options.apiKey !== undefined ? options.apiKey : (process.env.POSTHOG_API_KEY || '')).trim();
    this.host = (options.host !== undefined ? options.host : (process.env.POSTHOG_HOST || 'https://us.i.posthog.com')).trim().replace(/\/+$/, '');
    this.enabled = options.enabled !== undefined ? Boolean(options.enabled && this.apiKey) : Boolean(this.apiKey && !isTestEnv);
    this.fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    this.flushAt = options.flushAt || 25;
    this.flushIntervalMs = options.flushIntervalMs || 5000;
    this.maxQueueSize = options.maxQueueSize || 500;
    this.queue = [];
    this.isFlushing = false;
    this.flushTimer = null;

    if (this.enabled) {
      this.flushTimer = setInterval(() => {
        this.flush().catch(() => {});
      }, this.flushIntervalMs);
      if (typeof this.flushTimer.unref === 'function') {
        this.flushTimer.unref();
      }
      console.log(`[PostHog] Enabled (host=${this.host}, batch=${this.flushAt}/${this.flushIntervalMs}ms)`);
    }
  }

  resolveDistinctId(req, res, fallbackUserId = null) {
    if (fallbackUserId) return String(fallbackUserId);
    let vid = req?.cookies?.pk_vid;
    if (!vid && res && typeof res.cookie === 'function') {
      vid = 'v_' + crypto.randomBytes(8).toString('hex');
      const isHttps = req?.secure || req?.headers?.['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
      try {
        res.cookie('pk_vid', vid, {
          maxAge: 30 * 24 * 60 * 60 * 1000,
          httpOnly: true,
          secure: Boolean(isHttps),
          sameSite: 'lax'
        });
      } catch (e) {}
    }
    return vid || 'anon_server';
  }

  capture(distinctId, event, properties = {}) {
    if (!this.enabled || !event) return false;
    const cleanDistinctId = distinctId ? String(distinctId) : 'anon_server';
    const item = {
      event: String(event),
      distinct_id: cleanDistinctId,
      timestamp: new Date().toISOString(),
      properties: {
        $lib: 'planck-node',
        environment: process.env.NODE_ENV || 'production',
        ...properties
      }
    };
    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
    }
    this.queue.push(item);
    if (this.queue.length >= this.flushAt) {
      this.flush().catch(() => {});
    }
    return true;
  }

  capturePageview(req, res, pageName, extraProps = {}) {
    if (!this.enabled) return false;
    try {
      const distinctId = this.resolveDistinctId(req, res, extraProps.userId || null);
      const proto = req?.headers?.['x-forwarded-proto'] || (req?.secure ? 'https' : 'http');
      const host = req?.headers?.host || 'planck-ai.onrender.com';
      const pathname = req?.path || '/';
      const isRegistered = Boolean(req?.cookies?.auth_token || req?.cookies?.refresh_token);
      const isElectron = Boolean(req?.headers?.['user-agent'] && req.headers['user-agent'].includes('Electron'));

      return this.capture(distinctId, '$pageview', {
        $current_url: `${proto}://${host}${pathname}`,
        $pathname: pathname,
        $referrer: req?.headers?.referer || '',
        page_name: pageName,
        is_registered: isRegistered,
        is_electron: isElectron,
        ...extraProps
      });
    } catch (e) {
      return false;
    }
  }

  captureException(distinctId, errOrMessage, context = {}) {
    if (!this.enabled) return false;
    const isErr = errOrMessage instanceof Error;
    const errType = isErr ? (errOrMessage.name || 'Error') : (context.type || 'ApplicationError');
    const errValue = String(isErr ? (errOrMessage.message || 'Unknown error') : (errOrMessage || 'Unknown error')).slice(0, 500);
    const stackText = isErr && errOrMessage.stack ? String(errOrMessage.stack).slice(0, 2000) : '';

    return this.capture(distinctId || 'server_system', '$exception', {
      $exception_type: errType,
      $exception_message: errValue,
      $exception_list: [
        {
          type: errType,
          value: errValue,
          mechanism: { handled: context.handled !== false, type: 'generic' },
          ...(stackText ? { stacktrace: { type: 'raw', frames: [{ function: context.component || 'server', filename: 'server.js', context_line: stackText.split('\n')[1]?.trim() || '' }] } } : {})
        }
      ],
      component: context.component || 'server',
      ...context
    });
  }

  async flush() {
    if (!this.enabled || this.isFlushing || this.queue.length === 0 || !this.fetchImpl) {
      return { sent: 0 };
    }
    this.isFlushing = true;
    const batch = this.queue.splice(0, this.flushAt);
    const controller = new AbortController();
    const tm = setTimeout(() => {
      try { controller.abort(); } catch (e) {}
    }, 4000);

    try {
      const res = await this.fetchImpl(`${this.host}/batch/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: this.apiKey, batch }),
        signal: controller.signal
      });
      if (!res || !res.ok) {
        return { sent: 0, status: res?.status || 0 };
      }
      return { sent: batch.length, status: res.status };
    } catch (e) {
      return { sent: 0, error: e?.message || 'flush_failed' };
    } finally {
      clearTimeout(tm);
      this.isFlushing = false;
      if (this.queue.length >= this.flushAt) {
        setImmediate(() => { this.flush().catch(() => {}); });
      }
    }
  }

  async shutdown() {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    let totalSent = 0;
    while (this.queue.length > 0 && this.enabled) {
      const r = await this.flush();
      if (!r.sent) break;
      totalSent += r.sent;
    }
    return totalSent;
  }
}

const posthog = new PostHogService();

module.exports = { PostHogService, posthog };
