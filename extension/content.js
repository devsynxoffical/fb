(() => {
  const sentFingerprints = new Set();
  let debounceTimer = null;

  function getGroupMeta() {
    const cleanUrl = window.location.href.split('?')[0].replace(/\/+$/, '');
    const heading =
      document.querySelector('h1 a, h1 span, [role="main"] h1') ||
      document.querySelector('title');
    let groupName = (heading?.innerText || document.title || 'Facebook Group')
      .replace(/^\(\d+\)\s*/, '')
      .replace(/\s*\|\s*Facebook.*$/i, '')
      .trim();
    if (!groupName) groupName = 'Facebook Group';
    return { groupUrl: cleanUrl, groupName };
  }

  function extractVisiblePosts() {
    const { groupUrl, groupName } = getGroupMeta();
    const articles = Array.from(document.querySelectorAll('[role="feed"] [role="article"], [role="article"]'));
    const posts = [];

    for (const article of articles) {
      // Skip comment articles nested inside a post article
      if (article.parentElement && article.parentElement.closest('[role="article"]')) {
        continue;
      }

      const textBlocks = Array.from(
        article.querySelectorAll('[data-ad-preview="message"], [data-ad-comet-preview="message"], div[dir="auto"]')
      )
        .filter((el) => !el.closest('form') && !el.closest('[aria-label*="Comment"]'))
        .map((el) => (el.innerText || '').trim())
        .filter((t) => t.length >= 6);

      const uniqueBlocks = [];
      for (const block of textBlocks) {
        if (!uniqueBlocks.some((existing) => existing.includes(block) || block.includes(existing))) {
          uniqueBlocks.push(block);
        } else {
          const idx = uniqueBlocks.findIndex((existing) => block.includes(existing) && block.length > existing.length);
          if (idx !== -1) uniqueBlocks[idx] = block;
        }
      }

      const postText = uniqueBlocks.join('\n').trim();
      if (!postText || postText.length < 8) continue;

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

      const fp = `${postUrl}|${postText.slice(0, 100)}`;
      if (sentFingerprints.has(fp)) continue;

      posts.push({
        fp,
        author_name: authorName || 'Unknown',
        author_url: authorUrl,
        post_text: postText,
        post_url: postUrl,
        raw_timestamp: rawTimestamp,
      });
    }

    return { groupUrl, groupName, posts };
  }

  async function scanAndSend(forceAll = false) {
    if (forceAll) sentFingerprints.clear();
    const { groupUrl, groupName, posts } = extractVisiblePosts();
    if (!posts.length) {
      return { ok: true, data: { postsScanned: 0, newLeads: 0, duplicates: 0, message: 'No new visible posts' } };
    }

    const cleanPosts = posts.map(({ fp, ...rest }) => rest);
    const response = await chrome.runtime.sendMessage({
      type: 'INGEST_POSTS',
      payload: {
        group_name: groupName,
        group_url: groupUrl,
        posts: cleanPosts,
      },
    });

    if (response?.ok) {
      for (const p of posts) sentFingerprints.add(p.fp);
    }
    return response;
  }

  // Listen for manual scan requests from popup
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'SCAN_CURRENT_PAGE') {
      scanAndSend(true)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
  });

  // Optional auto-capture while scrolling Facebook Groups
  async function initAutoCapture() {
    const { autoCapture } = await chrome.storage.sync.get({ autoCapture: false });
    if (!autoCapture) return;

    const observer = new MutationObserver(() => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        scanAndSend(false).catch(() => {});
      }, 3500);
    });

    observer.observe(document.body, { childList: true, subtree: true });
    // Initial pass after page settles
    setTimeout(() => scanAndSend(false).catch(() => {}), 4000);
  }

  initAutoCapture();
})();
