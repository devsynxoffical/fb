import { config } from './config.js';
import { getSetting } from './db.js';

const SYSTEM_PROMPT = `You are a B2B lead qualification assistant monitoring Facebook groups (in English, Arabic, French, and other languages).
Analyze the given Facebook group post and determine if the author is a BUYER looking to hire/pay for a service (web development, mobile app, design, SEO, marketing, AI/automation, SaaS, software, etc.) OR a SELLER promoting their own services / spam / discussion / job seeker looking for a full-time job.

Return ONLY valid JSON with these exact keys:
{
  "is_buyer": boolean,
  "intent_score": integer (0 to 100; 80+ = clear urgent buyer looking to hire, 50-79 = likely buyer, 0-49 = seller/spam/unclear),
  "language": string (ISO code like "en", "ar", "fr", "mixed"),
  "category": string (one of: "website", "mobile_app", "ecommerce", "seo_marketing", "ui_ux", "ai_automation", "custom_software", "general"),
  "summary": string (1 short sentence in English summarizing what they need),
  "contact_info": string or null (any phone, WhatsApp, email, or website mentioned),
  "suggested_reply": string (short, natural, non-spammy 1-2 sentence reply in the SAME language as the post)
}`;

export function normalizeArabicDigits(text) {
  return String(text || '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

export function extractPhoneNumbers(text) {
  if (!text) return [];
  const normalized = normalizeArabicDigits(text);
  const found = new Set();

  // wa.me / api.whatsapp.com links
  const waLinks = normalized.match(/https?:\/\/(?:wa\.me|api\.whatsapp\.com)\/[^\s]+/gi) || [];
  for (const w of waLinks) found.add(w);

  // Strip URLs so numeric IDs inside Facebook URLs don't falsely match as phone numbers
  const textWithoutUrls = normalized.replace(/https?:\/\/[^\s]+/gi, ' ');

  // Phone / WhatsApp numbers (international +CC..., 00CC..., or local 8-15 digits with spaces/dashes/parens)
  const candidates = textWithoutUrls.match(/(?:\+|00)?\d[\d\s\-().]{6,18}\d/g) || [];
  for (const raw of candidates) {
    const cleaned = raw.trim();
    // Skip date-like strings (e.g. 2026-12-06 or 06/12/2026)
    if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(cleaned)) continue;
    if (/^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/.test(cleaned)) continue;

    const digitsOnly = cleaned.replace(/\D/g, '');
    // Reject obvious years/sequences or too short/too long
    if (digitsOnly.length < 8 || digitsOnly.length > 15) continue;
    // Reject repeated single digit like 00000000 or 11111111
    if (/^(\d)\1+$/.test(digitsOnly)) continue;

    found.add(cleaned);
  }

  return Array.from(found);
}

export function extractContactInfo(text) {
  if (!text) return null;
  const found = new Set(extractPhoneNumbers(text));

  // Emails
  const emails = String(text).match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
  for (const e of emails) found.add(e);

  return found.size ? Array.from(found).join(', ') : null;
}

export function detectLanguage(text) {
  if (/[\u0600-\u06FF]/.test(text)) return 'ar';
  if (/\b(bonjour|cherche|besoin|développeur|site web|application|prestataire)\b/i.test(text)) return 'fr';
  return 'en';
}

export function classifyWithRules(postText) {
  const text = String(postText || '').trim();
  const lower = text.toLowerCase();
  const language = detectLanguage(text);
  const contactInfo = extractContactInfo(text);

  // Strong buyer intent patterns (EN, AR, FR)
  const buyerPatterns = [
    /\b(need|looking for|hiring|want|seeking|require|searching for)\b.{0,40}\b(web|website|developer|dev|builder|designer|app|mobile|shopify|wordpress|webflow|seo|agency|freelancer|programmer|coder|fullstack|full stack|backend|frontend|ui\/ux|bot|automation|saas)\b/i,
    /\b(who can build|anyone can build|can someone build|recommend a|recommendations for)\b.{0,40}\b(website|web|app|store|shop|landing page|developer)\b/i,
    /\bneed\s+(a\s+)?(web|website|app|developer|designer|builder|landing page|ecommerce)\b/i,
    /(مطلوب|ابحث عن|أبحث عن|بدي|أحتاج|احتاج|محتاج|عايز|عاوز|نبحث عن|ابغى|أبغى).{0,35}(مبرمج|مطور|مصمم|موقع|تطبيق|متجر|شركة برمجة|ووردبريس|فريلانسر)/,
    /(cherche|recherche|besoin d'un|besoin de).{0,35}(développeur|developpeur|site web|application|freelance|agence|designer)/i,
  ];

  // Strong seller / self-promo patterns (EN, AR, FR)
  const sellerPatterns = [
    /\b(i am a|i'm a|we are a|we build|i build|i design|i offer|we offer|my portfolio|dm me for|contact me for|hire me|available for work|open for projects|years of experience|affordable price|get your website)\b/i,
    /(أنا مبرمج|انا مبرمج|نقدم خدمات|تصميم مواقع|برمجة تطبيقات|تواصل معي لتصميم|متاح للعمل|أعمالي|سابقة أعمال)/,
    /(je suis développeur|je propose mes services|création de site|contactez-moi pour)/i,
  ];

  let score = 20;
  let buyerHits = 0;
  let sellerHits = 0;

  for (const re of buyerPatterns) {
    if (re.test(text)) buyerHits += 1;
  }
  for (const re of sellerPatterns) {
    if (re.test(text)) sellerHits += 1;
  }

  if (buyerHits > 0) score += 45 + Math.min(20, (buyerHits - 1) * 15);
  if (contactInfo && buyerHits > 0) score += 15;
  if (/\b(budget|urgent|asap|paid|price|quote|السعر|عاجل|ميزانية|واتس|whatsapp)\b/i.test(text) && buyerHits > 0) {
    score += 10;
  }
  if (sellerHits > 0) score -= 45 * sellerHits;

  score = Math.max(0, Math.min(100, score));
  const isBuyer = buyerHits > 0 && score >= 45;

  let category = 'general';
  if (/\b(shopify|woocommerce|ecommerce|e-commerce|store)\b|متجر/i.test(text)) category = 'ecommerce';
  else if (/\b(mobile|ios|android|flutter|react native)\b|تطبيق/i.test(text)) category = 'mobile_app';
  else if (/\b(seo|google ads|marketing)\b|تسويق/i.test(text)) category = 'seo_marketing';
  else if (/\b(ai|automation|n8n|chatbot|agent)\b|ذكاء اصطناعي/i.test(text)) category = 'ai_automation';
  else if (/\b(ui|ux|ui\/ux|figma|logo|design|designer)\b|مصمم|تصميم/i.test(text)) category = 'ui_ux';
  else if (/\b(web|website|webflow|wordpress|landing page)\b|موقع|مبرمج/i.test(text)) category = 'website';

  const snippet = text.replace(/\s+/g, ' ').slice(0, 140);
  const summary = isBuyer
    ? `Potential ${category.replace('_', ' ')} lead: "${snippet}${text.length > 140 ? '...' : ''}"`
    : `Not a buyer lead: "${snippet}${text.length > 140 ? '...' : ''}"`;

  const suggestedReply =
    language === 'ar'
      ? 'مرحباً، لدينا خبرة قوية في تنفيذ مشاريع مشابهة بجودة عالية وسرعة في التسليم. يسعدني مشاركة نماذج أعمالنا ومناقشة التفاصيل معك.'
      : language === 'fr'
        ? 'Bonjour, nous avons une solide expérience sur ce type de projet. Je serais ravi de discuter de vos besoins et de vous partager quelques réalisations.'
        : "Hi! We specialize in building this and can share relevant live examples right away. Happy to jump on a quick chat or send over a rough timeline and estimate.";

  return {
    is_buyer: isBuyer,
    intent_score: score,
    language,
    category,
    summary,
    contact_info: contactInfo,
    suggested_reply: suggestedReply,
    classifier: 'rules',
  };
}

function parseJsonResponse(raw) {
  const cleaned = String(raw || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

async function classifyWithGemini(postText, apiKey) {
  const model = config.geminiModel || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: `Post:\n${postText}` }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini API ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  const parsed = parseJsonResponse(text);
  return { ...parsed, classifier: `gemini:${model}` };
}

async function classifyWithOpenAI(postText, apiKey) {
  const model = config.openaiModel || 'gpt-4o-mini';
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: `Post:\n${postText}` },
      ],
    }),
  });

  if (!res.ok) {
    throw new Error(`OpenAI API ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content;
  const parsed = parseJsonResponse(text);
  return { ...parsed, classifier: `openai:${model}` };
}

export async function classifyPost(postText) {
  const trimmed = String(postText || '').trim();
  if (trimmed.length < 8) {
    return {
      is_buyer: false,
      intent_score: 0,
      language: 'unknown',
      category: 'general',
      summary: 'Post too short to classify',
      contact_info: null,
      suggested_reply: null,
      classifier: 'skip',
    };
  }

  const geminiKey = (await getSetting('gemini_api_key')) || config.geminiApiKey;
  const openaiKey = (await getSetting('openai_api_key')) || config.openaiApiKey;

  try {
    if (geminiKey) {
      const result = await classifyWithGemini(trimmed, geminiKey);
      return normalizeClassification(result, trimmed);
    }
    if (openaiKey) {
      const result = await classifyWithOpenAI(trimmed, openaiKey);
      return normalizeClassification(result, trimmed);
    }
  } catch (err) {
    console.warn(`[Classifier] AI call failed, falling back to rules: ${err.message}`);
  }

  return classifyWithRules(trimmed);
}

function normalizeClassification(result, originalText) {
  const fallbackContact = extractContactInfo(originalText);
  return {
    is_buyer: Boolean(result.is_buyer),
    intent_score: Math.max(0, Math.min(100, Number(result.intent_score) || 0)),
    language: String(result.language || detectLanguage(originalText)),
    category: String(result.category || 'general'),
    summary: String(result.summary || '').slice(0, 400),
    contact_info: result.contact_info || fallbackContact || null,
    suggested_reply: result.suggested_reply ? String(result.suggested_reply) : null,
    classifier: result.classifier || 'ai',
  };
}
