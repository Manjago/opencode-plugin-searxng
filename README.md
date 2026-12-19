# opencode-plugin-searxng

[SearXNG](https://github.com/searxng/searxng) as a web search provider for [OpenCode](https://opencode.ai) V2.

SearXNG is a self-hosted metasearch engine, so this is web search with **no API key** and no query leaving your own network. The plugin registers `searxng` as a first-class `websearch` provider next to exa, tavily, firecrawl, parallel and tinyfish.

> **Patched fork (0.1.2).** This repository is based on the npm package
> [`opencode-plugin-searxng@0.1.1`](https://www.npmjs.com/package/opencode-plugin-searxng)
> by He-Xun (MIT) and adds a fix for searches failing when SearXNG returns a
> result with an empty `title` or `content`. See [Bug fix](#bug-fix-in-012).

## Bug fix in 0.1.2

OpenCode validates `websearch` results with a schema whose optional fields behave
like `Schema.optionalKey`: a key may be omitted, but if present it must have the
declared type. Explicit `undefined` is rejected.

Version `0.1.1` mapped empty SearXNG fields to `title: undefined` / `content: undefined`.
SearXNG regularly returns entries with empty `content` (for example Yandex
instant answers such as `GENANSWER_BSA`), so whenever one of those landed in the
top 8 results, the whole search failed with the generic message:

```
Unable to search the web for <query>
```

even though `curl 'http://127.0.0.1:8888/search?q=...&format=json'` returned a
valid 200 response.

`0.1.2` omits missing fields instead of setting them to `undefined`:

```js
const result = {
  url: entry.url,
  time: Number.isFinite(published) ? { published: published } : {},
};
if (title !== undefined) result.title = title;
if (content !== undefined) result.content = content;
results.push(result);
```

The repository keeps the original 0.1.1 code in its first commit and the fix in
the second one, so the diff is easy to review and upstream if the original source
repository becomes public.

## Install

This fork is not published to npm. Clone it and point OpenCode at the directory:

```sh
git clone https://github.com/Manjago/opencode-plugin-searxng.git
```

Add the plugin and select the provider in `opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-plugin-searxng",
      "options": { "url": "http://127.0.0.1:8888" }
    }
  ],
  "websearch": { "provider": "searxng" }
}
```

`package` must name the plugin **directory** (it contains `package.json` with
`main`/`exports`). Restart OpenCode after changing the config, then confirm in the
log that the plugin loaded from your clone:

```sh
grep 'loading plugin' ~/.local/share/opencode/log/opencode.log | grep -i searxng | tail -3
```

## Configure the server

The account is a server URL, not an API key. Three ways to set it (first match wins):

1. **Settings → Web search → SearXNG → Server URL** (saved like any provider credential)
2. **Plugin options** in `opencode.jsonc`:

   ```jsonc
   {
     "plugins": [{ "package": "/absolute/path/to/opencode-plugin-searxng", "options": { "url": "http://127.0.0.1:8888" } }]
   }
   ```

3. **`SEARXNG_URL`** environment variable

Bare hosts like `localhost:8088` default to `http://`, and trailing slashes are
trimmed, so what you type in the URL field works as expected.

## Requirement: the instance must publish the JSON format

The provider queries `GET {server}/search?q=...&format=json&safesearch=0`. If the
instance doesn't allow the JSON format, SearXNG answers **403**. Enable it in the
instance's `settings.yml`:

```yaml
search:
  formats:
    - html
    - json
```

### About public instances

Most public SearXNG instances deliberately leave the JSON format off (anti-scraping),
so they will answer 403. Before wiring one up, check it:

```sh
curl -sS 'https://your-instance.example/search?q=test&format=json' -o /dev/null -w '%{http_code}\n'
```

## Options

| Option | Description | Default |
|---|---|---|
| `url` | SearXNG server URL (bare host allowed) | `SEARXNG_URL` |
| `limit` (per request) | Results returned, clamped to 1..20 | 8 |

## Tests

No dependencies; uses the built-in Node test runner:

```sh
npm test
```

## Origin and credits

- Original npm package: `opencode-plugin-searxng@0.1.1`, author He-Xun, MIT.
- Discussion: [anomalyco/opencode#58406](https://github.com/anomalyco/opencode/issues/58406)
  and [anomalyco/opencode#59138](https://github.com/anomalyco/opencode/pull/59138)
  (built-in provider proposal, not merged).
- The original `LICENSE` (`Copyright (c) 2026 He-Xun`) is preserved.

## License

MIT — see [LICENSE](LICENSE).
