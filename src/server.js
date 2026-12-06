import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { config } from './config.js';
import {
  addGroup,
  deleteGroup,
  getAllSettings,
  getDbMode,
  getSetting,
  getStats,
  insertLead,
  listGroups,
  listLeads,
  listRuns,
  setSetting,
  updateGroup,
  updateLeadStatus,
} from './db.js';
import { classifyPost, extractPhoneNumbers } from './classifier.js';
import { computePostHash, getMaxPostAgeHours, ingestPosts, isPhoneNumberRequired } from './ingest.js';
import { handleApifyWebhook } from './apify.js';
import { debugSingleGroup, parseCookiesInput } from './fetcher.js';
import { sendTestNotification } from './notifier.js';
import { getWorkerState, startScheduler, triggerScan } from './scheduler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function authMiddleware(req, res, next) {
  if (!config.dashboardPassword) return next();
  if (req.path === '/health') return next();

  const header = req.headers.authorization || '';
  if (header.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const colonIdx = decoded.indexOf(':');
    const pass = colonIdx >= 0 ? decoded.slice(colonIdx + 1) : '';
    if (pass === config.dashboardPassword) {
      return next();
    }
  }

  res.setHeader('WWW-Authenticate', 'Basic realm="FB Lead Flow Dashboard"');
  return res.status(401).json({ error: 'Authentication required' });
}

async function ingestAuthMiddleware(req, res, next) {
  const expectedKey =
    (await getSetting('ingest_api_key')) || config.ingestApiKey || config.dashboardPassword;
  if (!expectedKey) return next();

  const provided =
    req.headers['x-api-key'] ||
    req.query.token ||
    (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '');

  if (provided === expectedKey) return next();
  return res.status(401).json({ error: 'Invalid or missing X-API-Key / token' });
}

