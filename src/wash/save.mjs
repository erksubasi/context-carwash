import { recordWash } from '../stats/ledger.mjs';
import { repoState } from './git.mjs';
import { sameProcess } from './process.mjs';
import { saveRecall } from './recall.mjs';
import { addRecord, readyRecords, removeRecord, updateRecord } from './store.mjs';

// Keep a finished brief, however it was written: by the session's own model
// (the Stop hook) or by an off-model writer (offwash.mjs). Returns its record.
//
//   who   { env, now, me, tool, onError }: `me` is the Claude Code or Codex
//         process whose next /clear delivers the brief.
//   what  { sessionId, transcriptPath, cwd, wash, reply, tokens, overCap },
//         and for an off-model brief `writer`, its name.
export function keepBrief({ env, now, me, tool, onError }, { sessionId, transcriptPath, cwd, wash, reply, tokens, overCap, writer = null }) {
  // The savings ledger and the copy are extras: the brief works without them.
  const quietly = (fn) => {
    try {
      fn();
    } catch (error) {
      onError?.(error);
    }
  };
  const record = addRecord(
    env,
    {
      // Briefs from Claude Code carry no tool, as before Codex support.
      ...(tool === 'claude' ? {} : { tool }),
      level: wash.level,
      title: reply.title,
      tokens,
      cap: wash.cap,
      used: wash.used,
      overCap,
      ...(writer ? { writer } : {}),
      source: { sessionId, transcriptPath: transcriptPath ?? null, cwd, ...repoState(cwd) },
      owner: { pid: me.pid, start: me.start, sessionId },
      brief: reply.text,
    },
    now,
  );
  quietly(() => recordWash(env, record, wash));
  quietly(() => saveRecall(env, record.id, transcriptPath, tool, { whole: Boolean(writer) }));
  // One ready brief per terminal. An earlier wash of this same session is out
  // of date and goes; anything else this terminal held goes back to waiting.
  for (const other of readyRecords(env, now)) {
    if (other.id === record.id) continue;
    if (other.source?.sessionId === sessionId) removeRecord(env, other.id);
    else if (sameProcess(other.owner, me)) updateRecord(env, { ...other, owner: null });
  }
  return record;
}
