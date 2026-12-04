// What an off-model writer is sent in place of the conversation itself: the
// facts that must not be lost, taken from the session in code, and a copy of
// the conversation cut down to fit the writer's window.
//
// `entries` are the session's { who, time, text } rows as recall.mjs reads
// them: 'user', 'assistant', 'assistant thinking', 'tool call <name>',
// 'tool result' and 'tool result (error)'.

// Rows that arrive as the user's but are the app's, a hook's or a command's.
const META = ['<system-reminder>', '<command-name>', '<command-message>', '<local-command', '<task-notification>', '<bash-input>', '<bash-stdout>', 'Stop hook feedback', '[Image', '[Request interrupted', 'Caveat:'];
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);
// git's own "[main abc1234] subject" line proves a commit landed.
const COMMIT = /^\[([\w./-]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\] (.+)$/gm;
const MAX_LAST_MESSAGE = 4000;

export const isUsersOwn = (entry) => entry.who === 'user' && !META.some((prefix) => entry.text.trimStart().startsWith(prefix));

export function extractFacts(entries) {
  const files = new Set();
  const commits = [];
  let lastUserMessage = null;
  let firstUserMessage = null;
  for (const entry of entries) {
    if (isUsersOwn(entry)) {
      lastUserMessage = entry.text.trim();
      firstUserMessage ??= lastUserMessage;
    } else if (entry.who.startsWith('tool call ') && EDIT_TOOLS.has(entry.who.slice('tool call '.length))) {
      try {
        const input = JSON.parse(entry.text);
        const path = input?.file_path ?? input?.notebook_path;
        if (typeof path === 'string' && path) {
          files.delete(path);
          files.add(path);
        }
      } catch {
        // not JSON: nothing to take from it
      }
    } else if (entry.who === 'tool result') {
      for (const found of entry.text.matchAll(COMMIT)) {
        const line = `${found[3].trim()} (${found[2].slice(0, 9)} on ${found[1]})`;
        if (!commits.includes(line)) commits.push(line);
      }
    }
  }
  const cut = (text) => (text && text.length > MAX_LAST_MESSAGE ? `${text.slice(0, MAX_LAST_MESSAGE)} [cut]` : text);
  return { filesModified: [...files].slice(-30), commits: commits.slice(-15), firstUserMessage: cut(firstUserMessage), lastUserMessage: cut(lastUserMessage) };
}

// A fence longer than any run of backticks in the text, so quoted text cannot
// close it and pass for a new turn or an instruction.
export function fenced(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

// Keep the start and the end of a long text: an error's last lines matter as
// much as its first.
export function clip(text, max) {
  if (text.length <= max) return text;
  const head = Math.ceil(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}\n[… ${text.length - max} characters cut …]\n${tail > 0 ? text.slice(-tail) : ''}`;
}

// How much of each kind of row is kept, from generous to tight. The first
// tier that fits the budget is used.
const TIERS = [
  { user: 24000, assistant: 16000, call: 4000, result: 6000, error: 8000 },
  { user: 12000, assistant: 8000, call: 1500, result: 2000, error: 4000 },
  { user: 8000, assistant: 5000, call: 500, result: 700, error: 2500 },
  { user: 6000, assistant: 2500, call: 300, result: 250, error: 1200 },
  { user: 4000, assistant: 1500, call: 200, result: 0, error: 600 },
];

function capFor(entry, tier) {
  if (entry.who === 'user') return tier.user;
  if (entry.who === 'assistant') return tier.assistant;
  if (entry.who === 'assistant thinking') return 0;
  if (entry.who.startsWith('tool call ')) return tier.call;
  if (entry.who === 'tool result (error)') return tier.error;
  if (entry.who === 'tool result') return tier.result;
  return 0;
}

const label = (entry) => (entry.who === 'user' && !isUsersOwn(entry) ? 'system signal (not the user)' : entry.who);

function blocksAt(entries, tier) {
  const blocks = [];
  entries.forEach((entry, i) => {
    const cap = capFor(entry, tier);
    if (!cap) return;
    blocks.push({ index: i, own: isUsersOwn(entry), text: `### #${i + 1} ${label(entry)}${entry.time ? ` ${entry.time}` : ''}\n${fenced(clip(entry.text, cap))}` });
  });
  return blocks;
}

const sizeOf = (blocks) => blocks.reduce((sum, block) => sum + block.text.length + 2, 0);

// The conversation as the writer reads it, within `budget` characters:
// { text, kept, total, tier, dropped }. When even the tightest tier is too
// long, the newest rows are kept, and the user's first request with them.
export function buildDigest(entries, budget) {
  let blocks = [];
  let tier = 0;
  for (; tier < TIERS.length; tier++) {
    blocks = blocksAt(entries, TIERS[tier]);
    if (sizeOf(blocks) <= budget) break;
  }
  tier = Math.min(tier, TIERS.length - 1);
  let dropped = 0;
  if (sizeOf(blocks) > budget) {
    const first = blocks.find((block) => block.own);
    let room = budget - (first ? first.text.length + 2 : 0);
    const kept = [];
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i];
      if (block === first) continue;
      room -= block.text.length + 2;
      if (room < 0) break;
      kept.push(block);
    }
    kept.reverse();
    const all = blocks.length;
    blocks = first && !kept.includes(first) ? [first, ...kept] : kept;
    dropped = all - blocks.length;
    if (dropped && first && blocks[0] === first && blocks.length > 1) {
      blocks = [first, { text: `[… ${dropped} older rows left out to fit …]` }, ...blocks.slice(1)];
    }
  }
  return { text: blocks.map((block) => block.text).join('\n\n'), kept: blocks.filter((block) => block.index !== undefined).length, total: entries.length, tier, dropped };
}

const list = (items) => (items.length ? items.map((item) => `- ${item}`).join('\n') : 'None.');

export function factsBlock(facts, { used = null, repo = null, cwd = null } = {}) {
  const where = [
    cwd && `- Folder: ${cwd}`,
    repo?.branch && `- Branch: ${repo.branch}`,
    repo?.head && `- HEAD: ${repo.head.slice(0, 9)}`,
    repo?.dirty === true && '- There are uncommitted changes.',
    repo?.dirty === false && '- The working tree is clean.',
    used && `- Size of the session: about ${used} tokens`,
  ].filter(Boolean);
  return [
    '## Where things are',
    where.length ? where.join('\n') : 'Unknown.',
    '',
    '## Files edited (from the Edit and Write calls, oldest first)',
    list(facts.filesModified),
    '',
    '## Commits made in this session',
    list(facts.commits),
    '',
    "## The user's first message (verbatim)",
    facts.firstUserMessage ? fenced(facts.firstUserMessage) : 'None found.',
    '',
    "## The user's last message (verbatim)",
    facts.lastUserMessage ? fenced(facts.lastUserMessage) : 'None found.',
  ].join('\n');
}
