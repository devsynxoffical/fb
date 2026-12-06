# FB Group Lead Flow

Automated Facebook Group lead fetcher, multilingual AI lead classifier (English, Arabic, French), PostgreSQL/SQLite database, instant Telegram/Webhook alerts, and web dashboard — ready to deploy on **Railway**.

## All 3 Collection Approaches Supported
All 3 approaches feed into the **same pipeline**: deduplication → multilingual AI/rule classifier (English, Arabic, French) → PostgreSQL/SQLite database → Telegram/Webhook alerts → Web Dashboard. You can mix and match per group!

1. **Approach 1 — Chrome Extension (`extension/`):**
   - Load `/extension` as an unpacked extension in `chrome://extensions` (Developer Mode ON).
   - Set your Railway URL (e.g. `https://your-app.up.railway.app`) and optional `INGEST_API_KEY`.
   - Click **Scan Open FB Group Now** or enable **Auto-capture** while browsing Facebook groups. Safest option (uses your real Chrome browser & IP).
2. **Approach 2 — Playwright Headless Worker (`src/fetcher.js`):**
   - Runs 24/7 on Railway on a cron schedule (default every 10 minutes) using exported session cookies (`npm run login`).
   - Supports both **Public & Private** groups you joined. Pauses cleanly and alerts you if Facebook asks to re-login.
3. **Approach 3 — Apify Public Group Scraper (`src/apify.js`):**
   - Zero personal Facebook account required for **Public** groups.
   - Set `APIFY_API_TOKEN` and switch any public group's mode to **Apify** in the Dashboard, OR point an Apify Actor webhook directly to `POST https://your-app.up.railway.app/api/ingest/apify`.

---

## Quick Start (Local)

```bash
npm install
npx playwright install chromium
cp .env.example .env
npm start
```

Open `http://localhost:3000`.

### Export Your Facebook Session Cookies
Use a **dedicated secondary Facebook account** that has joined your target groups:

```bash
npm run login
```

1. Log in manually in the Chromium window that opens.
2. Press **ENTER** in your terminal once Facebook loads.
3. Copy the printed base64 string (or `fb-cookies.json`) and paste it into:
   - **Dashboard → Settings & Auth → FB Cookies**, or
   - Railway environment variable `FB_COOKIES_JSON`.

---

## Deploy to Railway

1. Deploy this folder to Railway:
   ```bash
   railway up
   ```
2. Add a **PostgreSQL** database to the same Railway project:
   ```bash
   railway add --database postgres --json
   ```
   Link `DATABASE_URL` from the Postgres service to your app service (Railway's `${{Postgres.DATABASE_URL}}`).
3. Set environment variables on your Railway app service:
   - `FB_COOKIES_JSON` — base64 cookie string from `npm run login`
   - `DASHBOARD_PASSWORD` — protects your public dashboard URL
   - `GEMINI_API_KEY` *(recommended)* — for accurate multilingual AI lead classification
   - `TELEGRAM_BOT_TOKEN` & `TELEGRAM_CHAT_ID` *(optional)* — instant Telegram lead alerts
   - `WEBHOOK_URL` *(optional)* — Slack / Discord / n8n / Make / WhatsApp bridge
   - `POLL_INTERVAL_MINUTES` — default `10` (keep >= 5–10 min for account safety)
4. Generate a public domain in Railway, open your dashboard, add your Facebook Group URLs under **Groups**, and click **Run Scan Now**.
