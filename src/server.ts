/**
 * The MCP server itself — every tool, transport-agnostic.
 *
 * Split out of index.ts so the same tool definitions serve BOTH transports and
 * cannot drift apart. The stdio entry point (index.ts) and the HTTP entry point
 * (http.ts) each call `createServer` and differ only in where the key comes from.
 *
 * The API key is a PARAMETER, deliberately — it used to be a module-level
 * `process.env` read shared by one long-lived client. That is correct for stdio
 * (one user, one machine, their own key) and unsafe for anything network-facing:
 * a hosted instance built that way serves every anonymous caller on the
 * operator's key, at the operator's tier. Passing it in lets http.ts build one
 * server per request, bound to that caller's key and nothing else.
 *
 * Every tool returns BOTH prose and structured content
 * ----------------------------------------------------
 * The prose is what a model reads; the structured content is what a program
 * reads without re-parsing English. Declaring an `outputSchema` is what makes
 * the latter trustworthy — but it also makes the SDK THROW on any non-error
 * result that omits `structuredContent`. Since a tier wall, a missing key and an
 * empty result are all deliberately non-error here, that trap is easy to fall
 * into once per tool. So `guard()` below emits the structured half itself, and no
 * individual tool can forget.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  APIStatusError,
  BadRequest,
  LiveTennisAPI,
  NotFound,
  RateLimited,
  Unauthorized,
  UpgradeRequired,
  formatScore,
  type ArchiveMatch,
  type ArchiveParticipant,
  type Match,
  type MatchStatisticsSide,
  type RankingRecord,
  type Tournament,
} from 'livetennisapi';
import { z } from 'zod';

export const VERSION = '1.7.4';

/** The plan names the API uses, upper-cased the way this server prints them. */
const PLAN_NAMES = new Set(['FREE', 'BASIC', 'PRO', 'ULTRA']);

/**
 * What each plan reads, for a refused call and for check_api_status.
 *
 * On 30 Dec 2026 match events, market prices, the rankings listing and player
 * records moved from PRO to ULTRA. PRO now reads the BASIC data with a larger
 * quota. A Pro subscription active at the change keeps them (KEPT_PRO).
 */
const PLAN_LADDER =
  'FREE  = live and upcoming matches, scores, players, fixtures, tournaments\n' +
  'BASIC = + historical results, the results archive (1968 to 2022), head-to-head\n' +
  'PRO   = the BASIC data, with 10,000 calls a day and 300 a minute\n' +
  'ULTRA = + match events, market prices, the rankings listing, player records, model analysis, ' +
  'win probability, as-of rankings, in-play statistics, shot-level charting, the live feed';

const KEPT_PRO =
  'Match events, market prices, the rankings listing and player records moved from PRO to ULTRA ' +
  'on 30 December 2026. A Pro subscription that was active when the change took effect keeps these while it runs.';

/**
 * The plan a refused call needs, as the API's own answer names it, or null.
 *
 * The 403 body carries `upgrade_tier` ("ultra"). The SDK's `requiredTier`
 * comes from a path table compiled into the SDK, and livetennisapi 1.10.4
 * still maps /events, /markets, /rankings and /stats to PRO after the API
 * moved them to ULTRA (30 Dec 2026). So only the body is trusted. An answer
 * that names no plan gets "a higher plan", never a guess from the path.
 */
function requiredPlan(err: UpgradeRequired): string | null {
  const named = (err.body as { upgrade_tier?: unknown } | undefined)?.upgrade_tier;
  const plan = typeof named === 'string' ? named.trim().toUpperCase() : '';
  return PLAN_NAMES.has(plan) ? plan : null;
}

type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** What a tool body hands back: prose for the model, fields for the program. */
type Payload = { text: string; data?: Record<string, unknown> };

/**
 * Every tool is a read. Nothing here can modify anything, so these hints are
 * simply true — they are not a claim made to look agreeable to an indexer.
 * `openWorldHint` is true because the data comes from a live external API whose
 * contents change between calls.
 */
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

// -- shared output field definitions -----------------------------------------
// Declared once so every tool describes the same concept the same way.

const okField = z
  .boolean()
  .describe(
    'True when the request succeeded, including when the answer is an empty list. False for a missing or ' +
      'rejected key, a plan that does not include this data, an unknown id, a rate limit or a network error. ' +
      'The message then says what to do. check_api_status is the exception: it is true whenever the API ' +
      'answered, and reports API key problems in the message.',
  );

const messageField = z
  .string()
  .describe('Human-readable summary of the result, safe to relay to the user verbatim.');

const MatchOut = z.object({
  // Nullable, not required: the SDK type allows a match without an id, and
  // asserting otherwise would make the schema lie rather than make the data safe.
  id: z.number().nullable().describe('Match id. Pass to get_match, get_match_score, get_match_events or get_match_odds.'),
  tour: z
    .string()
    .nullable()
    .describe('atp, wta, challenger, itf or juniors. Null when no tour is recorded (exhibitions, team events).'),
  tournament: z.string().nullable().describe('Event name, e.g. "Wimbledon".'),
  tournament_id: z.string().nullable().describe('Stable tournament id. Pass to get_tournament. Null where uncatalogued.'),
  round: z.string().nullable().describe('Round within the event, e.g. "QF".'),
  round_code: z
    .string()
    .nullable()
    .describe('Round in the normalized vocabulary (F, SF, QF, R16 ... Q). Null when the label is unrecognised, never guessed.'),
  player1: z.string().nullable().describe('Name of player 1.'),
  player2: z.string().nullable().describe('Name of player 2.'),
  score: z.string().nullable().describe('Formatted score line, e.g. "6-4 3-6 2-1".'),
  status: z.string().nullable().describe('One of live, upcoming, completed or cancelled.'),
  scheduled_time: z
    .string()
    .nullable()
    .describe('Scheduled start, UTC ISO-8601. Null when no start time is set yet.'),
  surface: z.string().nullable().describe('Court surface, e.g. hard, clay, grass.'),
  indoor: z.boolean().nullable().describe('True when played indoors.'),
  serving: z.number().nullable().describe('1 or 2 while a point is in play, otherwise null.'),
  winner: z.number().nullable().describe('1 or 2 once decided, otherwise null.'),
  event_status: z
    .string()
    .nullable()
    .describe(
      'How the match ended (or paused) when it did not run its course: Retired, Cancelled, Walk Over, ' +
        'Postponed or Interrupted. Null means completed normally OR never resolved. Branch settlement logic here.',
    ),
  event_status_updated_at: z
    .string()
    .nullable()
    .describe(
      'The instant the current event_status was recorded, UTC ISO-8601 (added 2026-08-19). ' +
        'Null while the status has never changed since the field was introduced. Never backfilled.',
    ),
  withdrew: z
    .number()
    .nullable()
    .describe(
      'Completed matches only: which player retired or conceded the walkover, 1 or 2. ' +
        'Null means "not a withdrawal, or no evidence", never a guess.',
    ),
  has_analysis: z
    .boolean()
    .nullable()
    .describe(
      'Whether a model thesis or profile exists for this match (added 2026-09-02, every tier). ' +
        'Filter on this before calling get_match_analysis, which reports the same absence. ' +
        'Null only when the server predates the field.',
    ),
  has_market: z
    .boolean()
    .nullable()
    .describe(
      'Whether a match-winner market is mapped to this match (added 2026-09-02, every tier). ' +
        'Filter on this before calling get_match_odds, which reports the same absence. ' +
        'Null only when the server predates the field.',
    ),
  win_probability_p1: z
    .number()
    .nullable()
    .describe('Model probability that player 1 wins, 0-1. Requires the ULTRA plan, null otherwise.'),
});

const PlayerOut = z.object({
  id: z.number().nullable().describe('Player id. Pass to get_player.'),
  name: z.string().nullable().describe('Player name.'),
  country: z.string().nullable().describe('Country code.'),
  ranking: z.number().nullable().describe('Current singles ranking.'),
  ranking_points: z.number().nullable().describe('Ranking points.'),
  ranking_movement: z.string().nullable().describe('Recent movement in the rankings.'),
  hand: z.string().nullable().describe('"R" or "L".'),
  birthday: z.string().nullable().describe('Date of birth, ISO date.'),
  tour: z.string().nullable().describe('ATP, WTA, Challenger or ITF.'),
});

const FixtureOut = z.object({
  event_date: z.string().nullable().describe('Scheduled date, YYYY-MM-DD.'),
  start_time: z
    .string()
    .nullable()
    .describe('Scheduled start, UTC ISO-8601. Null until the order of play assigns a time.'),
  tournament: z.string().nullable().describe('Event name.'),
  round: z.string().nullable().describe('Round within the event.'),
  player1: z.string().nullable().describe('Name of player 1.'),
  player2: z.string().nullable().describe('Name of player 2.'),
});

const PriceOut = z.object({
  side: z.number().nullable().describe('Which player this price is for, 1 or 2.'),
  mid: z.number().nullable().describe('Mid price, 0-1, readable as implied probability.'),
  bid: z.number().nullable().describe('Best bid.'),
  ask: z.number().nullable().describe('Best ask.'),
  timestamp: z.string().nullable().describe('When the price was observed.'),
});

const TournamentOut = z.object({
  id: z.string().nullable().describe('Stable tournament id, the same id match objects carry as tournament_id.'),
  name: z.string().nullable().describe('Tournament name.'),
  tour: z.string().nullable().describe('atp, wta, challenger, itf or juniors.'),
  surface: z.string().nullable().describe('Court surface: hard, clay or grass.'),
  indoor: z.boolean().nullable().describe('True when played indoors.'),
  city: z.string().nullable().describe('Host city, from a curated table. Null where not curated.'),
  country: z.string().nullable().describe('Host country, ISO-3166 alpha-2. Null where not curated.'),
  category: z
    .string()
    .nullable()
    .describe(
      'Tournament category (grand_slam, masters_1000, tour_finals, atp_500, atp_250, wta_1000, ' +
        'wta_500, wta_250, wta_125, challenger, itf, juniors). Set only where the category is ' +
        'unambiguous. Null otherwise, never derived from the name.',
    ),
});

const ArchiveSideOut = z.object({
  name: z.string().nullable().describe('Player name as the corpus records it.'),
  country: z.string().nullable().describe('3-letter country code.'),
  rank: z.number().nullable().describe('Rank AT THE TIME of the match, as published.'),
  seed: z.number().nullable().describe('Seeding, where seeded.'),
  player_id: z
    .number()
    .nullable()
    .describe('Corpus person id. Join it to search_archive_players results for bios. NOT a roster player id.'),
  hand: z.string().nullable().describe('"R" or "L".'),
  height_cm: z.number().nullable().describe('Height in cm, where recorded.'),
  age: z.number().nullable().describe('Age at the time of the match.'),
  entry: z.string().nullable().describe('Draw entry where recorded (WC, Q, LL, ...). Null for direct acceptances.'),
});

const ArchiveMatchOut = z.object({
  id: z.number().nullable().describe('Archive match id. Pass to get_archive_match for the detail read with stats.'),
  tour: z.string().nullable().describe('atp or wta. The results archive covers those two tours.'),
  tournament: z.string().nullable().describe('Tournament name.'),
  event_date: z
    .string()
    .nullable()
    .describe("The tournament START date. Per-match dates do not exist in this era's records."),
  round: z.string().nullable().describe('Round code: F, SF, QF, R16 … Q1-Q4.'),
  level: z.string().nullable().describe('Tier code: G, M, A, F, D, C, O, or a futures category code.'),
  surface: z.string().nullable().describe('Court surface.'),
  score: z.string().nullable().describe('The final score as published, e.g. "6-4 7-6(5)", "6-3 RET", "W/O".'),
  outcome: z
    .string()
    .nullable()
    .describe('completed, retired, walkover, default or abandoned. Parsed, null when unparseable.'),
  winner: ArchiveSideOut.describe('The winner, a stored field in the corpus, never an inference.'),
  loser: ArchiveSideOut.describe('The loser.'),
});

