import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Use a temporary SQLite DB for tests
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-lead-flow-test-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATABASE_URL = '';
process.env.WORKER_ENABLED = 'false';

const { classifyWithRules, extractPhoneNumbers } = await import('../src/classifier.js');
const { parsePostAgeHours } = await import('../src/ingest.js');
const { parseCookiesInput, computePostHash } = await import('../src/fetcher.js');
const { initDb, closeDb, addGroup, listGroups, insertLead, listLeads, getStats } = await import('../src/db.js');
const { createApp } = await import('../src/server.js');

test('classifier detects English buyer post', () => {
  const res = classifyWithRules('Need web builder for my small business website asap');
  assert.equal(res.is_buyer, true);
  assert.ok(res.intent_score >= 60);
  assert.equal(res.language, 'en');
  assert.equal(res.category, 'website');
});

test('classifier detects Arabic buyer post and extracts WhatsApp number', () => {
  const arabicPost = `مرحبا جميعا مطلوب مبرمج
بدي مبرمج محترف يعمل تطبيق عرض منتجات واسعار وجودة
السعر مو مهم مقابل السرعة والدقة
التواصل واتس
0781802013`;
  const res = classifyWithRules(arabicPost);
  assert.equal(res.is_buyer, true);
  assert.ok(res.intent_score >= 70);
  assert.equal(res.language, 'ar');
  assert.equal(res.category, 'mobile_app');
  assert.equal(res.contact_info, '0781802013');
});

test('classifier rejects freelancer self-promotion', () => {
  const sellerPost = 'I am a fullstack web developer with 5 years of experience. DM me for website design and affordable price! Check my portfolio.';
  const res = classifyWithRules(sellerPost);
  assert.equal(res.is_buyer, false);
  assert.ok(res.intent_score < 45);
});

test('phone extractor handles Arabic-Indic digits, wa.me, and ignores dates', () => {
  assert.deepEqual(extractPhoneNumbers('التواصل واتس ٠٧٨١٨٠٢٠١٣'), ['0781802013']);
  assert.deepEqual(extractPhoneNumbers('DM on https://wa.me/923001234567 asap'), ['https://wa.me/923001234567']);
  assert.deepEqual(extractPhoneNumbers('Need a website by 2026-12-06, budget $500'), []);
  assert.deepEqual(extractPhoneNumbers('Call +92 300 1234567 for details'), ['+92 300 1234567']);
});

test('24-hour post age parser handles EN, AR, FR, and ISO timestamps', () => {
  const now = Date.parse('2026-12-06T18:00:00Z');
  assert.equal(parsePostAgeHours('Just now', now), 0);
  assert.equal(parsePostAgeHours('23h', now), 23);
  assert.equal(parsePostAgeHours('17 hours ago', now), 17);
  assert.equal(parsePostAgeHours('2d', now), 48);
  assert.equal(parsePostAgeHours('١٧ س', now), 17);
  assert.equal(parsePostAgeHours('3 أيام', now), 72);
  assert.equal(parsePostAgeHours('5 h', now), 5);
  assert.equal(parsePostAgeHours('2 j', now), 48);
  assert.equal(Math.round(parsePostAgeHours('2026-12-06T12:00:00Z', now)), 6);
  assert.equal(Math.round(parsePostAgeHours('2026-12-04T12:00:00Z', now)), 54);
});

test('cookie parser handles JSON and base64 formats', () => {
  const sample = [
    { name: 'c_user', value: '100001', domain: '.facebook.com', sameSite: 'no_restriction', expirationDate: 1999999999 },
    { name: 'xs', value: 'token123', domain: '.facebook.com', sameSite: 'lax' },
  ];
  const fromJson = parseCookiesInput(JSON.stringify(sample));
  assert.equal(fromJson.length, 2);
  assert.equal(fromJson[0].sameSite, 'None');
  assert.equal(fromJson[1].sameSite, 'Lax');

  const b64 = Buffer.from(JSON.stringify(sample)).toString('base64');
  const fromB64 = parseCookiesInput(b64);
  assert.equal(fromB64.length, 2);
  assert.equal(fromB64[0].name, 'c_user');
});

