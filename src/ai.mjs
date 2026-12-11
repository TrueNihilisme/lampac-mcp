// Row generation: an idea in plain words -> an LLM proposes titles -> each title is looked up in TMDB.
// Only titles TMDB knows (with a poster) end up in a row, so invented titles are dropped.

const GEMINI_BASE = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com/v1beta';
const TMDB_BASE = (process.env.TMDB_BASE || (process.env.LAMPAC_URL ? `${process.env.LAMPAC_URL.replace(/\/+$/, '')}/tmdb/api/3` : 'https://api.themoviedb.org/3')).replace(/\/+$/, '');
const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const TMDB_LANGUAGE = process.env.TMDB_LANGUAGE || 'uk-UA';
const TIMEOUT = 45000;
const MAX_OUTPUT = 2048;

// Gemini has its own API; the rest speak the OpenAI chat-completions dialect. `base: null` means the
// address is set in the cabinet (a local Ollama or any other compatible server).
export const PROVIDER_INFO = {
  gemini: { label: 'Gemini', key: true },
  groq: { label: 'Groq', key: true, base: process.env.GROQ_BASE || 'https://api.groq.com/openai/v1' },
  openrouter: { label: 'OpenRouter', key: true, base: process.env.OPENROUTER_BASE || 'https://openrouter.ai/api/v1' },
  mistral: { label: 'Mistral', key: true, base: process.env.MISTRAL_BASE || 'https://api.mistral.ai/v1' },
  ollama: { label: 'Ollama', key: false, base: null, example: 'http://localhost:11434/v1' },
  custom: { label: 'Інший (OpenAI-сумісний)', key: false, base: null, example: 'https://llm.example.org/v1' },
};
export const PROVIDERS = Object.keys(PROVIDER_INFO);

function baseOf(provider, bases = {}) {
  const base = PROVIDER_INFO[provider]?.base || bases[provider] || '';
  if (!/^https?:\/\/[^\s]+$/.test(base)) throw new Error('Set the server address for this provider.');
  return base.replace(/\/+$/, '');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// How long the provider asked us to wait after a 429: retry-after header (seconds) or "try again in 1.2s / 195ms".
function retryDelay(error) {
  if (Number.isFinite(error.retryAfter)) return error.retryAfter * 1000;
  const match = /try again in ([\d.]+)\s*(ms|s)/i.exec(error.message || '');
  if (!match) return null;
  return Number(match[1]) * (match[2].toLowerCase() === 'ms' ? 1 : 1000);
}

const KIND_HINT = {
  movies: 'live-action feature films (no animation)',
  series: 'live-action TV series (no animation)',
  cartoons: 'animated films and animated series that are not Japanese anime',
  anime: 'Japanese anime series and anime films',
};

async function fetchJson(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT) });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!response.ok) {
    const message = body?.error?.message || body?.status_message || text.slice(0, 200) || response.statusText;
    const retryAfter = Number.parseFloat(response.headers.get('retry-after') || '');
    throw Object.assign(new Error(`HTTP ${response.status}: ${message}`), { status: response.status, retryAfter });
  }
  return body;
}

