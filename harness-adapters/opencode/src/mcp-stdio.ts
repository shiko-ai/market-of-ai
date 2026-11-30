import { spawn } from 'node:child_process';
import { buildIsolatedEnv } from '@vortex-of-ai/ai-tide-core';

const [cwd, keysJson, command, ...args] = process.argv.slice(2);
const keys: unknown = JSON.parse(keysJson);
if (!command || !Array.isArray(keys) || keys.some(key => typeof key !== 'string')) throw Error('Invalid local MCP launcher arguments.');
const locations = Object.fromEntries(['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'TMPDIR']
  .map(key => [key, process.env[key]]));
const env = buildIsolatedEnv(process.env, locations);
for (const key of keys as string[]) if (process.env[key] !== undefined) env[key] = process.env[key]!;
if (command === process.execPath && process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
const child = spawn(command, args, { cwd, env, stdio: 'inherit', windowsHide: true });
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => child.kill(signal));
child.once('error', () => { process.exitCode = 1; });
child.once('exit', code => { process.exitCode = code ?? 1; });
