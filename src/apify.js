import { config } from './config.js';
import { getSetting, updateGroupCheck } from './db.js';
import { ingestPosts } from './ingest.js';

/**
 * Normalizes raw items returned by Apify's Facebook Groups Scraper
 * (apify~facebook-groups-scraper or compatible actors) into our standard post shape.
 */
export function normalizeApifyItems(items = [], fallbackGroup = {}) {
  const arr = Array.isArray(items) ? items : [];
  return arr
    .map((item) => {
      const postText =
        item.text ||
        item.postText ||
        item.message ||
        item.body ||
        item.content ||
        '';
      const postUrl =
        item.url ||
        item.postUrl ||
        item.facebookUrl ||
        item.link ||
        fallbackGroup.url ||
        null;
      const authorName =
        item.user?.name ||
        item.authorName ||
        item.author ||
        item.userName ||
        'Unknown';
      const authorUrl =
        item.user?.profileUrl ||
        item.user?.url ||
        item.authorUrl ||
        null;
      const groupUrl = item.groupUrl || item.facebookUrl || fallbackGroup.url || '';
      const groupName = item.groupTitle || item.groupName || fallbackGroup.name || 'Public FB Group';
      const rawTimestamp = item.time || item.timestamp || item.date || null;

      return {
        post_text: String(postText).trim(),
        post_url: postUrl,
        author_name: String(authorName).trim() || 'Unknown',
        author_url: authorUrl,
        group_url: groupUrl,
        group_name: groupName,
        raw_timestamp: rawTimestamp ? String(rawTimestamp) : null,
      };
    })
    .filter((p) => p.post_text.length >= 8);
}

export async function getApifyConfig() {
  const [token, actorId] = await Promise.all([
    getSetting('apify_api_token'),
    getSetting('apify_actor_id'),
  ]);
  return {
    apiToken: token || config.apifyApiToken,
    actorId: actorId || config.apifyActorId || 'apify~facebook-groups-scraper',
  };
}

/**
 * Fetches latest posts from one or more public Facebook groups via Apify API
 * without using any personal Facebook account.
 */
export async function fetchApifyGroups(groups = [], { onProgress } = {}) {
  if (!groups.length) {
    return { groupsChecked: 0, postsScanned: 0, newLeads: 0 };
  }

  const { apiToken, actorId } = await getApifyConfig();
  if (!apiToken) {
    throw new Error('Apify API token not configured. Set APIFY_API_TOKEN or add it in Dashboard Settings.');
  }

  let groupsChecked = 0;
  let postsScanned = 0;
  let newLeads = 0;

  for (const group of groups) {
    try {
      onProgress?.(`[Apify] Fetching public group: ${group.name}`);
      const endpoint = `https://api.apify.com/v2/acts/${encodeURIComponent(actorId)}/run-sync-get-dataset-items?token=${encodeURIComponent(apiToken)}&clean=true`;

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          startUrls: [{ url: group.url }],
          resultsLimit: config.maxPostsPerGroup,
          viewOption: 'CHRONOLOGICAL',
        }),
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Apify HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }

      const items = await res.json();
      const normalized = normalizeApifyItems(items, group);
      const ingested = await ingestPosts({
        posts: normalized,
        group,
        source: 'apify',
      });

      groupsChecked += 1;
      postsScanned += ingested.postsScanned;
      newLeads += ingested.newLeads;
      await updateGroupCheck(group.id, null);
    } catch (err) {
      console.error(`[Apify] Error fetching "${group.name}":`, err.message);
      await updateGroupCheck(group.id, err.message);
    }
  }

  return { groupsChecked, postsScanned, newLeads };
}

/**
 * Handles incoming Apify webhook payloads (either direct items array or { resource: { defaultDatasetId } }).
 */
export async function handleApifyWebhook(payload) {
  let items = [];

  if (Array.isArray(payload)) {
    items = payload;
  } else if (Array.isArray(payload?.items)) {
    items = payload.items;
  } else if (payload?.resource?.defaultDatasetId) {
    const { apiToken } = await getApifyConfig();
    if (!apiToken) {
      throw new Error('APIFY_API_TOKEN is required to fetch items from Apify webhook datasetId');
    }
    const datasetId = payload.resource.defaultDatasetId;
    const url = `https://api.apify.com/v2/datasets/${encodeURIComponent(datasetId)}/items?token=${encodeURIComponent(apiToken)}&clean=true`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch Apify dataset ${datasetId}: HTTP ${res.status}`);
    }
    items = await res.json();
  }

  const normalized = normalizeApifyItems(items);
  return ingestPosts({
    posts: normalized,
    group: { name: 'Apify Webhook' },
    source: 'apify',
  });
}
