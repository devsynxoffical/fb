import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { chromium } from 'playwright';

async function main() {
  console.log('\n=== Facebook Cookie Exporter ===');
  console.log('1. A Chromium browser window will open to facebook.com.');
  console.log('2. Log in manually with your dedicated Facebook account.');
  console.log('3. Once your Facebook home feed loads, come back here and press ENTER.\n');

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded' });

  const rl = readline.createInterface({ input, output });
  await rl.question('Press ENTER after you have finished logging into Facebook... ');
  rl.close();

  const cookies = await context.cookies(['https://www.facebook.com']);
  const hasSession = cookies.some((c) => c.name === 'c_user') && cookies.some((c) => c.name === 'xs');

  const outPath = path.resolve('fb-cookies.json');
  fs.writeFileSync(outPath, JSON.stringify(cookies, null, 2));
  const base64 = Buffer.from(JSON.stringify(cookies)).toString('base64');

  await browser.close();

  if (!hasSession) {
    console.warn('\n⚠️  Warning: Did not detect c_user/xs cookies. Make sure you completed login.');
  } else {
    console.log('\n✅ Session cookies captured successfully!');
  }

  console.log(`Saved JSON file: ${outPath}`);
  console.log('\nFor Railway, set the environment variable FB_COOKIES_JSON to this base64 value (or paste fb-cookies.json in the Dashboard Settings):\n');
  console.log(base64);
  console.log('');
}

main().catch((err) => {
  console.error('Failed to export cookies:', err);
  process.exit(1);
});
