(() => {
  const sentFingerprints = new Set();
  let debounceTimer = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getGroupMeta(overrideName, overrideUrl) {
    const cleanUrl = overrideUrl || window.location.href.split('?')[0].replace(/\/+$/, '');
    if (overrideName) return { groupUrl: cleanUrl, groupName: overrideName };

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

  function expandSeeMoreButtons() {
    const buttons = document.querySelectorAll('[role="feed"] div[role="button"]');
    let clicked = 0;
    for (const btn of buttons) {
      if (clicked >= 12) break;
      const t = (btn.innerText || '').trim();
      if (/^(See more|عرض المزيد|Voir plus)$/i.test(t)) {
        btn.click();
        clicked += 1;
      }
    }
  }

  function extractVisiblePosts(overrideName, overrideUrl) {
    const { groupUrl, groupName } = getGroupMeta(overrideName, overrideUrl);

    let candidates = Array.from(document.querySelectorAll('[role="feed"] [role="article"], [role="article"]'))
      .filter((el) => !(el.parentElement && el.parentElement.closest('[role="article"]')));

    if (candidates.length < 2) {
      const feedChildren = Array.from(document.querySelectorAll('[role="feed"] > div')).filter(
        (el) => (el.innerText || '').trim().length > 20
      );
      if (feedChildren.length > candidates.length) {
        candidates = feedChildren;
      }
    }

    const posts = [];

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
            !el.closest('[aria-label*="Write a comment"]') &&
            !el.closest('h2') &&
            !el.closest('h3')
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

  async function scanAndSend({ forceAll = false, overrideName, overrideUrl } = {}) {
    if (forceAll) sentFingerprints.clear();
    expandSeeMoreButtons();
    await sleep(400);

    const { groupUrl, groupName, posts } = extractVisiblePosts(overrideName, overrideUrl);
    if (!posts.length) {
      return {
        ok: true,
        rawCount: 0,
        data: { postsScanned: 0, newLeads: 0, duplicates: 0, skippedNoNumber: 0, skippedTooOld: 0 },
      };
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
    return { ...response, rawCount: posts.length };
  }

  async function autoScrollAndScan(overrideName, overrideUrl) {
    // Wait up to 8s for feed to hydrate, then scroll 4 times to load previous 24h posts
    for (let w = 0; w < 8; w += 1) {
      if (document.querySelectorAll('[role="feed"] div[dir="auto"]').length >= 6) break;
      await sleep(1000);
    }
    for (let s = 0; s < 4; s += 1) {
      window.scrollBy(0, 1400);
      await sleep(1800);
    }
    return scanAndSend({ forceAll: true, overrideName, overrideUrl });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'SCAN_CURRENT_PAGE') {
      scanAndSend({ forceAll: true })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (message?.type === 'AUTO_SCAN_GROUP') {
      autoScrollAndScan(message.groupName, message.groupUrl)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
  });

  // Passive auto-capture while manually browsing Facebook Groups
  async function initAutoCapture() {
    const { autoCapture } = await chrome.storage.sync.get({ autoCapture: true });
    if (!autoCapture) return;

    const observer = new MutationObserver(() => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        scanAndSend({ forceAll: false }).catch(() => {});
      }, 3500);
    });

    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => scanAndSend({ forceAll: false }).catch(() => {}), 4000);
  }

  initAutoCapture();
})();
