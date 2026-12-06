const apiUrlEl = document.getElementById('apiUrl');
const apiKeyEl = document.getElementById('apiKey');
const autoCaptureEl = document.getElementById('autoCapture');
const statusBox = document.getElementById('statusBox');

async function loadState() {
  const settings = await chrome.storage.sync.get({
    apiUrl: 'http://localhost:3000',
    apiKey: '',
    autoCapture: false,
  });
  apiUrlEl.value = settings.apiUrl;
  apiKeyEl.value = settings.apiKey;
  autoCaptureEl.checked = settings.autoCapture;

  const { lastSync } = await chrome.storage.local.get('lastSync');
  if (lastSync) {
    statusBox.textContent = `Last sync (${new Date(lastSync.at).toLocaleTimeString()}): ${lastSync.newLeads} new lead(s), ${lastSync.postsScanned} scanned from "${lastSync.groupName}".`;
  }
}

document.getElementById('saveBtn').addEventListener('click', async () => {
  await chrome.storage.sync.set({
    apiUrl: apiUrlEl.value.trim().replace(/\/+$/, ''),
    apiKey: apiKeyEl.value.trim(),
    autoCapture: autoCaptureEl.checked,
  });
  statusBox.textContent = '✅ Settings saved! Reload Facebook tab if you changed Auto-capture.';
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
      statusBox.textContent = `❌ Error: ${res?.error || 'Could not scan tab. Try refreshing the FB page.'}`;
      return;
    }
    const d = res.data || {};
    statusBox.textContent = `✅ Done! ${d.newLeads || 0} new buyer lead(s), ${d.postsScanned || 0} scanned, ${d.skippedNoNumber || 0} skipped (no phone), ${d.duplicates || 0} duplicates.`;
  } catch (err) {
    statusBox.textContent = `❌ ${err.message}. Refresh the Facebook group tab and try again.`;
  }
});

loadState();
