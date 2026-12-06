const DEFAULT_API_URL = 'https://fb-production-daa6a63b.up.railway.app';
const ALARM_NAME = 'fb_lead_flow_autopilot';

let isAutoPilotRunning = false;
let stopRequested = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getSettings() {
  return chrome.storage.sync.get({
    apiUrl: DEFAULT_API_URL,
    apiKey: '',
    autoCapture: true,
    autoPilotEnabled: true,
    autoPilotIntervalMinutes: 30,
    parallelTabs: 4,
  });
}

async function setStatus(patch) {
  const { autoPilotStatus = {} } = await chrome.storage.local.get('autoPilotStatus');
  const next = { ...autoPilotStatus, ...patch, updatedAt: new Date().toISOString() };
  await chrome.storage.local.set({ autoPilotStatus: next });
}

async function configureAlarm() {
  const settings = await getSettings();
  await chrome.alarms.clear(ALARM_NAME);
  if (settings.autoPilotEnabled) {
    const mins = Math.max(5, Number(settings.autoPilotIntervalMinutes) || 30);
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: mins });
  }
}

chrome.runtime.onInstalled.addListener(() => {
  configureAlarm().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  configureAlarm().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    runAutoPilot('schedule').catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'INGEST_POSTS') {
    handleIngest(message.payload)
      .then((res) => sendResponse({ ok: true, data: res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message?.type === 'SETTINGS_UPDATED') {
    configureAlarm()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message?.type === 'START_AUTOPILOT') {
    if (isAutoPilotRunning) {
      sendResponse({ ok: false, error: 'Auto-Pilot is already running.' });
      return false;
    }
    runAutoPilot('manual').catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'STOP_AUTOPILOT') {
    stopRequested = true;
    sendResponse({ ok: true });
    return false;
  }
});

async function handleIngest(payload) {
  const settings = await getSettings();
  const baseUrl = String(settings.apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error('Server URL is not configured in extension popup.');
  }

  const headers = { 'Content-Type': 'application/json' };
  if (settings.apiKey) {
    headers['X-API-Key'] = settings.apiKey;
  }

  const res = await fetch(`${baseUrl}/api/ingest/posts`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Server returned HTTP ${res.status}`);
  }

  if (data.newLeads > 0) {
    chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
    chrome.action.setBadgeText({ text: `+${data.newLeads}` });
  }

  await chrome.storage.local.set({
    lastSync: {
      at: new Date().toISOString(),
      groupName: payload.group_name,
      postsSent: payload.posts?.length || 0,
      postsScanned: data.postsScanned || 0,
      newLeads: data.newLeads || 0,
      skippedNoNumber: data.skippedNoNumber || 0,
      skippedTooOld: data.skippedTooOld || 0,
      duplicates: data.duplicates || 0,
    },
  });

  return data;
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(finish, timeoutMs);
  });
}

/**
 * Injected directly into each Facebook group tab via chrome.scripting.executeScript
 * (more reliable than chrome.tabs.sendMessage).
 */
async function injectedScrollAndExtract(groupName, groupUrl) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // Wait up to 8s for feed posts to appear
  for (let w = 0; w < 8; w += 1) {
    if (document.querySelectorAll('[role="feed"] div[dir="auto"]').length >= 6) break;
    await wait(1000);
  }

  // Fast 3x scroll to load recent 24h posts
  for (let s = 0; s < 3; s += 1) {
    window.scrollBy(0, 1500);
    await wait(1200);
  }

  // Expand "See more" / "عرض المزيد" buttons
  const seeMoreBtns = document.querySelectorAll('[role="feed"] div[role="button"]');
  let expanded = 0;
  for (const btn of seeMoreBtns) {
    if (expanded >= 12) break;
    const txt = (btn.innerText || '').trim();
    if (/^(See more|عرض المزيد|Voir plus)$/i.test(txt)) {
      btn.click();
      expanded += 1;
    }
  }
  if (expanded > 0) await wait(400);

  // Extract posts
  let candidates = Array.from(document.querySelectorAll('[role="feed"] [role="article"], [role="article"]')).filter(
    (el) => !(el.parentElement && el.parentElement.closest('[role="article"]'))
  );

  if (candidates.length < 2) {
    const feedChildren = Array.from(document.querySelectorAll('[role="feed"] > div')).filter(
      (el) => (el.innerText || '').trim().length > 20
    );
    if (feedChildren.length > candidates.length) {
      candidates = feedChildren;
    }
  }

  const posts = [];
  const seen = new Set();

  for (const article of candidates) {
    if (article.querySelector('[aria-label*="Create a public post"], [aria-label*="Write something"]')) {
      continue;
    }

    const textBlocks = Array.from(
      article.querySelectorAll(
        '[data-ad-rendering-role="story_message"], [data-ad-preview="message"], [data-ad-comet-preview="message"], div[dir="auto"], span[dir="auto"]'
      )
    )
      .filter(
        (el) =>
          !el.closest('form') &&
          !el.closest('[aria-label*="Comment"]') &&
          !el.closest('[aria-label*="Write a comment"]')
      )
      .map((el) => (el.innerText || '').trim())
      .filter((t) => t.length >= 6 && !/^(Like|Comment|Share|Send|Reply|Write a comment|View more comments)$/i.test(t));

    const uniqueBlocks = [];
    for (const block of textBlocks) {
      if (!uniqueBlocks.some((existing) => existing.includes(block) || block.includes(existing))) {
        uniqueBlocks.push(block);
      } else {
        const idx = uniqueBlocks.findIndex((existing) => block.includes(existing) && block.length > existing.length);
        if (idx !== -1) uniqueBlocks[idx] = block;
      }
    }

    let postText = uniqueBlocks.join('\n').trim();
    if (!postText || postText.length < 8) {
      // Fallback: raw article text minus UI boilerplate
      postText = (article.innerText || '').trim().slice(0, 1200);
    }
    if (!postText || postText.length < 8) continue;

    const dedupKey = postText.slice(0, 120);
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const authorLink =
      article.querySelector('h2 a, h3 a, strong a, a[role="link"] strong') ||
      article.querySelector('a[href*="/user/"], a[href*="facebook.com/"]');
    const authorName = (authorLink?.innerText || 'Unknown').trim().split('\n')[0];
    const authorUrl = authorLink?.closest('a')?.href || null;

    const postAnchor = article.querySelector(
      'a[href*="/posts/"], a[href*="/permalink/"], a[href*="story_fbid="], a[href*="multi_permalinks="]'
    );
    const postUrl = postAnchor?.href ? postAnchor.href.split('&__cft__')[0] : groupUrl;
    const rawTimestamp = (postAnchor?.innerText || postAnchor?.getAttribute('aria-label') || '').trim() || null;

    posts.push({
      author_name: authorName || 'Unknown',
      author_url: authorUrl,
      post_text: postText,
      post_url: postUrl,
      raw_timestamp: rawTimestamp,
    });
  }

  return {
    title: document.title,
    url: window.location.href,
    posts,
  };
}

async function scanOneGroupInTab(tabId, group) {
  const targetUrl = group.url.includes('?')
    ? group.url
    : `${group.url}?sorting_setting=CHRONOLOGICAL`;

  await chrome.tabs.update(tabId, { url: targetUrl });
  await waitForTabComplete(tabId, 20000);
  await sleep(1500);

  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: injectedScrollAndExtract,
    args: [group.name, group.url],
  });

  const posts = result?.posts || [];
  if (!posts.length) {
    return { rawCount: 0, postsScanned: 0, newLeads: 0, skippedNoNumber: 0, skippedTooOld: 0, duplicates: 0 };
  }

  const ingested = await handleIngest({
    group_name: group.name,
    group_url: group.url,
    posts,
  });

  return {
    rawCount: posts.length,
    postsScanned: ingested.postsScanned || 0,
    newLeads: ingested.newLeads || 0,
    skippedNoNumber: ingested.skippedNoNumber || 0,
    skippedTooOld: ingested.skippedTooOld || 0,
    duplicates: ingested.duplicates || 0,
  };
}

async function runAutoPilot(trigger = 'manual') {
  if (isAutoPilotRunning) return;
  isAutoPilotRunning = true;
  stopRequested = false;

  const settings = await getSettings();
  const baseUrl = String(settings.apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');
  const concurrency = Math.max(1, Math.min(6, Number(settings.parallelTabs) || 4));
  const workerTabIds = [];

  try {
    await setStatus({
      running: true,
      message: `Fetching groups list (${trigger})...`,
      totalNewLeads: 0,
      totalRawPosts: 0,
    });

    const headers = {};
    if (settings.apiKey) {
      headers['X-API-Key'] = settings.apiKey;
      headers['Authorization'] = `Basic ${btoa(`admin:${settings.apiKey}`)}`;
    }

    const groupsRes = await fetch(`${baseUrl}/api/groups`, { headers });
    if (!groupsRes.ok) {
      throw new Error(`Could not fetch groups (HTTP ${groupsRes.status})`);
    }
    const { groups = [] } = await groupsRes.json();
    const activeGroups = groups.filter((g) => g.enabled);

    if (!activeGroups.length) {
      await setStatus({ running: false, message: 'No active groups found on server.' });
      return;
    }

    const tabCount = Math.min(concurrency, activeGroups.length);
    for (let t = 0; t < tabCount; t += 1) {
      const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
      workerTabIds.push(tab.id);
    }

    let nextIndex = 0;
    let completed = 0;
    let totalRawPosts = 0;
    let totalScanned = 0;
    let totalNewLeads = 0;
    let totalSkippedNoNumber = 0;
    let totalSkippedTooOld = 0;

    async function workerLoop(tabId) {
      while (!stopRequested) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= activeGroups.length) break;

        const group = activeGroups[idx];
        await setStatus({
          running: true,
          message: `Scanning (${tabCount} tabs): ${completed}/${activeGroups.length} done • Reading ${group.name} | Raw: ${totalRawPosts} | With phone: ${totalScanned} | New leads: ${totalNewLeads}`,
          totalNewLeads,
          totalRawPosts,
        });

        try {
          const res = await scanOneGroupInTab(tabId, group);
          totalRawPosts += res.rawCount;
          totalScanned += res.postsScanned;
          totalNewLeads += res.newLeads;
          totalSkippedNoNumber += res.skippedNoNumber;
          totalSkippedTooOld += res.skippedTooOld;
        } catch (err) {
          console.warn(`[AutoPilot] Error on ${group.name}:`, err.message);
        }

        completed += 1;
        await setStatus({
          running: true,
          message: `Scanning (${tabCount} tabs): ${completed}/${activeGroups.length} done | Raw: ${totalRawPosts} | With phone: ${totalScanned} | New leads: ${totalNewLeads} | No phone: ${totalSkippedNoNumber}`,
          totalNewLeads,
          totalRawPosts,
        });

        if (!stopRequested && nextIndex < activeGroups.length) {
          await sleep(1500 + Math.floor(Math.random() * 1500));
        }
      }
    }

    await Promise.all(workerTabIds.map((id) => workerLoop(id)));

    const prefix = stopRequested ? '⏹ Stopped' : '✅ Done!';
    await setStatus({
      running: false,
      message: `${prefix} ${completed}/${activeGroups.length} groups | Raw posts: ${totalRawPosts} | With phone: ${totalScanned} | New leads: ${totalNewLeads} | Skipped (no phone): ${totalSkippedNoNumber} | Skipped (>24h): ${totalSkippedTooOld}`,
      totalNewLeads,
      totalRawPosts,
    });
  } catch (err) {
    await setStatus({
      running: false,
      message: `❌ Auto-Pilot error: ${err.message}`,
    });
  } finally {
    for (const id of workerTabIds) {
      chrome.tabs.remove(id).catch(() => {});
    }
    isAutoPilotRunning = false;
    stopRequested = false;
  }
}
