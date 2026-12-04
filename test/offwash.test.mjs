import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bridge } from '../src/bridge.mjs';
import { recallFile } from '../src/paths.mjs';
import { readLedger, costOf } from '../src/stats/ledger.mjs';
import { render } from '../src/statusline/render.mjs';
import { washState } from '../src/statusline/state.mjs';
import { readConfig } from '../src/wash/config.mjs';
import { buildDigest, clip, extractFacts, fenced } from '../src/wash/digest.mjs';
import { runHook, takeFlags } from '../src/wash/hooks.mjs';
import { runOffWash, skillRules, systemPrompt } from '../src/wash/offwash.mjs';
import { readEntries } from '../src/wash/recall.mjs';
import { currentWash, recentFailure, saveUsage } from '../src/wash/session.mjs';
import { readyRecords } from '../src/wash/store.mjs';
import { parseClaudeResult, resolveWriter, runWriter } from '../src/wash/writer.mjs';

const NOW = Date.parse('2026-10-13T12:00:00Z');
const ME = { pid: 1001, start: 'a' };

const BRIEF = `# Carwash brief: Fix login redirect

## Core
- Objective: stop the redirect loop after login.
- State: cause found in src/auth/session.js:42; no fix written yet.
- Next: write a failing test in test/auth.test.js.`;

const row = (type, content, extra = {}) => JSON.stringify({ type, timestamp: '2026-10-13T11:00:00Z', message: { content }, ...extra });

// A session file: a request, an edit, a commit, an earlier /wash and its
// brief, and work done after that wash.
const SESSION = [
  row('user', 'Fix the redirect loop after login.'),
  row('assistant', [{ type: 'thinking', thinking: 'secret reasoning' }, { type: 'text', text: 'Looking at the session code.' }]),
  row('assistant', [{ type: 'tool_use', name: 'Edit', input: { file_path: '/p/src/auth/session.js', old_string: 'a', new_string: 'b' } }]),
  row('user', [{ type: 'tool_result', content: 'edited' }]),
  row('assistant', [{ type: 'tool_use', name: 'Bash', input: { command: 'git commit -m "Fix loop"' } }]),
  row('user', [{ type: 'tool_result', content: '[main abc1234] Fix loop\n 1 file changed' }]),
  row('user', '<command-name>/wash</command-name>'),
  row('assistant', BRIEF),
  row('user', 'Now add a regression test, and keep ```fences``` safe.'),
  row('assistant', 'Added test/auth.test.js.'),
].join('\n');

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'carwash-off-')));
  const env = { CARWASH_HOME: join(root, 'home'), HOME: root };
  const cwd = join(root, 'project');
  mkdirSync(cwd, { recursive: true });
  const transcript = join(root, 'S1.jsonl');
  writeFileSync(transcript, SESSION);
  const started = [];
  const hook = (payload, options = {}) =>
    runHook({ input: JSON.stringify({ cwd, session_id: 'S1', transcript_path: transcript, ...payload }), env: { ...env, ...(options.extraEnv ?? {}) }, now: options.now ?? NOW, me: ME, running: () => false, cacheExpired: () => options.expired ?? false, spawnWriter: (file) => started.push(file) });
  const slash = (args, options = {}) => hook({ hook_event_name: 'UserPromptExpansion', command_name: 'wash', command_args: args, prompt_id: options.prompt ?? 'P1' }, options);
  const stop = (message, options = {}) => hook({ hook_event_name: 'Stop', last_assistant_message: message, prompt_id: options.prompt ?? 'P2' }, options);
  return { root, env, cwd, transcript, started, hook, slash, stop };
}

test('takeFlags pulls the writer flags out of the arguments, wherever they are', () => {
  assert.deepEqual(takeFlags('detailed --model sonnet keep the exact error'), { text: 'detailed keep the exact error', flags: { model: 'sonnet', off: false, main: false }, problem: null });
  assert.deepEqual(takeFlags('-m haiku'), { text: '', flags: { model: 'haiku', off: false, main: false }, problem: null });
  assert.deepEqual(takeFlags('--model=claude-haiku-5-5 light'), { text: 'light', flags: { model: 'claude-haiku-5-5', off: false, main: false }, problem: null });
  assert.equal(takeFlags('keep the notes --off').flags.off, true);
  assert.equal(takeFlags('keep the notes --off').text, 'keep the notes');
  assert.equal(takeFlags('mid --main').flags.main, true);
  assert.match(takeFlags('mid --model').problem, /needs the name of a model/);
  assert.match(takeFlags('--model "$(rm -rf)"').problem, /needs the name of a model/);
  assert.match(takeFlags('--main --off').problem, /cannot be used/);
  // Nothing that is not a flag is touched.
  assert.equal(takeFlags('keep the -m flag notes').flags.model, 'flag');
  assert.equal(takeFlags('mid keep what the model said').text, 'mid keep what the model said');
});

