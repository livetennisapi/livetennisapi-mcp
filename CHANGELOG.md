# Changelog

All notable changes are documented here.
This project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.7.4] - 2026-12-30

### Changed
- `get_match_events`, `get_match_odds`, `get_rankings` and `player_stats` need
  the ULTRA plan. On 30 December 2026 the Live Tennis API moved match events,
  market prices, the rankings listing and player records from PRO to ULTRA.
  A Pro subscription that was active when the change took effect keeps these
  while it runs. The tool descriptions, both README tables, `llms-install.md`, the
  package description and `tools.manifest.json` now say ULTRA, and so does the
  market on `get_match`. The tool count stays 25.
- A refusal and `check_api_status` describe PRO as the BASIC data with 10,000
  calls a day and 300 a minute.
- The README no longer names a plan for an always-on dashboard.

### Fixed
- A refused call names the plan the API's answer names, from `upgrade_tier` in
  the 403 body. It used to take the plan from the SDK's own path table, which
  still says PRO for the moved endpoints. An answer that names no plan now
  reads "a higher plan". It used to read "the a higher plan".
- `check_api_status` reads the key's plan from `GET /usage`. PRO and BASIC now
  read the same data, so probing would report a PRO key as BASIC. Probing
  stays as the fallback for an API that does not answer `/usage`.
- `.claude-plugin/plugin.json` and `.mcp.json` carry the release version
  again. 1.7.3 left them at 1.7.2.

### Tests
- `test/tools-output.mjs` checks both fixes against a stub API. Two new cases
  in `test/mutate.py` check that it fails when either one breaks.
- `test/ai-parity.mjs` rewords the four PRO phrases of the livetennisapi-ai
  1.3.1 snapshot until that package carries the ULTRA wording.

## [1.7.3] - 2026-12-28

### Added
- `tools.manifest.json`: the server's own tool list as a file, with the
  version, the count and each tool's name, title and lowest plan (`NONE`,
  `FREE`, `BASIC`, `PRO` or `ULTRA`). It ships in the npm package, and the
  hosted endpoint serves it at `https://mcp.livetennisapi.com/tools.json`.
  The site, the docs and the listings read their tool count from it instead
  of typing a number by hand.
- `scripts/emit-tools-manifest.mjs` writes it from `tools/list` on the built
  server (`npm run manifest`). `test/manifest-fresh.mjs` fails when the
  committed file differs from a fresh emit or the package would not ship it.
  It also fails when the README tool table disagrees with it, or when
  `/tools.json` serves other bytes. It runs in `npm test`, CI and the publish
  workflow.
- `deploy/install-http.sh` refuses an install whose `/tools.json` does not
  state the installed version and the count `tools/list` gave.

### Changed
- The tests read the tool count from `tools.manifest.json` instead of a
  number written into them. Two new cases in `test/mutate.py` check that a
  tool added or moved to another plan without regenerating the file fails.
- The publish workflow waits until npm lists the new version before it
  registers it with the MCP Registry. npm lists a publish a few minutes after
  it accepts it, and the registry refuses a version it cannot find there.

## [1.7.2] - 2026-12-20

### Security
- Every response of the HTTP transport carries
  `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`,
  `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`. The server
  answers JSON to programs, so a browser that lands on a response loads
  nothing, cannot frame it and sends no referrer. A security review found the
  three headers missing. `test/http-headers.mjs` checks them on the 200, 204,
  400, 404, 405 and 429 responses, and runs in `npm test` and CI.
- An unknown path answers 404 with a JSON-RPC body. It used to return Express's
  HTML page, which also replaced the Content-Security-Policy with a weaker one.

## [1.7.1] - 2026-12-18

### Security
- The HTTP transport returns JSON-RPC errors without stack traces. A body
  that is not valid JSON gets
  `{"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error"},"id":null}`
  with status 400. Other body errors, such as a body over 1 MB or an
  unsupported charset, keep their 4xx status with a JSON-RPC body. Anything
  else is a 500 with a fixed message. `X-Powered-By` is off.
  `test/http-errors.mjs` covers this and runs in `npm test` and CI, and five
  new cases in `test/mutate.py` check that it fails when the handler breaks.
