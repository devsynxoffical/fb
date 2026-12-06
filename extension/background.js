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
  const baseUrl = String(settings.apiUrl || '').replace(/\/+$/, '');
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

function waitForTabComplete(tabId, timeoutMs = 25000) {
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

async function runAutoPilot(trigger = 'manual') {
  if (isAutoPilotRunning) return;
  isAutoPilotRunning = true;
  stopRequested = false;

  const settings = await getSettings();
  const baseUrl = String(settings.apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');
  let workerTabId = null;

  try {
    await setStatus({
      running: true,
      message: `Fetching groups list from server (${trigger})...`,
      progress: '',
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

    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    workerTabId = tab.id;

    let totalNewLeads = 0;
    let totalRawPosts = 0;
    let totalScanned = 0;

    for (let i = 0; i < activeGroups.length; i += 1) {
      if (stopRequested) {
        await setStatus({ running: false, message: `Stopped at ${i}/${activeGroups.length} groups. Found ${totalNewLeads} new lead(s).` });
        return;
      }

      const group = activeGroups[i];
      const targetUrl = group.url.includes('?')
        ? group.url
        : `${group.url}?sorting_setting=CHRONOLOGICAL`;

      await setStatus({
        running: true,
        message: `Scanning ${i + 1}/${activeGroups.length}: ${group.name}`,
        progress: `${i + 1}/${activeGroups.length}`,
        totalNewLeads,
        totalRawPosts,
      });

      try {
        await chrome.tabs.update(workerTabId, { url: targetUrl });
        await waitForTabComplete(workerTabId, 25000);
        await sleep(3000);

        // Ask content script in the background tab to scroll, extract, and ingest
        const scanRes = await chrome.tabs.sendMessage(workerTabId, {
          type: 'AUTO_SCAN_GROUP',
          groupName: group.name,
          groupUrl: group.url,
        });

        if (scanRes?.ok && scanRes.data) {
          totalRawPosts += scanRes.rawCount || 0;
          totalScanned += scanRes.data.postsScanned || 0;
          totalNewLeads += scanRes.data.newLeads || 0;
        }
      } catch (err) {
        console.warn(`[AutoPilot] Skipped ${group.name}:`, err.message);
      }

      // Polite pause between groups
      if (i + 1 < activeGroups.length && !stopRequested) {
        await sleep(4000 + Math.floor(Math.random() * 3000));
      }
    }

    await setStatus({
      running: false,
      message: `✅ Done! Checked ${activeGroups.length} groups — ${totalRawPosts} posts read, ${totalScanned} with phone, ${totalNewLeads} new buyer lead(s).`,
      progress: `${activeGroups.length}/${activeGroups.length}`,
      totalNewLeads,
      totalRawPosts,
    });
  } catch (err) {
    await setStatus({
      running: false,
      message: `❌ Auto-Pilot error: ${err.message}`,
    });
  } finally {
    if (workerTabId !== null) {
      chrome.tabs.remove(workerTabId).catch(() => {});
    }
    isAutoPilotRunning = false;
    stopRequested = false;
  }
}