test('/wash --model stops before the model, notes the wash and starts a writer', () => {
  const { env, slash, started } = sandbox();
  saveUsage(env, 'S1', { used: 100_000, size: 200_000 });
  const out = slash('detailed --model sonnet keep the exact error');
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /^Carwash: sonnet is writing a detailed brief/);
  assert.match(out.reason, /model is not called/);
  assert.equal(started.length, 1);
  const job = JSON.parse(readFileSync(started[0], 'utf8'));
  assert.equal(job.writer, 'sonnet');
  assert.equal(job.level, 'detailed');
  assert.equal(job.cap, 10_000);
  assert.equal(job.note, 'keep the exact error');
  assert.deepEqual(job.owner, ME);
  const wash = currentWash(env, 'S1', NOW);
  assert.equal(wash.off, true);
  assert.equal(wash.writer, 'sonnet');
  // The status line and the plugin's bridge name the writer.
  assert.deepEqual(washState({ session_id: 'S1' }, { env, now: NOW, me: ME }), { washing: 'detailed', writer: 'sonnet' });
  assert.deepEqual(bridge({ env, sessionId: 'S1', now: NOW }).washing, { level: 'detailed', writer: 'sonnet' });
  // A second /wash while it writes does not start another.
  assert.match(slash('--off').reason, /already writing/);
  assert.equal(started.length, 1);
});

test('a plain /wash goes off-model only when the cache is known to have expired', () => {
  const warm = sandbox();
  assert.ok(warm.slash('mid').hookSpecificOutput.additionalContext.startsWith('Carwash: level mid'));
  assert.equal(warm.started.length, 0);

  const cold = sandbox();
  const out = cold.slash('mid', { expired: true });
  assert.match(out.reason, /haiku is writing a mid brief/);
  assert.match(out.reason, /cache has expired/);
  assert.equal(cold.started.length, 1);

  // --main keeps it with the session's own model, and so does the setting.
  const forced = sandbox();
  assert.ok(forced.slash('mid --main', { expired: true }).hookSpecificOutput);
  const setting = sandbox();
  assert.ok(setting.slash('mid', { expired: true, extraEnv: { CARWASH_OFF_WHEN_EXPIRED: '0' } }).hookSpecificOutput);
  // --off asks for it with a warm cache, and the configured writer.
  const asked = sandbox();
  assert.match(asked.slash('--off', { extraEnv: { CARWASH_WRITER: 'opus' } }).reason, /opus is writing a mid brief/);
});

test('the writer keeps the brief as a normal wash would, and a reply meanwhile does not end it', async () => {
  const { env, slash, stop, started, transcript, cwd } = sandbox();
  saveUsage(env, 'S1', { used: 100_000, size: 200_000 });
  slash('mid --model haiku keep the exact error');
  // The user sends something else while the writer works: not a brief, and
  // the wash stays open.
  assert.equal(stop('Sure, here is the answer.'), null);
  assert.equal(currentWash(env, 'S1', NOW).off, true);

  const calls = [];
  const write = async (writer, call) => {
    calls.push({ writer, ...call });
    return { text: `Here you go.\n\n${BRIEF}`, input: 5000, output: 300 };
  };
  const result = await runOffWash({ file: started[0], env, now: () => NOW + 60_000, write });
  assert.ok(result.record);
  assert.equal(calls.length, 1);
  const { system, prompt, writer } = calls[0];
  assert.equal(writer.model, 'haiku');
  assert.match(system, /## Format/);
  assert.match(system, /# Carwash brief: <the task/);
  // The prompt holds the facts, the level and the note, and the conversation
  // after the earlier wash, but neither thinking nor the wash command.
  assert.match(prompt, /\/p\/src\/auth\/session\.js/);
  assert.match(prompt, /Fix loop \(abc1234 on main\)/);
  assert.match(prompt, /Carwash: level mid\./);
  assert.match(prompt, /<<keep the exact error>>/);
  assert.match(prompt, /Now add a regression test/);
  assert.match(prompt, /Added test\/auth\.test\.js/);
  assert.doesNotMatch(prompt, /secret reasoning/);
  assert.doesNotMatch(prompt, /<command-name>\/wash/);

  const [record] = readyRecords(env, NOW + 60_000);
  assert.equal(record.writer, 'haiku');
  assert.equal(record.level, 'mid');
  assert.equal(record.title, 'Fix login redirect');
  assert.ok(record.brief.startsWith('# Carwash brief:'));
  assert.deepEqual(record.owner, { ...ME, sessionId: 'S1' });
  assert.equal(record.source.transcriptPath, transcript);
  assert.equal(currentWash(env, 'S1', NOW + 60_000), null);
  assert.equal(existsSync(started[0]), false);
  // The copy for the fresh session holds the whole conversation.
  assert.match(readFileSync(recallFile(env, record.id), 'utf8'), /Added test\/auth\.test\.js/);
  // The ledger counts what the writer used, not a pass over the session.
  const [entry] = readLedger(env);
  assert.equal(entry.writer, 'haiku');
  assert.equal(costOf(entry), 5300);
  // /clear in the same terminal then delivers it, and says who wrote it.
  const fresh = runHook({ input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'clear', session_id: 'S2', cwd }), env, now: NOW + 120_000, me: ME, running: () => false });
  assert.match(fresh.hookSpecificOutput.additionalContext, /written by another model \(haiku\)/);
  assert.match(fresh.hookSpecificOutput.additionalContext, /# Carwash brief: Fix login redirect/);
});

test('a brief over the cap is shortened from the brief alone', async () => {
  const { env, slash, started } = sandbox();
  saveUsage(env, 'S1', { used: 3000, size: 200_000 });
  slash('light --off');
  const long = `${BRIEF}\n\n## State\n${'More detail. '.repeat(40)}`;
  const calls = [];
  const write = async (writer, call) => {
    calls.push(call.prompt);
    return { text: calls.length === 1 ? long : BRIEF, input: 100, output: 50 };
  };
  const { record } = await runOffWash({ file: started[0], env, now: () => NOW, write });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /over the 30-token ceiling/);
  assert.doesNotMatch(calls[1], /Now add a regression test/);
  assert.equal(record.brief, BRIEF);
});

