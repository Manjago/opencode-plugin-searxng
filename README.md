# opencode-plugin-searxng

[SearXNG](https://github.com/searxng/searxng) as a web search provider for [OpenCode](https://opencode.ai).

SearXNG is a self-hosted metasearch engine, so this is web search with **no API key** and no query leaving your own network. It registers as a first-class provider next to exa, tavily, firecrawl, parallel and tinyfish.

## Install

```sh
opencode plugin add opencode-plugin-searxng
```

Then select it as the web search provider — in Settings → Web search, or in `opencode.jsonc`:

```jsonc
{
  "websearch": { "provider": "searxng" }
}
```

If your OpenCode build doesn't have `opencode plugin add`, add the package manually: `npm install opencode-plugin-searxng` in the directory where your `opencode.jsonc` lives, then add it to the config:

```jsonc
{
  "plugins": [{ "package": "opencode-plugin-searxng" }]
}
```

## Configure the server

The account is a server URL, not an API key. Three ways to set it (first match wins):

1. **Settings → Web search → SearXNG → Server URL** (saved like any provider credential)
2. **Plugin options** in `opencode.jsonc`:

   ```jsonc
   {
     "plugins": [{ "package": "opencode-plugin-searxng", "options": { "url": "http://localhost:8088" } }]
   }
   ```

3. **`SEARXNG_URL`** environment variable

Bare hosts like `localhost:8088` default to `http://`, and trailing slashes are trimmed, so what you type in the URL field works as expected.

## Requirement: the instance must publish the JSON format

The provider queries `GET {server}/search?q=...&format=json`. If the instance doesn't allow the JSON format, SearXNG answers **403**. Enable it in the instance's `settings.yml`:

```yaml
search:
  formats:
    - html
    - json
```

### About public instances

Most public SearXNG instances deliberately leave the JSON format off (anti-scraping), so they will answer 403. Before wiring one up, check it:

```sh
curl -sS 'https://your-instance.example/search?q=test&format=json' -o /dev/null -w '%{http_code}\n'
```

`200` = usable, `403` = JSON disabled. A self-hosted instance (docker/podman, one `settings.yml` line) is the reliable route.

## Behavior

- `GET {server}/search?q=...&format=json&safesearch=0`, 20-second timeout
- Results mapped to OpenCode's search shape: `url`, `title`, `content`, `time.published`
- Entries without a URL are dropped; the first 8 results are kept
- A 403 reports *"enable `json` in `search.formats`"* instead of failing opaquely; a missing URL reports how to configure the server

## Known limitation

Providers registered by plugins don't take part in the 429 rate-limit cooldown / provider failover (see [anomalyco/opencode#58327](https://github.com/anomalyco/opencode/issues/58327)). With a single self-hosted server this rarely matters.

## Relationship to the built-in provider

Anomalyco/opencode#59138 proposes the same provider built into core. If it lands, the provider id stays `searxng`: delete this plugin from your config and keep `websearch.provider: "searxng"` unchanged.

## License

MIT