test('database and Express API end-to-end flow', async () => {
  await initDb();

  const group = await addGroup({
    name: 'Web Developer',
    url: 'https://www.facebook.com/groups/503614587414188/',
  });
  assert.equal(group.url, 'https://www.facebook.com/groups/503614587414188');

  const groups = await listGroups();
  assert.equal(groups.length, 1);

  const hash = computePostHash({
    postUrl: 'https://www.facebook.com/groups/503614587414188/posts/123456',
    groupUrl: group.url,
    authorName: 'Ali Abdullah',
    postText: 'Need web builder',
  });

  const lead1 = await insertLead({
    post_hash: hash,
    post_url: 'https://www.facebook.com/groups/503614587414188/posts/123456',
    group_id: group.id,
    group_name: group.name,
    author_name: 'Ali Abdullah',
    post_text: 'Need web builder',
    language: 'en',
    is_buyer: true,
    intent_score: 85,
    category: 'website',
    summary: 'Looking for a web builder',
  });
  assert.ok(lead1);

  // Duplicate hash should be ignored
  const dup = await insertLead({
    post_hash: hash,
    post_text: 'Need web builder',
    is_buyer: true,
    intent_score: 85,
  });
  assert.equal(dup, null);

  const leads = await listLeads({ onlyBuyers: true });
  assert.equal(leads.length, 1);

  const stats = await getStats();
  assert.equal(stats.totalBuyers, 1);
  assert.equal(stats.newLeads, 1);

  // Test HTTP endpoints
  const app = createApp();
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.dbMode, 'sqlite');

    const classifyRes = await fetch(`${baseUrl}/api/leads/test-classify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        post_text: 'Looking for a Shopify developer urgently, whatsapp +15551234567',
        save: true,
      }),
    });
    assert.equal(classifyRes.status, 200);
    const classified = await classifyRes.json();
    assert.equal(classified.classification.is_buyer, true);
    assert.equal(classified.classification.category, 'ecommerce');
    assert.equal(classified.lead.contact_info, '+15551234567');

    // Approach 1: Chrome Extension ingest endpoint (Numbers-Only filter is ON by default)
    const extRes = await fetch(`${baseUrl}/api/ingest/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group_name: 'Webflow Designers & Developers',
        group_url: 'https://www.facebook.com/groups/webflowdesigners',
        posts: [
          {
            author_name: 'Sarah K',
            post_text: 'Looking for a Webflow developer to rebuild our agency website this week, whatsapp +1 555-234-5678!',
            post_url: 'https://www.facebook.com/groups/webflowdesigners/posts/999',
          },
          {
            author_name: 'No Number Buyer',
            post_text: 'Need a website built asap, please comment below!',
            post_url: 'https://www.facebook.com/groups/webflowdesigners/posts/998',
          },
          {
            author_name: 'Old Post Buyer',
            post_text: 'Need a website built asap, call +1 555-999-8888!',
            post_url: 'https://www.facebook.com/groups/webflowdesigners/posts/997',
            raw_timestamp: '3d',
          },
          {
            author_name: 'Spam Bot',
            post_text: 'I am a web developer available for hire, DM me for website! WhatsApp 03001234567',
            post_url: 'https://www.facebook.com/groups/webflowdesigners/posts/1000',
          },
        ],
      }),
    });
    assert.equal(extRes.status, 200);
    const extData = await extRes.json();
    assert.equal(extData.source, 'extension');
    assert.equal(extData.skippedNoNumber, 1);
    assert.equal(extData.skippedTooOld, 1);
    assert.equal(extData.postsScanned, 2);
    assert.equal(extData.newLeads, 1);

    // Bulk group import endpoint
    const bulkRes = await fetch(`${baseUrl}/api/groups/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        urls: [
          'https://www.facebook.com/groups/software.dev.ph',
          'https://www.facebook.com/groups/JoDevelopersGuild',
        ],
        source_mode: 'playwright',
      }),
    });
    assert.equal(bulkRes.status, 201);
    const bulkData = await bulkRes.json();
    assert.equal(bulkData.addedCount, 2);

    // Approach 3: Apify Webhook ingest endpoint
    const apifyRes = await fetch(`${baseUrl}/api/ingest/apify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        {
          text: 'Need a mobile app developer for iOS and Android delivery app, WhatsApp 0781802013',
          url: 'https://www.facebook.com/groups/mobiledev/posts/777',
          user: { name: 'Omar H' },
          groupTitle: 'Mobile App Development',
        },
        {
          text: 'Need a developer, comment your portfolio (no phone number)',
          url: 'https://www.facebook.com/groups/mobiledev/posts/778',
          user: { name: 'No Phone' },
          groupTitle: 'Mobile App Development',
        },
      ]),
    });
    assert.equal(apifyRes.status, 200);
    const apifyData = await apifyRes.json();
    assert.equal(apifyData.source, 'apify');
    assert.equal(apifyData.skippedNoNumber, 1);
    assert.equal(apifyData.postsScanned, 1);
    assert.equal(apifyData.newLeads, 1);

    // Verify leads from all sources exist in DB with separate phone_number, post_text, post_url
    const allBuyerLeads = await listLeads({ onlyBuyers: true });
    const sources = new Set(allBuyerLeads.map((l) => l.source));
    assert.ok(sources.has('playwright'));
    assert.ok(sources.has('extension'));
    assert.ok(sources.has('apify'));
    const apifyLead = allBuyerLeads.find((l) => l.source === 'apify');
    assert.equal(apifyLead.phone_number, '0781802013');
    assert.equal(apifyLead.post_url, 'https://www.facebook.com/groups/mobiledev/posts/777');

    // Verify CSV export has separate Phone Number, Post, Post Link columns
    const csvRes = await fetch(`${baseUrl}/api/leads/export.csv?onlyBuyers=true`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.startsWith('Phone Number,Post,Post Link,'));
    assert.ok(csvText.includes('0781802013'));
    assert.ok(csvText.includes('https://www.facebook.com/groups/mobiledev/posts/777'));
  } finally {
    server.close();
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