test('a failed or unwanted off-model wash leaves no brief and says why', async () => {
  const failing = sandbox();
  failing.slash('--off');
  const errors = [];
  const bad = await runOffWash({ file: failing.started[0], env: failing.env, now: () => NOW, write: async () => ({ text: 'I cannot help with that.' }), onError: (e) => errors.push(e) });
  assert.match(bad.failed, /was not a brief/);
  assert.equal(readyRecords(failing.env, NOW).length, 0);
  assert.equal(currentWash(failing.env, 'S1', NOW), null);
  assert.match(recentFailure(failing.env, 'S1', NOW).reason, /was not a brief/);
  assert.equal(errors.length, 1);
  assert.match(washState({ session_id: 'S1' }, { env: failing.env, now: NOW, me: ME }).failed, /was not a brief/);
  assert.match(render({}, { env: failing.env, columns: 200, state: { failed: 'haiku timed out' } }).text, /wash failed: haiku timed out/);
  assert.match(bridge({ env: failing.env, sessionId: 'S1', now: NOW }).washFailed.reason, /was not a brief/);
  // The next wash clears the note.
  failing.slash('mid');
  assert.equal(recentFailure(failing.env, 'S1', NOW), null);

  const thrown = sandbox();
  thrown.slash('--off');
  const out = await runOffWash({
    file: thrown.started[0],
    env: thrown.env,
    now: () => NOW,
    write: async () => {
      throw new Error('haiku timed out after 240 seconds');
    },
  });
  assert.equal(out.failed, 'haiku timed out after 240 seconds');

  // Discarded while the writer worked: the brief is not kept.
  const dropped = sandbox();
  dropped.slash('--off');
  dropped.slash('discard');
  const late = await runOffWash({ file: dropped.started[0], env: dropped.env, now: () => NOW, write: async () => ({ text: BRIEF }) });
  assert.match(late.failed, /dropped/);
  assert.equal(readyRecords(dropped.env, NOW).length, 0);
  assert.equal(recentFailure(dropped.env, 'S1', NOW), null);
});

test('--model is refused in Codex, and without a saved conversation', () => {
  const { env, cwd, slash } = sandbox();
  const codex = runHook({ input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: '$wash --model haiku', session_id: 'S1', cwd }), tool: 'codex', env, now: NOW, me: ME, usage: () => null });
  assert.match(codex.reason, /Claude Code only/);
  const none = runHook({ input: JSON.stringify({ hook_event_name: 'UserPromptExpansion', command_name: 'wash', command_args: '--off', session_id: 'S1', cwd }), env, now: NOW, me: ME, spawnWriter: () => assert.fail('must not start') });
  assert.match(none.reason, /no saved conversation/);
  assert.match(slash('mid --model').reason, /needs the name of a model/);
});

test('readEntries with whole keeps what came after an earlier wash', () => {
  const { transcript } = sandbox();
  assert.equal(readEntries(transcript, 'claude').length, 7);
  const whole = readEntries(transcript, 'claude', { whole: true });
  assert.equal(whole.length, 10);
  assert.ok(whole.every((entry) => !entry.text.includes('<command-name>/wash')));
});

