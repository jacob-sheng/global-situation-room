# Global Situation Room (Full-stack)

Full-stack deployment of **Global Situation Room**:

- `web/`: frontend (synced from `jacob-sheng/iran-situation-room` via `git subtree`)
- `server/`: RSS aggregator API + static file server for `web/dist`

## Zeabur One-Click Deploy (Full-stack)
[![Deploy on Zeabur](https://zeabur.com/button.svg)](https://zeabur.com/templates/LPSU0O?referralCode=jacob-sheng)

Template page:
- https://zeabur.com/templates/LPSU0O

## API
- `GET /api/rss/health` -> `{ ok: true }`
- `GET /api/rss/articles?scope=global&perSourceLimit=20&maxTotal=400` -> `{ items: [...] }`

## Notes
- The server only aggregates RSS (no LLM keys stored server-side).
- The browser still calls your OpenAI-compatible endpoint directly (configure in Settings).

## Frontend-Only Version
The static (frontend-only) Zeabur template is in `jacob-sheng/iran-situation-room`.
