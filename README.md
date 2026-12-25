# ProbeScale Zero-Intrusion Release Gate (GitHub Action)

[![Website](https://img.shields.io/badge/probescale.com-docs-0d9488)](https://probescale.com/en/docs/ci-release-gate)
[![License: MIT](https://img.shields.io/badge/license-MIT-0a0a0a)](LICENSE)

100% read-only external CI release gate by [ProbeScale](https://probescale.com). ProbeScale **never** touches your repository, source code, or `GITHUB_TOKEN` — it only probes your Preview URL or freshly deployed Production URL from the outside and fails the workflow if a deterministic SEO/GEO/Soft-404/CSP/MCP regression is detected.

## Quick Start (PR Preview Gate)

```yaml
name: ProbeScale Preview Gate
on:
  pull_request:

permissions:
  contents: read
  pull-requests: write # Used locally by the runner to post the PR summary comment

jobs:
  release-gate:
    runs-on: ubuntu-latest
    steps:
      - name: Run ProbeScale Zero-Intrusion Gate
        uses: Followhongyun/probescale-gate@v1
        with:
          api-key: ${{ secrets.PROBESCALE_API_KEY }}
          project-slug: acme-web
          url: https://pr-${{ github.event.pull_request.number }}.acme-web.pages.dev
          urls: |
            /
            /pricing
            /docs
          mode: preview
          browser-check: 'false' # Set to 'true' for headless Chromium runtime check (2 cr/URL, max 3 URLs)
          fail-on: soft-404,accidental-noindex,ai-bot-block,llms-txt-fake-html,empty-ssr,mcp-breaking
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

## Available `fail-on` Rules (12 Rules)
- `soft-404` — Fails if `/__probescale-soft404-canary` returns HTTP 200 HTML (or redirects to an HTML page) instead of a true 404.
- `accidental-noindex` — Fails if a public page emits `noindex`.
- `ai-bot-block` — Fails if `robots.txt` blocks AI search/user-fetch bots (`OAI-SearchBot`, `ChatGPT-User`, `Claude-SearchBot`, `Claude-Web`, `PerplexityBot`, `Perplexity-User`). Training-only rules (such as Cloudflare `Content-Signal: search=yes,ai-train=no`) do not trigger this rule.
- `llms-txt-fake-html` — Fails if `/llms.txt` is unreachable or returns an HTML SPA fallback.
- `canonical-mismatch` — Fails if `<link rel="canonical">` is missing or drifted.
- `empty-ssr` — Fails if raw HTML is an empty client-rendered SPA or Next.js App Router shell.
- `http-error` — Fails on unexpected HTTP status codes or assertion errors.
- `mcp-breaking` — Fails when a monitored Streamable HTTP MCP endpoint fails handshake or introduces breaking tool schema changes.
- `csp-hash-mismatch` — Fails if an inline `<script>` body's SHA-256 hash does not match the `script-src` hash allowlist in `Content-Security-Policy` (catches white-screen inline CSP drift).
- `payload-bloat` — Opt-in (warning by default): flags oversized uncompressed HTML (`> 500 KB` high / `> 250 KB` warn) or inline script payloads (`> 300 KB` high / `> 120 KB` warn) that stall on weak networks.
- `cache-bypass` — Opt-in (warning by default): flags anonymous `Set-Cookie` headers or `private, no-store` on prerendered public HTML that prevent CDN edge caching.
- `browser-runtime-error` — Automatically enabled when `browser-check: 'true'` (2 credits/URL, max 3 URLs): flags uncaught `pageerror`, `console.error`, React/Next hydration failures, and same-origin script/document HTTP ≥400 errors in headless Chromium.

## Documentation & Support

- [CI Release Gate Documentation](https://probescale.com/en/docs/ci-release-gate)
- [ProbeScale Free Diagnostic Tools](https://probescale.com/en/tools)
- [Pricing (Commercial Free Tier Included)](https://probescale.com/en/pricing)
