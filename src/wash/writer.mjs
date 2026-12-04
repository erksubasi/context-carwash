import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { privateDir } from '../files.mjs';
import { carwashHome } from '../paths.mjs';
import { isWriterName } from './config.mjs';

// The model that writes an off-model brief. It runs as a separate process and
// is given only the digest, so the session's own model is never called and
// its conversation is never sent again.
//
//   a Claude model   `claude -p --model <name>`, signed in as the user already
//                    is, with every customization off (no CLAUDE.md, hooks,
//                    plugins, MCP servers or tools) and nothing saved to disk.
//   a custom writer  a command from config.json: the prompt on stdin, the
//                    brief on stdout. Any model with a command line fits.

export function resolveWriter(name, config) {
  if (!isWriterName(name)) return null;
  const custom = config.writers[name];
  if (custom) return { name, kind: 'command', command: custom.command, inputChars: custom.inputChars ?? config.writer.inputChars };
  return { name, kind: 'claude', model: name, inputChars: config.writer.inputChars };
}

// Run a command with `input` on stdin: { code, stdout, stderr }, or
// { missing: true } when there is no such command.
function run(file, args, { input, env, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ missing: error?.code === 'ENOENT', code: 1, stdout: '', stderr: String(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
      finish({ code: 1, stdout, stderr: `timed out after ${Math.round(timeoutMs / 1000)} seconds`, timedOut: true });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk.length + stderr.length > 20_000 ? '' : chunk));
    child.on('error', (error) => finish({ missing: error?.code === 'ENOENT', code: 1, stdout, stderr: String(error) }));
    child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const count = (n) => (Number.isFinite(n) && n > 0 ? n : 0);

// `claude -p --output-format json` prints one result object, or a list of
// events that ends with it.
export function parseClaudeResult(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  const result = Array.isArray(data) ? [...data].reverse().find((item) => item?.type === 'result') : data;
  if (!result || typeof result !== 'object') return null;
  const usage = result.usage ?? {};
  return {
    text: typeof result.result === 'string' ? result.result : '',
    isError: Boolean(result.is_error) || (result.subtype && result.subtype !== 'success'),
    input: count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens),
    output: count(usage.output_tokens),
  };
}

// Where the claude command may be when a hook's PATH does not have it.
const claudeCandidates = (config, env) => [config.writer.claude, 'claude', join(env.HOME || homedir(), '.local', 'bin', 'claude'), join(env.HOME || homedir(), '.claude', 'local', 'claude')].filter(Boolean);

async function runClaude(writer, { system, prompt, config, env, timeoutMs }) {
  const args = ['-p', '--safe-mode', '--model', writer.model, '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands', '--system-prompt', system, '--output-format', 'json'];
  if (config.writer.effort) args.push('--effort', config.writer.effort);
  // One request that is never repeated: writing it to the cache would only
  // add the cache-write surcharge.
  const childEnv = { ...env, DISABLE_PROMPT_CACHING: '1', CARWASH_WRITER_RUN: '1' };
  // A neutral folder, so the writer never runs inside the project.
  const cwd = privateDir(carwashHome(env));
  let last = null;
  for (const file of claudeCandidates(config, env)) {
    last = await run(file, args, { input: prompt, env: childEnv, cwd, timeoutMs });
    if (!last.missing) break;
  }
  if (!last || last.missing) throw new Error('the claude command was not found. Set "writer.claude" in ~/.carwash/config.json to its full path.');
  if (last.timedOut) throw new Error(`${writer.name} ${last.stderr}`);
  const parsed = parseClaudeResult(last.stdout);
  if (!parsed) throw new Error(`${writer.name} gave no readable answer (exit ${last.code})${last.stderr.trim() ? `: ${last.stderr.trim().slice(0, 300)}` : ''}`);
  if (parsed.isError || !parsed.text.trim()) throw new Error(`${writer.name} did not answer${parsed.text.trim() ? `: ${parsed.text.trim().slice(0, 300)}` : ''}`);
  return parsed;
}

async function runCommand(writer, { system, prompt, env, timeoutMs, level }) {
  const [file, ...args] = writer.command;
  const input = `${system}\n\n---\n\n${prompt}`;
  const result = await run(file, args, { input, env: { ...env, CARWASH_WRITER_RUN: '1', CARWASH_LEVEL: level ?? '' }, cwd: privateDir(carwashHome(env)), timeoutMs });
  if (result.missing) throw new Error(`the command for writer "${writer.name}" was not found: ${file}`);
  if (result.timedOut) throw new Error(`${writer.name} ${result.stderr}`);
  if (result.code !== 0 || !result.stdout.trim()) throw new Error(`${writer.name} failed (exit ${result.code})${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 300)}` : ''}`);
  return { text: result.stdout, input: 0, output: 0 };
}

// Ask the writer for a brief: { text, input, output } (token counts, 0 when
// the writer does not say). Throws with a reason a person can read.
export function runWriter(writer, { system, prompt, config, env = process.env, level = null }) {
  const timeoutMs = config.writer.timeoutSeconds * 1000;
  return writer.kind === 'command' ? runCommand(writer, { system, prompt, env, timeoutMs, level }) : runClaude(writer, { system, prompt, config, env, timeoutMs });
}
