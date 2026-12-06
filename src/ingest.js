import crypto from 'node:crypto';
import { config } from './config.js';
import { getSetting, hasPostHash, insertLead } from './db.js';
import { classifyPost, extractPhoneNumbers, normalizeArabicDigits } from './classifier.js';
import { notifyNewLead } from './notifier.js';

export function computePostHash({ postUrl, groupUrl, authorName, postText }) {
  const normalizedUrl = postUrl ? String(postUrl).split('?')[0].replace(/\/+$/, '') : '';
  const key = normalizedUrl
    ? `url:${normalizedUrl}`
    : `text:${groupUrl || ''}|${(authorName || '').trim().toLowerCase()}|${(postText || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200)
        .toLowerCase()}`;
  return crypto.createHash('sha256').update(key).digest('hex');
}

/**
 * Parses Facebook relative timestamps (English, Arabic, French) or ISO timestamps
 * into an approximate age in hours. Returns null if the timestamp cannot be parsed.
 */
export function parsePostAgeHours(rawTimestamp, nowMs = Date.now()) {
  if (!rawTimestamp) return null;
  const normalized = normalizeArabicDigits(String(rawTimestamp)).trim();
  if (!normalized) return null;
  const lower = normalized.toLowerCase();

  // "Just now" / Arabic / French
  if (/^(just now|now|moments? ago|الآن|الان|à l'instant|a l'instant|maintenant)$/i.test(lower)) {
    return 0;
  }

  // Minutes: "5m", "15 mins", "20 minutes ago", "5 min", "15 د", "قبل 10 دقائق", "دقيقة"
  const minMatch =
    lower.match(/^(\d+)\s*(m|min|mins|minute|minutes|د|دقيقة|دقائق)(?:\s+ago)?$/i) ||
    lower.match(/(?:قبل|منذ|il y a)\s*(\d+)\s*(min|mins|minute|minutes|د|دقيقة|دقائق)/i);
  if (minMatch) {
    return Number(minMatch[1]) / 60;
  }
  if (/^(دقيقة|قبل دقيقة|منذ دقيقة|a minute ago|1 minute ago)$/i.test(lower)) {
    return 1 / 60;
  }

  // Hours: "1h", "23h", "17 hrs", "17 hours ago", "5 h", "17 س", "منذ 5 ساعات", "ساعة", "ساعتين"
  const hourMatch =
    lower.match(/^(\d+)\s*(h|hr|hrs|hour|hours|س|ساعة|ساعات)(?:\s+ago)?$/i) ||
    lower.match(/(?:قبل|منذ|il y a)\s*(\d+)\s*(h|hr|hrs|hour|hours|heure|heures|س|ساعة|ساعات)/i);
  if (hourMatch) {
    return Number(hourMatch[1]);
  }
  if (/^(an hour ago|1 hour ago|ساعة|قبل ساعة|منذ ساعة|il y a une heure)$/i.test(lower)) {
    return 1;
  }
  if (/^(ساعتين|ساعتان|قبل ساعتين|منذ ساعتين)$/i.test(lower)) {
    return 2;
  }

  // Days: "1d", "2d", "3 days ago", "2 j", "3 jours", "يومان", "3 أيام"
  const dayMatch =
    lower.match(/^(\d+)\s*(d|day|days|j|jour|jours|ي|يوم|أيام|ايام)(?:\s+ago)?$/i) ||
    lower.match(/(?:قبل|منذ|il y a)\s*(\d+)\s*(d|day|days|j|jour|jours|يوم|أيام|ايام)/i);
  if (dayMatch) {
    return Number(dayMatch[1]) * 24;
  }
  if (/^(yesterday|أمس|امس|البارحة|hier)/i.test(lower)) {
    return 24;
  }
  if (/^(يوم|يوم واحد|قبل يوم|منذ يوم|a day ago)$/i.test(lower)) {
    return 24;
  }
  if (/^(يومان|يومين|قبل يومين|منذ يومين)$/i.test(lower)) {
    return 48;
  }

  // Weeks / Months / Years -> definitely older than 24h
  const weekMatch =
    lower.match(/^(\d+)\s*(w|wk|wks|week|weeks|sem|semaine|semaines|أسبوع|اسبوع|أسابيع|اسابيع)/i) ||
    lower.match(/(?:قبل|منذ|il y a)\s*(\d+)\s*(w|week|weeks|sem|semaine|semaines|أسبوع|اسبوع|أسابيع|اسابيع)/i);
  if (weekMatch) {
    return Number(weekMatch[1]) * 24 * 7;
  }
  if (/\b(week|weeks|month|months|year|years|semaine|mois|an|ans)\b|(أسبوع|اسبوع|شهر|أشهر|سنة|سنوات)/i.test(lower)) {
    return 24 * 7;
  }

  // ISO or standard date string (e.g. from Apify: "2026-12-06T12:00:00.000Z" or "November 12 at 3:00 PM")
  const cleanedDate = normalized.replace(/\s+at\s+/i, ' ');
  const parsedMs = Date.parse(cleanedDate);
  if (!Number.isNaN(parsedMs)) {
    const diffHours = (nowMs - parsedMs) / (1000 * 60 * 60);
    if (diffHours >= -1) {
      return Math.max(0, diffHours);
    }
  }

  return null;
}

