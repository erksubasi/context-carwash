import { join } from 'node:path';
import { readJson } from '../files.mjs';
import { carwashHome } from '../paths.mjs';

// Settings for the off-model wash, in ~/.carwash/config.json. Everything is
// optional; a missing or broken file means the defaults.
//
//   {
//     "writer": {
//       "default": "haiku",        the model that writes when none is named
//       "whenExpired": true,       plain /wash goes off-model once the cache has expired
//       "always": false,           plain /wash always goes off-model
//       "effort": null,            passed to `claude --effort` when set
//       "inputChars": 360000,      the most conversation text the writer is sent
//       "timeoutSeconds": 240,     per call to the writer
//       "claude": null             path of the claude command, when it is not on PATH
//     },
//     "writers": {                 writers that are not Claude models
//       "glm": { "command": ["my-glm-cli", "--stdin"], "inputChars": 200000 }
//     }
//   }
//
// A custom writer's command gets the whole prompt on stdin and prints the
// brief on stdout.

export const configPath = (env = process.env) => join(carwashHome(env), 'config.json');

export const WRITER_DEFAULTS = {
  default: 'haiku',
  whenExpired: true,
  always: false,
  effort: null,
  inputChars: 360_000,
  timeoutSeconds: 240,
  claude: null,
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const flag = (v) => !/^(0|false|no|off)$/i.test(String(v).trim());

// A model or writer name that is safe to pass on a command line.
export const isWriterName = (name) => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/.test(name);

export function readConfig(env = process.env) {
  const file = readJson(configPath(env));
  const given = isObject(file?.writer) ? file.writer : {};
  const writer = { ...WRITER_DEFAULTS };
  if (isWriterName(given.default)) writer.default = given.default;
  if (typeof given.whenExpired === 'boolean') writer.whenExpired = given.whenExpired;
  if (typeof given.always === 'boolean') writer.always = given.always;
  if (typeof given.effort === 'string' && /^[a-z]{1,12}$/.test(given.effort)) writer.effort = given.effort;
  if (Number.isFinite(given.inputChars) && given.inputChars >= 10_000) writer.inputChars = Math.round(given.inputChars);
  if (Number.isFinite(given.timeoutSeconds) && given.timeoutSeconds >= 10) writer.timeoutSeconds = Math.min(600, Math.round(given.timeoutSeconds));
  if (typeof given.claude === 'string' && given.claude) writer.claude = given.claude;

  // The environment wins over the file, for a one-off or a test.
  if (isWriterName(env.CARWASH_WRITER)) writer.default = env.CARWASH_WRITER;
  if (env.CARWASH_OFF_WHEN_EXPIRED !== undefined && env.CARWASH_OFF_WHEN_EXPIRED !== '') writer.whenExpired = flag(env.CARWASH_OFF_WHEN_EXPIRED);
  if (env.CARWASH_OFF_ALWAYS !== undefined && env.CARWASH_OFF_ALWAYS !== '') writer.always = flag(env.CARWASH_OFF_ALWAYS);
  if (env.CARWASH_CLAUDE) writer.claude = env.CARWASH_CLAUDE;

  const writers = {};
  if (isObject(file?.writers)) {
    for (const [name, spec] of Object.entries(file.writers)) {
      const command = spec?.command;
      if (!isWriterName(name) || !Array.isArray(command) || !command.length || !command.every((part) => typeof part === 'string' && part)) continue;
      writers[name] = { command, ...(Number.isFinite(spec.inputChars) && spec.inputChars >= 10_000 ? { inputChars: Math.round(spec.inputChars) } : {}) };
    }
  }
  return { writer, writers };
}
