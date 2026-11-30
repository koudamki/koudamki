// Proxy to Groq. Two modes:
//   1. The request carries the visitor's own key in body.apiKey (vapt.html).
//   2. No key in the request: the server uses GROQ_API_KEY (the ML Solver page).
// Limits below keep a public endpoint from being abused or leaking details.

const MODELS = new Set([
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
  'gemma2-9b-it',
  'deepseek-r1-distill-llama-70b'
]);
const ROLES = new Set(['system', 'user', 'assistant']);
const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 30000;
const MAX_TOTAL_CHARS = 100000;
const MAX_TOKENS_CAP = 4096;
const KEY_RE = /^gsk_[A-Za-z0-9]{20,100}$/;
const WINDOW_MS = 60 * 1000;
const LIMIT_SERVER_KEY = 20;   // requests per minute per IP when the owner's key pays
const LIMIT_OWN_KEY = 60;
const hits = new Map();        // best effort: per warm serverless instance only

function bad(res, status, error) {
  return res.status(status).json({ error });
}

function limited(ip, max) {
  const now = Date.now();
  let rec = hits.get(ip);
  if (!rec || now - rec.t > WINDOW_MS) rec = { n: 0, t: now };
  rec.n++;
  hits.set(ip, rec);
  if (hits.size > 2000) hits.delete(hits.keys().next().value);
  return rec.n > max;
}

function sameSite(req) {
  const origin = req.headers.origin;
  if (!origin) return true;                       // non-browser client or same-origin GET-style fetch
  let host;
  try { host = new URL(origin).host; } catch { return false; }
  if (host === req.headers.host) return true;
  return (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean).includes(origin);
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return bad(res, 405, 'Method not allowed');
  }
  if (!sameSite(req) || req.headers['sec-fetch-site'] === 'cross-site') {
    return bad(res, 403, 'Cross-site requests are not allowed.');
  }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(res, 400, 'Send a JSON object.');

  const ownKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (ownKey && !KEY_RE.test(ownKey)) return bad(res, 400, 'That does not look like a Groq API key.');
  const apiKey = ownKey || process.env.GROQ_API_KEY;
  if (!apiKey) {
    console.error('GROQ_API_KEY is not set');
    return bad(res, 500, 'The server is not configured.');
  }

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (limited(ip, ownKey ? LIMIT_OWN_KEY : LIMIT_SERVER_KEY)) {
    res.setHeader('Retry-After', '60');
    return bad(res, 429, 'Too many requests. Wait a minute and try again.');
  }

  const messages = body.messages;
  if (!Array.isArray(messages) || !messages.length) return bad(res, 400, 'No messages provided.');
  if (messages.length > MAX_MESSAGES) return bad(res, 400, `Too many messages (limit ${MAX_MESSAGES}).`);
  let total = 0;
  for (const m of messages) {
    if (!m || typeof m !== 'object' || !ROLES.has(m.role) || typeof m.content !== 'string') {
      return bad(res, 400, 'Each message needs a role (system, user or assistant) and text content.');
    }
    if (m.content.length > MAX_MESSAGE_CHARS) return bad(res, 400, 'A message is too long.');
    total += m.content.length;
  }
  if (typeof body.system === 'string') total += body.system.length;
  if (total > MAX_TOTAL_CHARS) return bad(res, 400, 'The conversation is too long.');

  const model = typeof body.model === 'string' ? body.model : (process.env.GROQ_MODEL || 'llama-3.3-70b-versatile');
  if (!MODELS.has(model)) return bad(res, 400, 'That model is not available.');

  const system = typeof body.system === 'string' && body.system ? body.system.slice(0, MAX_MESSAGE_CHARS) : undefined;
  const stream = body.stream === true;
  const max_tokens = Number.isFinite(body.max_tokens) ? Math.min(Math.max(Math.floor(body.max_tokens), 1), MAX_TOKENS_CAP) : 2048;
  const temperature = Number.isFinite(body.temperature) ? Math.min(Math.max(body.temperature, 0), 1.5) : 0.7;
  const groqMessages = (system ? [{ role: 'system', content: system }] : []).concat(
    messages.map(m => ({ role: m.role, content: m.content }))
  );

  try {
    const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages: groqMessages, stream, max_tokens, temperature }),
      signal: AbortSignal.timeout(60000)
    });

    if (!groqRes.ok) {
      console.error('Groq returned', groqRes.status);
      if (groqRes.status === 401 && ownKey) return bad(res, 401, 'Groq rejected that API key.');
      if (groqRes.status === 429) return bad(res, 429, 'The AI service is busy. Try again shortly.');
      return bad(res, 502, 'The AI service returned an error.');
    }

    if (stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      const reader = groqRes.body.getReader();
      const decoder = new TextDecoder();
      res.on('close', () => { reader.cancel().catch(() => {}); });   // stop paying for tokens nobody reads
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(decoder.decode(value, { stream: true }));
        }
      } catch { /* client left or upstream dropped */ } finally { res.end(); }
      return;
    }

    return res.status(200).json(await groqRes.json());
  } catch (error) {
    console.error('chat proxy error:', error && error.name);
    return bad(res, 504, 'The AI service did not respond in time.');
  }
};
