<p align="center">
  <img src="assets/logo-400.png" alt="Live Tennis API" width="200">
</p>

<h1 align="center">Live Tennis API for Claude</h1>

<p align="center">Live tennis scores and match data in Claude, from the hosted Live Tennis API server.</p>

<p align="center">
  <a href="https://livetennisapi.com">Website</a> ·
  <a href="https://docs.livetennisapi.com">Docs</a> ·
  <a href="https://livetennisapi.com/pricing">Pricing</a> ·
  <a href="https://docs.livetennisapi.com/changelog.html">Changelog</a> ·
  <a href="https://livetennisapi.com/subscribe/free">Free key</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
</p>

This plugin connects Claude to the Live Tennis API. Ask what's live right now, who serves
next in a match, a player's ranking, or how two players have done against each
other. It covers ATP, WTA, Challenger, ITF and juniors, plus a results archive from 1968
to 2022.

## What you get

25 read-only tools on the hosted server at `https://mcp.livetennisapi.com/mcp`:

- live matches, live scores and match statistics
- upcoming matches and fixtures
- recent results, the 1968 to 2022 archive and head-to-head records
- players, rankings, tournaments and per-player stats from 2023 on
- match-winner market prices and the model's win probability for a match
- a status check that shows which plan your key is on

None of the tools change anything. Some need a paid plan, and each tool's description
says which. Plans and prices are on the [pricing page](https://livetennisapi.com/pricing).

The plugin also has one skill, `polymarket-tennis`. It helps you build observe-only
Polymarket and Kalshi tennis market tools on the open-source `polymarket-tennis` Python
package. It never places orders and never touches wallets or private keys.

## Your API key

Get a free key at [livetennisapi.com/subscribe/free](https://livetennisapi.com/subscribe/free).
No card is needed. When you turn the plugin on, Claude asks for your Live Tennis API key.
In Claude Code you can change it later in `/config`. The key is stored as a secret.

You can skip the key. The tools still show up, and each call answers with how to
add a key.

## What the plugin sends and where

The plugin installs nothing on your computer and runs no code there. Each tool call goes
over HTTPS to `mcp.livetennisapi.com`, with your key in the `Authorization` header. That
server passes the call to the Live Tennis API at `api.livetennisapi.com` with the same key
and sends back the answer.

The hosted server keeps no key of its own and has no fallback key. It doesn't write keys
to its logs, and it collects no usage telemetry. The API keeps usage records while your
account exists, as the [privacy policy](https://livetennisapi.com/privacy) says.

The `polymarket-tennis` skill helps you write code that runs on your own computer. When
you run that code, or ask Claude to run it, it reads public market data without a key
from Polymarket (`gamma-api.polymarket.com`) and Kalshi (`api.elections.kalshi.com`). It
reads live scores from `api.livetennisapi.com` with your Live Tennis API key.

## Source and support

The hosted server is the MIT-licensed `livetennisapi-mcp` package. Its source is on the
[main branch of this repository](https://github.com/livetennisapi/livetennisapi-mcp). This
`claude-directory` branch holds only the Claude plugin.

Questions or bugs: open an [issue](https://github.com/livetennisapi/livetennisapi-mcp/issues)
or write to hello@livetennisapi.com.

## License

MIT. See [LICENSE](LICENSE).
