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

const PROVIDER_ID = 'searxng';
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;
const REQUEST_TIMEOUT_MS = 20000;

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

function searchUrl(base, query) {
  const url = new URL(normalizeUrl(base) + '/search');
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('safesearch', '0');
  return url.toString();
}

/**
 * SearXNG's result shape, kept to what OpenCode's search tool renders: url,
 * title, content and time.published. A result without a URL is dropped, the
 * same as the built-in providers do.
 */
function toResults(payload, limit) {
  const raw = payload && Array.isArray(payload.results) ? payload.results : [];
  const results = [];
  for (const entry of raw) {
    if (!entry || typeof entry.url !== 'string' || !entry.url.trim()) continue;
    const title = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : undefined;
    const content = typeof entry.content === 'string' && entry.content.trim() ? entry.content.trim() : undefined;
    const published = typeof entry.publishedDate === 'string' ? Date.parse(entry.publishedDate) : NaN;
    // Omit missing fields instead of setting them to undefined: OpenCode's
    // WebSearch.Result schema uses optionalKey, which rejects explicit
    // undefined values and fails the whole search when a result (e.g. a
    // SearXNG instant answer with empty content) lacks title or content.
    const result = {
      url: entry.url,
      time: Number.isFinite(published) ? { published: published } : {},
    };
    if (title !== undefined) result.title = title;
    if (content !== undefined) result.content = content;
    results.push(result);
    if (results.length >= limit) break;
  }
  return results;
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

const register = async ({ integration, websearch, app, options }) => {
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
        const connection = await integration.connection.active(PROVIDER_ID);
        const resolved = connection ? await integration.connection.resolve(connection) : undefined;
        const base = readServerUrl(resolved, options);
        if (!base) {
          throw new Error('SearXNG has no server URL yet. Set it in Settings → Web search, or export SEARXNG_URL.');
        }
        const asked = Number(input && input.limit);
        const limit = Math.min(Math.max(Number.isFinite(asked) && asked > 0 ? asked : DEFAULT_LIMIT, 1), MAX_LIMIT);
        const signal = settings.signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const response = await fetch(searchUrl(base, String((input && input.query) || '')), {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'opencode/' + ((app && app.version) || '0'),
          },
          signal: signal,
        });
        if (!response.ok) throw new Error(await describeFailure(response));
        return toResults(await response.json(), limit);
      },
    });
  });
};

export default {
  id: 'opencode.websearch.searxng',
  setup: register,
};