- The publish workflow installs with `npm ci --ignore-scripts` and pins npm to
  12.2.3. It downloads `mcp-publisher` 1.8.21 by exact version and checks its
  SHA-256 before running it. CI installs the same way, and both workflows
  check out without persisting the token.

### Changed
- The HTTP transport parses the request body on `/mcp` only, after the rate
  limiter and the CORS headers. A body that fails to parse counts against the
  caller's limit, and a browser client can read the error.
- `deploy/install-http.sh` installs a pinned release with its lockfile. Run it
  from a checkout of the release tag. It fetches that version with `npm pack`,
  checks the tarball against the registry's integrity hash and runs
  `npm ci --omit=dev --ignore-scripts` in `/opt/livetennisapi-mcp/<version>`,
  owned by root. It used to run `npm install -g` with no lockfile.
- The systemd unit runs node from that directory with `NODE_ENV=production`.
  It hides other services' directories with `InaccessiblePaths=`, drops all
  capabilities, and removes `LIVETENNISAPI_KEY` with `UnsetEnvironment=`
  instead of setting it empty. The server needs no key of its own.

### Removed
- `deploy/TUNNEL.md`. Notes about our own hosting moved out of the repo. The
  README says how to self-host with `deploy/install-http.sh`.

## [1.7.0] - 2026-11-29

### Security
- Moved to zod 4 to clear GHSA-mrhx-c7xc-m3w5. Record schemas now name their
  string keys (`z.record(z.string(), ...)`).

### Changed
- The Claude plugin pins its launcher to this version and reads the API key
  from `user_config`, so the key no longer has to sit in the environment.
- GitHub Actions are pinned to commit SHAs.
- Dependency updates: `@modelcontextprotocol/sdk` 1.32.2, express 5.3.0,
  express-rate-limit 8.7.5, hono 4.13.18, `@hono/node-server` 2.1.6,
  livetennisapi 1.10.3, tsup 9 (build only).

### Fixed
- The HTTP transport parses `Authorization: Bearer …` with a single forward
  scan instead of the regex `/^Bearer\s+(.+)$/i`, which ran in quadratic time
  on a header made of many spaces (CodeQL js/polynomial-redos). The parsed
  key is identical for every input. `test/auth.mjs` checks parity with the old
  regex and a 100k-space header under a time budget.

## [1.6.5] - 2026-10-28

### Changed
- Tool descriptions reworded; no behaviour change.

## [1.6.4] - 2026-10-23

### Changed
- Score objects now carry more keys than the tools name. Since 2026-10-23
  every push and WebSocket `score` frame has a `model` field beside `score`
  (`pending`, `ready` or `off`) and leaves twice per state on the push feed,
  and the score object itself has carried `sequence`, `accepted_at`,
  `received_at`, `win_probability_p1_model` and `win_probability_meta` for a
  while. This server reads scores over REST, where a state is one object and
  `model` never appears, so its output is unchanged. `test/tools-output.mjs`
  now drives the match and score tools with a score that carries those keys,
  so the output schemas are known to pass them through without complaint.
  Live-frame consumers (a `PushStream` or `LiveScoreStream` client) should
  dedup on `(match_id, score.sequence, model)`; see the livetennisapi SDK
  1.10.2 notes.

## [1.6.3] - 2026-10-22

### Fixed
- `player_stats` no longer drops sets from a recent match's score when the
  two per-side game lists differ in length, which the spec allows. The
  formatter walked the player's own list only, so `[[6], [4, 6, 5]]` came
  out as `6-4` and `[[], [6, 4]]` as an empty string. It now walks the
  longer list and shows a game count the API does not hold as `?`. Those
  two now read `6-4 ?-6 ?-5` and `?-6 ?-4`, in the structured `score` and
  in the prose alike. `test/tools-output.mjs` covers both shapes and an
  inner null.

## [1.6.2] - 2026-10-22

### Fixed
- Tool errors keep what the API said. A 410 for a merged player id names the
  id that absorbed it, a retired id says there is no successor, a rejected
  parameter carries the API's `detail` and its accepted values, and a 404
  keeps the archive signpost. All of them used to come back as
  `Request failed: merged` or `Request failed: bad_date`.
- `scheduled_time` is back on every match row and `start_time` on every
  fixture: in the output schemas, the structured content and the prose, as
  livetennisapi-ai 1.2.1 has them. An upcoming match now says when it starts.
