import crypto from 'node:crypto';
import { config } from './config.js';
import { getSetting, hasPostHash, insertLead } from './db.js';
import { classifyPost, extractPhoneNumbers } from './classifier.js';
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

export async function isPhoneNumberRequired() {
  const saved = await getSetting('require_phone_number');
  if (saved !== null && saved !== '') {
    return saved.toLowerCase() !== 'false';
  }
  return config.requirePhoneNumber;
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
  const savedLeads = [];
  const requirePhone = await isPhoneNumberRequired();

  for (const raw of posts) {
    const postText = String(raw.post_text || raw.text || '').trim();
    if (postText.length < 8) continue;

    // Filter out posts without a phone/WhatsApp number when Numbers-Only mode is enabled
    const phoneNumbers = extractPhoneNumbers(postText);
    if (requirePhone && phoneNumbers.length === 0) {
      skippedNoNumber += 1;
      continue;
    }

    const postUrl = raw.post_url || raw.url || group.url || null;
    const authorName = String(raw.author_name || raw.author || 'Unknown').trim() || 'Unknown';
    const authorUrl = raw.author_url || null;
    const rawTimestamp = raw.raw_timestamp || raw.timestamp || null;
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
    const contactInfo = classification.contact_info || phoneNumbers.join(', ') || null;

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

  return { postsScanned, newLeads, duplicates, skippedNoNumber, savedLeads };
}
