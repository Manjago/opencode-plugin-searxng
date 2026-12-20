/**
 * SearXNG as an OpenCode web search provider.
 *
 * OpenCode's built-in providers (exa, tavily, firecrawl, parallel, tinyfish)
 * each register two things: an integration that holds the account, and a
 * `websearch` provider whose `execute` answers a query. Settings → Web search
 * renders one card per registered provider, so registering here is what makes
 * the card appear and what makes it able to search.
 *
 * SearXNG is a server the user runs, so the account is a URL rather than an
 * API key: the integration exposes an `external` method with a form, and the
 * provider reads that URL back when it searches. `SEARXNG_URL` works too, so a
 * user who already exported it needs no setup.
 *
 * The SearXNG instance must allow the JSON format
 * (`search.formats: [html, json]` in settings.yml); without it SearXNG answers
 * 403 and the provider reports why.
 */

import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const PROVIDER_ID = 'searxng';
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;
const REQUEST_TIMEOUT_MS = 20000;
const CONFIG_TIMEOUT_MS = 5000;
const CONFIG_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MIN_INTERVAL_MS = 300;
const DEFAULT_EXCLUDE_ENGINES_FOR_LATIN = ['yandex'];
const DEFAULT_STATS_DIR = path.join(homedir(), '.local', 'state', 'opencode');
const STATS_QUERY_MAX_CHARS = 200;

// Yandex instant-answer pseudo-results have no useful page behind them.
const YANDEX_PSEUDO_URL_RE = /yandex\.[^/]+\/(?:genanswer_fake_|ecom_group_|currency_converter)/i;
// Dictionary/translation pages surfaced by engines for single common words in
// multi-word queries (e.g. "per" from "per capita income").
const TRANSLATION_HOST_RE = /^(?:translate\.yandex\.ru|translate\.academic\.ru|context\.reverso\.net|(?:[a-z0-9-]+\.)?glosbe\.com|wooordhunt\.ru|(?:[a-z0-9-]+\.)?kartaslov\.ru|dictionary\.cambridge\.org|(?:[a-z0-9-]+\.)?wiktionary\.org)$/i;

/**
 * Reads the saved server URL: the connection OpenCode resolved for us first,
 * then the plugin's `options.url`, then `SEARXNG_URL`.
 */
function readServerUrl(connection, options) {
  const answer = connection && connection.type === 'external' ? connection.answer : undefined;
  const url = typeof answer === 'string'
    ? answer
    : answer && typeof answer.url === 'string'
      ? answer.url
      : connection && connection.metadata && typeof connection.metadata.url === 'string'
        ? connection.metadata.url
        : undefined;
  const trimmed = url && url.trim();
  if (trimmed) return trimmed;
  const fromOptions = options && typeof options.url === 'string' && options.url.trim();
  if (fromOptions) return fromOptions;
  const fromEnv = process.env.SEARXNG_URL && process.env.SEARXNG_URL.trim();
  return fromEnv || null;
}

function normalizeUrl(raw) {
  // A user typing `localhost:8088` means a bare host, not the `localhost:` scheme.
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : 'http://' + raw;
  return withScheme.replace(/\/+$/, '');
}

function buildSearchUrl(base, query, engines) {
  const url = new URL(normalizeUrl(base) + '/search');
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('safesearch', '0');
  if (Array.isArray(engines) && engines.length > 0) {
    url.searchParams.set('engines', engines.join(','));
  }
  return url.toString();
}

function hasCyrillic(text) {
  return /[\u0400-\u04FF]/.test(text);
}

function parseResultUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Reject empty authority such as `http:///go/v1/...` (new URL() would treat
  // the first path segment as a host).
  if (/^https?:\/\/\//i.test(trimmed)) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  return url;
}

function normalizeResultKey(url) {
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  return `${url.protocol}//${url.host}${pathname}${url.search}`;
}

/**
 * SearXNG's result shape, kept to what OpenCode's search tool renders: url,
 * title, content and time.published. Junk entries (broken URLs, Yandex
 * pseudo-results, results with neither title nor content, duplicates) are
 * dropped before the limit is applied.
 */
function toResults(payload, limit) {
  const raw = payload && Array.isArray(payload.results) ? payload.results : [];
  const results = [];
  const seen = new Set();
  const dropped = { invalidUrl: 0, pseudo: 0, translation: 0, empty: 0, duplicate: 0 };

  for (const entry of raw) {
    if (!entry || typeof entry.url !== 'string' || !entry.url.trim()) {
      dropped.invalidUrl += 1;
      continue;
    }
    const parsed = parseResultUrl(entry.url);
    if (!parsed) {
      dropped.invalidUrl += 1;
      continue;
    }
    if (YANDEX_PSEUDO_URL_RE.test(`${parsed.hostname}${parsed.pathname}`)) {
      dropped.pseudo += 1;
      continue;
    }
    if (TRANSLATION_HOST_RE.test(parsed.hostname)) {
      dropped.translation += 1;
      continue;
    }
    const title = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : undefined;
    const content = typeof entry.content === 'string' && entry.content.trim() ? entry.content.trim() : undefined;
    if (title === undefined && content === undefined) {
      dropped.empty += 1;
      continue;
    }
    const key = normalizeResultKey(parsed);
    if (seen.has(key)) {
      dropped.duplicate += 1;
      continue;
    }
    seen.add(key);
    if (results.length >= limit) continue;

    const published = typeof entry.publishedDate === 'string' ? Date.parse(entry.publishedDate) : NaN;
    // Omit missing fields instead of setting them to undefined: OpenCode's
    // WebSearch.Result schema uses optionalKey, which rejects explicit
    // undefined values and fails the whole search when a result (e.g. a
    // SearXNG instant answer with empty content) lacks title or content.
    const result = {
      url: entry.url.trim(),
      time: Number.isFinite(published) ? { published: published } : {},
    };
    if (title !== undefined) result.title = title;
    if (content !== undefined) result.content = content;
    results.push(result);
  }

  return { results, dropped, rawCount: raw.length };
}

/** A 403 from an instance that never enabled JSON is the common failure. */
async function describeFailure(response) {
  const body = await response.text().catch(() => '');
  const detail = body ? ' Server said: ' + body.slice(0, 200) : '';
  if (response.status === 403) {
    return 'SearXNG refused the JSON format (403). Enable it on the instance: search.formats must include "json" in settings.yml.' + detail;
  }
  return 'SearXNG search failed with ' + response.status + detail;
}

function positiveNumber(value, fallback, min) {
  const number = Number(value);
  return Number.isFinite(number) && number >= min ? number : fallback;
}

/**
 * Small request scheduler: limits concurrent searches and spaces out request
 * starts so a batch of parallel tool calls does not hammer search engines.
 */
function createLimiter(maxConcurrent, minIntervalMs) {
  const limit = Math.max(1, Math.floor(positiveNumber(maxConcurrent, DEFAULT_MAX_CONCURRENT, 1)));
  const interval = Math.max(0, positiveNumber(minIntervalMs, DEFAULT_MIN_INTERVAL_MS, 0));
  let active = 0;
  let lastStart = 0;
  let timer = null;
  const queue = [];

  const pump = () => {
    if (timer || active >= limit || queue.length === 0) return;
    const wait = Math.max(0, lastStart + interval - Date.now());
    if (wait > 0) {
      timer = setTimeout(() => {
        timer = null;
        pump();
      }, wait);
      return;
    }
    const job = queue.shift();
    active += 1;
    lastStart = Date.now();
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        active -= 1;
        pump();
      });
    pump();
  };

  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}

const configCache = new Map();