export function createApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  // Allow Chrome Extension & external webhooks to call /api/ingest/*
  app.use('/api/ingest', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  });

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      dbMode: getDbMode(),
      worker: getWorkerState(),
      timestamp: new Date().toISOString(),
    });
  });

  // --- Approach 1: Chrome Extension Ingest Endpoint ---
  app.post('/api/ingest/posts', ingestAuthMiddleware, async (req, res, next) => {
    try {
      const { group_name, group_url, posts } = req.body || {};
      if (!Array.isArray(posts) || !posts.length) {
        return res.status(400).json({ error: 'posts array is required' });
      }

      let group = { name: group_name || 'Chrome Extension', url: group_url || '' };
      if (group_url) {
        try {
          group = await addGroup({
            name: group_name,
            url: group_url,
            source_mode: 'extension',
          });
        } catch {
          // Keep fallback group metadata if URL isn't standard
        }
      }

      const result = await ingestPosts({
        posts,
        group,
        source: 'extension',
      });

      res.json({
        ok: true,
        source: 'extension',
        postsScanned: result.postsScanned,
        newLeads: result.newLeads,
        duplicates: result.duplicates,
        skippedNoNumber: result.skippedNoNumber,
        skippedTooOld: result.skippedTooOld,
      });
    } catch (err) {
      next(err);
    }
  });

  // --- Approach 3: Apify Webhook Ingest Endpoint ---
  app.post('/api/ingest/apify', ingestAuthMiddleware, async (req, res, next) => {
    try {
      const result = await handleApifyWebhook(req.body);
      res.json({
        ok: true,
        source: 'apify',
        postsScanned: result.postsScanned,
        newLeads: result.newLeads,
        duplicates: result.duplicates,
        skippedNoNumber: result.skippedNoNumber,
        skippedTooOld: result.skippedTooOld,
      });
    } catch (err) {
      next(err);
    }
  });

  app.use(authMiddleware);
  app.use(express.static(path.resolve(__dirname, '../public')));

  // --- Stats & Status ---
  app.get('/api/stats', async (_req, res, next) => {
    try {
      const stats = await getStats();
      res.json({ stats, worker: getWorkerState(), dbMode: getDbMode() });
    } catch (err) {
      next(err);
    }
  });

  // --- Leads ---
  app.get('/api/leads', async (req, res, next) => {
    try {
      const { status = 'all', onlyBuyers = 'true', hasPhone = 'false', search = '', limit = '100' } = req.query;
      const leads = await listLeads({
        status: String(status),
        onlyBuyers: String(onlyBuyers) !== 'false',
        hasPhone: String(hasPhone) === 'true',
        search: String(search),
        limit: Number(limit) || 100,
      });
      res.json({ leads });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/leads/export.csv', async (req, res, next) => {
    try {
      const { status = 'all', onlyBuyers = 'true', hasPhone = 'false', search = '' } = req.query;
      const leads = await listLeads({
        status: String(status),
        onlyBuyers: String(onlyBuyers) !== 'false',
        hasPhone: String(hasPhone) === 'true',
        search: String(search),
        limit: 500,
      });

      const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const header = ['Phone Number', 'Post', 'Post Link', 'Author', 'Group', 'Category', 'Score', 'Status', 'Created At'];
      const rows = leads.map((l) => [
        l.phone_number || l.contact_info || '',
        l.post_text || '',
        l.post_url || '',
        l.author_name || '',
        l.group_name || '',
        l.category || '',
        l.intent_score ?? '',
        l.status || '',
        l.created_at || '',
      ].map(csvEscape).join(','));

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="fb-leads.csv"');
      res.send([header.join(','), ...rows].join('\n'));
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/leads/:id/status', async (req, res, next) => {
    try {
      const updated = await updateLeadStatus(req.params.id, req.body?.status);
      if (!updated) return res.status(404).json({ error: 'Lead not found' });
      res.json({ lead: updated });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/leads/test-classify', async (req, res, next) => {
    try {
      const { post_text, author_name = 'Sample User', group_name = 'Manual Test', save = false } = req.body || {};
      if (!post_text || !String(post_text).trim()) {
        return res.status(400).json({ error: 'post_text is required' });
      }
      const result = await classifyPost(post_text);
      const phoneNumbers = extractPhoneNumbers(post_text);
      const requirePhone = await isPhoneNumberRequired();
      let lead = null;
      let skippedReason = null;
      if (save) {
        if (requirePhone && phoneNumbers.length === 0) {
          skippedReason = 'Skipped: Numbers-Only filter is enabled and no phone/WhatsApp number was found.';
        } else {
          const postHash = computePostHash({
            postUrl: '',
            groupUrl: group_name,
            authorName: author_name,
            postText: post_text,
          });
          lead = await insertLead({
            post_hash: postHash,
            group_name,
            author_name,
            post_text,
            language: result.language,
            is_buyer: result.is_buyer,
            intent_score: result.intent_score,
            category: result.category,
            summary: result.summary,
            phone_number: phoneNumbers.join(', ') || null,
            contact_info: result.contact_info || phoneNumbers.join(', ') || null,
            suggested_reply: result.suggested_reply,
            status: result.is_buyer ? 'new' : 'ignored',
            source: 'manual',
            raw_timestamp: 'manual test',
          });
        }
      }
      res.json({
        classification: result,
        phone_numbers: phoneNumbers,
        has_phone_number: phoneNumbers.length > 0,
        skipped_reason: skippedReason,
        lead,
      });
    } catch (err) {
      next(err);
    }
  });

  // --- Groups ---
  app.get('/api/groups', async (_req, res, next) => {
    try {
      const groups = await listGroups();
      res.json({ groups });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/groups', async (req, res, next) => {
    try {
      const { name, url, source_mode = 'playwright' } = req.body || {};
      if (!url || !String(url).trim()) {
        return res.status(400).json({ error: 'Group URL is required' });
      }
      const group = await addGroup({ name, url, source_mode });
      res.status(201).json({ group });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/groups/bulk', async (req, res, next) => {
    try {
      const { urls, source_mode = 'playwright' } = req.body || {};
      const list = Array.isArray(urls)
        ? urls
        : String(urls || '')
            .split(/[\n,\s]+/)
            .map((s) => s.trim())
            .filter(Boolean);

      if (!list.length) {
        return res.status(400).json({ error: 'Provide at least one group URL' });
      }

      const added = [];
      const errors = [];
      for (const rawUrl of list) {
        try {
          const group = await addGroup({ url: rawUrl, source_mode });
          added.push(group);
        } catch (err) {
          errors.push({ url: rawUrl, error: err.message });
        }
      }

      res.status(201).json({ ok: true, addedCount: added.length, added, errors });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/groups/:id', async (req, res, next) => {
    try {
      const group = await updateGroup(req.params.id, {
        enabled: req.body?.enabled,
        source_mode: req.body?.source_mode,
      });
      if (!group) return res.status(404).json({ error: 'Group not found' });
      res.json({ group });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/groups/:id', async (req, res, next) => {
    try {
      await deleteGroup(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // --- Worker & Runs ---
  app.post('/api/debug/check-one', async (req, res, next) => {
    try {
      const url = req.body?.url || 'https://www.facebook.com/groups/503614587414188';
      const info = await debugSingleGroup(url);
      res.json(info);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/runs', async (_req, res, next) => {
    try {
      const runs = await listRuns(20);
      res.json({ runs, worker: getWorkerState() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/runs/trigger', async (_req, res) => {
    const state = getWorkerState();
    if (state.isRunning) {
      return res.status(409).json({ error: 'A scan is already running', worker: state });
    }
    // Fire asynchronously so HTTP response returns immediately
    triggerScan('manual').catch((err) => console.error('[API] Trigger error:', err));
    return res.json({ ok: true, message: 'Scan started' });
  });

  // --- Settings ---
  app.get('/api/settings', async (_req, res, next) => {
    try {
      const dbSettings = await getAllSettings();
      const rawCookies = dbSettings.fb_cookies_json || config.fbCookiesJson;
      let cookiesCount = 0;
      try {
        cookiesCount = parseCookiesInput(rawCookies).length;
      } catch {
        cookiesCount = 0;
      }

      const [requirePhoneNumber, maxPostAgeHours] = await Promise.all([
        isPhoneNumberRequired(),
        getMaxPostAgeHours(),
      ]);
      res.json({
        hasCookies: cookiesCount > 0,
        cookiesCount,
        pollIntervalMinutes: Number(dbSettings.poll_interval_minutes) || config.pollIntervalMinutes,
        requirePhoneNumber,
        maxPostAgeHours,
        hasGeminiKey: Boolean(dbSettings.gemini_api_key || config.geminiApiKey),
        hasOpenaiKey: Boolean(dbSettings.openai_api_key || config.openaiApiKey),
        hasApifyToken: Boolean(dbSettings.apify_api_token || config.apifyApiToken),
        apifyActorId: dbSettings.apify_actor_id || config.apifyActorId,
        hasIngestApiKey: Boolean(dbSettings.ingest_api_key || config.ingestApiKey || config.dashboardPassword),
        hasTelegram: Boolean(
          (dbSettings.telegram_bot_token || config.telegramBotToken) &&
            (dbSettings.telegram_chat_id || config.telegramChatId)
        ),
        telegramChatId: dbSettings.telegram_chat_id || config.telegramChatId || '',
        webhookUrl: dbSettings.webhook_url || config.webhookUrl || '',
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/settings', async (req, res, next) => {
    try {
      const body = req.body || {};

      if (typeof body.fb_cookies_json === 'string' && body.fb_cookies_json.trim()) {
        const parsed = parseCookiesInput(body.fb_cookies_json);
        if (!parsed.length) {
          return res.status(400).json({ error: 'Could not parse any valid cookies from input.' });
        }
        await setSetting('fb_cookies_json', body.fb_cookies_json.trim());
      }

      if (body.poll_interval_minutes !== undefined) {
        const mins = Math.max(2, Math.min(180, Number(body.poll_interval_minutes) || 10));
        await setSetting('poll_interval_minutes', String(mins));
        await startScheduler();
      }

      if (body.require_phone_number !== undefined) {
        await setSetting('require_phone_number', body.require_phone_number ? 'true' : 'false');
      }

      if (body.max_post_age_hours !== undefined) {
        const hrs = Math.max(0, Math.min(720, Number(body.max_post_age_hours) || 0));
        await setSetting('max_post_age_hours', String(hrs));
      }

      const optionalKeys = [
        'gemini_api_key',
        'openai_api_key',
        'apify_api_token',
        'apify_actor_id',
        'ingest_api_key',
        'telegram_bot_token',
        'telegram_chat_id',
        'webhook_url',
      ];
      for (const k of optionalKeys) {
        if (typeof body[k] === 'string') {
          await setSetting(k, body[k].trim());
        }
      }

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/notifications/test', async (_req, res, next) => {
    try {
      const sent = await sendTestNotification();
      if (!sent.length) {
        return res.status(400).json({ error: 'No Telegram or Webhook alert channel configured yet.' });
      }
      res.json({ ok: true, channels: sent });
    } catch (err) {
      next(err);
    }
  });

  app.use((err, _req, res, _next) => {
    console.error('[HTTP Error]', err);
    res.status(500).json({ error: err.message || 'Internal server error' });
  });

  return app;
}