export async function isPhoneNumberRequired() {
  const saved = await getSetting('require_phone_number');
  if (saved !== null && saved !== '') {
    return saved.toLowerCase() !== 'false';
  }
  return config.requirePhoneNumber;
}

export async function getMaxPostAgeHours() {
  const saved = await getSetting('max_post_age_hours');
  if (saved !== null && saved !== '') {
    const parsed = Number(saved);
    if (!Number.isNaN(parsed) && parsed >= 0) return parsed;
  }
  return config.maxPostAgeHours;
}

/**
 * Shared ingestion pipeline used by all 3 approaches:
 * - playwright (headless browser + exported cookies)
 * - apify (managed public group scraper / webhook)
 * - extension (Chrome extension running in user's browser)
 */
export async function ingestPosts({ posts = [], group = {}, source = 'playwright' }) {
  let postsScanned = 0;
  let newLeads = 0;
  let duplicates = 0;
  let skippedNoNumber = 0;
  let skippedTooOld = 0;
  const savedLeads = [];
  const [requirePhone, maxAgeHours] = await Promise.all([
    isPhoneNumberRequired(),
    getMaxPostAgeHours(),
  ]);

  for (const raw of posts) {
    const postText = String(raw.post_text || raw.text || '').trim();
    if (postText.length < 8) continue;

    const rawTimestamp = raw.raw_timestamp || raw.timestamp || null;

    // Filter out posts older than maxAgeHours (default 24h) when timestamp is known
    if (maxAgeHours > 0 && rawTimestamp) {
      const ageHours = parsePostAgeHours(rawTimestamp);
      if (ageHours !== null && ageHours > maxAgeHours) {
        skippedTooOld += 1;
        continue;
      }
    }

    // Filter out posts without a phone/WhatsApp number when Numbers-Only mode is enabled
    const phoneNumbers = extractPhoneNumbers(postText);
    if (requirePhone && phoneNumbers.length === 0) {
      skippedNoNumber += 1;
      continue;
    }

    const postUrl = raw.post_url || raw.url || group.url || null;
    const authorName = String(raw.author_name || raw.author || 'Unknown').trim() || 'Unknown';
    const authorUrl = raw.author_url || null;
    const groupUrl = raw.group_url || group.url || '';
    const groupName = raw.group_name || group.name || 'Facebook Group';

    const postHash = computePostHash({
      postUrl,
      groupUrl,
      authorName,
      postText,
    });

    const exists = await hasPostHash(postHash);
    if (exists) {
      duplicates += 1;
      continue;
    }

    postsScanned += 1;
    const classification = await classifyPost(postText);
    const phoneNumberStr = phoneNumbers.join(', ') || null;
    const contactInfo = classification.contact_info || phoneNumberStr || null;

    const saved = await insertLead({
      post_hash: postHash,
      post_url: postUrl,
      group_id: group.id || null,
      group_name: groupName,
      author_name: authorName,
      author_url: authorUrl,
      post_text: postText,
      language: classification.language,
      is_buyer: classification.is_buyer,
      intent_score: classification.intent_score,
      category: classification.category,
      summary: classification.summary,
      phone_number: phoneNumberStr,
      contact_info: contactInfo,
      suggested_reply: classification.suggested_reply,
      status: classification.is_buyer ? 'new' : 'ignored',
      source,
      raw_timestamp: rawTimestamp ? String(rawTimestamp) : null,
    });

    if (saved) {
      savedLeads.push(saved);
      if (saved.is_buyer && saved.intent_score >= config.minIntentScore) {
        newLeads += 1;
        await notifyNewLead(saved);
      }
    }
  }

  return { postsScanned, newLeads, duplicates, skippedNoNumber, skippedTooOld, savedLeads };
}
