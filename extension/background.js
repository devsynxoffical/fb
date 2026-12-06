chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'INGEST_POSTS') {
    handleIngest(message.payload)
      .then((res) => sendResponse({ ok: true, data: res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true; // keep channel open for async response
  }
});

async function handleIngest(payload) {
  const settings = await chrome.storage.sync.get({
    apiUrl: 'http://localhost:3000',
    apiKey: '',
  });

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
      duplicates: data.duplicates || 0,
    },
  });

  return data;
}
