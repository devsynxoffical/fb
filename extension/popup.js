const DEFAULT_API_URL = 'https://fb-production-daa6a63b.up.railway.app';

const apiUrlEl = document.getElementById('apiUrl');
const apiKeyEl = document.getElementById('apiKey');
const intervalEl = document.getElementById('intervalMins');
const parallelTabsEl = document.getElementById('parallelTabs');
const autoPilotEl = document.getElementById('autoPilotEnabled');
const autoCaptureEl = document.getElementById('autoCapture');
const statusBox = document.getElementById('statusBox');
const openDashLink = document.getElementById('openDashLink');
const autoPilotBtn = document.getElementById('autoPilotBtn');
const stopBtn = document.getElementById('stopBtn');

async function loadState() {
  const settings = await chrome.storage.sync.get({
    apiUrl: DEFAULT_API_URL,
    apiKey: '',
    autoCapture: true,
    autoPilotEnabled: true,
    autoPilotIntervalMinutes: 30,
    parallelTabs: 4,
  });

  apiUrlEl.value = settings.apiUrl || DEFAULT_API_URL;
  apiKeyEl.value = settings.apiKey || '';
  intervalEl.value = settings.autoPilotIntervalMinutes || 30;
  parallelTabsEl.value = settings.parallelTabs || 4;
  autoPilotEl.checked = settings.autoPilotEnabled !== false;
  autoCaptureEl.checked = settings.autoCapture !== false;
  openDashLink.href = apiUrlEl.value;

  await refreshStatus();
}

async function refreshStatus() {
  const { autoPilotStatus, lastSync } = await chrome.storage.local.get(['autoPilotStatus', 'lastSync']);

  if (autoPilotStatus?.running) {
    autoPilotBtn.disabled = true;
    stopBtn.style.display = 'inline-block';
    statusBox.textContent = `${autoPilotStatus.message} (New leads so far: ${autoPilotStatus.totalNewLeads || 0})`;
    return;
  }

  autoPilotBtn.disabled = false;
  stopBtn.style.display = 'none';

  if (autoPilotStatus?.message) {
    statusBox.textContent = autoPilotStatus.message;
  } else if (lastSync) {
    statusBox.textContent = `Last sync (${new Date(lastSync.at).toLocaleTimeString()}): ${lastSync.newLeads} new lead(s), ${lastSync.postsScanned} with phone, ${lastSync.skippedNoNumber || 0} skipped (no phone) from "${lastSync.groupName}".`;
  }
}

document.getElementById('saveBtn').addEventListener('click', async () => {
  const url = apiUrlEl.value.trim().replace(/\/+$/, '') || DEFAULT_API_URL;
  await chrome.storage.sync.set({
    apiUrl: url,
    apiKey: apiKeyEl.value.trim(),
    autoPilotIntervalMinutes: Math.max(5, Number(intervalEl.value) || 30),
    parallelTabs: Math.max(1, Math.min(6, Number(parallelTabsEl.value) || 4)),
    autoPilotEnabled: autoPilotEl.checked,
    autoCapture: autoCaptureEl.checked,
  });
  openDashLink.href = url;
  await chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED' });
  statusBox.textContent = '✅ Settings & Auto-Pilot schedule saved!';
});

document.getElementById('scanBtn').addEventListener('click', async () => {
  statusBox.textContent = 'Scanning visible posts on current Facebook group...';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url?.includes('facebook.com/groups/')) {
      statusBox.textContent = '⚠️ Open a Facebook Group page (facebook.com/groups/...) first.';
      return;
    }

    const res = await chrome.tabs.sendMessage(tab.id, { type: 'SCAN_CURRENT_PAGE' });
    if (!res?.ok) {
      statusBox.textContent = `❌ Error: ${res?.error || 'Could not scan tab. Refresh the FB page and try again.'}`;
      return;
    }
    const d = res.data || {};
    statusBox.textContent = `✅ Done! ${d.newLeads || 0} new buyer lead(s), ${d.postsScanned || 0} with phone, ${d.skippedNoNumber || 0} skipped (no phone), ${d.skippedTooOld || 0} skipped (>24h).`;
  } catch (err) {
    statusBox.textContent = `❌ ${err.message}. Refresh the Facebook group tab and try again.`;
  }
});

autoPilotBtn.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'START_AUTOPILOT' });
  if (!res?.ok) {
    statusBox.textContent = `⚠️ ${res?.error || 'Could not start Auto-Pilot.'}`;
    return;
  }
  statusBox.textContent = '🚀 Auto-Pilot started in a background tab...';
  refreshStatus();
});

stopBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'STOP_AUTOPILOT' });
  statusBox.textContent = '⏹ Stopping Auto-Pilot after current group...';
});

loadState();
setInterval(refreshStatus, 2500);