- The 24 tools shared with livetennisapi-ai match 1.2.1 in full: input and
  output schemas, every field description and `additionalProperties`. 1.6.1
  matched the tool descriptions only. `test/ai-parity.mjs` holds them to a
  stored snapshot of the 1.2.1 definitions
  (`test/fixtures/livetennisapi-ai-1.2.1.tools.json`, written by
  `scripts/ai-parity-snapshot.mjs`). It runs in `npm test` and CI.

### Changed
- livetennisapi raised to ^1.10.1, which types `serve_return.matches_incomplete`.

## [1.6.1] - 2026-10-22

### Changed
- The 24 tools it shares with livetennisapi-ai now carry the same descriptions
  as livetennisapi-ai 1.2.1, word for word.

### Fixed
- `get_fixtures` no longer claims player and date filters. The tool takes `tour`
  and `limit` only.
- `player_stats` description rewritten in plain sentences.

## [1.6.0] - 2026-10-22

### Changed
- `player_stats` now calls `getPlayerStats()` from livetennisapi 1.10.0, the new
  minimum. The temporary fallback to the client's request path is gone.

### Security
- `@modelcontextprotocol/sdk` raised to ^1.32.1, which clears the open high
  advisory on 1.31.x and the moderate hono advisory under it.


### Added
- **`player_stats` (PRO), one new read-only tool** (24 → 25). It reads
  `GET /players/{playerId}/stats` with `player_id`, `from`, `to`, `surface`,
  `level` and `last`. It returns one player's record over completed
  singles matches from 2023 onward: W/L overall, over the last 12 months and by
  surface, venue, level and season. It also returns the set-based record,
  withdrawals and the last N matches, with the score from the player's side.
  On ULTRA it passes `serve_return` through, the summed serve and return
  statistics. A doubles-team id answers `ok: false` with the remedy, as an
  ambiguous name does. A recent match with no opponent maps to null fields.
- The tier-wall message names player records under PRO.

## [1.5.0] — 2026-09-02

### Added
- **`has_analysis` and `has_market` on every match row** (`get_live_matches`,
  `get_upcoming_matches`, `get_recent_results`, `get_match`), in parity with
  `livetennisapi-ai` 1.2.0. The API now answers on every row, every tier
  (server-side since 2026-09-02), whether a model thesis or profile exists for
  the match and whether a match-winner market is mapped to it — the same
  facts `get_match_analysis` and `get_match_odds` report the absence of. An
  agent filters the slate on them in one call instead of collecting one
  "no data" result per match. Booleans; `null` only when the server predates
  the field. The text summary gains one line each, only when the server sent
  the value (`Analysis: available` / `Market: mapped`, or `none`).
- `get_match_analysis` and `get_match_odds` descriptions point at the two
  fields so a model checks the row before spending the call.

## [1.4.0] — 2026-08-07

### Added
- **Five new read-only tools** (19 → 24), same shape as the rest:
  - `get_rankings` (PRO) — the FULL published ranking table in rank order for
    one system (atp, wta, itf_jt, itf_mt, itf_wt), the newest week at or
    before `as_of`. Rows carry `player_name` as published and a null
    `player_id` for players outside the roster — no silent holes.
  - `get_player_rankings` (ULTRA) — point-in-time ranking records for specific
    players: per system, the newest record in force ON OR BEFORE `as_of`.
    Systems are never collapsed; UTR is a rating with null rank/points. ITF
    and UTR history begins 2026-07-29, and the `coverage` field says what
    resolved.
  - `get_match_statistics` (ULTRA) — in-play/final statistics in two families
    kept deliberately separate: DERIVED (rebuilt from the point-by-point
    record) and MEASURED (counted per match: aces, double faults, serve split,
    winners/errors). Absent measured fields are omitted, never zero-filled.
  - `get_charting_player` / `get_charting_match` (ULTRA) — shot-level
    charting data: career profiles and single charted matches with
    the per-set split. Curated coverage (11,646 charted matches), not
    full-slate.
- **Match objects now pass through** `tour`, `tournament_id`, `round_code`,
  `event_status` and `withdrew` — settlement logic can branch on fields
  instead of parsing names, and the prose notes retirements/walkovers.
