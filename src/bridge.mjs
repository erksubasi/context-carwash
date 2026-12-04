import { packageVersion } from './install/install.mjs';
import { currentWash, recentFailure } from './wash/session.mjs';
import { consumedRecords, readyRecords } from './wash/store.mjs';
import { currentTotals } from './stats/report.mjs';

// `carwash bridge --json --session <id> [--stats]`: what the Claude Code
// plugin needs to know about washing in one session, as JSON on one line.
// The plugin never reads Carwash's own files, whose layout can change between
// versions; it reads this, whose shape only grows (`schema` says which).
//
//   washing       a brief being written in this session: { level }, with
//                 `writer` when another model writes it outside the session
//   washFailed    (only when it happened) why an off-model wash just failed
//   briefWaiting  the brief this session's /clear will start fresh with
//   carriedOver   the brief this session started with
//   stats         the totals behind `carwash stats` (only with --stats: it
//                 reads the saved transcripts, so it is not free)

export const BRIDGE_SCHEMA = 1;

const SESSION = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

const summary = (record) => ({
  id: record.id,
  title: record.title ?? '',
  level: record.level ?? null,
  tokens: record.tokens ?? null,
  used: record.used ?? null,
  createdAt: record.createdAt,
  ...(record.writer ? { writer: record.writer } : {}),
});

export function bridge({ env = process.env, sessionId = null, withStats = false, now = Date.now() } = {}) {
  const session = typeof sessionId === 'string' && SESSION.test(sessionId) ? sessionId : null;
  const out = { schema: BRIDGE_SCHEMA, version: packageVersion(), washing: null, briefWaiting: null, carriedOver: null, stats: null };
  if (session) {
    const wash = currentWash(env, session, now);
    if (wash) out.washing = { level: wash.level, ...(wash.off ? { writer: wash.writer } : {}) };
    // An off-model wash that failed in the last few minutes: { at, reason }.
    const failed = wash ? null : recentFailure(env, session, now);
    if (failed) out.washFailed = failed;
    const waiting = readyRecords(env, now).find((r) => r.source?.sessionId === session || r.owner?.sessionId === session);
    if (waiting) out.briefWaiting = { ...summary(waiting), brief: waiting.brief };
    const carried = consumedRecords(env).find((r) => r.consumedBy === session);
    if (carried) out.carriedOver = { ...summary(carried), consumedAt: carried.consumedAt ?? null };
  }
  if (withStats) {
    try {
      const sum = currentTotals(env, now);
      out.stats = { washes: sum.washes, delivered: sum.delivered, notResent: sum.notResent, likely: sum.likely ?? sum.notResent, briefCost: sum.briefCost, since: sum.since, days: sum.days };
    } catch {
      // the rest still answers
    }
  }
  return out;
}