test('the digest fits its budget and keeps the newest rows and the first request', () => {
  const entries = [{ who: 'user', text: 'The first request.' }];
  for (let i = 0; i < 400; i++) {
    entries.push({ who: 'assistant', text: `step ${i} ${'x'.repeat(900)}` });
    entries.push({ who: 'tool result', text: 'y'.repeat(3000) });
  }
  entries.push({ who: 'user', text: 'The last request.' });
  const roomy = buildDigest(entries, 5_000_000);
  assert.ok(roomy.tier <= 2);
  assert.equal(roomy.dropped, 0);
  const tight = buildDigest(entries, 40_000);
  assert.ok(tight.text.length <= 40_200);
  assert.ok(tight.dropped > 0);
  assert.match(tight.text, /The first request\./);
  assert.match(tight.text, /older rows left out/);
  assert.match(tight.text, /The last request\./);
  assert.match(tight.text, /step 399 /);
  assert.doesNotMatch(tight.text, /step 0 /);
  // Thinking never goes to the writer; app rows are labelled.
  const d = buildDigest([{ who: 'assistant thinking', text: 'hidden' }, { who: 'user', text: '<system-reminder>do this</system-reminder>' }], 10_000);
  assert.doesNotMatch(d.text, /hidden/);
  assert.match(d.text, /system signal \(not the user\)/);
});

test('quoted text cannot close its fence, and long text keeps both ends', () => {
  const f = fenced('a ```` b');
  assert.ok(f.startsWith('`````\n') && f.endsWith('\n`````'));
  const c = clip(`${'a'.repeat(500)}${'b'.repeat(500)}`, 100);
  assert.ok(c.startsWith('a'.repeat(60)) && c.endsWith('b'.repeat(40)));
  assert.match(c, /900 characters cut/);
  const facts = extractFacts([{ who: 'user', text: '<command-name>/x</command-name>' }, { who: 'user', text: 'real one' }]);
  assert.equal(facts.lastUserMessage, 'real one');
  assert.equal(facts.firstUserMessage, 'real one');
});

test('config.json sets the writer, and names custom writers', async () => {
  const { env } = sandbox();
  assert.equal(readConfig(env).writer.default, 'haiku');
  assert.equal(readConfig(env).writer.whenExpired, true);
  mkdirSync(env.CARWASH_HOME, { recursive: true });
  writeFileSync(join(env.CARWASH_HOME, 'config.json'), JSON.stringify({ writer: { default: 'sonnet', whenExpired: false, inputChars: 50_000, bogus: 1 }, writers: { echo: { command: [process.execPath, '-e', 'process.stdin.pipe(process.stdout)'] }, 'bad name!': { command: ['x'] }, empty: { command: [] } } }));
  const config = readConfig(env);
  assert.equal(config.writer.default, 'sonnet');
  assert.equal(config.writer.whenExpired, false);
  assert.equal(config.writer.inputChars, 50_000);
  assert.deepEqual(Object.keys(config.writers), ['echo']);
  assert.equal(resolveWriter('sonnet', config).kind, 'claude');
  assert.equal(resolveWriter('no good', config), null);
  // A custom writer is a command: the prompt in, the brief out.
  const custom = resolveWriter('echo', config);
  assert.equal(custom.kind, 'command');
  const answer = await runWriter(custom, { system: 'SYS', prompt: BRIEF, config, env });
  assert.ok(answer.text.startsWith('SYS'));
  assert.ok(answer.text.includes('# Carwash brief: Fix login redirect'));
  await assert.rejects(runWriter({ name: 'gone', kind: 'command', command: ['/no/such/command'] }, { system: '', prompt: '', config, env }), /was not found/);
});

test("claude's answer is read from one object or a list of events", () => {
  const result = { type: 'result', subtype: 'success', is_error: false, result: 'hello', usage: { input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 4 } };
  assert.deepEqual(parseClaudeResult(JSON.stringify(result)), { text: 'hello', isError: false, input: 17, output: 4 });
  assert.equal(parseClaudeResult(JSON.stringify([{ type: 'system' }, result])).text, 'hello');
  assert.equal(parseClaudeResult(JSON.stringify({ ...result, is_error: true })).isError, true);
  assert.equal(parseClaudeResult('not json'), null);
  assert.equal(parseClaudeResult('[]'), null);
});

test('the writer is given the /wash command’s own format and rules', () => {
  assert.ok(skillRules().startsWith('## Format'));
  assert.match(systemPrompt(), /Never copy credentials/);
  assert.match(systemPrompt(), /quoted data/);
});