const ArchiveBioOut = z.object({
  id: z
    .number()
    .nullable()
    .describe('Corpus person id, the id archive match rows carry as winner/loser player_id. NOT a roster id.'),
  tour: z.string().nullable().describe('atp or wta.'),
  name: z.string().nullable().describe('Player name.'),
  hand: z.string().nullable().describe('"R" or "L".'),
  dob: z.string().nullable().describe('Date of birth, ISO date.'),
  country: z.string().nullable().describe('3-letter country code.'),
  height_cm: z.number().nullable().describe('Height in cm.'),
  career_high_rank: z.number().nullable().describe("Career-high rank, from the archive's weekly ranking tables."),
  career_high_date: z.string().nullable().describe('The earliest week the career-high rank was reached.'),
});

const H2HMeetingOut = z.object({
  era: z
    .string()
    .nullable()
    .describe('"archive" (results archive, 1968-2022) or "current" (completed matches from 2023 onward).'),
  date: z.string().nullable().describe('Match date (current era) or tournament start date (archive era).'),
  tournament: z.string().nullable().describe('Tournament name.'),
  round: z.string().nullable().describe('Round.'),
  surface: z.string().nullable().describe('Court surface.'),
  score: z.string().nullable().describe('Final score (archive rows only. Read current rows from get_match).'),
  outcome: z.string().nullable().describe('completed, retired, walkover, ... Exclude non-completed yourself if needed.'),
  winner: z
    .number()
    .nullable()
    .describe('1 or 2 OF THE REQUEST (player1/player2 as you passed them), not of the underlying match row.'),
  match_id: z.number().nullable().describe('Our match id (current era rows). Pass to get_match.'),
});

const RankingRowOut = z.object({
  player_id: z.number().nullable().describe('Roster player id. Null on listing rows for players outside our roster.'),
  player_name: z.string().nullable().describe('Player name as it appears in the ranking (listing rows).'),
  system: z.string().nullable().describe('atp, wta, itf_jt, itf_mt, itf_wt or utr. Systems are never comparable.'),
  rank: z.number().nullable().describe('Null for UTR (a rating, not a ranking).'),
  points: z.number().nullable().describe('Null for UTR.'),
  previous_rank: z.number().nullable().describe('Rank at the preceding snapshot week (ATP/WTA only, null elsewhere).'),
  rank_movement: z.number().nullable().describe("Signed weekly rank movement (ITF systems only)."),
  rating: z.number().nullable().describe('UTR only, null elsewhere.'),
  effective_date: z.string().nullable().describe('The publication week this record took effect, YYYY-MM-DD.'),
});

const StatsSideOut = z.object({
  derived: z
    .record(z.string(), z.number().nullable())
    .describe(
      'Rebuilt from the point-by-point record: service/return games and points, hold_pct, break_pct, ' +
        'break points faced/saved/converted. Null percentages mean a zero denominator, never 0.',
    ),
  measured: z
    .record(z.string(), z.number().nullable())
    .nullable()
    .describe(
      'Counted per match: aces, double_faults, the serve split, winners/unforced errors where covered. ' +
        'Absent fields are omitted, never zero-filled. Quantities named in both families are computed two ' +
        'different ways: a cross-check, not a duplication.',
    ),
});

/** Normalise `undefined` to `null` — the schemas above are nullable, not optional. */
const n = <T,>(v: T | undefined | null): T | null => (v == null ? null : v);

function rankingRowOut(r: RankingRecord): z.infer<typeof RankingRowOut> {
  return {
    player_id: n(r.player_id),
    player_name: n(r.player_name),
    system: n(r.system),
    rank: n(r.rank),
    points: n(r.points),
    previous_rank: n(r.previous_rank),
    rank_movement: n(r.rank_movement),
    rating: n(r.rating),
    effective_date: n(r.effective_date),
  };
}

/** One-line prose for a ranking record — `#3 Player Name · 7,000 pts (prev 4) · eff. 2026-08-03`. */
function rankingLine(r: RankingRecord): string {
  const who = r.player_name ?? (r.player_id != null ? `player ${r.player_id}` : '?');
  const bits = [
    r.rank != null ? `#${r.rank}` : r.rating != null ? `UTR ${r.rating}` : '#?',
    who,
    r.points != null ? `· ${r.points} pts` : '',
    r.previous_rank != null ? `(prev ${r.previous_rank})` : '',
    r.rank_movement != null && r.rank_movement !== 0 ? `(${r.rank_movement > 0 ? '+' : ''}${r.rank_movement})` : '',
  ].filter(Boolean);
  return bits.join(' ');
}

function matchOut(m: Match): z.infer<typeof MatchOut> {
  return {
    id: n(m.id),
    tour: n(m.tour),
    tournament: n(m.tournament),
    tournament_id: n(m.tournament_id),
    round: n(m.round),
    round_code: n(m.round_code),
    player1: n(m.players?.p1?.name),
    player2: n(m.players?.p2?.name),
    score: n(formatScore(m.score)),
    status: n(m.status),
    scheduled_time: n(m.scheduled_time),
    surface: n(m.surface),
    indoor: n(m.indoor),
    serving: n(m.score?.server),
    winner: n(m.winner),
    event_status: n(m.event_status),
    // Typed in livetennisapi >= 1.5; until this repo's pin moves it is only
    // reachable through the Extensible index signature, hence the cast.
    event_status_updated_at: n(m.event_status_updated_at as string | null | undefined),
    withdrew: n(m.withdrew),
    // Typed in livetennisapi >= 1.9; until this repo's pin moves they are only
    // reachable through the Extensible index signature, hence the casts.
    has_analysis: n(m.has_analysis as boolean | undefined),
    has_market: n(m.has_market as boolean | undefined),
    win_probability_p1: n(m.score?.win_probability_p1),
  };
}

function tournamentOut(t: Tournament): z.infer<typeof TournamentOut> {
  return {
    id: n(t.id),
    name: n(t.name),
    tour: n(t.tour),
    surface: n(t.surface),
    indoor: n(t.indoor),
    city: n(t.city),
    country: n(t.country),
    category: n(t.category),
  };
}

function archiveSideOut(p: ArchiveParticipant | undefined): z.infer<typeof ArchiveSideOut> {
  return {
    name: n(p?.name),
    country: n(p?.country),
    rank: n(p?.rank),
    seed: n(p?.seed),
    player_id: n(p?.player_id),
    hand: n(p?.hand),
    height_cm: n(p?.height_cm),
    age: n(p?.age),
    entry: n(p?.entry),
  };
}

function archiveMatchOut(m: ArchiveMatch): z.infer<typeof ArchiveMatchOut> {
  return {
    id: n(m.id),
    tour: n(m.tour),
    tournament: n(m.tournament),
    event_date: n(m.event_date),
    round: n(m.round),
    level: n(m.level),
    surface: n(m.surface),
    score: n(m.score),
    outcome: n(m.outcome),
    winner: archiveSideOut(m.winner),
    loser: archiveSideOut(m.loser),
  };
}

/** Compact one-line archive-result summary, mirroring `summarise()` for live matches. */
function summariseArchive(m: ArchiveMatch): string {
  const w = m.winner?.name ?? '?';
  const l = m.loser?.name ?? '?';
  const rank = (p: ArchiveParticipant | undefined) => (p?.rank != null ? ` (rank ${p.rank})` : '');
  const bits = [
    `[${m.id}] ${m.event_date ?? '?'} ${m.tournament ?? 'Unknown event'}${m.round ? ` — ${m.round}` : ''}`,
    `  ${w}${rank(m.winner)} d. ${l}${rank(m.loser)}  ${m.score ?? ''}`.trimEnd(),
  ];
  if (m.surface) bits.push(`  Surface: ${m.surface}`);
  if (m.outcome && m.outcome !== 'completed') bits.push(`  Outcome: ${m.outcome}`);
  return bits.join('\n');
}

/** Compact one-line match summary — token-efficient for a model to read. */
function summarise(match: Match): string {
  const p1 = match.players?.p1?.name ?? '?';
  const p2 = match.players?.p2?.name ?? '?';
  const serving = match.score?.server === 1 ? ' (serving)' : '';
  const serving2 = match.score?.server === 2 ? ' (serving)' : '';
  const bits = [
    `[${match.id}] ${match.tournament ?? 'Unknown event'}${match.round ? ` — ${match.round}` : ''}` +
      `${match.tour ? ` · ${match.tour}` : ''}`,
    `  ${p1}${serving} vs ${p2}${serving2}`,
    `  Score: ${formatScore(match.score)}`,
  ];
  if (match.surface) bits.push(`  Surface: ${match.surface}${match.indoor ? ' (indoor)' : ''}`);
  if (match.status && match.status !== 'live') bits.push(`  Status: ${match.status}`);
  if (match.status === 'upcoming' && match.scheduled_time) bits.push(`  Starts: ${match.scheduled_time}`);
  if (match.winner) bits.push(`  Winner: ${match.winner === 1 ? p1 : p2}`);
  if (match.event_status) {
    bits.push(`  Event status: ${match.event_status}${match.withdrew ? ` (player ${match.withdrew} withdrew)` : ''}`);
  }
  // Only when the server sent them (added 2026-09-02) — an older server omits
  // both, and the summary must not invent a coverage claim.
  const hasAnalysis = match.has_analysis as boolean | undefined;
  const hasMarket = match.has_market as boolean | undefined;
  if (hasAnalysis != null) bits.push(`  Analysis: ${hasAnalysis ? 'available' : 'none'}`);
  if (hasMarket != null) bits.push(`  Market: ${hasMarket ? 'mapped' : 'none'}`);
  if (match.score?.win_probability_p1 != null) {
    bits.push(`  Model win probability (${p1}): ${(match.score.win_probability_p1 * 100).toFixed(1)}%`);
  }
  return bits.join('\n');
}

/**
 * Build a fully-configured MCP server bound to ONE API key.
 *
 * Everything that touches credentials — the client, the guard, every tool —
 * is created inside this closure, so two servers built from two keys share no
 * mutable state. That property is what makes the HTTP transport safe to expose.
 */
