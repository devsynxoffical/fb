import { config } from './config.js';
import { getSetting } from './db.js';

async function getAlertConfig() {
  const [tgToken, tgChat, webhook] = await Promise.all([
    getSetting('telegram_bot_token'),
    getSetting('telegram_chat_id'),
    getSetting('webhook_url'),
  ]);

  return {
    telegramBotToken: tgToken || config.telegramBotToken,
    telegramChatId: tgChat || config.telegramChatId,
    webhookUrl: webhook || config.webhookUrl,
  };
}

export async function notifyNewLead(lead) {
  const { telegramBotToken, telegramChatId, webhookUrl } = await getAlertConfig();
  const tasks = [];

  if (telegramBotToken && telegramChatId) {
    const lines = [
      `🔥 *New FB Group Lead* (Score: ${lead.intent_score}/100)`,
      `*Group:* ${escapeMd(lead.group_name || 'Unknown')}`,
      `*Author:* ${escapeMd(lead.author_name || 'Unknown')}`,
      `*Category:* ${escapeMd(lead.category || 'general')} | *Lang:* ${escapeMd(lead.language || 'en')}`,
      lead.contact_info ? `*Contact:* \`${escapeMd(lead.contact_info)}\`` : null,
      '',
      `*Summary:* ${escapeMd(lead.summary || '')}`,
      '',
      `*Post:* ${escapeMd((lead.post_text || '').slice(0, 350))}`,
      lead.post_url ? `\n[Open Facebook Post](${lead.post_url})` : null,
    ].filter(Boolean);

    tasks.push(sendTelegram(telegramBotToken, telegramChatId, lines.join('\n')));
  }

  if (webhookUrl) {
    tasks.push(
      fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'new_lead',
          lead,
          text: `New FB Lead (${lead.intent_score}/100) in ${lead.group_name}: ${lead.summary} ${lead.post_url || ''}`,
        }),
      })
    );
  }

  const results = await Promise.allSettled(tasks);
  for (const r of results) {
    if (r.status === 'rejected') {
      console.warn('[Notifier] Failed to deliver alert:', r.reason?.message || r.reason);
    }
  }
}

export async function notifyAuthRequired(reason) {
  const { telegramBotToken, telegramChatId, webhookUrl } = await getAlertConfig();
  const message = `⚠️ FB Lead Flow paused: Facebook session needs manual re-login (${reason}). Run \`npm run login\` locally and update FB_COOKIES_JSON or paste cookies in Dashboard Settings.`;

  const tasks = [];
  if (telegramBotToken && telegramChatId) {
    tasks.push(sendTelegram(telegramBotToken, telegramChatId, message, false));
  }
  if (webhookUrl) {
    tasks.push(
      fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'auth_required', reason, text: message }),
      })
    );
  }
  await Promise.allSettled(tasks);
}

export async function sendTestNotification() {
  const { telegramBotToken, telegramChatId, webhookUrl } = await getAlertConfig();
  const sent = [];

  if (telegramBotToken && telegramChatId) {
    await sendTelegram(telegramBotToken, telegramChatId, '✅ FB Lead Flow test alert is working!', false);
    sent.push('telegram');
  }
  if (webhookUrl) {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'test', text: '✅ FB Lead Flow test alert is working!' }),
    });
    if (!res.ok) throw new Error(`Webhook returned ${res.status}`);
    sent.push('webhook');
  }
  return sent;
}

async function sendTelegram(token, chatId, text, markdown = true) {
  const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: markdown ? 'Markdown' : undefined,
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) {
    throw new Error(`Telegram API ${res.status}: ${await res.text()}`);
  }
}

function escapeMd(str) {
  return String(str || '').replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}
