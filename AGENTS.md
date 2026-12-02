# Bumpers

Local-first synth and pro-audio gear search aggregator. Japan is the default;
Bay Area, Los Angeles, East Coast and UK are beta regions. `regions.js` is the
shared browser/server/MCP region configuration.

## What Bumpers Is

A free public search tool for finding used synthesizers, electronic music instruments, and pro audio gear across Japanese auction, flea market, and shop sources. Core differentiators: multi-source search, Clean Gear filtering, saved searches with alert mode, Fresh Finds new-listing detection, and Watched gear. No paid tier — free with invite-gated beta.

## Stack

- **Frontend**: Vanilla HTML/CSS/JS — `index.html`, `app.js`, `styles.css`, `design-system.css`
- **Server**: Node (`server.js`) — search aggregation, connector routing, image proxying, Supabase auth routes
- **Backend**: Supabase — `saved_searches`, `user_profiles`, `alpha_invites` tables
- **Browser automation**: Playwright (Mercari fallback only; direct anonymous requests are preferred)

## Running Locally

```sh
cd /home/hanzj/code/brrtz
npm start
```

Open: `http://127.0.0.1:5173`

For iPhone/mobile preview on the same Wi-Fi, use the LAN URL printed by the server.

## Architecture

### Connector Model

Every connector in `server.js` normalizes listings into this common shape:

```js
{
  id: "source-stable-listing-id",
  source: "mercari",
  region: "japan",          // expanding — do not omit
  currency: "JPY",          // expanding — do not omit
  title: "Listing title",
  price: 120000,
  condition: "Used",
  listedAt: "2026-06-07T09:30:00+09:00",
  url: "https://source.example/listing",
  image: "https://source.example/thumb.jpg"
}
```

`region` and `currency` are required on all listings. Source-aware normalization
must retain the actual currency (JPY, USD or GBP), independent of display region.

### Current Sources (`app.js` — `SOURCES` array)

| id | Label | Region | Status |
|---|---|---|---|
| `mercari` | Mercari | japan | Direct anonymous request with Playwright fallback |
| `yahoo-auctions` | Yahoo Auctions | japan | Live |
| `yahoo-fleamarket` | Yahoo Fleamarket | japan | Live |
| `rakuma` | Rakuma | japan | Live, image proxy required |
| `digimart` | Digimart | japan | Assist; Cloudflare blocks automated search |
| `echigoya` | Echigoya Music | japan | Live; direct MakeShop search with local title filtering |
| `offmall` | OFFMALL | japan | Live |
| `hardoff` | Hard Off | japan | Alias for OFFMALL connector |
| `five-g` | Five G | japan | Live, lower volume |
| `implant4` | implant4 | japan | Live, lower volume |
| `reverb` | Reverb | japan | Live, orange source, Japan listings |
| `jimoty` | Jimoty | japan | Live |

US/UK sources are already configured in `regions.js`. eBay uses the official
Browse API; do not replace it with scraping. Reverb uses its public v3 listings
API. An optional server-side token is preferred, but a rejected token retries
the public read anonymously once. Reverb prefers IPv6 egress to avoid shared
host IPv4 reputation blocks, then falls back to ordinary egress; do not replace
this path with scraping.

### Server Routes

- `GET /api/search` — aggregates all connector results
- `GET /api/auth/config` — Supabase public config for browser auth
- `GET /api/cloud/saved-searches` — cloud sync for saved searches
- `GET /api/cloud/profile` — cloud sync for profile preferences
- `GET /api/rakuma-image` — image proxy
- `GET /api/rakuma-thumbnail` — thumbnail proxy

### Saved Search Schema

`SAVED_SEARCH_SCHEMA_VERSION` in `app.js` — **bump this whenever the saved search schema changes** and add a migration check to `shouldMigrateStoredProfiles`.

Current schema fields: `id`, `schemaVersion`, `userId`, `name`, `terms`, `excludes`, `noiseTerms`, `sources`, `regions`, `maxPrice`, `alertMode`, `createdAt`, `updatedAt`, `deletedAt`, `lastScannedAt`, `lastMatchCount`, `lastNewCount`, `lastSourceCount`, `lastScanStatus`, `sync`.

`regions` defaults to `["japan"]` for existing saved searches — always provide a safe fallback.

Local storage key: `bumpers.profiles`

Schema 3 adds explicit cloud region/category persistence. Active browser keys
are owner-scoped; the unscoped key is retained only for recovery. Cloud writes
use revision-checked atomic RPCs and durable deletion records. Before release,
follow `docs/system-repairs-2026-09-16.md`; do not restore delete-all/insert sync.

## Key Conventions

- **Never expose `SUPABASE_SERVICE_ROLE_KEY` in browser code.** Service role key is server-side only (`.env.local`). `SUPABASE_ANON_KEY` is safe for browser auth flows.
- **All connector parse functions return the full common listing shape** — never omit `region` or `currency`.
- **Keep bulky listing/cache data out of saved search records.** Saved searches store user intent (terms, filters), not listing snapshots.
- **Prefer deterministic filtering before adding AI cost.** Clean Gear uses scoring, not model calls.
- **Schema version bumps are required** when adding fields to saved search records — old saves must silently migrate via `hydrateProfile`.
- **Desktop and mobile web use the same codepath.** No separate mobile build.
- **`formatPrice` should read `listing.currency`**, not just the global `appSettings.currency`, so multi-currency result sets display correctly.

## Regional Expansion Plan

The codebase is being made region-aware. When adding US connectors:

1. Add the configured region ID (for example `bay-area`) and `currency: "USD"` to every listing the connector returns
2. Add the source to `SOURCES` in `app.js` with a `region` field
3. Add `regions` filtering to `handleSearch` in `server.js`
4. The Refine modal source list should group sources by region

Keep the Gear Index's deliberately national US source selection intact when
validating metro source membership. Its requests are grouped into valid regions.

## Legal Posture

Bumpers is a **free public tool** — no paid tier, no data resale. Listings are fetched live and linked back to source. This is the defensible position; do not add features that store or republish full listing databases. A Privacy Policy and Terms of Service are required before public launch.

## Invite-Only Beta

- Add tester email to `public.alpha_invites` in Supabase
- Set `BUMPERS_REQUIRE_INVITE=true` and restart server
- Gate is email allowlist based — no typed invite code UI yet

## Assets

- `assets/ICONS-site/brrtz_logo.svg` — main logo
- `assets/ICONS-site/b-favicon.svg` — favicon
- `assets/logos/ICONS/*.svg` — source logos
- `assets/ICONS-site/icon-refine-animated-v02-spin.svg` — refine button

## Design System Contract
- `design-system.css` is generated by the Brrtz design system. NEVER edit it by hand.
- NEVER hardcode colors, font families, font weights, radii, shadows, or
  transition durations in styles.css, inline styles, or JS. Reference the
  CSS variables from design-system.css. If no variable fits, use the nearest
  one and flag it - do not invent a value.
- Signature brand values that MUST come from variables:
  #ff00ff -> var(--color-brand-hot), gradients -> var(--brand-gradient),
  22px card radius -> var(--radius-card-large), 160ms -> var(--motion-standard).
- Dark theme is `body[data-theme="dark"]`. Never write per-theme colors in
  component CSS; theme switching must work purely through the variables.
- When adding a new marketplace source, request a `--source-<id>` token
  instead of hardcoding its color.
