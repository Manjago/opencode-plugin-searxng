import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import plugin from '../src/index.js';

const BASE_OPTIONS = {
  url: 'http://127.0.0.1:8888',
  stats: false,
  excludeEnginesForLatin: [],
};

function makeContext(options) {
  let provider;
  const ctx = {
    integration: {
      transform: async () => {},
      connection: {
        active: async () => undefined,
        resolve: async () => undefined,
      },
    },
    websearch: {
      transform: async (cb) => {
        await cb({
          add: (entry) => {
            provider = entry;
          },
        });
      },
    },
    app: { version: '0.0.0-test' },
    options,
  };
  return {
    ctx,
    provider: () => provider,
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function runSearch(payload, { input = { query: 'hello world' }, options = BASE_OPTIONS, config } = {}) {
  const { ctx, provider } = makeContext(options);
  await plugin.setup(ctx);
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    const requested = String(url);
    requests.push(requested);
    if (new URL(requested).pathname === '/config') {
      return jsonResponse(config || { engines: [] });
    }
    return jsonResponse(payload);
  };
  try {
    const results = await provider().execute(input, {});
    return { results, requests };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('filters junk, deduplicates and applies the limit after filtering', async () => {
  const { results } = await runSearch({
    results: [
      { title: 'no url', content: 'x' },
      { url: '   ', title: 'blank url', content: 'x' },
      { url: 'http:///go/v1/abc', title: 'Broken host', content: 'x' },
      { url: 'http://yandex.ru/genanswer_fake_BSA', title: 'GENANSWER_BSA', content: '' },
      { url: 'http://yandex.ru/ecom_group_encyclopedia?from=upper', title: 'ECOM', content: '' },
      { url: 'http://yandex.ru/currency_converter', title: 'Currency', content: 'x' },
      { url: 'https://translate.yandex.ru/dictionary/en-ru/per', title: 'Per translation', content: 'x' },
      { url: 'https://wooordhunt.ru/word/per', title: 'Per', content: 'x' },
      { url: 'https://empty.example/', title: '', content: '   ' },
      {
        url: 'https://one.example/',
        title: '  One  ',
        content: '  Snippet  ',
        publishedDate: '2026-12-18T16:33:53',
      },
      { url: 'https://one.example', title: 'Duplicate', content: 'dup' },
      { url: 'https://two.example/', title: '', content: 'Snippet two' },
      { url: 'https://three.example/', title: 'Three', content: 'x' },
    ],
  }, { input: { query: 'test', limit: 2 } });

  assert.deepEqual(results.map((r) => r.url), [
    'https://one.example/',
    'https://two.example/',
  ]);
  assert.deepEqual(results[0], {
    url: 'https://one.example/',
    title: 'One',
    content: 'Snippet',
    time: { published: Date.parse('2026-12-18T16:33:53') },
  });
  assert.equal('title' in results[1], false);
  assert.equal(results[1].content, 'Snippet two');
});

test('omits missing title and content instead of setting them to undefined', async () => {
  const { results } = await runSearch({
    results: [
      { url: 'https://no-title.example/', title: '', content: 'Only snippet' },
      { url: 'https://no-content.example/', title: 'Only title', content: '' },
    ],
  });

  assert.equal(results.length, 2);
  assert.equal('title' in results[0], false);
  assert.equal(results[0].content, 'Only snippet');
  assert.equal(results[1].title, 'Only title');
  assert.equal('content' in results[1], false);
  assert.deepEqual(results[0].time, {});
});

test('builds the SearXNG JSON request with safesearch off', async () => {
  const { requests } = await runSearch({ results: [] }, { input: { query: 'hello world' } });
  const url = new URL(requests[0]);
  assert.equal(url.origin + url.pathname, 'http://127.0.0.1:8888/search');
  assert.equal(url.searchParams.get('q'), 'hello world');
  assert.equal(url.searchParams.get('format'), 'json');
  assert.equal(url.searchParams.get('safesearch'), '0');
  assert.equal(url.searchParams.get('engines'), null);
});

test('excludes configured engines for Latin queries and keeps them for Cyrillic', async () => {
  const options = { ...BASE_OPTIONS, excludeEnginesForLatin: ['yandex'] };
  const config = {
    engines: [
      { name: 'wikipedia', enabled: true, categories: ['general'] },
      { name: 'bing', enabled: true, categories: ['general', 'web'] },
      { name: 'yandex', enabled: true, categories: ['general'] },
      { name: 'brave', enabled: false, categories: ['general', 'web'] },
      { name: 'lingva', enabled: true, categories: ['general', 'translate'] },
    ],
  };

  const latin = await runSearch({ results: [] }, {
    input: { query: 'per capita income' },
    options,
    config,
  });
  const latinUrl = new URL(latin.requests.find((r) => new URL(r).pathname === '/search'));
  assert.equal(latinUrl.searchParams.get('engines'), 'wikipedia,bing,lingva');

  const cyrillic = await runSearch({ results: [] }, {
    input: { query: 'население россии' },
    options,
    config,
  });
  assert.equal(cyrillic.requests.some((r) => new URL(r).pathname === '/config'), false);
  const cyrillicUrl = new URL(cyrillic.requests[0]);
  assert.equal(cyrillicUrl.searchParams.get('engines'), null);
});

test('writes monthly JSONL statistics with truncated query and drop counters', async () => {
  const statsDir = await mkdtemp(path.join(tmpdir(), 'searxng-stats-'));
  const query = 'q'.repeat(250);
  await runSearch({
    results: [
      { url: 'http://yandex.ru/genanswer_fake_BSA', title: 'GENANSWER_BSA', content: '' },
      { url: 'https://ok.example/', title: 'OK', content: 'snippet' },
    ],
    unresponsive_engines: [['duckduckgo', 'CAPTCHA']],
  }, {
    input: { query },
    options: { ...BASE_OPTIONS, stats: true, statsDir },
  });

  const files = await readdir(statsDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^searxng-stats-\d{4}-\d{2}\.jsonl$/);
  const lines = (await readFile(path.join(statsDir, files[0]), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.query.length, 200);
  assert.equal(entry.httpStatus, 200);
  assert.equal(entry.rawCount, 2);
  assert.equal(entry.returnedCount, 1);
  assert.equal(entry.dropped.pseudo, 1);
  assert.deepEqual(entry.unresponsive, [['duckduckgo', 'CAPTCHA']]);
  assert.equal(entry.error, null);
  assert.ok(entry.durationMs >= 0);
});

test('throws a descriptive error when results are empty and engines are unavailable', async () => {
  await assert.rejects(
    () => runSearch({
      results: [],
      unresponsive_engines: [
        ['duckduckgo', 'CAPTCHA'],
        ['brave', 'Suspended: too many requests'],
      ],
    }),
    /SearXNG returned no results; unavailable engines: duckduckgo \(CAPTCHA\), brave \(Suspended: too many requests\)/,
  );
});

test('returns an empty array when there are simply no results', async () => {
  const { results } = await runSearch({ results: [], unresponsive_engines: [] });
  assert.deepEqual(results, []);
});

test('throttles concurrent searches', async () => {
  const { ctx, provider } = makeContext({
    ...BASE_OPTIONS,
    maxConcurrent: 1,
    minIntervalMs: 0,
  });
  await plugin.setup(ctx);
  const originalFetch = globalThis.fetch;
  let active = 0;
  let maxActive = 0;
  globalThis.fetch = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    return jsonResponse({
      results: [{ url: 'https://example.com/', title: 'Example', content: 'Snippet' }],
    });
  };
  try {
    const exec = (query) => provider().execute({ query }, {});
    const all = await Promise.all([exec('один'), exec('два'), exec('три')]);
    assert.equal(maxActive, 1);
    assert.equal(all.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