- **List filters**: `get_live_matches` / `get_upcoming_matches` /
  `get_recent_results` take `tour` (atp, wta, challenger, itf, juniors),
  `player` (ids, max 50), `country` (IOC-style 3-letter) and — where dated —
  `from`/`to`; `get_fixtures` takes `tour`.
- **The three 429 shapes are now distinguished** instead of collapsed into
  "rate limited": the daily cap names the exact `resets_at` instant (it is
  not midnight UTC), the abuse block (`abuse_throttled`) relays
  `retry_at_epoch` with do-not-retry advice, and the per-minute limit keeps
  its Retry-After.
- `scripts/truthcheck.sh` + a CI step pinning current product facts (quota
  grid, docs URL, org identity, the resets_at story).

### Changed
- Quota copy documents the 2026-08-06 grid: FREE 30/min · 100/day, BASIC
  60/min · 1,000/day, PRO 300/min · 10,000/day, ULTRA 600/min · 500,000/day —
  with free-key polling guidance (≥15 min).
- Tour phrasing everywhere: ATP, WTA, Challenger, ITF **and juniors**.
- README/llms-install tool tables list all 24 tools with tier gates; the
  hosted endpoint's own 60/300 req/min limiter is now described so it cannot
  be misread as an API quota.
- `glama.json` maintainer is the `livetennisapi` org, not a personal account.
- `livetennisapi` dependency floor raised to ^1.4.0 — the SDK release that
  carries the rankings, statistics and charting methods, so every tool goes
  through the official client (no raw HTTP anywhere).
- Dependencies: `@modelcontextprotocol/sdk` 1.30.0, `express-rate-limit`
  8.6.1, `@types/node` 26; transitive security fixes via `npm audit fix`
  (hono, `@hono/node-server`, ip-address, fast-uri).
- **Node floor raised to 20.** Node 18 has been EOL since 2025-04, and
  `@hono/node-server` 2.x — the MCP SDK's HTTP-transport dependency, bumped
  by the security fixes — requires Node >= 20, so ">=18" would be a claim
  the HTTP transport can no longer honour.

## [1.3.0] — 2026-08-03

### Added
- **Seven new read-only tools** (12 → 19), same shape as the rest — titles,
  parameter descriptions, `outputSchema` + `structuredContent`, read-only
  annotations, tier walls as normal results:
  - `search_tournaments` / `get_tournament` (FREE) — the tournament catalogue,
    the stable id space match objects carry as `tournament_id`: surface,
    indoor, host city/country and category where curated.
  - `search_archive_matches` / `get_archive_match` (BASIC, or any History
    plan) — the **results archive (1968–2022)**: ATP and WTA, main draws,
    qualifying and the ITF/futures tiers. Winner/loser-shaped results with
    ranks and seeds AT THE TIME of the match; the detail read adds per-match
    serve statistics where the era recorded them (null for most pre-1991
    rows, honestly). The archive ends 2022-12-31, exactly where
    `get_recent_results` begins.
  - `search_archive_players` (BASIC/History) — archive bios: hand, DOB,
    country, height, career-high rank and the week it was first reached.
  - `get_archive_career` (BASIC/History) — career W-L by surface/level/year,
    titles, and summed serve stats with honest coverage
    (`matches_with_stats`).
  - `get_h2h` (BASIC/History) — cross-era head-to-head: the results archive
    plus the completed matches from 2023 on in one record. Each meeting's
    `winner` is 1|2 of the request, and carries its `outcome` so walkovers
    and retirements can be excluded.
- **Ambiguous names come back as candidates, not errors.** `/h2h` and the
  career endpoint refuse a fragment matching more than one player
  (`ambiguous_name`) rather than summing two people into one record; the
  guard now relays the candidate list as a normal result so the model can
  disambiguate instead of retrying blind.

### Changed
- `livetennisapi` dependency floor raised to ^1.3.0 (the SDK release that
  carries the archive, h2h and tournament methods).
- Tier blurbs (tool results and `check_api_status`) now name the results
  archive (1968–2022) and head-to-head under BASIC, and tournaments under
  FREE.
- `server.json` (MCP Registry) and `manifest.json` (MCPB) bumped in lockstep
  with the package version.

## [1.2.3] — 2026-08-02

### Changed
- README Plans table now shows the FREE tier ($0, no card) and correctly places
  completed-match listings at BASIC (or any History plan) instead of bundling
  "results" with the free surface.
