import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'planner-data.json');
const INDEX_FILE = path.join(__dirname, 'index.html');

// Minimal zero-dependency .env loader
function loadEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 8787);
const API_KEY = process.env.STEADYFLOW_API_KEY || '';
const AI_PROVIDER = (process.env.AI_PROVIDER || 'openai').toLowerCase();
const AI_API_KEY = process.env.AI_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || (AI_PROVIDER === 'gemini' ? 'gemini-2.5-flash' : AI_PROVIDER === 'anthropic' ? 'claude-3-5-sonnet-latest' : 'gpt-4o-mini');
const AI_BASE_URL = process.env.AI_BASE_URL || '';

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readStoredPayload() {
  ensureDataDir();
  if (!fs.existsSync(DATA_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeStoredPayload(payload) {
  ensureDataDir();
  fs.writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2), 'utf8');
}

function toMonthly(amount, cycle) {
  const n = Number(amount) || 0;
  if (cycle === 'yearly') return n / 12;
  if (cycle === 'quarterly') return n / 3;
  if (cycle === 'weekly') return (n * 52) / 12;
  return n;
}

function computeSummary(state) {
  const out = Array.isArray(state?.outgoings) ? state.outgoings : [];
  const cards = Array.isArray(state?.cards) ? state.cards : [];
  const inv = Array.isArray(state?.investments) ? state.investments.filter((i) => !i.purchased) : [];

  const sumScope = (list) => ({
    floor: Number(list.reduce((a, o) => a + toMonthly(o.floorAmount, o.cycle), 0).toFixed(2)),
    current: Number(list.reduce((a, o) => a + toMonthly(o.currentAmount, o.cycle), 0).toFixed(2)),
    ideal: Number(list.reduce((a, o) => a + toMonthly(o.idealAmount, o.cycle), 0).toFixed(2))
  });

  return {
    currency: state?.currency || '£',
    monthlyOutgoings: {
      all: sumScope(out),
      personal: sumScope(out.filter((o) => o.scope === 'personal')),
      business: sumScope(out.filter((o) => o.scope === 'business'))
    },
    byCard: cards.map((c) => {
      const linked = out.filter((o) => o.payMode === 'auto' && o.cardId === c.id);
      return {
        id: c.id,
        name: c.name,
        last4: c.last4,
        monthlyCurrent: Number(linked.reduce((a, o) => a + toMonthly(o.currentAmount, o.cycle), 0).toFixed(2)),
        count: linked.length
      };
    }),
    investmentsCount: inv.length
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key'
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 10 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function isAuthorized(req) {
  if (!API_KEY) return true;
  const xKey = req.headers['x-api-key'];
  const auth = req.headers['authorization'] || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return xKey === API_KEY || bearer === API_KEY;
}

async function handleAiChat({ prompt, system, context, model }) {
  if (AI_PROVIDER !== 'ollama' && !AI_API_KEY) {
    throw new Error('AI_API_KEY is not set in .env. Copy .env.example to .env and add your key.');
  }

  const chosenModel = model && model !== 'auto' ? model : AI_MODEL;
  const sysText = system || 'You are a calm, practical financial assistant helping manage business and personal costs.';
  const userText = context
    ? `Snapshot:\n${JSON.stringify(context, null, 2)}\n\nQuestion: ${prompt}`
    : prompt;

  if (AI_PROVIDER === 'gemini') {
    const base = AI_BASE_URL || `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosenModel)}:generateContent`;
    const url = `${base}${base.includes('?') ? '&' : '?'}key=${encodeURIComponent(AI_API_KEY)}`;
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: sysText }] },
        contents: [{ role: 'user', parts: [{ text: userText }] }]
      })
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d?.error?.message || `Gemini HTTP ${r.status}`);
    return d?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
  }

  if (AI_PROVIDER === 'anthropic') {
    const url = AI_BASE_URL || 'https://api.anthropic.com/v1/messages';
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': AI_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: chosenModel,
        max_tokens: 1024,
        system: sysText,
        messages: [{ role: 'user', content: userText }]
      })
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d?.error?.message || `Anthropic HTTP ${r.status}`);
    return d?.content?.map((c) => c.text).join('') || '';
  }

  // OpenAI, Ollama, or OpenAI-compatible custom endpoint
  const url =
    AI_BASE_URL ||
    (AI_PROVIDER === 'ollama'
      ? 'http://localhost:11434/v1/chat/completions'
      : 'https://api.openai.com/v1/chat/completions');
  const headers = { 'Content-Type': 'application/json' };
  if (AI_API_KEY) headers['Authorization'] = `Bearer ${AI_API_KEY}`;
  const r = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: chosenModel,
      messages: [
        { role: 'system', content: sysText },
        { role: 'user', content: userText }
      ]
    })
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d?.error?.message || `AI HTTP ${r.status}`);
  return d?.choices?.[0]?.message?.content || '';
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key'
    });
    res.end();
    return;
  }

  if ((pathname === '/' || pathname === '/index.html') && (req.method === 'GET' || req.method === 'HEAD')) {
    if (fs.existsSync(INDEX_FILE)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(INDEX_FILE));
      return;
    }
    sendJson(res, 404, { error: 'index.html not found' });
    return;
  }

  if (pathname === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end();
      return;
    }
    sendJson(res, 200, {
      ok: true,
      service: 'steadyflow-api',
      authRequired: Boolean(API_KEY),
      aiProvider: AI_PROVIDER,
      aiModel: AI_MODEL,
      aiConfigured: AI_PROVIDER === 'ollama' || Boolean(AI_API_KEY)
    });
    return;
  }

  if (pathname.startsWith('/api/') && !isAuthorized(req)) {
    sendJson(res, 401, { error: 'Unauthorized: invalid or missing API key' });
    return;
  }

  try {
    if (pathname === '/api/data' && req.method === 'GET') {
      const stored = readStoredPayload();
      if (!stored) {
        sendJson(res, 404, { error: 'No saved data yet; PUT /api/data first or open the web app.' });
        return;
      }
      sendJson(res, 200, stored);
      return;
    }

    if (pathname === '/api/data' && (req.method === 'PUT' || req.method === 'POST')) {
      const body = await readJsonBody(req);
      const state = body?.state || body;
      if (!state || !Array.isArray(state.outgoings)) {
        sendJson(res, 400, { error: 'Invalid SteadyFlow payload' });
        return;
      }
      const saved = { state, summary: computeSummary(state), updatedAt: new Date().toISOString() };
      writeStoredPayload(saved);
      sendJson(res, 200, { ok: true, summary: saved.summary, updatedAt: saved.updatedAt });
      return;
    }

    if (pathname === '/api/summary' && req.method === 'GET') {
      const stored = readStoredPayload();
      if (!stored?.state) {
        sendJson(res, 404, { error: 'No data stored yet' });
        return;
      }
      sendJson(res, 200, computeSummary(stored.state));
      return;
    }

    if (pathname === '/api/outgoings' && req.method === 'POST') {
      const item = await readJsonBody(req);
      const stored = readStoredPayload() || { state: { currency: '£', cards: [], outgoings: [], investments: [] } };
      const next = {
        id: item.id || `id_${Date.now().toString(36)}`,
        name: String(item.name || 'Untitled'),
        scope: item.scope === 'business' ? 'business' : 'personal',
        necessity: item.necessity === 'want' ? 'want' : 'need',
        purpose: String(item.purpose || ''),
        cycle: item.cycle || 'monthly',
        billingDay: Number(item.billingDay) || 1,
        payMode: item.payMode === 'manual' ? 'manual' : 'auto',
        cardId: item.cardId || '',
        manualHow: String(item.manualHow || ''),
        paidThisMonth: Boolean(item.paidThisMonth),
        floorTierName: String(item.floorTierName || 'Base'),
        floorAmount: Number(item.floorAmount ?? item.currentAmount ?? 0),
        currentTierName: String(item.currentTierName || 'Current'),
        currentAmount: Number(item.currentAmount ?? 0),
        idealTierName: String(item.idealTierName || 'Ideal'),
        idealAmount: Number(item.idealAmount ?? item.currentAmount ?? 0)
      };
      stored.state.outgoings.push(next);
      stored.summary = computeSummary(stored.state);
      stored.updatedAt = new Date().toISOString();
      writeStoredPayload(stored);
      sendJson(res, 201, { ok: true, item: next });
      return;
    }

    if (pathname === '/api/investments' && req.method === 'POST') {
      const item = await readJsonBody(req);
      const stored = readStoredPayload() || { state: { currency: '£', cards: [], outgoings: [], investments: [] } };
      const next = {
        id: item.id || `id_${Date.now().toString(36)}`,
        scope: item.scope === 'personal' ? 'personal' : 'business',
        priority: item.priority || 'want',
        order: Number(item.order) || (stored.state.investments.length + 1),
        name: String(item.name || 'Untitled Purchase'),
        price: Number(item.price) || 0,
        overview: String(item.overview || ''),
        link: String(item.link || ''),
        storeName: String(item.storeName || ''),
        loginUser: String(item.loginUser || ''),
        loginSecret: String(item.loginSecret || ''),
        imageData: String(item.imageData || ''),
        quoteFileId: '',
        quoteFileName: '',
        quoteSupplier: String(item.quoteSupplier || ''),
        quoteRef: String(item.quoteRef || ''),
        quoteValidUntil: String(item.quoteValidUntil || ''),
        purchased: false
      };
      stored.state.investments.push(next);
      stored.summary = computeSummary(stored.state);
      stored.updatedAt = new Date().toISOString();
      writeStoredPayload(stored);
      sendJson(res, 201, { ok: true, item: next });
      return;
    }

    if (pathname === '/api/ai/chat' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const stored = readStoredPayload();
      const reply = await handleAiChat({
        prompt: body.prompt || 'Summarize my current outgoings and top priority investments.',
        system: body.system,
        context: body.context || stored?.state || null,
        model: body.model
      });
      sendJson(res, 200, { ok: true, reply });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { error: err?.message || 'Server error' });
  }
});

server.listen(PORT, () => {
  console.log(`SteadyFlow server listening on http://localhost:${PORT}`);
});