export async function listModels(provider, key, bases) {
  const info = PROVIDER_INFO[provider];
  if (!info) throw new Error(`Unknown provider: ${provider}`);
  if (info.key && !key) throw new Error('API key is not set.');
  if (provider === 'gemini') {
    const body = await fetchJson(`${GEMINI_BASE}/models?pageSize=200&key=${encodeURIComponent(key)}`);
    return (body?.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => m.name.replace(/^models\//, '')).sort();
  }
  const body = await fetchJson(`${baseOf(provider, bases)}/models`, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
  return (body?.data || []).filter((m) => m.active !== false).map((m) => m.id).sort();
}

function prompt(idea, kind, count) {
  return [
    'You curate rows for the main screen of a home media centre.',
    `Request from the owner (any language): ${JSON.stringify(idea)}`,
    `Row type: ${KIND_HINT[kind] || 'films and series'}.`,
    `Suggest ${count} real titles that exist in TMDB and fit the request. No duplicates, no titles you are unsure exist.`,
    'Answer with JSON only: {"items":[{"original_title":"exactly as TMDB original_title: original language and script","english_title":"English title","year":2020,"type":"movie"|"tv"}]}',
  ].join('\n');
}

function parseItems(text) {
  let data;
  try { data = JSON.parse(text); } catch {
    const match = /\{[\s\S]*\}/.exec(text || '');
    if (!match) throw new Error('The model did not return JSON.');
    data = JSON.parse(match[0]);
  }
  const items = Array.isArray(data) ? data : data?.items;
  if (!Array.isArray(items)) throw new Error('The model returned JSON without an items list.');
  return items.filter((x) => x && typeof x.original_title === 'string' && x.original_title.trim());
}

async function chat(provider, key, model, text, bases) {
  const headers = { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) };
  const limits = provider === 'groq'
    // Groq: max_tokens is deprecated; gpt-oss models spend tokens on reasoning, "low" keeps a row under the free TPM
    ? { max_completion_tokens: MAX_OUTPUT, ...(/gpt-oss/.test(model) ? { reasoning_effort: 'low' } : {}) }
    : { max_tokens: MAX_OUTPUT };
  const request = (jsonMode) => fetchJson(`${baseOf(provider, bases)}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: text }],
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
      temperature: 0.7,
      ...limits,
    }),
  });
  let body;
  try { body = await request(true); } catch (error) {
    // JSON mode sometimes rejects the model's own output ("Failed to validate JSON") or is not supported;
    // the prompt asks for JSON anyway, so one retry without it usually works.
    if (error.status !== 400) throw error;
    body = await request(false);
  }
  return body?.choices?.[0]?.message?.content || '';
}

async function askModelOnce(provider, key, model, text, bases) {
  const info = PROVIDER_INFO[provider];
  if (!info) throw new Error(`Unknown provider: ${provider}`);
  if (info.key && !key) throw new Error('API key is not set.');
  if (!model) throw new Error('Model is not selected.');
  if (provider !== 'gemini') return chat(provider, key, model, text, bases);
  const body = await fetchJson(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.7, maxOutputTokens: MAX_OUTPUT },
    }),
  });
  return (body?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
}

// A short wait the provider itself asked for after 429 (per-minute limits), then one more try.
async function askModel(provider, key, model, text, bases) {
  try { return await askModelOnce(provider, key, model, text, bases); } catch (error) {
    const wait = error.status === 429 ? retryDelay(error) : null;
    if (wait === null || wait > 20000) throw error;
    await sleep(wait + 250);
    return askModelOnce(provider, key, model, text, bases);
  }
}

// Japanese kana, CJK ideographs, Hangul: a title in these scripts means TMDB has no Ukrainian translation.
const CJK = /[぀-ヿ㐀-鿿가-힯]/;

const words = (text) => String(text || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);

// TMDB search returns something for almost any query; keep a result only when its original or
// localized title shares most words with the proposed one.
function sameTitle(proposed, result) {
  const want = words(proposed);
  if (!want.length) return false;
  return [result.original_title, result.original_name, result.title, result.name].some((candidate) => {
    const have = new Set(words(candidate));
    if (!have.size) return false;
    const common = want.filter((w) => have.has(w)).length;
    return common / Math.max(want.length, have.size) >= 0.6;
  });
}

// Lampa shows the localized title; a foreign title TMDB has not translated is no use on the main screen.
function translated(result) {
  const title = result.title || result.name || '';
  const original = result.original_title || result.original_name || '';
  if (!title || CJK.test(title)) return false;
  return ['en', 'uk'].includes(result.original_language) || title !== original;
}

async function tmdbSearch(type, title, year) {
  const params = new URLSearchParams({ api_key: TMDB_API_KEY, language: TMDB_LANGUAGE, query: title });
  if (year) params.set(type === 'movie' ? 'primary_release_year' : 'first_air_date_year', String(year));
  const body = await fetchJson(`${TMDB_BASE}/search/${type}?${params}`);
  return body?.results || [];
}

// One proposed title -> one TMDB card, or null. Tries the original and the English title, the proposed
// type first, then the other one, and without the year when the model got it slightly wrong.
async function resolve(item) {
  const types = item.type === 'tv' ? ['tv', 'movie'] : ['movie', 'tv'];
  const year = Number.isInteger(item.year) ? item.year : Number.parseInt(item.year, 10) || null;
  const queries = [...new Set([item.original_title, item.english_title].filter((q) => typeof q === 'string' && q.trim()).map((q) => q.trim()))];
  const yearOk = (r) => {
    const ry = Number.parseInt((r.release_date || r.first_air_date || '').slice(0, 4), 10);
    return !year || (ry && Math.abs(ry - year) <= 1);
  };
  // With the year, TMDB has already filtered the results and finds titles written in another script
  // (Pamfir / Памфір): prefer a result whose title matches, else take the first one. Without the year,
  // the title has to match and the year may differ by one at most, or a namesake from another decade slips in.
  for (const y of year ? [year, null] : [null]) {
    for (const query of queries) {
      for (const type of types) {
        const results = (await tmdbSearch(type, query, y)).filter((r) => r.poster_path);
        const found = y
          ? results.find((r) => sameTitle(query, r)) || results[0]
          : results.find((r) => sameTitle(query, r) && yearOk(r));
        if (!found) continue;
        if (!translated(found)) return null;
        return {
          id: found.id,
          media_type: type,
          title: found.title || found.name || '',
          original_title: found.original_title || found.original_name || '',
          poster_path: found.poster_path,
          backdrop_path: found.backdrop_path || undefined,
          release_date: type === 'movie' ? (found.release_date || undefined) : undefined,
          first_air_date: type === 'tv' ? (found.first_air_date || undefined) : undefined,
          overview: found.overview ? String(found.overview).slice(0, 2000) : undefined,
          year: (found.release_date || found.first_air_date || '').slice(0, 4),
          vote_average: typeof found.vote_average === 'number' ? found.vote_average : undefined,
        };
      }
    }
  }
  return null;
}

export async function generateRow({ provider, key, model, idea, kind, count, bases }) {
  if (!PROVIDERS.includes(provider)) throw new Error('Choose a provider.');
  if (typeof idea !== 'string' || !idea.trim() || idea.length > 1000) throw new Error('Describe the idea in up to 1000 characters.');
  if (!TMDB_API_KEY) throw new Error('TMDB_API_KEY is not configured on the server.');
  const want = Math.min(Math.max(Number.parseInt(count, 10) || 15, 5), 30);
  // ask for a few more: some proposals are not found in TMDB
  // models now and then answer with broken JSON: one more try before giving up
  let proposed;
  for (let attempt = 1; ; attempt++) {
    try {
      proposed = parseItems(await askModel(provider, key, model, prompt(idea.trim(), kind, Math.ceil(want * 1.4)), bases));
      break;
    } catch (error) {
      const badJson = error instanceof SyntaxError || /JSON/.test(error.message);
      if (!badJson || attempt >= 2) throw error;
    }
  }
  const items = [];
  const skipped = [];
  const seen = new Set();
  for (const p of proposed) {
    if (items.length >= want) break;
    let card = null;
    try { card = await resolve(p); } catch (error) { skipped.push(`${p.original_title}: ${error.message}`); continue; }
    if (!card) { skipped.push(p.original_title); continue; }
    const k = `${card.media_type}:${card.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    items.push(card);
  }
  return { items, skipped, proposed: proposed.length };
}

// Cards missing images or metadata (release date, overview, rating, genres) get enriched from TMDB;
// returns true when something changed. Without TMDB_API_KEY it does nothing.
export async function fillImages(rows, limit = 40, attempted = null) {
  if (!TMDB_API_KEY) return false;
  const missing = [];
  for (const row of rows) {
    for (const item of row.items || []) {
      const k = `${item.media_type}:${item.id}`;
      if (attempted && attempted.has(k)) continue;
      const needs = !item.poster_path || !item.backdrop_path ||
        (!item.release_date && !item.first_air_date) || !item.overview ||
        item.vote_average === undefined || !item.genres;
      if (needs) missing.push(item);
    }
  }
  let changed = false;
  const batch = missing.slice(0, limit);
  for (let i = 0; i < batch.length; i += 4) {
    await Promise.all(batch.slice(i, i + 4).map(async (item) => {
      const k = `${item.media_type}:${item.id}`;
      if (attempted) attempted.add(k);
      try {
        const type = item.media_type === 'tv' ? 'tv' : 'movie';
        const params = new URLSearchParams({ api_key: TMDB_API_KEY, language: TMDB_LANGUAGE });
        const found = await fetchJson(`${TMDB_BASE}/${type}/${item.id}?${params}`);
        if (!found) return;
        if (found.poster_path && !item.poster_path) { item.poster_path = found.poster_path; changed = true; }
        if (found.backdrop_path && !item.backdrop_path) { item.backdrop_path = found.backdrop_path; changed = true; }
        if (type === 'movie' && found.release_date && !item.release_date) { item.release_date = String(found.release_date).slice(0, 20); changed = true; }
        if (type === 'tv' && found.first_air_date && !item.first_air_date) { item.first_air_date = String(found.first_air_date).slice(0, 20); changed = true; }
        if (found.overview && !item.overview) { item.overview = String(found.overview).slice(0, 2000); changed = true; }
        if (typeof found.vote_average === 'number' && item.vote_average === undefined) { item.vote_average = found.vote_average; changed = true; }
        if (Array.isArray(found.genres) && found.genres.length && !item.genres) {
          item.genres = found.genres.slice(0, 4).map((g) => String(g.name || '').trim()).filter(Boolean);
          if (item.genres.length) changed = true;
        }
      } catch { /* leave the card as it is */ }
    }));
  }
  return changed;
}
