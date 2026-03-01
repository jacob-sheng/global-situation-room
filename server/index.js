/* eslint-disable no-console */
const express = require('express');
const path = require('path');
const { XMLParser } = require('fast-xml-parser');
const { RSS_SOURCES_BY_SCOPE } = require('./rssSources');

const PORT = Number(process.env.PORT || 8080);
const HOST = '0.0.0.0';

const CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_TIME_BUDGET_MS = 4000;
const DEFAULT_PER_SOURCE_TIMEOUT_MS = 8000;

const cache = new Map();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function canonicalizeUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    u.hash = '';
    const params = u.searchParams;
    for (const key of Array.from(params.keys())) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_')) params.delete(key);
    }
    params.delete('fbclid');
    params.delete('gclid');
    params.delete('igshid');
    params.delete('mc_cid');
    params.delete('mc_eid');
    return u.toString();
  } catch {
    return raw.split('#')[0].trim();
  }
}

function stripHtml(input) {
  return String(input || '')
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDateMs(ts) {
  const n = Date.parse(ts || '');
  return Number.isFinite(n) ? n : 0;
}

function toArray(v) {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function pickText(v) {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number') return String(v);
  if (!v || typeof v !== 'object') return '';
  // fast-xml-parser can return { '#text': '...' }
  if (typeof v['#text'] === 'string') return v['#text'].trim();
  return '';
}

function pickAtomLink(linkNode) {
  const links = toArray(linkNode);
  for (const l of links) {
    if (typeof l === 'string') return l;
    if (!l || typeof l !== 'object') continue;
    const href = typeof l['@_href'] === 'string' ? l['@_href'].trim() : '';
    const rel = typeof l['@_rel'] === 'string' ? l['@_rel'].trim() : '';
    if (href && (!rel || rel === 'alternate')) return href;
  }
  for (const l of links) {
    if (!l || typeof l !== 'object') continue;
    const href = typeof l['@_href'] === 'string' ? l['@_href'].trim() : '';
    if (href) return href;
  }
  return '';
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  // Some feeds put HTML in CDATA; we just take text.
  cdataPropName: '__cdata',
});

function parseXmlFeed(xmlText) {
  const obj = parser.parse(xmlText);

  // RSS 2.0
  const channel = obj && obj.rss && obj.rss.channel;
  const rssItems = channel ? toArray(channel.item) : [];
  if (rssItems.length > 0) {
    return rssItems.map((it) => {
      const title = pickText(it.title);
      const link = canonicalizeUrl(pickText(it.link) || pickText(it.guid));
      const pubDate = pickText(it.pubDate) || pickText(it['dc:date']) || pickText(it.date);
      const snippet = stripHtml(pickText(it.description) || pickText(it['content:encoded']));
      return { title, link, pubDate, snippet };
    }).filter((x) => x.title && x.link);
  }

  // Atom
  const feed = obj && obj.feed;
  const entries = feed ? toArray(feed.entry) : [];
  return entries.map((e) => {
    const title = pickText(e.title);
    const pubDate = pickText(e.updated) || pickText(e.published);
    const snippet = stripHtml(pickText(e.summary) || pickText(e.content));
    const link = canonicalizeUrl(pickAtomLink(e.link));
    return { title, link, pubDate, snippet };
  }).filter((x) => x.title && x.link);
}

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { accept: '*/*' }, signal: controller.signal });
    if (!res.ok) throw new Error(`fetch ${url} failed: ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(id);
  }
}

async function fetchFeedItems(src, perSourceLimit) {
  const xml = await fetchWithTimeout(src.url, DEFAULT_PER_SOURCE_TIMEOUT_MS);
  const parsed = parseXmlFeed(xml);
  return parsed.slice(0, perSourceLimit).map((it) => ({
    title: it.title,
    link: it.link,
    pubDate: it.pubDate,
    snippet: it.snippet,
    source: src.name,
    scope: src.scope,
  }));
}

function asScope(v) {
  return (v === 'global' || v === 'americas' || v === 'europe' || v === 'africa' || v === 'middle_east' || v === 'asia_pacific') ? v : 'global';
}

async function buildPool({ scope, perSourceLimit, maxTotal, timeBudgetMs, concurrency }) {
  const sources = RSS_SOURCES_BY_SCOPE[scope] || RSS_SOURCES_BY_SCOPE.global;
  const start = Date.now();
  const stop = { value: false };
  const byLink = new Map();
  const earlyStopAt = Math.min(maxTotal, 140); // enough for client-side selection (targetCount=10 => minNeeded=60)

  let cursor = 0;
  const nextSource = () => (cursor < sources.length ? sources[cursor++] : null);

  const worker = async () => {
    while (!stop.value) {
      if (Date.now() - start > timeBudgetMs) {
        stop.value = true;
        break;
      }
      const src = nextSource();
      if (!src) break;

      try {
        const items = await fetchFeedItems(src, perSourceLimit);
        for (const it of items) {
          const link = canonicalizeUrl(it.link);
          if (!link || byLink.has(link)) continue;
          byLink.set(link, { ...it, link });
          if (byLink.size >= earlyStopAt) {
            stop.value = true;
            break;
          }
        }
      } catch {
        // Ignore per-source failures.
      }
    }
  };

  await Promise.race([
    Promise.all(Array.from({ length: concurrency }, () => worker())),
    sleep(timeBudgetMs).then(() => { stop.value = true; }),
  ]);

  const list = Array.from(byLink.values());
  list.sort((a, b) => parseDateMs(b.pubDate) - parseDateMs(a.pubDate));
  return list.slice(0, maxTotal);
}

async function getPool({ scope, perSourceLimit, maxTotal }) {
  const key = `v1|${scope}|${perSourceLimit}|${maxTotal}`;
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now - cached.at < CACHE_TTL_MS && Array.isArray(cached.items) && cached.items.length > 0) {
    return cached.items;
  }

  const items = await buildPool({
    scope,
    perSourceLimit,
    maxTotal,
    timeBudgetMs: DEFAULT_TIME_BUDGET_MS,
    concurrency: DEFAULT_CONCURRENCY,
  });

  cache.set(key, { at: now, items });
  return items;
}

const app = express();

app.get('/api/rss/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/rss/articles', async (req, res) => {
  const scope = asScope(req.query.scope);
  const perSourceLimit = Math.max(1, Math.min(200, Number(req.query.perSourceLimit || 20) || 20));
  const maxTotal = Math.max(1, Math.min(800, Number(req.query.maxTotal || 400) || 400));

  const excludeParam = req.query.exclude;
  const excludeList = []
    .concat(excludeParam ? excludeParam : [])
    .flatMap((v) => String(v || '').split(','))
    .map((v) => canonicalizeUrl(v))
    .filter(Boolean);
  const exclude = new Set(excludeList);

  try {
    const pool = await getPool({ scope, perSourceLimit, maxTotal });
    const items = pool.filter((it) => !exclude.has(it.link)).slice(0, maxTotal);
    res.json({ items });
  } catch (e) {
    res.status(502).json({ error: 'rss_fetch_failed' });
  }
});

const distDir = path.resolve(__dirname, '..', 'web', 'dist');
app.use(express.static(distDir, { maxAge: '1h', index: false }));

// SPA fallback (keep after API routes).
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'not_found' });
  res.sendFile(path.join(distDir, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Global Situation Room server listening on http://${HOST}:${PORT}`);
});