async function fetchEnabledGeneralEngines(base) {
  const normalized = normalizeUrl(base);
  const now = Date.now();
  const cached = configCache.get(normalized);
  if (cached && cached.expires > now) return cached.promise;

  const promise = (async () => {
    try {
      const response = await fetch(normalized + '/config', {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(CONFIG_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const payload = await response.json();
      const engines = Array.isArray(payload && payload.engines) ? payload.engines : [];
      const names = engines
        .filter((engine) => engine
          && engine.enabled === true
          && Array.isArray(engine.categories)
          && engine.categories.includes('general')
          && typeof engine.name === 'string'
          && engine.name.trim())
        .map((engine) => engine.name.trim());
      return names.length > 0 ? names : null;
    } catch {
      return null;
    }
  })();

  configCache.set(normalized, { expires: now + CONFIG_CACHE_TTL_MS, promise });
  return promise;
}

async function selectEngines(base, query, excludeForLatin) {
  if (!Array.isArray(excludeForLatin) || excludeForLatin.length === 0) return null;
  if (hasCyrillic(query)) return null;
  const names = await fetchEnabledGeneralEngines(base);
  if (!names) return null;
  const excluded = new Set(excludeForLatin.map((name) => name.trim().toLowerCase()).filter(Boolean));
  const selected = names.filter((name) => !excluded.has(name.toLowerCase()));
  return selected.length > 0 ? selected : null;
}

function statsFilePath(options, now = new Date()) {
  const dir = options && typeof options.statsDir === 'string' && options.statsDir.trim()
    ? options.statsDir.trim()
    : DEFAULT_STATS_DIR;
  const month = now.toISOString().slice(0, 7);
  return path.join(dir, `searxng-stats-${month}.jsonl`);
}

async function writeStats(options, entry) {
  if (options && options.stats === false) return;
  try {
    const file = statsFilePath(options);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await appendFile(file, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Statistics are best-effort and must never break search.
  }
}

function errorMessageOf(error) {
  return error && error.message ? error.message : String(error);
}

const register = async ({ integration, websearch, app, options }) => {
  const pluginOptions = options || {};
  const excludeEnginesForLatin = Array.isArray(pluginOptions.excludeEnginesForLatin)
    ? pluginOptions.excludeEnginesForLatin.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim())
    : DEFAULT_EXCLUDE_ENGINES_FOR_LATIN;
  const schedule = createLimiter(pluginOptions.maxConcurrent, pluginOptions.minIntervalMs);

  await integration.transform((draft) => {
    draft.update(PROVIDER_ID, (entry) => {
      entry.name = 'SearXNG';
    });
    draft.method.update({
      integrationID: PROVIDER_ID,
      method: {
        id: 'server',
        type: 'external',
        label: 'Your SearXNG server',
        form: [
          {
            key: 'url',
            type: 'string',
            format: 'uri',
            title: 'Server URL',
            placeholder: 'http://localhost:8088',
            required: true,
          },
        ],
      },
    });
    draft.method.update({
      integrationID: PROVIDER_ID,
      method: { type: 'env', names: ['SEARXNG_URL'] },
    });
  });

  await websearch.transform((draft) => {
    draft.add({
      id: PROVIDER_ID,
      name: 'SearXNG',
      execute: async (input, exec) => {
        const settings = exec || {};
        const query = String((input && input.query) || '');
        const started = Date.now();
        const connection = await integration.connection.active(PROVIDER_ID);
        const resolved = connection ? await integration.connection.resolve(connection) : undefined;
        const base = readServerUrl(resolved, options);
        if (!base) {
          throw new Error('SearXNG has no server URL yet. Set it in Settings → Web search, or export SEARXNG_URL.');
        }
        const asked = Number(input && input.limit);
        const limit = Math.min(Math.max(Number.isFinite(asked) && asked > 0 ? asked : DEFAULT_LIMIT, 1), MAX_LIMIT);
        const engines = await selectEngines(base, query, excludeEnginesForLatin);

        const statsBase = {
          ts: new Date().toISOString(),
          query: query.slice(0, STATS_QUERY_MAX_CHARS),
          durationMs: 0,
          httpStatus: null,
          error: null,
          rawCount: 0,
          returnedCount: 0,
          dropped: null,
          unresponsive: [],
          engines: engines || null,
        };

        let response;
        try {
          response = await schedule(() => {
            const signal = settings.signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS);
            return fetch(buildSearchUrl(base, query, engines), {
              headers: {
                Accept: 'application/json',
                'User-Agent': 'opencode/' + ((app && app.version) || '0'),
              },
              signal: signal,
            });
          });
        } catch (error) {
          await writeStats(options, { ...statsBase, durationMs: Date.now() - started, error: errorMessageOf(error) });
          throw error;
        }

        if (!response.ok) {
          const message = await describeFailure(response);
          await writeStats(options, {
            ...statsBase,
            durationMs: Date.now() - started,
            httpStatus: response.status,
            error: message,
          });
          throw new Error(message);
        }

        let payload;
        try {
          payload = await response.json();
        } catch (error) {
          const message = 'SearXNG returned invalid JSON: ' + errorMessageOf(error);
          await writeStats(options, {
            ...statsBase,
            durationMs: Date.now() - started,
            httpStatus: response.status,
            error: message,
          });
          throw new Error(message);
        }

        const { results, dropped, rawCount } = toResults(payload, limit);
        const unresponsive = Array.isArray(payload && payload.unresponsive_engines) ? payload.unresponsive_engines : [];
        let errorMessage = null;
        if (results.length === 0 && unresponsive.length > 0) {
          const dead = unresponsive
            .map((pair) => (Array.isArray(pair) ? `${pair[0]} (${pair[1]})` : String(pair)))
            .join(', ');
          errorMessage = `SearXNG returned no results; unavailable engines: ${dead}`;
        }

        await writeStats(options, {
          ...statsBase,
          durationMs: Date.now() - started,
          httpStatus: response.status,
          error: errorMessage,
          rawCount,
          returnedCount: results.length,
          dropped,
          unresponsive,
        });

        if (errorMessage) throw new Error(errorMessage);
        return results;
      },
    });
  });
};

export default {
  id: 'opencode.websearch.searxng',
  setup: register,
};
