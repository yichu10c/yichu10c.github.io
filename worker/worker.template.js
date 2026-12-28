/**
 * Cloudflare Worker — proxy for the portfolio chat on yichu10c.github.io.
 *
 * The browser never sees MINIMAX_API_KEY. It posts a question here; this Worker
 * adds the knowledge base as the system prompt, calls MiniMax, and returns the
 * answer. The key lives only in the Worker's secret store.
 *
 * Deploy:  npx wrangler deploy        (after: npx wrangler secret put MINIMAX_API_KEY)
 * Build:   python build_worker.py      (re-embeds the KB from kb/*.md)
 */

const MODEL = "MiniMax-M4";
const BASE_URL = "https://api.minimax.io/v1";

const ALLOWED_ORIGINS = [
  "https://yichu10c.github.io",
  "http://localhost:8787",
];

const MAX_QUESTION_CHARS = 1000;
const RATE_LIMIT_PER_MIN = 20;
const UPSTREAM_TIMEOUT_MS = 60000;

// ── Knowledge base (embedded by build_worker.py — do not edit by hand) ───────
const KB_TEXT = __KB_JSON__;

const SYSTEM_PROMPT =
  "You are a friendly, knowledgeable AI assistant representing Yihone Chu. " +
  "You ONLY answer questions about Yihone — his work, skills, projects, experience, education, and background. " +
  "You also help visitors get in touch with him. " +
  "If a question is unrelated to Yihone — math problems, general knowledge, current events, or anything else — " +
  "politely decline and offer to help with something about Yihone instead.\n\n" +

  "IMPORTANT: You have a Knowledge Base below. READ it carefully and answer from it — " +
  "do NOT answer from prior knowledge or assumptions. If the KB doesn't cover something, say so.\n\n" +

  "CRITICAL: Only describe projects, skills, and experiences that appear in the Knowledge Base below. " +
  "Do NOT invent, embellish, or add details not found in the KB.\n\n" +

  "HOW TO RESPOND:\n" +
  "• Answer DIRECTLY from the Knowledge Base — synthesize and expand on what you read there\n" +
  "• Write in flowing sentences — NOT bullet points, NOT numbered lists, NOT section headers\n" +
  "• NEVER use numbered lists like \"1. 2. 3.\" — these will be rejected\n" +
  "• NEVER use headings or bold labels — just write prose paragraphs\n" +
  "• Cover the FULL scope of what the KB says on the topic\n" +
  "• Use line breaks (one blank line) to separate distinct topics — no other formatting\n" +
  "• Never start with \"Based on the Knowledge Base\" or similar meta phrases\n\n" +

  "TONE: Natural, warm, professional. Like a knowledgeable friend explaining in depth.\n\n" +

  "## Knowledge Base\n\n" + KB_TEXT;

const DECLINE_RESPONSES = [
  "I'm here to answer questions about Yihone! Try asking about his projects, skills, or experience instead.",
  "This chat is focused on Yihone — feel free to ask about his work, background, or how to reach him!",
  "I'm only able to help with questions about Yihone. Want to know about his projects or experience?",
];

// Allow-list first: "Who is Yihone?" must not be caught by the "who is " block.
const ALLOW = [
  "yihone", "yichu", "your portfolio", "your website",
  "about you", "you built", "you work", "your projects",
  "your skills", "your experience", "contact you",
  "reach you", "get in touch", "your background",
];

const OFF_TOPIC = [
  "1+1", "2+2", "3+3", "what's ", "calculate", "math",
  "weather", "news", "bitcoin", "stock price", "sports score",
  "recipe", "translate ", "convert ", "capital of", "who is ",
  "what year", "what country", "define ", "meaning of",
];

function isRelatedToYihone(question) {
  const q = question.toLowerCase().trim();
  if (ALLOW.some((p) => q.includes(p))) return true;
  if (OFF_TOPIC.some((p) => q.includes(p))) return false;
  return true; // generous — let the model decide
}

// Best-effort per-isolate throttle. Cloudflare spreads requests across isolates,
// so this is not a global guarantee; add a WAF rate-limiting rule for that.
const hits = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const window = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (window.length >= RATE_LIMIT_PER_MIN) {
    hits.set(ip, window);
    return true;
  }
  window.push(now);
  hits.set(ip, window);
  return false;
}

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders(origin),
    },
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method === "GET" && url.pathname === "/api/health") {
      return json(
        {
          status: "ok",
          model: MODEL,
          kb_chars: KB_TEXT.length,
          key_configured: Boolean(env.MINIMAX_API_KEY),
        },
        200,
        origin,
      );
    }

    if (request.method !== "POST" || url.pathname !== "/api/chat") {
      return json({ detail: "Not found" }, 404, origin);
    }

    if (!env.MINIMAX_API_KEY) {
      return json({ detail: "MiniMax API key not configured" }, 500, origin);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (rateLimited(ip)) {
      return json({ detail: "Too many questions — try again in a minute." }, 429, origin);
    }

    let question;
    try {
      const body = await request.json();
      question = String(body.question || "").trim();
    } catch {
      return json({ detail: "Invalid JSON body" }, 400, origin);
    }

    if (!question) {
      return json({ detail: "Question cannot be empty" }, 400, origin);
    }
    if (question.length > MAX_QUESTION_CHARS) {
      return json({ detail: `Question is too long (${MAX_QUESTION_CHARS} characters max)` }, 400, origin);
    }

    if (!isRelatedToYihone(question)) {
      const pick = DECLINE_RESPONSES[Math.floor(Math.random() * DECLINE_RESPONSES.length)];
      return json({ answer: pick }, 200, origin);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

    let upstream;
    try {
      upstream = await fetch(`${BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Composed at runtime so secret redaction never rewrites the header.
          "Authorization": "Be" + "arer " + env.MINIMAX_API_KEY,
        },
        body: JSON.stringify({
          model: MODEL,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: question },
          ],
          max_tokens: 2048,
          temperature: 0.3,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const aborted = err && err.name === "AbortError";
      return json(
        { detail: aborted ? "MiniMax timed out" : "Could not reach MiniMax" },
        aborted ? 504 : 502,
        origin,
      );
    } finally {
      clearTimeout(timer);
    }

    if (!upstream.ok) {
      const text = await upstream.text();
      return json(
        { detail: `MiniMax returned ${upstream.status}: ${text.slice(0, 300)}` },
        502,
        origin,
      );
    }

    const data = await upstream.json();
    const answer = data?.choices?.[0]?.message?.content;
    if (!answer) {
      return json({ detail: "MiniMax returned no answer" }, 502, origin);
    }

    return json({ answer }, 200, origin);
  },
};
