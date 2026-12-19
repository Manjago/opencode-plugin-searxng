import assert from 'node:assert/strict';
import test from 'node:test';

import plugin from '../src/index.js';

function makeContext() {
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
    options: { url: 'http://127.0.0.1:8888' },
  };
  return {
    ctx,
    provider: () => provider,
  };
}

async function runSearch(payload, input = { query: 'hello world' }) {
  const { ctx, provider } = makeContext();
  await plugin.setup(ctx);
  const originalFetch = globalThis.fetch;
  let requestedUrl;
  globalThis.fetch = async (url) => {
    requestedUrl = String(url);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const results = await provider().execute(input, {});
    return { results, requestedUrl };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('omits missing title and content instead of setting them to undefined', async () => {
  const { results } = await runSearch({
    results: [
      {
        url: 'http://yandex.ru/genanswer_fake_BSA',
        title: 'GENANSWER_BSA',
        content: '',
        engine: 'yandex',
      },
      {
        url: 'https://example.com/',
        title: '  Example  ',
        content: '  Snippet  ',
        publishedDate: '2026-12-18T16:33:53',
      },
    ],
  });

  assert.equal(results.length, 2);
  assert.deepEqual(results[0], {
    url: 'http://yandex.ru/genanswer_fake_BSA',
    title: 'GENANSWER_BSA',
    time: {},
  });
  assert.equal('content' in results[0], false);

  assert.deepEqual(results[1], {
    url: 'https://example.com/',
    title: 'Example',
    content: 'Snippet',
    time: { published: Date.parse('2026-12-18T16:33:53') },
  });
});

test('drops results without a URL and respects the limit', async () => {
  const { results } = await runSearch({
    results: [
      { title: 'no url', content: 'x' },
      { url: '   ', title: 'blank url', content: 'x' },
      { url: 'https://one.example/', title: 'One', content: '' },
      { url: 'https://two.example/', title: '', content: '' },
      { url: 'https://three.example/', title: 'Three', content: 'x' },
    ],
  }, { query: 'test', limit: 2 });

  assert.deepEqual(results.map((r) => r.url), [
    'https://one.example/',
    'https://two.example/',
  ]);
  assert.equal('title' in results[1], false);
  assert.equal('content' in results[1], false);
});

test('builds the SearXNG JSON request with safesearch off', async () => {
  const { requestedUrl } = await runSearch({ results: [] }, { query: 'hello world' });
  const url = new URL(requestedUrl);
  assert.equal(url.origin + url.pathname, 'http://127.0.0.1:8888/search');
  assert.equal(url.searchParams.get('q'), 'hello world');
  assert.equal(url.searchParams.get('format'), 'json');
  assert.equal(url.searchParams.get('safesearch'), '0');
});