export function createServer(apiKey: string, baseUrl?: string): McpServer {
  const client = new LiveTennisAPI({ apiKey, baseUrl });

  /** A non-error, no-data result: tier walls, key problems, empty responses. */
  const fail = (message: string): ToolResult => ({
    content: [{ type: 'text', text: message }],
    structuredContent: { ok: false, message },
  });

  /**
   * Run a tool body, translating API failures into text the model can act on.
   *
   * A tier wall is deliberately **not** an error result: it is a normal,
   * expected state with a clear remedy, and marking it as an error tends to make
   * clients retry or bail rather than relay the upgrade path to the user.
   *
   * Every return path carries `structuredContent`, because each tool declares an
   * output schema and the SDK throws on a non-error result without one.
   */
  async function guard(run: () => Promise<Payload>): Promise<ToolResult> {
    if (!apiKey) {
      return fail(
        'No API key configured. Set LIVETENNISAPI_KEY in your MCP client config, or — if you ' +
          'are calling the hosted endpoint over HTTP — send it as "Authorization: Bearer twjp_…". ' +
          'Get a free key, no card, at https://livetennisapi.com/subscribe/free',
      );
    }
    try {
      const { text: body, data } = await run();
      return {
        content: [{ type: 'text', text: body }],
        structuredContent: { ok: true, message: body, ...(data ?? {}) },
      };
    } catch (err) {
      if (err instanceof UpgradeRequired) {
        const plan = requiredPlan(err);
        return fail(
          (plan
            ? `This data requires the ${plan} plan, and the configured API key is on a lower plan. `
            : 'This data requires a higher plan than the one the configured API key is on. ') +
            'Nothing is wrong with the key. The current plan does not include this endpoint. ' +
            `Upgrade at https://livetennisapi.com/#pricing\n\n${PLAN_LADDER}`,
        );
      }
      if (err instanceof Unauthorized) {
        return fail(
          'The API key was rejected — it is missing, unknown, or disabled. Check the key in ' +
            'your MCP client config. Keys are at https://livetennisapi.com',
        );
      }
      if (err instanceof NotFound) {
        // /players/{id} and its stats answer a corpus person id with a signpost
        // (`detail` + `see`) to the archive lookup that holds it. Relay it, or
        // the model concludes the player does not exist.
        const body = err.body as { detail?: string; see?: string } | undefined;
        const signpost = body?.detail ? ` ${body.detail}${body.see ? ` See ${body.see}` : ''}` : '';
        return fail(`No data found for that request. The id may be wrong, or there may be no data yet.${signpost}`);
      }
      if (err instanceof APIStatusError && err.status === 410) {
        // 410 is the one status the SDK leaves on the base class. The body is a
        // forwarding address, which is the whole reason the API answers 410
        // rather than 404: a merged id names the record that absorbed it, a
        // retired id says there is none. Without it the model retries the dead id.
        const body = err.body as { merged_into?: number | null; merged_at?: string; detail?: string } | undefined;
        const since = body?.merged_at ? ` since ${body.merged_at}` : '';
        const why = body?.detail ? ` ${body.detail}` : '';
        if (body?.merged_into != null) {
          return fail(
            `That id is gone${since}: it was merged into id ${body.merged_into}. ` +
              `Re-point your records at ${body.merged_into} and retry with that id.${why}`,
          );
        }
        return fail(`That id is gone${since}: it was retired with no successor, so there is nothing to forward to. Drop the id.${why}`);
      }
      if (err instanceof RateLimited) {
        // Three distinct 429s, each with a different correct reaction. Collapsing
        // them into "rate limited, retry" makes a model retry through a daily cap
        // or an abuse block — the one thing that must not happen.
        const body = err.body as
          | { error?: string; scope?: string; limit_per_day?: number; resets_at?: string; retry_at_epoch?: number }
          | undefined;
        if (err.errorCode === 'abuse_throttled' || body?.retry_at_epoch != null) {
          const resumes = body?.retry_at_epoch != null ? new Date(body.retry_at_epoch * 1000).toISOString() : null;
          return fail(
            `This key is temporarily blocked (abuse_throttled) — a 24-hour block applied to clients that ` +
              `keep hammering the API after repeated rate-limit responses.${resumes ? ` Requests resume at ${resumes}.` : ''} ` +
              `Do NOT retry until then; fix the retry loop that kept requesting through 429s instead.`,
          );
        }
        if (body?.scope === 'day' || body?.resets_at) {
          return fail(
            `Daily request quota reached for this plan${body?.limit_per_day != null ? ` (${body.limit_per_day} requests/day)` : ''}.` +
              `${body?.resets_at ? ` The quota resets at ${body.resets_at}.` : ''} Retrying before then cannot succeed — ` +
              `wait for the reset, or upgrade at https://livetennisapi.com/subscribe/upgrade`,
          );
        }
        const wait = err.retryAfter ? ` Retry in about ${err.retryAfter}s.` : '';
        return fail(`Per-minute rate limit reached for this plan.${wait}`);
      }
      if (err instanceof BadRequest && err.errorCode === 'ambiguous_name') {
        // /h2h, /history/archive/career and /charting/players refuse a fragment
        // matching more than one player — two people summed into one record
        // would be a wrong answer, not a convenience. Relay the candidates so
        // the model can disambiguate instead of retrying blind.
        const candidates = (err.body as { candidates?: unknown } | undefined)?.candidates;
        const list = Array.isArray(candidates) ? candidates.join(', ') : '';
        return fail(
          `That name fragment matches more than one player${list ? `: ${list}` : ''}. ` +
            'The API refuses to sum two people into one record, so nothing was guessed — ' +
            'retry with a more specific name (one of the candidates above).',
        );
      }
      if (err instanceof BadRequest && err.errorCode === 'doubles_not_supported') {
        // /players/{id}/stats refuses a doubles-team id. Like ambiguous_name it
        // is a refusal with a remedy, so it goes out as ok:false, not as data.
        return fail('That id is a doubles team. Player stats cover singles only — query each member player id instead.');
      }
      if (err instanceof BadRequest) {
        // Every other 400 is a rejected parameter, and the body says which and
        // why: `error` is the code, `detail` the explanation, `allowed` the
        // values an enumerated parameter accepts. Relay all three, so the model
        // corrects the call instead of guessing from "bad_date".
        const body = err.body as { detail?: string; allowed?: unknown } | undefined;
        const code = err.errorCode ? ` (${err.errorCode})` : '';
        const why = body?.detail ? ` ${body.detail}` : '';
        const allowed = Array.isArray(body?.allowed) && body.allowed.length ? ` Accepted values: ${body.allowed.join(', ')}.` : '';
        return fail(`The API rejected the request${code}.${why}${allowed} Correct the parameter and retry.`);
      }
      // A genuine fault, unlike everything above. isError exempts it from output
      // validation, so no structured content is required here. The API's own
      // `detail`, when it sent one, says more than the status line does.
      const detail = err instanceof APIStatusError ? (err.body as { detail?: unknown } | undefined)?.detail : undefined;
      return {
        content: [
          {
            type: 'text',
            text: `Request failed: ${err instanceof Error ? err.message : String(err)}${typeof detail === 'string' ? ` ${detail}` : ''}`,
          },
        ],
        isError: true,
      };
    }
  }

  const server = new McpServer({ name: 'livetennisapi', version: VERSION });

  // This server exposes tools only — no resources, no prompts. The SDK registers
  // the `resources/*` and `prompts/*` handlers lazily, i.e. only once you add one,
  // so without this block those methods answer `-32601 Method not found`.
  //
  // That is spec-correct: we do not advertise the capabilities, so a conforming
  // client should never call them. Automated indexers are not conforming clients.
  // Glama, for one, documents its introspection pass as `tools/list`,
  // `resources/list`, `prompts/list` unconditionally — and a run that errors twice
  // is a plausible way to end up unscored.
  //
  // So answer them honestly instead: the capability is supported, the collection
  // is empty. Preferable to registering a placeholder resource just to keep an
  // indexer happy, which would put a fake entry in front of real users.
  server.server.registerCapabilities({ resources: {}, prompts: {} });
  server.server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
  server.server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [],
  }));
  server.server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [] }));

  const limitField = (max: number, fallback: number, what: string) =>
    z.number().int().min(1).max(max).default(fallback).describe(`Maximum ${what} to return (1-${max}).`);

  const matchIdField = z
    .number()
    .int()
    .describe('Match id, as returned by get_live_matches, get_upcoming_matches or get_recent_results.');

  // -- shared list filters, declared once so every list tool describes them the same way --

  const tourField = z
    .enum(['atp', 'wta', 'challenger', 'itf', 'juniors'])
    .optional()
    .describe(
      'Tour filter. Each name covers its doubles variants. Exhibition/team events carry no tour and are ' +
        'excluded whenever the filter is used.',
    );
  const playerFilterField = z
    .array(z.number().int())
    .max(50)
    .optional()
    .describe('Player ids (from search_players), max 50. Keeps matches where ANY listed player is either participant.');
  const countryField = z
    .string()
    .length(3)
    .optional()
    .describe(
      "Either participant's country: the lowercase 3-letter IOC-style code the Player object returns " +
        '(e.g. ned, sui, gre), NOT ISO-3166. Players with no recorded country never match.',
    );
  const fromField = z.string().optional().describe('Earliest play date: YYYY-MM-DD (a whole UTC day) or ISO-8601 datetime.');
  const toField = z.string().optional().describe('Latest play date: YYYY-MM-DD or ISO-8601. Must not precede from.');

  // -- BASIC --------------------------------------------------------------------

  server.registerTool(
    'get_live_matches',
    {
      title: 'Live matches',
      description:
        'List tennis matches currently in progress, with live scores. Covers ATP, WTA, ' +
        'Challenger, ITF and juniors. Use this for "what tennis is on right now". ' +
        'Works on the FREE plan (no card needed).',
      inputSchema: {
        tour: tourField,
        player: playerFilterField,
        country: countryField,
        limit: limitField(200, 20, 'matches'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        matches: z.array(MatchOut).optional().describe('The live matches, most relevant first.'),
      },
      annotations: READ_ONLY,
    },
    ({ tour, player, country, limit }) =>
      guard(async () => {
        const page = await client.listMatches({ status: 'live', tour, player, country, limit });
        if (!page.data.length) return { text: 'No matches are live right now.', data: { matches: [] } };
        return {
          text: `${page.data.length} live match(es):\n\n${page.data.map(summarise).join('\n\n')}`,
          data: { matches: page.data.map(matchOut) },
        };
      }),
  );

  server.registerTool(
    'get_upcoming_matches',
    {
      title: 'Upcoming matches',
      description:
        'List tennis matches scheduled to start soon, with players, tournament and start time. ' +
        'Use this for "who plays next" or to find a match id before it starts. Works on the FREE plan (no card needed).',
      inputSchema: {
        tour: tourField,
        player: playerFilterField,
        country: countryField,
        from: fromField,
        to: toField,
        limit: limitField(200, 20, 'matches'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        matches: z.array(MatchOut).optional().describe('Matches due to start, soonest first.'),
      },
      annotations: READ_ONLY,
    },
    ({ tour, player, country, from, to, limit }) =>
      guard(async () => {
        const page = await client.listMatches({ status: 'upcoming', tour, player, country, from, to, limit });
        if (!page.data.length) return { text: 'No upcoming matches are scheduled.', data: { matches: [] } };
        return {
          text: `${page.data.length} upcoming match(es):\n\n${page.data.map(summarise).join('\n\n')}`,
          data: { matches: page.data.map(matchOut) },
        };
      }),
  );

  server.registerTool(
    'get_match',
    {
      title: 'Match detail',
      description:
        'Full detail for one match by id: players, score, surface, round and status. ' +
        'Includes market prices and model analysis on ULTRA.' +
        ' Works on the FREE plan (no card needed).',
      inputSchema: { match_id: matchIdField },
      outputSchema: {
        ok: okField,
        message: messageField,
        match: MatchOut.optional().describe('The match.'),
        market: z
          .object({
            question: z.string().nullable().describe('The market being priced.'),
            prices: z.array(PriceOut).describe('Current prices per player.'),
          })
          .optional()
          .describe('Match-winner market. Requires the ULTRA plan, absent otherwise.'),
        analysis: z
          .object({
            win_probability_p1: z.number().nullable().describe('Model probability player 1 wins, 0-1.'),
            key_factors: z.array(z.string()).describe('Drivers behind the model view.'),
          })
          .optional()
          .describe('Model analysis. Requires the ULTRA plan, absent otherwise.'),
      },
      annotations: READ_ONLY,
    },
    ({ match_id }) =>
      guard(async () => {
        const match = await client.getMatch(match_id);
        if (!match) return { text: 'No data returned for that match id.' };
        let out = summarise(match);
        const data: Record<string, unknown> = { match: matchOut(match) };
        if (match.market) {
          out += `\n\nMarket: ${match.market.question ?? '-'}`;
          for (const price of match.market.prices ?? []) {
            out += `\n  Side ${price.side}: mid ${price.mid ?? '-'} (bid ${price.bid ?? '-'} / ask ${price.ask ?? '-'})`;
          }
          data.market = {
            question: n(match.market.question),
            prices: (match.market.prices ?? []).map((p) => ({
              side: n(p.side),
              mid: n(p.mid),
              bid: n(p.bid),
              ask: n(p.ask),
              timestamp: n(p.timestamp),
            })),
          };
        }
        if (match.analysis?.profile) {
          const profile = match.analysis.profile;
          out += `\n\nModel analysis:`;
          if (profile.win_probability_p1 != null) {
            out += `\n  Win probability (player 1): ${(profile.win_probability_p1 * 100).toFixed(1)}%`;
          }
          if (profile.key_factors?.length) out += `\n  Key factors: ${profile.key_factors.join('; ')}`;
          data.analysis = {
            win_probability_p1: n(profile.win_probability_p1),
            key_factors: profile.key_factors ?? [],
          };
        }
        return { text: out, data };
      }),
  );

  server.registerTool(
    'get_match_score',
    {
      title: 'Match score',
      description:
        "Current score for one match. This is the fastest read, with the lowest latency. Use it when you only need the score and already know the match id. Works on the FREE plan (no card needed).",
      inputSchema: { match_id: matchIdField },
      outputSchema: {
        ok: okField,
        message: messageField,
        score: z
          .object({
            formatted: z.string().describe('Formatted score line.'),
            sets: z.array(z.number()).nullable().describe('Sets won per player.'),
            serving: z.number().nullable().describe('Which player is serving, 1 or 2.'),
            is_tiebreak: z.boolean().nullable().describe('True during a tiebreak.'),
            win_probability_p1: z.number().nullable().describe('Model probability player 1 wins, 0-1. ULTRA only.'),
          })
          .optional()
          .describe('The current score.'),
      },
      annotations: READ_ONLY,
    },
    ({ match_id }) =>
      guard(async () => {
        const score = await client.getMatchScore(match_id);
        if (!score) return { text: 'No score available for that match yet.' };
        const parts = [`Score: ${formatScore(score)}`];
        if (score.sets) parts.push(`Sets: ${score.sets.join('-')}`);
        if (score.server) parts.push(`Serving: player ${score.server}`);
        if (score.is_tiebreak) parts.push('In a tiebreak');
        if (score.win_probability_p1 != null) {
          parts.push(`Model win probability (player 1): ${(score.win_probability_p1 * 100).toFixed(1)}%`);
        }
        return {
          text: parts.join('\n'),
          data: {
            score: {
              formatted: formatScore(score),
              sets: n(score.sets),
              serving: n(score.server),
              is_tiebreak: n(score.is_tiebreak),
              win_probability_p1: n(score.win_probability_p1),
            },
          },
        };
      }),
  );

  server.registerTool(
    'search_players',
    {
      title: 'Search players',
      description:
        'Search tennis players by name. Returns id, country, ranking and tour. Use the ' +
        'returned id with get_player.' +
        ' Works on the FREE plan (no card needed).',
      inputSchema: {
        query: z.string().min(1).describe('Full or partial player name, e.g. "alcaraz".'),
        limit: limitField(200, 10, 'players'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        players: z.array(PlayerOut).optional().describe('Matching players, best match first.'),
      },
      annotations: READ_ONLY,
    },
    ({ query, limit }) =>
      guard(async () => {
        const page = await client.searchPlayers(query, { limit });
        if (!page.data.length) return { text: `No players matched "${query}".`, data: { players: [] } };
        return {
          text: page.data
            .map(
              (p) =>
                `[${p.id}] ${p.name ?? '?'}${p.country ? ` (${p.country})` : ''}` +
                `${p.ranking != null ? ` — rank ${p.ranking}` : ''}${p.tour ? ` · ${p.tour}` : ''}`,
            )
            .join('\n'),
          data: {
            players: page.data.map((p) => ({
              id: n(p.id),
              name: n(p.name),
              country: n(p.country),
              ranking: n(p.ranking),
              ranking_points: n(p.ranking_points),
              ranking_movement: n(p.ranking_movement),
              hand: n(p.hand),
              birthday: n(p.birthday),
              tour: n(p.tour),
            })),
          },
        };
      }),
  );

  server.registerTool(
    'get_player',
    {
      title: 'Player profile',
      description: "One player's profile: ranking, country, handedness, date of birth and cached stats." +
        ' Works on the FREE plan (no card needed).',
      inputSchema: { player_id: z.number().int().describe('Player id, as returned by search_players.') },
      outputSchema: {
        ok: okField,
        message: messageField,
        player: PlayerOut.optional().describe('The player.'),
      },
      annotations: READ_ONLY,
    },
    ({ player_id }) =>
      guard(async () => {
        const p = await client.getPlayer(player_id);
        if (!p) return { text: 'No data returned for that player id.' };
        const rows = [
          `${p.name ?? 'Unknown'} [${p.id}]`,
          p.country ? `Country: ${p.country}` : null,
          p.ranking != null ? `Ranking: ${p.ranking}${p.ranking_points ? ` (${p.ranking_points} pts)` : ''}` : null,
          p.ranking_movement ? `Movement: ${p.ranking_movement}` : null,
          p.hand ? `Plays: ${p.hand === 'R' ? 'right-handed' : 'left-handed'}` : null,
          p.birthday ? `Born: ${p.birthday}` : null,
          p.tour ? `Tour: ${p.tour}` : null,
        ].filter(Boolean);
        return {
          text: rows.join('\n'),
          data: {
            player: {
              id: n(p.id),
              name: n(p.name),
              country: n(p.country),
              ranking: n(p.ranking),
              ranking_points: n(p.ranking_points),
              ranking_movement: n(p.ranking_movement),
              hand: n(p.hand),
              birthday: n(p.birthday),
              tour: n(p.tour),
            },
          },
        };
      }),
  );

  server.registerTool(
    'get_fixtures',
    {
      title: 'Fixture schedule',
      description:
        "Upcoming scheduled tennis fixtures, earliest first. This is the forward schedule, filterable by tour. Use this for \"what is on this week\". Works on the FREE plan (no card needed).",
      inputSchema: { tour: tourField, limit: limitField(200, 20, 'fixtures') },
      outputSchema: {
        ok: okField,
        message: messageField,
        fixtures: z.array(FixtureOut).optional().describe('Scheduled fixtures, earliest first.'),
      },
      annotations: READ_ONLY,
    },
    ({ tour, limit }) =>
      guard(async () => {
        const page = await client.listFixtures({ tour, limit });
        if (!page.data.length) return { text: 'No upcoming fixtures.', data: { fixtures: [] } };
        return {
          text: page.data
            .map(
              (f) =>
                `${f.start_time ?? f.event_date ?? '?'} — ${f.tournament ?? '?'}` +
                `${f.round ? ` (${f.round})` : ''}: ${f.player1_name ?? '?'} vs ${f.player2_name ?? '?'}`,
            )
            .join('\n'),
          data: {
            fixtures: page.data.map((f) => ({
              event_date: n(f.event_date),
              start_time: n(f.start_time),
              tournament: n(f.tournament),
              round: n(f.round),
              player1: n(f.player1_name),
              player2: n(f.player2_name),
            })),
          },
        };
      }),
  );

  server.registerTool(
    'search_tournaments',
    {
      title: 'Tournament catalogue',
      description:
        "Search the tournament catalogue. Its ids are the tournament_id that match objects carry. Returns surface, indoor, host city/country and category where curated. Works on the FREE plan (no card needed).",
      inputSchema: {
        query: z.string().optional().describe('Full or partial tournament name, e.g. "wimbledon". Omit to list all.'),
        tour: z
          .enum(['atp', 'wta', 'challenger', 'itf', 'juniors'])
          .optional()
          .describe('Restrict to one tour.'),
        limit: limitField(200, 20, 'tournaments'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        tournaments: z.array(TournamentOut).optional().describe('Matching tournaments, name order.'),
      },
      annotations: READ_ONLY,
    },
    ({ query, tour, limit }) =>
      guard(async () => {
        const page = await client.listTournaments({ search: query, tour, limit });
        if (!page.data.length) {
          return { text: query ? `No tournaments matched "${query}".` : 'No tournaments found.', data: { tournaments: [] } };
        }
        return {
          text: page.data
            .map(
              (t) =>
                `[${t.id}] ${t.name ?? '?'}${t.tour ? ` · ${t.tour}` : ''}` +
                `${t.surface ? ` · ${t.surface}${t.indoor ? ' (indoor)' : ''}` : ''}` +
                `${t.city ? ` · ${t.city}${t.country ? `, ${t.country}` : ''}` : ''}` +
                `${t.category ? ` · ${t.category}` : ''}`,
            )
            .join('\n'),
          data: { tournaments: page.data.map(tournamentOut) },
        };
      }),
  );

  server.registerTool(
    'get_tournament',
    {
      title: 'Tournament detail',
      description:
        "One tournament by its stable id, the tournament_id carried on match objects. Name, tour, surface, indoor, plus host city/country and category where curated. Works on the FREE plan (no card needed).",
      inputSchema: {
        tournament_id: z
          .string()
          .describe('Stable tournament id, as returned by search_tournaments or carried on a match as tournament_id.'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        tournament: TournamentOut.optional().describe('The tournament.'),
      },
      annotations: READ_ONLY,
    },
    ({ tournament_id }) =>
      guard(async () => {
        const t = await client.getTournament(tournament_id);
        if (!t) return { text: 'No data returned for that tournament id.' };
        const rows = [
          `${t.name ?? 'Unknown'} [${t.id}]`,
          t.tour ? `Tour: ${t.tour}` : null,
          t.surface ? `Surface: ${t.surface}${t.indoor ? ' (indoor)' : ''}` : null,
          t.city ? `Location: ${t.city}${t.country ? `, ${t.country}` : ''}` : null,
          t.category ? `Category: ${t.category}` : null,
        ].filter(Boolean);
        return { text: rows.join('\n'), data: { tournament: tournamentOut(t) } };
      }),
  );

  server.registerTool(
    'get_recent_results',
    {
      title: 'Recent results',
      description:
        'Recently completed tennis matches with final scores and winners. Filterable by tour, ' +
        'player, nationality and play date. Requires the BASIC plan or any History plan.',
      inputSchema: {
        tour: tourField,
        player: playerFilterField,
        country: countryField,
        from: fromField,
        to: toField,
        limit: limitField(200, 20, 'matches'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        matches: z.array(MatchOut).optional().describe('Completed matches, most recent first.'),
      },
      annotations: READ_ONLY,
    },
    ({ tour, player, country, from, to, limit }) =>
      guard(async () => {
        const page = await client.listCompletedMatches({ tour, player, country, from, to, limit });
        if (!page.data.length) return { text: 'No completed matches available.', data: { matches: [] } };
        return {
          text: page.data.map(summarise).join('\n\n'),
          data: { matches: page.data.map(matchOut) },
        };
      }),
  );

  server.registerTool(
    'search_archive_matches',
    {
      title: 'Results archive (1968–2022)',
      description:
        "Search the results archive: completed-match RESULTS from 1968 through 2022. ATP and WTA, main draws, qualifying and the ITF/futures tiers. Each record has winner and loser, final score, and seeds and ranks AT THE TIME of the match. Use this for historical questions (\"Borg's Wimbledon finals\"). The archive ends 2022-12-31, where the current results (get_recent_results) begin. Requires the BASIC plan or any History plan.",
      inputSchema: {
        player_name: z
          .string()
          .min(3)
          .optional()
          .describe('Case-insensitive fragment of EITHER player\'s name, min 3 chars, e.g. "borg".'),
        tour: z.enum(['atp', 'wta']).optional().describe('atp or wta.'),
        from: z.string().optional().describe('Earliest tournament START date, YYYY-MM-DD.'),
        to: z.string().optional().describe('Latest tournament START date, YYYY-MM-DD.'),
        round: z
          .enum(['F', 'SF', 'QF', 'R16', 'R32', 'R64', 'R128', 'RR', 'BR', 'Q1', 'Q2', 'Q3', 'Q4', 'ER'])
          .optional()
          .describe('Round code, e.g. F for finals.'),
        level: z
          .string()
          .optional()
          .describe('Tier code: G=grand slam, M=masters, A=tour, F=finals, D=davis cup, C=challenger, O=olympics. Or a futures category code (e.g. 15).'),
        limit: limitField(200, 20, 'results'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        results: z.array(ArchiveMatchOut).optional().describe('Archive results, newest tournament first.'),
      },
      annotations: READ_ONLY,
    },
    ({ player_name, tour, from, to, round, level, limit }) =>
      guard(async () => {
        const page = await client.listArchiveMatches({ name: player_name, tour, from, to, round, level, limit });
        if (!page.data.length) {
          return { text: 'No archive results matched. The results archive covers 1968 through 2022 — for 2023 onward use get_recent_results.', data: { results: [] } };
        }
        return {
          text: page.data.map(summariseArchive).join('\n\n'),
          data: { results: page.data.map(archiveMatchOut) },
        };
      }),
  );

  server.registerTool(
    'get_archive_match',
    {
      title: 'Archive result detail',
      description:
        "One result from the results archive (1968 to 2022), with per-match serve statistics where the era recorded them. Stats are null for most rows before 1991, never synthesised. Requires the BASIC plan or any History plan.",
      inputSchema: {
        archive_match_id: z.number().int().describe('Archive match id, as returned by search_archive_matches.'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        result: ArchiveMatchOut.optional().describe('The archive result.'),
        stats: z
          .object({
            winner: z.record(z.string(), z.number().nullable()).nullable().describe('Serve stats for the winner, where recorded.'),
            loser: z.record(z.string(), z.number().nullable()).nullable().describe('Serve stats for the loser, where recorded.'),
          })
          .nullable()
          .optional()
          .describe('Per-match serve statistics (aces, double_faults, serve_points, first_in, first_won, second_won, serve_games, bp_saved, bp_faced). Null for most pre-1991 rows.'),
      },
      annotations: READ_ONLY,
    },
    ({ archive_match_id }) =>
      guard(async () => {
        const m = await client.getArchiveMatch(archive_match_id);
        if (!m) return { text: 'No data returned for that archive match id.' };
        let out = summariseArchive(m);
        const data: Record<string, unknown> = { result: archiveMatchOut(m) };
        if (m.stats) {
          const line = (label: string, s: Record<string, unknown> | null | undefined) =>
            s ? `  ${label}: ${Object.entries(s).map(([k, v]) => `${k}=${v ?? '-'}`).join(' · ')}` : null;
          out += ['\n\nServe statistics:', line('winner', m.stats.winner), line('loser', m.stats.loser)]
            .filter(Boolean)
            .join('\n');
          data.stats = { winner: n(m.stats.winner), loser: n(m.stats.loser) };
        } else {
          out += '\n\nNo serve statistics — the corpus records them from 1991 only, and this null is honest.';
          data.stats = null;
        }
        return { text: out, data };
      }),
  );

  server.registerTool(
    'search_archive_players',
    {
      title: 'Archive player bios',
      description:
        "The people of the results archive (1968 to 2022): hand, date of birth, country, height, and career-high rank with the week it was first reached. Their ids are corpus person ids (the winner/loser player_id on archive results), not roster ids. For current players use search_players. Requires the BASIC plan or any History plan.",
      inputSchema: {
        query: z.string().min(3).describe('Full or partial player name, min 3 chars, e.g. "navratilova".'),
        tour: z.enum(['atp', 'wta']).optional().describe('atp or wta.'),
        limit: limitField(200, 10, 'players'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        players: z.array(ArchiveBioOut).optional().describe('Matching archive people, ordered by name.'),
      },
      annotations: READ_ONLY,
    },
    ({ query, tour, limit }) =>
      guard(async () => {
        const page = await client.listArchivePlayers({ name: query, tour, limit });
        if (!page.data.length) return { text: `No archive players matched "${query}".`, data: { players: [] } };
        return {
          text: page.data
            .map(
              (p) =>
                `[${p.id}] ${p.name ?? '?'}${p.country ? ` (${p.country})` : ''}${p.tour ? ` · ${p.tour}` : ''}` +
                `${p.hand ? ` · ${p.hand}` : ''}${p.dob ? ` · b. ${p.dob}` : ''}` +
                `${p.career_high_rank != null ? ` · career high ${p.career_high_rank}${p.career_high_date ? ` (${p.career_high_date})` : ''}` : ''}`,
            )
            .join('\n'),
          data: {
            players: page.data.map((p) => ({
              id: n(p.id),
              tour: n(p.tour),
              name: n(p.name),
              hand: n(p.hand),
              dob: n(p.dob),
              country: n(p.country),
              height_cm: n(p.height_cm),
              career_high_rank: n(p.career_high_rank),
              career_high_date: n(p.career_high_date),
            })),
          },
        };
      }),
  );

  server.registerTool(
    'get_archive_career',
    {
      title: 'Archive career aggregates',
      description:
        "One player's whole career over the results archive (1968 to 2022). W-L record in total and by surface/level/year, titles, and summed serve statistics. The corpus records serve stats from 1991 only, so matches_with_stats says how many matches the serve block covers. The name must resolve to one person. An ambiguous fragment returns the candidate list to choose from. Requires the BASIC plan or any History plan.",
      inputSchema: {
        name: z.string().min(3).describe('Player name fragment, min 3 chars. Must resolve to exactly one person.'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        player_name: z.string().nullable().optional().describe('The resolved player.'),
        span: z
          .object({
            first: z.string().nullable().describe('First archive match date.'),
            last: z.string().nullable().describe('Last archive match date.'),
          })
          .optional()
          .describe('Career span inside the archive.'),
        record: z
          .object({
            wins: z.number().nullable().describe('Career wins.'),
            losses: z.number().nullable().describe('Career losses.'),
            titles: z.number().nullable().describe('Finals won (excluding abandoned finals).'),
            by_surface: z
              .record(z.string(), z.object({ wins: z.number().nullable(), losses: z.number().nullable() }))
              .nullable()
              .describe('W-L per surface.'),
            by_level: z
              .record(z.string(), z.object({ wins: z.number().nullable(), losses: z.number().nullable() }))
              .nullable()
              .describe('W-L per tier code.'),
          })
          .optional()
          .describe('The W-L record.'),
        by_year: z
          .array(z.object({ year: z.number().nullable(), wins: z.number().nullable(), losses: z.number().nullable() }))
          .optional()
          .describe('Per-season W-L.'),
        serve: z
          .record(z.string(), z.number().nullable())
          .nullable()
          .optional()
          .describe('Summed serve stats + derived ratios. matches_with_stats states the coverage. Ratios are null where the denominator is zero.'),
      },
      annotations: READ_ONLY,
    },
    ({ name }) =>
      guard(async () => {
        const career = await client.getArchiveCareer(name);
        if (!career) return { text: 'No archive career found for that name.' };
        const rec = career.record ?? {};
        const lines = [
          `${career.player?.name ?? name} — results archive (1968–2022)`,
          `Record: ${rec.wins ?? 0}-${rec.losses ?? 0}, ${rec.titles ?? 0} title(s)` +
            `${career.span?.first ? ` · ${career.span.first} → ${career.span.last ?? '?'}` : ''}`,
        ];
        if (rec.by_surface && Object.keys(rec.by_surface).length) {
          lines.push(
            `By surface: ${Object.entries(rec.by_surface)
              .map(([s, wl]) => `${s} ${wl?.wins ?? 0}-${wl?.losses ?? 0}`)
              .join(' · ')}`,
          );
        }
        const serve = career.serve;
        if (serve?.matches_with_stats) {
          lines.push(
            `Serve (over ${serve.matches_with_stats} matches with stats): ` +
              `${serve.aces ?? 0} aces (${serve.aces_per_match ?? '-'}/match) · ` +
              `1st in ${serve.first_in_pct ?? '-'} · 1st won ${serve.first_won_pct ?? '-'} · ` +
              `BP saved ${serve.bp_saved_pct ?? '-'}`,
          );
        } else {
          lines.push('Serve stats: none — the corpus records them from 1991 only.');
        }
        return {
          text: lines.join('\n'),
          data: {
            player_name: n(career.player?.name),
            span: { first: n(career.span?.first), last: n(career.span?.last) },
            record: {
              wins: n(rec.wins),
              losses: n(rec.losses),
              titles: n(rec.titles),
              by_surface: n(rec.by_surface as Record<string, { wins: number | null; losses: number | null }> | undefined),
              by_level: n(rec.by_level as Record<string, { wins: number | null; losses: number | null }> | undefined),
            },
            by_year: (career.by_year ?? []).map((y) => ({ year: n(y.year), wins: n(y.wins), losses: n(y.losses) })),
            serve: n(serve as Record<string, number | null> | undefined),
          },
        };
      }),
  );

  server.registerTool(
    'get_h2h',
    {
      title: 'Head-to-head',
      description:
        "The all-time record between two players, across BOTH halves of the product. That is the results archive (1968 to 2022) plus the completed matches from 2023 onward. Names are the keys. An ambiguous fragment returns the candidate list to choose from, and nothing is guessed. Totals count only meetings with a known winner. Walkovers and retirements are part of the record, and each meeting carries its outcome. Requires the BASIC plan or any History plan.",
      inputSchema: {
        player1: z.string().min(3).describe('First player name (fragment, min 3 chars), e.g. "federer".'),
        player2: z.string().min(3).describe('Second player name (fragment, min 3 chars), e.g. "nadal".'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        players: z
          .object({
            p1: z.string().nullable().describe('Resolved name for player1.'),
            p2: z.string().nullable().describe('Resolved name for player2.'),
          })
          .nullable()
          .optional()
          .describe('The resolved names. Null when no player matches the fragments.'),
        totals: z
          .object({
            p1_wins: z.number().nullable().describe('Wins for player1 (of the request).'),
            p2_wins: z.number().nullable().describe('Wins for player2 (of the request).'),
            meetings: z.number().nullable().describe('Meetings with a known winner.'),
            undecided: z.number().nullable().describe('Meetings with no derivable winner. Never counted in wins.'),
          })
          .optional()
          .describe('The headline record.'),
        by_surface: z
          .record(z.string(), z.object({ p1: z.number().nullable(), p2: z.number().nullable() }))
          .optional()
          .describe('Decided wins per surface. The keys are surface names plus "unknown".'),
        meetings: z.array(H2HMeetingOut).optional().describe('Individual meetings, newest first, capped at 200.'),
      },
      annotations: READ_ONLY,
    },
    ({ player1, player2 }) =>
      guard(async () => {
        const h2h = await client.getH2H(player1, player2);
        if (!h2h || !h2h.players) {
          return { text: `No player matched "${player1}" and/or "${player2}" in either era.`, data: { players: null } };
        }
        const p1 = h2h.players.p1?.name ?? player1;
        const p2 = h2h.players.p2?.name ?? player2;
        const t = h2h.totals ?? {};
        const lines = [
          `${p1} vs ${p2}: ${t.p1_wins ?? 0}-${t.p2_wins ?? 0}` +
            `${t.undecided ? ` (+${t.undecided} undecided)` : ''}`,
        ];
        if (h2h.by_surface && Object.keys(h2h.by_surface).length) {
          lines.push(
            `By surface: ${Object.entries(h2h.by_surface)
              .map(([s, wl]) => `${s} ${wl?.p1 ?? 0}-${wl?.p2 ?? 0}`)
              .join(' · ')}`,
          );
        }
        const meetings = h2h.meetings ?? [];
        if (meetings.length) {
          lines.push('', `Meetings (newest first, ${meetings.length}):`);
          for (const m of meetings.slice(0, 20)) {
            const who = m.winner === 1 ? p1 : m.winner === 2 ? p2 : '?';
            lines.push(
              `  ${m.date ?? '?'} ${m.tournament ?? '?'}${m.round ? ` (${m.round})` : ''} — ` +
                `${who} won${m.score ? ` ${m.score}` : ''}${m.era === 'archive' ? ' · archive' : ''}` +
                `${m.outcome && m.outcome !== 'completed' ? ` · ${m.outcome}` : ''}`,
            );
          }
          if (meetings.length > 20) lines.push(`  … ${meetings.length - 20} more in the structured half.`);
        }
        return {
          text: lines.join('\n'),
          data: {
            players: { p1: n(h2h.players.p1?.name), p2: n(h2h.players.p2?.name) },
            totals: {
              p1_wins: n(t.p1_wins),
              p2_wins: n(t.p2_wins),
              meetings: n(t.meetings),
              undecided: n(t.undecided),
            },
            by_surface: Object.fromEntries(
              Object.entries(h2h.by_surface ?? {}).map(([s, wl]) => [s, { p1: n(wl?.p1), p2: n(wl?.p2) }]),
            ),
            meetings: meetings.map((m) => ({
              era: n(m.era),
              date: n(m.date),
              tournament: n(m.tournament),
              round: n(m.round ?? m.round_code),
              surface: n(m.surface),
              score: n(m.score),
              outcome: n(m.outcome),
              winner: n(m.winner),
              match_id: n(m.match_id),
            })),
          },
        };
      }),
  );

  // -- ULTRA since 2026-12-30, PRO before (see KEPT_PRO) ----------------------------

  server.registerTool(
    'get_match_events',
    {
      title: 'Match timeline',
      description:
        "Timeline of events for a match: breaks, games won, sets won, momentum runs. Requires the ULTRA plan.",
      inputSchema: { match_id: matchIdField, limit: limitField(200, 30, 'events') },
      outputSchema: {
        ok: okField,
        message: messageField,
        events: z
          .array(
            z.object({
              timestamp: z.string().nullable().describe('When the event occurred.'),
              type: z.string().nullable().describe('Event type, e.g. break, game, set.'),
              player: z.number().nullable().describe('Player the event belongs to, 1 or 2.'),
            }),
          )
          .optional()
          .describe('Events, newest first, as the API returns them.'),
      },
      annotations: READ_ONLY,
    },
    ({ match_id, limit }) =>
      guard(async () => {
        const page = await client.listMatchEvents(match_id, { limit });
        if (!page.data.length) return { text: 'No events recorded for this match.', data: { events: [] } };
        return {
          text: page.data
            .map((e) => `${e.timestamp ?? '?'} — ${e.type ?? '?'}${e.player ? ` (player ${e.player})` : ''}`)
            .join('\n'),
          data: {
            events: page.data.map((e) => ({ timestamp: n(e.timestamp), type: n(e.type), player: n(e.player) })),
          },
        };
      }),
  );

  server.registerTool(
    'get_match_odds',
    {
      title: 'Match market prices',
      description:
        "Match-winner market prices for a match: implied probability per player, with bid, ask and mid. Requires the ULTRA plan. Match rows carry has_market, so check it first. A match with no market mapped has no prices to return.",
      inputSchema: { match_id: matchIdField, limit: limitField(200, 10, 'price points') },
      outputSchema: {
        ok: okField,
        message: messageField,
        market: z
          .object({
            question: z.string().nullable().describe('The market being priced.'),
            status: z.string().nullable().describe('Market status, e.g. open or resolved.'),
            volume: z.number().nullable().describe('24h traded volume.'),
            liquidity: z.number().nullable().describe('Resting liquidity.'),
            prices: z.array(PriceOut).describe('Recent prices, newest first.'),
          })
          .optional()
          .describe('The match-winner market.'),
      },
      annotations: READ_ONLY,
    },
    ({ match_id, limit }) =>
      guard(async () => {
        const market = await client.getMarketPrices(match_id, { limit });
        if (!market) return { text: 'No market data for that match.' };
        const lines = [`Market: ${market.question ?? '-'}`];
        if (market.status) lines.push(`Status: ${market.status}`);
        if (market.volume != null) lines.push(`24h volume: ${market.volume}`);
        if (market.liquidity != null) lines.push(`Liquidity: ${market.liquidity}`);
        lines.push('', 'Recent prices (newest first):');
        for (const p of market.prices ?? []) {
          lines.push(
            `  side ${p.side}: mid ${p.mid ?? '-'} · bid ${p.bid ?? '-'} · ask ${p.ask ?? '-'}` +
              `${p.timestamp ? ` @ ${p.timestamp}` : ''}`,
          );
        }
        return {
          text: lines.join('\n'),
          data: {
            market: {
              question: n(market.question),
              status: n(market.status),
              volume: n(market.volume),
              liquidity: n(market.liquidity),
              prices: (market.prices ?? []).map((p) => ({
                side: n(p.side),
                mid: n(p.mid),
                bid: n(p.bid),
                ask: n(p.ask),
                timestamp: n(p.timestamp),
              })),
            },
          },
        };
      }),
  );

  server.registerTool(
    'get_rankings',
    {
      title: 'Rankings listing',
      description:
        "The FULL published ranking table in rank order for one system, from the newest week at or before as_of. Rows carry player_name as published and a null player_id for players outside our roster, so the table has no silent holes. ATP/WTA history runs deep. The ITF circuits begin 2026-07-29. For point-in-time records of SPECIFIC players use get_player_rankings. Requires the ULTRA plan.",
      inputSchema: {
        system: z
          .enum(['atp', 'wta', 'itf_jt', 'itf_mt', 'itf_wt'])
          .describe('Ranking system to list. utr has no listing, because it is a rating, not a ranking.'),
        as_of: z.string().optional().describe('YYYY-MM-DD. Serves the newest published week at or before this date. Omit for latest.'),
        limit: limitField(200, 20, 'ranking rows'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        rankings: z.array(RankingRowOut).optional().describe('The table in rank order.'),
      },
      annotations: READ_ONLY,
    },
    ({ system, as_of, limit }) =>
      guard(async () => {
        const res = await client.listRankings({ system, as_of, limit });
        const rows = res.data ?? [];
        if (!rows.length) {
          return {
            text: `No ${system} ranking table for that date — ITF history begins 2026-07-29 and cannot be reconstructed earlier.`,
            data: { rankings: [] },
          };
        }
        const week = rows[0]?.effective_date;
        return {
          text:
            `${system} rankings${week ? ` — week of ${week}` : ''}${as_of ? ` (as of ${as_of})` : ''}:\n` +
            rows.map(rankingLine).join('\n'),
          data: { rankings: rows.map(rankingRowOut) },
        };
      }),
  );

  // GET /players/{playerId}/stats (2026-10-22), through the SDK's getPlayerStats
  // (livetennisapi 1.10.0), so it keeps the retries and the typed errors every
  // other tool gets. A 403 names its plan in the body (requiredPlan).
  type PlayerStatsBody = {
    player?: { id?: number; name?: string };
    window?: { from?: string; to?: string };
    filters?: { surface?: string | null; level?: string | null; last?: number };
    records?: Record<string, unknown> & {
      overall?: WinLoss;
      last_12_months?: WinLoss;
      by_surface?: Record<string, WinLoss>;
      by_level?: Record<string, WinLoss>;
      sets?: Record<string, { played?: number; matches?: number; won?: number; lost?: number; win_pct?: number | null } | unknown>;
      recent?: Array<{
        match_id?: number;
        date?: string | null;
        tournament?: string | null;
        round?: string | null;
        surface?: string | null;
        opponent?: { id?: number; name?: string | null } | null;
        won?: boolean;
        outcome?: string;
        score?: { sets?: Array<number | null>; games?: Array<Array<number | null>> } | null;
      }>;
    };
    serve_return?: Record<string, unknown> & { matches?: number; matches_with_stats?: number };
  };
  type WinLoss = { matches?: number; wins?: number; losses?: number; win_pct?: number | null };
  const fetchPlayerStats = (
    playerId: number,
    params: Record<string, string | number | undefined>,
  ): Promise<PlayerStatsBody> => {
    return client.getPlayerStats(playerId, params as Parameters<typeof client.getPlayerStats>[1]) as unknown as Promise<PlayerStatsBody>;
  };

  const WinLossOut = z.object({
    matches: z.number().nullable().describe('Matches in the sample.'),
    wins: z.number().nullable().describe('Wins.'),
    losses: z.number().nullable().describe('Losses.'),
    win_pct: z.number().nullable().describe('Win percentage, one decimal; null (never 0) on an empty sample.'),
  });
  const winLossOut = (wl: WinLoss | undefined) =>
    wl ? { matches: n(wl.matches), wins: n(wl.wins), losses: n(wl.losses), win_pct: n(wl.win_pct) } : null;
  const winLossLine = (wl: WinLoss | undefined) =>
    wl && wl.matches ? `${wl.wins ?? 0}-${wl.losses ?? 0}${wl.win_pct != null ? ` (${wl.win_pct}%)` : ''}` : 'no matches';

  server.registerTool(
    'player_stats',
    {
      title: 'Player record and splits',
      description:
        "One player's record over completed singles matches from 2023 onward, by default the last 365 days. It gives W/L overall, over the last 12 months and by surface, venue, level and season. It also gives tiebreaks, deciding sets, the record after winning or losing the first set, comebacks, withdrawals and the last N matches. Every count carries its sample size, and a percentage on an empty sample is null, never 0. On ULTRA it adds serve_return: measured serve and return statistics summed over the window. Singles only, so a doubles-team id is refused. For 1968 to 2022 use get_archive_career. Requires the ULTRA plan.",
      inputSchema: {
        player_id: z.number().int().describe('Player id, as returned by search_players.'),
        from: z.string().optional().describe('Window start: YYYY-MM-DD (start of that day) or a UTC ISO-8601 instant. Default to minus 365 days.'),
        to: z.string().optional().describe('Window end: YYYY-MM-DD (the whole of that day) or a UTC ISO-8601 instant. Default now.'),
        surface: z
          .enum(['hard', 'clay', 'grass', 'indoor'])
          .optional()
          .describe('hard, clay or grass read the match surface; indoor keeps matches stated indoor, on any surface.'),
        level: z
          .enum(['atp', 'wta', 'challenger', 'itf', 'juniors'])
          .optional()
          .describe('The match tour. A match with no stated tour matches no level.'),
        last: z.number().int().min(1).max(50).optional().describe('How many recent matches to list, newest first (1-50, default 20).'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        player: z.object({ id: z.number().nullable(), name: z.string().nullable() }).optional().describe('The player.'),
        window: z
          .object({ from: z.string().nullable(), to: z.string().nullable() })
          .optional()
          .describe('The window applied, UTC.'),
        overall: WinLossOut.nullable().optional().describe('W/L over the window.'),
        last_12_months: WinLossOut.nullable().optional().describe('W/L over the 12 months ending at the window end.'),
        by_surface: z.record(z.string(), WinLossOut).nullable().optional().describe('W/L keyed hard, clay, grass, unknown.'),
        by_venue: z.record(z.string(), WinLossOut).nullable().optional().describe('W/L keyed indoor, outdoor, unknown.'),
        by_level: z.record(z.string(), WinLossOut).nullable().optional().describe('W/L keyed by match tour, or unknown.'),
        by_season: z.record(z.string(), WinLossOut).nullable().optional().describe('W/L keyed by UTC calendar year.'),
        sets: z
          .record(z.string(), z.unknown())
          .nullable()
          .optional()
          .describe('Set-based record: sample, tiebreaks, deciding_sets, after_winning_first_set, after_losing_first_set, comebacks, sets.'),
        withdrawals: z
          .record(z.string(), z.unknown())
          .nullable()
          .optional()
          .describe('Retired / walkover / default, each as given (this player) and received (the opponent).'),
        recent: z
          .array(
            z.object({
              match_id: z.number().nullable().describe('Match id. Pass to get_match.'),
              date: z.string().nullable().describe('Match date.'),
              tournament: z.string().nullable().describe('Event name.'),
              round: z.string().nullable().describe('Round.'),
              surface: z.string().nullable().describe('Court surface.'),
              opponent: z.string().nullable().describe('Opponent name.'),
              opponent_id: z.number().nullable().describe('Opponent player id.'),
              won: z.boolean().nullable().describe('True when this player won.'),
              outcome: z.string().nullable().describe('completed, retired, walkover or default.'),
              score: z
                .string()
                .nullable()
                .describe('Final score from this player\'s side, e.g. "6-4 3-6 6-2". A game count the API does not hold shows as ?.'),
            }),
          )
          .optional()
          .describe('The last N matches, newest first.'),
        serve_return: z
          .record(z.string(), z.unknown())
          .nullable()
          .optional()
          .describe('ULTRA only, null below: summed serve and return statistics, each ratio as numerator/denominator/pct with its match count.'),
      },
      annotations: READ_ONLY,
    },
    ({ player_id, from, to, surface, level, last }) =>
      guard(async () => {
        const body = await fetchPlayerStats(player_id, { from, to, surface, level, last });
        if (!body || !body.records) return { text: 'No record returned for that player id.' };
        const r = body.records;
        const recent = (r.recent ?? []).map((m) => {
          // The two per-side lists can differ in length and hold nulls, so
          // walk the longer one. A count the API does not hold shows as ?.
          const sides = Array.isArray(m.score?.games) ? m.score.games : [];
          const mine = sides[0] ?? [];
          const theirs = sides[1] ?? [];
          const sets = Math.max(mine.length, theirs.length);
          const score =
            sets > 0 ? Array.from({ length: sets }, (_, i) => `${mine[i] ?? '?'}-${theirs[i] ?? '?'}`).join(' ') : null;
          return {
            match_id: n(m.match_id),
            date: n(m.date),
            tournament: n(m.tournament),
            round: n(m.round),
            surface: n(m.surface),
            opponent: n(m.opponent?.name),
            opponent_id: n(m.opponent?.id),
            won: n(m.won),
            outcome: n(m.outcome),
            score,
          };
        });
        const lines = [
          `${body.player?.name ?? 'Player'} [${body.player?.id ?? player_id}] — ` +
            `${body.window?.from ?? '?'} → ${body.window?.to ?? '?'}`,
          `Overall: ${winLossLine(r.overall)} · last 12 months: ${winLossLine(r.last_12_months)}`,
        ];
        if (r.by_surface && Object.keys(r.by_surface).length) {
          lines.push(`By surface: ${Object.entries(r.by_surface).map(([s, wl]) => `${s} ${winLossLine(wl)}`).join(' · ')}`);
        }
        if (recent.length) {
          lines.push(
            `Recent (${recent.length}):`,
            ...recent.map(
              (m) =>
                `  ${m.date ?? '?'} ${m.won ? 'W' : 'L'} vs ${m.opponent ?? '?'}` +
                `${m.score ? ` ${m.score}` : ''}${m.outcome && m.outcome !== 'completed' ? ` (${m.outcome})` : ''}` +
                `${m.tournament ? ` — ${m.tournament}` : ''}`,
            ),
          );
        }
        const sr = body.serve_return;
        if (sr) {
          lines.push(`Serve/return: summed over ${sr.matches_with_stats ?? 0} of ${sr.matches ?? 0} matches with statistics.`);
        }
        return {
          text: lines.join('\n'),
          data: {
            player: { id: n(body.player?.id), name: n(body.player?.name) },
            window: { from: n(body.window?.from), to: n(body.window?.to) },
            overall: winLossOut(r.overall),
            last_12_months: winLossOut(r.last_12_months),
            by_surface: n(r.by_surface as Record<string, WinLoss> | undefined),
            by_venue: n(r.by_venue as Record<string, WinLoss> | undefined),
            by_level: n(r.by_level as Record<string, WinLoss> | undefined),
            by_season: n(r.by_season as Record<string, WinLoss> | undefined),
            sets: n(r.sets as Record<string, unknown> | undefined),
            withdrawals: n(r.withdrawals as Record<string, unknown> | undefined),
            recent,
            serve_return: n(sr),
          },
        };
      }),
  );

  // -- ULTRA --------------------------------------------------------------------

  server.registerTool(
    'get_match_analysis',
    {
      title: 'Model analysis',
      description:
        "Model analysis for a match: predicted win probability, the model's thesis and the main factors behind it. Requires the ULTRA plan. Match rows carry has_analysis, so check it first. A match with no thesis or profile has nothing to return.",
      inputSchema: { match_id: matchIdField },
      outputSchema: {
        ok: okField,
        message: messageField,
        profile: z
          .object({
            win_probability_p1: z.number().nullable().describe('Model probability player 1 wins, 0-1.'),
            expected_closeness: z.number().nullable().describe('How close the model expects the match to be.'),
            volatility_rating: z.string().nullable().describe('Expected swing in the match state.'),
            key_factors: z.array(z.string()).describe('Drivers behind the model view.'),
          })
          .optional()
          .describe('Quantitative view.'),
        thesis: z
          .object({
            pick_side: z.number().nullable().describe('Player the model favours, 1 or 2.'),
            confidence: z.number().nullable().describe('Model confidence, 0-1.'),
            state: z.string().nullable().describe('Current state of the thesis.'),
            reasoning: z.string().nullable().describe('Narrative reasoning.'),
          })
          .optional()
          .describe('Narrative view.'),
      },
      annotations: READ_ONLY,
    },
    ({ match_id }) =>
      guard(async () => {
        const analysis = await client.getMatchAnalysis(match_id);
        if (!analysis || (!analysis.thesis && !analysis.profile)) {
          return { text: 'No model analysis exists for this match yet.' };
        }
        const lines: string[] = [];
        const data: Record<string, unknown> = {};
        if (analysis.profile) {
          const p = analysis.profile;
          lines.push('Profile:');
          if (p.win_probability_p1 != null) {
            lines.push(`  Win probability (player 1): ${(p.win_probability_p1 * 100).toFixed(1)}%`);
          }
          if (p.expected_closeness != null) lines.push(`  Expected closeness: ${p.expected_closeness}`);
          if (p.volatility_rating) lines.push(`  Volatility: ${p.volatility_rating}`);
          if (p.key_factors?.length) lines.push(`  Key factors: ${p.key_factors.join('; ')}`);
          data.profile = {
            win_probability_p1: n(p.win_probability_p1),
            expected_closeness: n(p.expected_closeness),
            volatility_rating: n(p.volatility_rating),
            key_factors: p.key_factors ?? [],
          };
        }
        if (analysis.thesis) {
          const t = analysis.thesis;
          lines.push('', 'Thesis:');
          if (t.pick_side) lines.push(`  Pick: player ${t.pick_side}`);
          if (t.confidence != null) lines.push(`  Confidence: ${(t.confidence * 100).toFixed(0)}%`);
          if (t.state) lines.push(`  State: ${t.state}`);
          if (t.reasoning) lines.push(`  Reasoning: ${t.reasoning}`);
          data.thesis = {
            pick_side: n(t.pick_side),
            confidence: n(t.confidence),
            state: n(t.state),
            reasoning: n(t.reasoning),
          };
        }
        return { text: lines.join('\n'), data };
      }),
  );

  server.registerTool(
    'get_player_rankings',
    {
      title: 'Player rankings as of a date',
      description:
        "Point-in-time ranking records for SPECIFIC players. Per system, the newest record in force ON OR BEFORE as_of, never one dated after it. Every other ranking field in this API is the CURRENT value joined at read time. This one is the historical answer. Systems are never collapsed: ATP/WTA and the ITF circuits carry rank+points, UTR a rating. ITF and UTR history begins 2026-07-29. Requires the ULTRA plan.",
      inputSchema: {
        player_ids: z
          .array(z.number().int())
          .min(1)
          .max(50)
          .describe('Roster player ids, as returned by search_players. Max 50.'),
        as_of: z.string().optional().describe('YYYY-MM-DD. The record in force on this date. Omit for the latest known.'),
        system: z
          .enum(['atp', 'wta', 'itf_jt', 'itf_mt', 'itf_wt', 'utr'])
          .optional()
          .describe('Restrict to one system. Omit for every system held for the player.'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        rankings: z.array(RankingRowOut).optional().describe('One record per player × system held.'),
        coverage: z
          .record(z.string(), z.any())
          .nullable()
          .optional()
          .describe(
            'What resolved against what was asked (players_resolved, systems_resolved, oldest_available ' +
              'per system). Read before trusting an empty result.',
          ),
      },
      annotations: READ_ONLY,
    },
    ({ player_ids, as_of, system }) =>
      guard(async () => {
        const res = await client.listRankings({ player: player_ids, as_of, system });
        const rows = res.data ?? [];
        const coverage = res.meta?.coverage ?? null;
        if (!rows.length) {
          return {
            text:
              'No ranking records in force for those players at that date. ITF and UTR history begins ' +
              '2026-07-29 and cannot be reconstructed earlier — check the coverage field.',
            data: { rankings: [], coverage },
          };
        }
        return {
          text:
            `Ranking records${as_of ? ` in force on ${as_of}` : ' (latest known)'}:\n` +
            rows
              .map((r) => `  [${r.player_id ?? '?'}] ${r.system ?? '?'}: ${rankingLine(r)}${r.effective_date ? ` · eff. ${r.effective_date}` : ''}`)
              .join('\n'),
          data: { rankings: rows.map(rankingRowOut), coverage },
        };
      }),
  );

  server.registerTool(
    'get_match_statistics',
    {
      title: 'Match statistics',
      description:
        "In-play (or final) statistics for one match, in TWO families kept separate on purpose. DERIVED is rebuilt from the point-by-point record (holds/breaks, break points, service/return points). MEASURED is counted per match. It includes what no point record can yield: aces, double faults, the serve split, winners/unforced errors. Measured coverage varies by tour. Absent fields are omitted, never zero-filled. Requires the ULTRA plan.",
      inputSchema: { match_id: matchIdField },
      outputSchema: {
        ok: okField,
        message: messageField,
        statistics: z
          .object({
            coverage: z
              .string()
              .nullable()
              .describe('live | final | stale | none | diverged. Summarises the response.'),
            as_of: z.string().nullable().describe('When the underlying record was last updated (UTC).'),
            games_counted: z.number().nullable().describe('Games the derived family covers (tiebreaks excluded, counted separately).'),
            players: z
              .object({ p1: StatsSideOut.nullable(), p2: StatsSideOut.nullable() })
              .nullable()
              .describe('Null when coverage is none. The match exists, and holding nothing is the honest answer.'),
            freshness: z
              .record(z.string(), z.any())
              .nullable()
              .describe(
                'Per-family coverage/as_of/age. The two ages use DIFFERENT clocks (derived: against the ' +
                  'newest score row, measured: wall clock) and must not be compared. On diverged the ' +
                  'measured values are withheld and measured_divergence says why.',
              ),
          })
          .optional()
          .describe('The statistics.'),
      },
      annotations: READ_ONLY,
    },
    ({ match_id }) =>
      guard(async () => {
        const res = await client.getMatchStatistics(match_id);
        const shape = (side: MatchStatisticsSide | null | undefined): z.infer<typeof StatsSideOut> | null => {
          if (!side) return null;
          const { measured, ...derived } = side;
          return {
            derived: derived as Record<string, number | null>,
            measured: (measured as Record<string, number | null> | undefined) ?? null,
          };
        };
        const players = res.players;
        const p1 = shape(players?.p1);
        const p2 = shape(players?.p2);
        const coverage = n(res.coverage);
        const freshness = n(res.freshness as Record<string, unknown> | undefined);
        if (!players || (!p1 && !p2)) {
          return {
            text:
              `No statistics held for match ${match_id} (coverage: ${coverage ?? 'none'}). ` +
              'The match exists — holding nothing for it is the honest answer, not an error.',
            data: { statistics: { coverage, as_of: n(res.as_of), games_counted: null, players: null, freshness } },
          };
        }
        const line = (label: string, s: z.infer<typeof StatsSideOut> | null): string => {
          if (!s) return `  ${label}: no data`;
          const d = s.derived;
          const parts: string[] = [];
          if (d.service_games_played != null) {
            parts.push(`holds ${d.service_games_won}/${d.service_games_played}${d.hold_pct != null ? ` (${d.hold_pct}%)` : ''}`);
          }
          if (d.return_games_played != null) {
            parts.push(`breaks ${d.return_games_won}/${d.return_games_played}${d.break_pct != null ? ` (${d.break_pct}%)` : ''}`);
          }
          if (d.break_points_faced != null) parts.push(`BP saved ${d.break_points_saved}/${d.break_points_faced}`);
          if (d.service_points_played != null) {
            parts.push(`svc pts ${d.service_points_won}/${d.service_points_played}${d.service_points_won_pct != null ? ` (${d.service_points_won_pct}%)` : ''}`);
          }
          if (s.measured) {
            const m = s.measured;
            const mm: string[] = [];
            if (m.aces != null) mm.push(`aces ${m.aces}`);
            if (m.double_faults != null) mm.push(`DFs ${m.double_faults}`);
            if (m.winners_total != null) mm.push(`winners ${m.winners_total}`);
            if (m.unforced_errors_total != null) mm.push(`UEs ${m.unforced_errors_total}`);
            if (mm.length) parts.push(`measured: ${mm.join(' · ')}`);
          }
          return `  ${label}: ${parts.join(' · ') || 'no data'}`;
        };
        const bits = [
          `Match ${match_id} statistics — coverage ${coverage ?? '?'}` +
            `${res.games_counted != null ? `, ${res.games_counted} games counted (tiebreaks excluded)` : ''}`,
          line('Player 1', p1),
          line('Player 2', p2),
        ];
        if (coverage === 'diverged') {
          bits.push('  Measured values are withheld: the two families disagree about this match — see freshness.measured_divergence.');
        }
        return {
          text: bits.join('\n'),
          data: {
            statistics: {
              coverage,
              as_of: n(res.as_of),
              games_counted: n(res.games_counted),
              players: { p1, p2 },
              freshness,
            },
          },
        };
      }),
  );

  server.registerTool(
    'get_charting_player',
    {
      title: 'Charting: player career profile',
      description:
        "Career profile from shot-level charting data, summed over the player's charted matches. Serve placement (deuce/ad x wide/body/T), return depth and outcomes, net play, and clutch break/game/set-point serving. Also winners and errors by wing, and rally-length tendencies. COVERAGE IS CURATED, not full-slate: 11,646 charted matches back to the 1960s, concentrated on the majors. An ambiguous name returns the candidates to choose from. Requires the ULTRA plan.",
      inputSchema: {
        name: z.string().min(3).describe('Player name fragment, min 3 chars. Must resolve to one charted person.'),
        gender: z.enum(['men', 'women']).optional().describe('Disambiguates a name charted on both tours.'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        player: z.record(z.string(), z.any()).nullable().optional().describe('The resolved charted player.'),
        matches_charted: z.number().nullable().optional().describe('The sample every summed field covers.'),
        coverage: z.string().nullable().optional().describe('A reminder that charting coverage is curated, not full-slate.'),
        families: z
          .record(z.string(), z.any())
          .optional()
          .describe('Per-family summed numeric columns: raw sums over the player\'s charted Total rows.'),
      },
      annotations: READ_ONLY,
    },
    ({ name, gender }) =>
      guard(async () => {
        const res = await client.getChartingPlayer(name, { gender });
        const player = res.player ?? null;
        const families = res.families ?? {};
        const who = player?.name ?? name;
        return {
          text:
            `${who} — ${res.matches_charted ?? '?'} charted match(es), summed from shot-level charting data ` +
            `(curated coverage, not full-slate).\nStat families: ${Object.keys(families).join(', ') || 'none'}. ` +
            'The full sums are in the structured content.',
          data: {
            player,
            matches_charted: n(res.matches_charted),
            coverage: n(res.coverage),
            families,
          },
        };
      }),
  );

  server.registerTool(
    'get_charting_match',
    {
      title: 'Charting: one match, every stat family',
      description:
        "Every charting stat family for ONE charted match, both players, with the per-set split (set 1, set 2, ..., Total) exactly as charted. Charting ids are their own id space (1960 to 2026). Most of these matches have no counterpart in the live tables. Requires the ULTRA plan.",
      inputSchema: {
        charting_match_id: z.number().int().describe('Charting match id, in its own id space. Not a match_id.'),
      },
      outputSchema: {
        ok: okField,
        message: messageField,
        charting_match_id: z.number().nullable().optional().describe('The charted match.'),
        mcp_id: z.string().nullable().optional().describe("The charting dataset's own row identifier."),
        gender: z.string().nullable().optional(),
        players: z.record(z.string(), z.any()).nullable().optional().describe('Both players as charted.'),
        families: z.record(z.string(), z.any()).optional().describe('Every stat family, per player, with the per-set split.'),
      },
      annotations: READ_ONLY,
    },
    ({ charting_match_id }) =>
      guard(async () => {
        const res = await client.getChartingMatch(charting_match_id);
        const players = res.players ?? null;
        const families = res.families ?? {};
        const names = players
          ? Object.values(players)
              .map((v) => (typeof v === 'string' ? v : ((v as { name?: string })?.name ?? '?')))
              .join(' vs ')
          : '?';
        return {
          text:
            `Charted match ${res.charting_match_id ?? charting_match_id}${res.mcp_id ? ` (${res.mcp_id})` : ''}: ${names}.\n` +
            `Stat families: ${Object.keys(families).join(', ') || 'none'}. Full per-set numbers are in the structured content.`,
          data: {
            charting_match_id: n(res.charting_match_id),
            mcp_id: n(res.mcp_id),
            gender: n(res.gender),
            players,
            families,
          },
        };
      }),
  );

  // -- meta ---------------------------------------------------------------------

  /**
   * The plan GET /usage states for this key: FREE, BASIC, PRO or ULTRA, or
   * 'unauthorized' for a rejected key, or null when the answer names no plan
   * (an older API, a stub, a network fault). The SDK has no method for
   * /usage, so this asks it directly, with this server's own key and base URL.
   */
  async function usagePlan(): Promise<string | null> {
    try {
      const res = await fetch(`${client.baseUrl}/usage`, {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${client.apiKey}`,
          'User-Agent': `livetennisapi-mcp/${VERSION}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 401) return 'unauthorized';
      if (!res.ok) return null;
      const tier = ((await res.json()) as { tier?: unknown } | null)?.tier;
      const plan = typeof tier === 'string' ? tier.trim().toUpperCase() : '';
      return PLAN_NAMES.has(plan) ? plan : null;
    } catch {
      return null;
    }
  }

  /**
   * The plan from what the key can read, for an API that does not answer
   * /usage. Since 30 Dec 2026 it reads a new PRO key as BASIC, because the
   * two read the same data. A Pro subscription kept from the change still reads
   * match events, so it shows as PRO.
   */
  async function probePlan(): Promise<string> {
    let tier = 'BASIC';
    try {
      await client.listMatches({ status: 'completed', limit: 1 });
    } catch (err) {
      if (err instanceof Unauthorized) return 'unauthorized';
      throw err;
    }
    // FREE stops short of history, so an UpgradeRequired HERE identifies it,
    // and it MUST be caught. Uncaught it escaped to the outer handler, which
    // reported a perfectly valid free key as "Could not reach the API".
    let historyPage: Awaited<ReturnType<typeof client.listCompletedMatches>> | null = null;
    try {
      historyPage = await client.listCompletedMatches({ limit: 1 });
    } catch (err) {
      if (err instanceof UpgradeRequired) tier = 'FREE';
      else throw err;
    }
    const id = historyPage?.data[0]?.id;
    // A FREE key cannot hold PRO/ULTRA, so skip the climb entirely.
    if (tier !== 'FREE' && id != null) {
      // Climb the ladder. Only UpgradeRequired proves a tier is NOT held --
      // NotFound means the call was allowed but that match has no data, so
      // it is evidence of entitlement, not of a missing plan.
      try {
        await client.listMatchEvents(id, { limit: 1 });
        tier = 'PRO';
      } catch (err) {
        if (err instanceof NotFound) tier = 'PRO';
        else if (!(err instanceof UpgradeRequired)) throw err;
      }
      if (tier === 'PRO') {
        try {
          await client.getMatchAnalysis(id);
          tier = 'ULTRA';
        } catch (err) {
          if (err instanceof NotFound) tier = 'ULTRA';
          else if (!(err instanceof UpgradeRequired)) throw err;
        }
      }
    }
    return tier;
  }

  server.registerTool(
    'check_api_status',
    {
      title: 'API status and plan',
      description:
        "Check whether the Live Tennis API is reachable and which plan the configured key is on. Use it to find out why other tools are refusing data. Works with no key.",
      // z.object({}) rather than a bare {}: the SDK lists a bare empty shape
      // without additionalProperties:false, and livetennisapi-ai declares it.
      inputSchema: z.object({}),
      outputSchema: {
        ok: okField,
        message: messageField,
        reachable: z.boolean().optional().describe('True when the API answered its health check.'),
        api_version: z.string().nullable().optional().describe('API version reported by the health check.'),
        tier: z
          .string()
          .nullable()
          .optional()
          .describe('Detected plan: FREE, BASIC, PRO or ULTRA. Null when no key is configured.'),
        has_key: z.boolean().optional().describe('Whether a key was configured for this tool set.'),
      },
      annotations: READ_ONLY,
    },
    async (): Promise<ToolResult> => {
      const structured = (message: string, extra: Record<string, unknown>): ToolResult => ({
        content: [{ type: 'text', text: message }],
        structuredContent: { ok: true, message, ...extra },
      });
      try {
        const health = await client.health();
        if (!apiKey) {
          return structured(
            `API is reachable (status: ${health.status}, version: ${health.version}).\n` +
              'No API key is configured, so only this check will work. Set LIVETENNISAPI_KEY in ' +
              'your MCP client config, or send "Authorization: Bearer twjp_…" if you are calling ' +
              'the hosted endpoint — get a free key at https://livetennisapi.com/subscribe/free',
            { reachable: true, api_version: n(health.version), tier: null, has_key: false },
          );
        }
        const rejected = () =>
          structured('API is reachable, but the configured key was rejected (unauthorized).', {
            reachable: true,
            api_version: n(health.version),
            tier: null,
            has_key: true,
          });
        // Ask the API which plan the key is on. GET /usage states it on every
        // plan and spends no daily quota. Since 30 Dec 2026 PRO reads the BASIC
        // data with a larger quota, so no data endpoint can tell the two apart.
        const stated = await usagePlan();
        if (stated === 'unauthorized') return rejected();
        const tier = stated ?? (await probePlan());
        if (tier === 'unauthorized') return rejected();
        return structured(
          `API is reachable (status: ${health.status}, version: ${health.version}).\n` +
            (stated
              ? `The configured key is on the ${tier} plan.\n\n`
              : `The configured key appears to be on the ${tier} plan.\n\n`) +
            PLAN_LADDER +
            (tier === 'PRO' ? `\n\n${KEPT_PRO}` : ''),
          { reachable: true, api_version: n(health.version), tier, has_key: true },
        );
      } catch (err) {
        return {
          content: [
            { type: 'text', text: `Could not reach the API: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    },
  );

  return server;
}
