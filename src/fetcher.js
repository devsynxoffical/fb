import { chromium } from 'playwright';
import { config } from './config.js';
import { getEnabledGroups, getSetting, updateGroupCheck } from './db.js';
import { computePostHash, ingestPosts } from './ingest.js';
import { fetchApifyGroups } from './apify.js';
import { notifyAuthRequired } from './notifier.js';

export { computePostHash };

export class AuthRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuthRequiredError';
  }
}

export function parseCookiesInput(raw) {
  if (!raw || !String(raw).trim()) return [];
  let text = String(raw).trim();

  // Support base64-encoded JSON (handy for Railway env vars)
  if (!text.startsWith('[') && !text.startsWith('{')) {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8').trim();
      if (decoded.startsWith('[') || decoded.startsWith('{')) {
        text = decoded;
      }
    } catch {
      // fall through
    }
  }

  const parsed = JSON.parse(text);
  const arr = Array.isArray(parsed) ? parsed : parsed.cookies || [];

  return arr
    .filter((c) => c && c.name && c.value !== undefined)
    .map((c) => {
      let sameSite = 'Lax';
      const rawSameSite = String(c.sameSite || '').toLowerCase();
      if (rawSameSite === 'no_restriction' || rawSameSite === 'none') sameSite = 'None';
      else if (rawSameSite === 'strict') sameSite = 'Strict';

      const cookie = {
        name: String(c.name),
        value: String(c.value),
        domain: c.domain || '.facebook.com',
        path: c.path || '/',
        httpOnly: Boolean(c.httpOnly),
        secure: c.secure !== undefined ? Boolean(c.secure) : true,
        sameSite,
      };
      if (typeof c.expirationDate === 'number') {
        cookie.expires = Math.floor(c.expirationDate);
      } else if (typeof c.expires === 'number' && c.expires > 0) {
        cookie.expires = Math.floor(c.expires);
      }
      return cookie;
    });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(minMs, maxMs) {
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

async function detectAuthGate(page) {
  const url = page.url();
  if (/\/(login|checkpoint|two_step_verification|recover|challenge)/i.test(url)) {
    return `Redirected to ${url}`;
  }
  const hasLoginForm = await page.locator('input[name="email"], input[name="pass"]').count();
  if (hasLoginForm >= 2) {
    return 'Facebook login form detected (session expired or missing)';
  }
  return null;
}

async function extractPostsFromPage(page, groupUrl, maxPosts) {
  // Expand "See more" buttons safely inside feed articles
  try {
    const seeMoreButtons = page.locator(
      '[role="article"] div[role="button"]:has-text("See more"), [role="article"] div[role="button"]:has-text("عرض المزيد"), [role="article"] div[role="button"]:has-text("Voir plus")'
    );
    const count = Math.min(await seeMoreButtons.count(), 12);
    for (let i = 0; i < count; i += 1) {
      await seeMoreButtons.nth(i).click({ timeout: 1500 }).catch(() => {});
    }
  } catch {
    // Ignore expand errors
  }

  return page.evaluate(
    ({ fallbackGroupUrl, limit }) => {
      const results = [];
      const seenTexts = new Set();

      // Primary: [role="article"] not nested inside another [role="article"]
      let candidates = Array.from(document.querySelectorAll('[role="feed"] [role="article"], [role="article"]'))
        .filter((el) => !(el.parentElement && el.parentElement.closest('[role="article"]')));

      // Fallback: top-level direct children of [role="feed"] (Facebook sometimes omits role="article" on newer layouts)
      if (candidates.length < 2) {
        const feedChildren = Array.from(document.querySelectorAll('[role="feed"] > div')).filter(
          (el) => (el.innerText || '').trim().length > 20
        );
        if (feedChildren.length > candidates.length) {
          candidates = feedChildren;
        }
      }

      for (const article of candidates) {
        if (results.length >= limit) break;

        // Skip group composer ("Write something...")
        if (article.querySelector('[aria-label*="Create a public post"], [aria-label*="Write something"]')) {
          continue;
        }

        // Extract post text from known FB text containers (including colored-background posts)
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

        // Deduplicate overlapping nested text blocks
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

        const dedupKey = postText.slice(0, 120);
        if (seenTexts.has(dedupKey)) continue;
        seenTexts.add(dedupKey);

        // Author
        const authorLink =
          article.querySelector('h2 a, h3 a, strong a, a[role="link"] strong') ||
          article.querySelector('a[href*="/user/"], a[href*="facebook.com/"]');
        const authorName = (authorLink?.innerText || 'Unknown').trim().split('\n')[0];
        const authorHref = authorLink?.closest('a')?.href || null;

        // Permalink
        const postAnchor = article.querySelector(
          'a[href*="/posts/"], a[href*="/permalink/"], a[href*="story_fbid="], a[href*="multi_permalinks="]'
        );
        const postUrl = postAnchor?.href ? postAnchor.href.split('&__cft__')[0] : fallbackGroupUrl;

        // Timestamp text
        const timeText = (postAnchor?.innerText || postAnchor?.getAttribute('aria-label') || '').trim();

        results.push({
          author_name: authorName || 'Unknown',
          author_url: authorHref,
          post_text: postText,
          post_url: postUrl,
          raw_timestamp: timeText || null,
        });
      }

      return results;
    },
    { fallbackGroupUrl: groupUrl, limit: maxPosts }
  );
}

async function waitForFeedHydration(page) {
  // First wait for the feed shell or login form
  await page.waitForSelector('[role="feed"], [role="article"], input[name="email"]', { timeout: 15000 }).catch(() => {});

  // Trigger intersection observer so Facebook hydrates the feed beyond loading skeletons
  await page.mouse.wheel(0, 500).catch(() => {});

  // Wait until real post links or story messages appear inside the feed (not just "Facebook" loading skeletons)
  await page
    .waitForFunction(
      () => {
        const feed = document.querySelector('[role="feed"]');
        if (!feed) return false;
        const hasPostLinks =
          feed.querySelectorAll('a[href*="/posts/"], a[href*="/permalink/"], a[href*="story_fbid="]').length > 0;
        const hasMessages =
          feed.querySelectorAll(
            '[data-ad-rendering-role="story_message"], [data-ad-preview="message"], [data-ad-comet-preview="message"]'
          ).length > 0;
        const dirAuto = feed.querySelectorAll('div[dir="auto"]').length;
        return hasPostLinks || hasMessages || dirAuto >= 8;
      },
      { timeout: 20000 }
    )
    .catch(() => {});
}

export async function debugSingleGroup(groupUrl) {
  const rawCookies = (await getSetting('fb_cookies_json')) || config.fbCookiesJson;
  const cookies = parseCookiesInput(rawCookies);
  if (!cookies.length) {
    throw new AuthRequiredError('No Facebook cookies configured.');
  }

  let browser = null;
  try {
    browser = await chromium.launch({
      headless: config.headless,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    const context = await browser.newContext({
      viewport: { width: 1366, height: 900 },
      locale: 'en-US',
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    });
    await context.addCookies(cookies);
    const page = await context.newPage();

    const targetUrl = groupUrl.includes('?') ? groupUrl : `${groupUrl}?sorting_setting=CHRONOLOGICAL`;
    await page.goto(targetUrl, { waitUntil: 'load', timeout: 45000 }).catch(() => {});
    await sleep(6000);
    await page.mouse.wheel(0, 1500);
    await sleep(4000);
    await page.mouse.wheel(0, 1500);
    await sleep(3000);

    const domInfo = await page.evaluate(() => {
      const articles = Array.from(document.querySelectorAll('[role="article"]'));
      const feedChildren = Array.from(document.querySelectorAll('[role="feed"] > div'));
      return {
        title: document.title,
        finalUrl: window.location.href,
        feedCount: document.querySelectorAll('[role="feed"]').length,
        feedChildrenCount: feedChildren.length,
        articleCount: articles.length,
        dirAutoCount: document.querySelectorAll('div[dir="auto"]').length,
        spanDirAutoCount: document.querySelectorAll('span[dir="auto"]').length,
        sampleArticles: articles.slice(0, 3).map((a) => (a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 260)),
        sampleFeedChildren: feedChildren.slice(0, 4).map((c) => (c.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 260)),
      };
    });

    const extracted = await extractPostsFromPage(page, groupUrl, 10);
    return { domInfo, extractedCount: extracted.length, sampleExtracted: extracted.slice(0, 3) };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

export async function runFetchCycle({ onProgress } = {}) {
  const groups = await getEnabledGroups();
  if (!groups.length) {
    return {
      status: 'success',
      groupsChecked: 0,
      postsScanned: 0,
      newLeads: 0,
      message: 'No enabled groups configured yet.',
    };
  }

  const playwrightGroups = groups.filter((g) => (g.source_mode || 'playwright') === 'playwright');
  const apifyGroups = groups.filter((g) => g.source_mode === 'apify');

  let groupsChecked = 0;
  let postsScanned = 0;
  let newLeads = 0;
  let rawPostsFound = 0;
  let skippedNoNumber = 0;
  let skippedTooOld = 0;
  let duplicates = 0;

  // 1. Fetch public groups configured for Apify (no personal FB account needed)
  if (apifyGroups.length) {
    const apifyRes = await fetchApifyGroups(apifyGroups, { onProgress });
    groupsChecked += apifyRes.groupsChecked;
    postsScanned += apifyRes.postsScanned;
    newLeads += apifyRes.newLeads;
  }

  if (!playwrightGroups.length) {
    return {
      status: 'success',
      groupsChecked,
      postsScanned,
      newLeads,
      message: apifyGroups.length ? null : 'All enabled groups are set to Extension-only mode.',
    };
  }

  // 2. Fetch groups configured for Playwright (cookies)
  const rawCookies = (await getSetting('fb_cookies_json')) || config.fbCookiesJson;
  const cookies = parseCookiesInput(rawCookies);
  if (!cookies.length) {
    throw new AuthRequiredError('No Facebook cookies configured. Add FB_COOKIES_JSON or paste cookies in Settings.');
  }

  let browser = null;

  try {
    browser = await chromium.launch({
      headless: config.headless,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });

    const context = await browser.newContext({
      viewport: { width: 1366, height: 900 },
      locale: 'en-US',
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    });

    await context.addCookies(cookies);
    const page = await context.newPage();

    for (let i = 0; i < playwrightGroups.length; i += 1) {
      const group = playwrightGroups[i];
      try {
        const targetUrl = group.url.includes('?')
          ? group.url
          : `${group.url}?sorting_setting=CHRONOLOGICAL`;

        onProgress?.(`[Playwright] Checking group: ${group.name}`);
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await waitForFeedHydration(page);
        await sleep(randomBetween(1500, 2500));

        const authIssue = await detectAuthGate(page);
        if (authIssue) {
          await notifyAuthRequired(authIssue);
          throw new AuthRequiredError(authIssue);
        }

        // Scroll to load recent posts (previous 24h)
        for (let s = 0; s < 5; s += 1) {
          await page.mouse.wheel(0, 1400);
          await sleep(randomBetween(1800, 2800));
        }

        const posts = await extractPostsFromPage(page, group.url, config.maxPostsPerGroup);
        rawPostsFound += posts.length;
        const ingested = await ingestPosts({ posts, group, source: 'playwright' });

        groupsChecked += 1;
        postsScanned += ingested.postsScanned;
        newLeads += ingested.newLeads;
        skippedNoNumber += ingested.skippedNoNumber || 0;
        skippedTooOld += ingested.skippedTooOld || 0;
        duplicates += ingested.duplicates || 0;
        await updateGroupCheck(group.id, null);

        // Polite delay between groups
        if (i + 1 < playwrightGroups.length) {
          await sleep(randomBetween(4000, 7000));
        }
      } catch (err) {
        if (err instanceof AuthRequiredError) {
          throw err;
        }
        console.error(`[Fetcher] Error checking group "${group.name}":`, err.message);
        await updateGroupCheck(group.id, err.message);
      }
    }

    return {
      status: 'success',
      groupsChecked,
      postsScanned,
      newLeads,
      rawPostsFound,
      skippedNoNumber,
      skippedTooOld,
      duplicates,
      message: `Raw posts: ${rawPostsFound} | Skipped (no phone): ${skippedNoNumber} | Skipped (>24h): ${skippedTooOld} | Duplicates: ${duplicates}`,
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