- Tier-wall example answer points at the in-place upgrade flow
  (`/subscribe/upgrade`) instead of the pricing page.
- `manifest.json` (MCPB) and `server.json` (MCP Registry) versions re-synced to
  the package version — they had drifted to 1.0.4 and 1.2.2.
- `livetennisapi` dependency floor raised to ^1.2.0.

## [1.2.2] — 2026-07-22

### Changed
- Package description and README state that the odds and win-probability tools
  require the PRO and ULTRA plans. All twelve tools are present on any key, but
  the free tier serves scores, players and fixtures, so leading with odds
  described the product line rather than what a new install actually returns.

## [1.2.1] — 2026-07-22

### Added
- **`/.well-known/glama.json`** on the HTTP transport, proving domain ownership
  to directories that verify maintainership by fetching a file from the server's
  own domain.

  The address is read from `MCP_MAINTAINER_EMAIL` rather than committed. This
  repository is public, and a maintainer's address baked into the source is a
  spam target for anyone reading it. The route is registered only when that
  variable is set, so a self-hoster never accidentally serves ours.

## [1.2.0] — 2026-07-22

### Added
- **Structured output on every tool.** Each of the 12 tools now declares an
  `outputSchema` and returns `structuredContent` alongside the existing prose,
  so a program can read fields directly instead of re-parsing English. The prose
  is unchanged, so nothing regresses for current users.

  This is riskier than it sounds and is covered by a test accordingly. Declaring
  an output schema makes the SDK **throw** on any non-error result that omits
  structured content — and a tier wall, a missing key and an empty result are
  all deliberately non-error here. Left to each tool to remember, that would
  have 500'd all twelve at once. Instead `guard()` emits the structured half
  itself, so no individual tool can forget.

- **Tool annotations** — `readOnlyHint`, `destructiveHint: false`,
  `idempotentHint`, `openWorldHint`. These are simply true: every tool is a GET
  against a live external API. Clients can use them to decide what is safe to
  call without confirmation.

- **Titles and complete parameter descriptions** on all 12 tools, so a client
  can render and prompt for every input without guessing.

- `test/tools-output.mjs` drives all 12 tools on both the no-key and success
  paths against a stub API, and `test/mutate.py` now covers `src/server.ts`
  too — 13 mutations, including one that removes exactly the structured-content
  guarantee described above.

### Changed
- The no-key message no longer assumes stdio. It previously said only "set the
  LIVETENNISAPI_KEY environment variable", which is wrong advice for anyone
  calling the hosted HTTP endpoint; it now names both.
- `Match.id` and `Player.id` are nullable in the output schemas, because the
  SDK types allow their absence. Asserting otherwise would have made the
  schema lie rather than make the data safe.

## [1.1.0] — 2026-07-22

### Added
- **A Streamable-HTTP transport** (`dist/http.js`, bin
  `livetennisapi-mcp-http`), so the server can be reached over HTTP by clients
  and directories that cannot run a local stdio process. Directories that
  introspect over HTTP could previously only see an opaque bundle, and listed
  the server with no capabilities.

  It is **multi-tenant**, which is the whole design constraint. The stdio server
  reads one key from the environment into one long-lived client; hosting that
  binary as-is would serve every anonymous caller on the operator's key, at the
  operator's tier, silently and permanently. So each request builds its own
  server bound to the key that request presented, the transport runs stateless
  so no session map can hand one caller another's server, and there is
  deliberately **no fallback** to `LIVETENNISAPI_KEY`. The systemd unit clears
  that variable outright as defence in depth.

- **Per-caller rate limiting** — 60 req/min anonymous, 300 keyed, both tunable
  via `MCP_RATE_LIMIT_ANON` / `MCP_RATE_LIMIT_KEYED`. Keyed on the caller's API
  key rather than IP, because the endpoint sits behind a Cloudflare tunnel where
  every request arrives from `127.0.0.1` — an IP-keyed limiter would put every
  user in one bucket and let the first busy client lock out the rest.

- **Deployment**: a hardened systemd unit (`DynamicUser`, syscall filtering,
  loopback-only bind, memory caps) plus an install script that verifies the
  running service is loopback-bound and does not leak a key before it exits.

