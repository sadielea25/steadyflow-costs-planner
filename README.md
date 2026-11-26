# SteadyFlow — Costs & Priority Planner

Minimalistic, ADHD-friendly Business & Personal outgoings planner, subscription tier manager, card/manual payment tracker, and investment priority queue.

## Files

- `index.html` — Standalone self-contained web app (can be opened directly in any browser or served by `server.mjs`).
- `server.mjs` — Zero-dependency Node.js REST API & AI proxy server.
- `.env.example` — Environment template for API key protection and server-side AI integration (`OpenAI`, `Gemini`, `Anthropic`, `Ollama`, or custom endpoints).

## Running with the API & AI Proxy

1. Copy `.env.example` to `.env` and add your preferred AI key (`AI_PROVIDER`, `AI_API_KEY`, optional `STEADYFLOW_API_KEY`).
2. Start the server:
   ```bash
   node server.mjs
   ```
3. Open the app or connect from `API & AI -> REST Sync & Webhook` (`http://localhost:8787/api/data`) and `Local Backend Proxy` (`http://localhost:8787/api/ai/chat`).

## REST Endpoints

- `GET /api/health` — Readiness & AI configuration status
- `GET /api/summary` — Monthly floor/current/ideal totals and card allocations
- `GET /api/data` / `PUT /api/data` — Read or sync full planner JSON
- `POST /api/outgoings` — Add a subscription or bill programmatically
- `POST /api/investments` — Add a business/personal buy-list item programmatically
- `POST /api/ai/chat` — Proxy AI chat requests using server-side `.env` keys