- **Mutation testing** (`npm run test:mutation`) covering both transport tests.
  Added because the first rate-limit test passed against a limiter that bucketed
  globally: inferring isolation from status codes cannot work, since the limit
  is chosen per request while the counter may be shared. The test now reads the
  `RateLimit` header and asserts a fresh caller starts with a full budget.

### Changed
- `src/server.ts` now holds the tool definitions, shared by both transports, so
  stdio and HTTP cannot drift apart.

## [1.0.4] — 2026-07-22

### Fixed
- **A full MCP introspection pass errored twice.** This server exposes tools
  only, and the SDK registers the `resources/*` and `prompts/*` handlers lazily
  — so `resources/list` and `prompts/list` answered `-32601 Method not found`.
  That is spec-correct (the capabilities were never advertised, so a conforming
  client would not call them), but automated indexers are not conforming
  clients: Glama documents its introspection pass as `tools/list`,
  `resources/list`, `prompts/list` run unconditionally, and a pass that errors
  twice is a plausible way to end up unindexed and unscored.

  Both now advertise the capability and return an empty collection, which is
  the honest answer — supported, nothing in it. Preferable to registering a
  placeholder resource purely to satisfy an indexer, which would put a fake
  entry in front of real users. `test/protocol.mjs` covers the full triple.

### Added
- `Dockerfile` — indexers need to build and run the server to introspect it.
  Multi-stage, dev dependencies dropped, runs as the unprivileged `node` user.
  Works with no credentials: the no-key path stays non-fatal by design.

## [1.0.3] — 2026-07-21

### Fixed
- **`check_api_status` reported a valid FREE key as "Could not reach the API".**
  The tier probe calls `listCompletedMatches()` — `/history/matches`, which is
  BASIC-gated — and did not catch `UpgradeRequired`. On a FREE key that 403
  escaped to the outer handler and was rendered as an unreachable API. The probe
  also started the ladder at `BASIC`, so a free key could never have been named
  correctly even had it not thrown. The history probe is now caught and
  identifies FREE, and the upward climb is skipped for it (a FREE key cannot
  hold PRO/ULTRA).

### Changed
- Tier legends in the probe result and the tier-wall explanation list the new
  FREE tier, and the no-key prompts point at the no-card signup
  (<https://livetennisapi.com/subscribe/free>) rather than the pricing page.
- `glama.json` claims maintainership of the Glama listing.

## [1.0.2] — 2026-07-19

### Added
- Listed in the [official MCP Registry](https://registry.modelcontextprotocol.io)
  as `io.github.livetennisapi/livetennisapi-mcp`, so MCP clients can discover the
  server programmatically. Adds `server.json` and the `mcpName` ownership marker,
  published from CI via GitHub OIDC.

### Fixed
- `check_api_status` reported a PRO or ULTRA key as BASIC whenever the events
  probe hit a match with no recorded events: `NotFound` was treated as "not
  entitled" when it actually proves the call was allowed. Only `UpgradeRequired`
  now stops the tier ladder.
- Guarded against a non-JSON response body decoding to `undefined` and being
  dereferenced in `get_match`, `get_match_score`, `get_match_odds`,
  `get_match_analysis` and `get_player`.

### Changed
- `CHANGELOG.md` is now included in the published tarball.

## [1.0.1] — 2026-07-19

### Changed
- Published from CI via npm Trusted Publishing (OIDC), so this release carries a
  signed provenance attestation. 1.0.0 did not: npm requires a package to exist
  before OIDC can be configured, so it had to be published manually.

### Added
- `test/protocol.mjs` — drives the built server over stdio and asserts the
  handshake, all 12 tools, and that the missing-key path degrades to a helpful
  message rather than an error.
- Release workflow, security policy, contributing guide, issue templates.

## [1.0.0] — 2026-07-19

First release.

### Added
- 12 read-only MCP tools over the Live Tennis API: live and upcoming matches,
  match detail and score, player search and profile, fixtures, recent results,
  match events, odds, model analysis, and an API status check.
- Tier-aware responses: a `403 upgrade_required` becomes a plain-English
  explanation naming the required plan, returned as a normal result rather than
  an error.
- `check_api_status` probes upward to report which plan the configured key is on.

### Notes
- Published without a provenance attestation. npm requires a package to exist
  before OIDC trusted publishing can be configured, so 1.0.0 had to be published
  manually. Later releases are published from CI with provenance.
