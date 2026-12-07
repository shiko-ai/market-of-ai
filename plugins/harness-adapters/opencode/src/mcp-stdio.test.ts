import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runProcess } from '@vortex-of-ai/ai-tide-core';
import { OpenCodeAdapter } from './index.js';

test('local MCP receives its selected environment but not the parent config, another tool or model credential', async () => {
  const parent = join(process.cwd(), '.tmp'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'mcp wrapper-'));
  try {
    const entryPath = join(root, "opencode");
    await writeFile(entryPath, `#!${process.execPath}\nconsole.log("opencode 1.19.5");\n`, { mode: 0o755 });
    const probe = "console.log(JSON.stringify({own:process.env.OWN_TOKEN,other:process.env.OTHER_TOKEN,config:process.env.OPENCODE_CONFIG_CONTENT,model:process.env.VORTEX_OPENCODE_MODEL_KEY,home:process.env.HOME,cwd:process.cwd()}))";
    const plan = await new OpenCodeAdapter().prepareLaunch({ action: "new", cwd: root, entryPath, environment: { env: { HOME: root } },
      mcpServers: [
        { name: 'one', transport: 'stdio', command: process.execPath, args: ['-e', probe], env: { OWN_TOKEN: 'synthetic-one' } },
        { name: 'two', transport: 'stdio', command: process.execPath, args: ['-e', ''], env: { OTHER_TOKEN: 'synthetic-two' } },
      ] });
    const config = JSON.parse(plan.env!.OPENCODE_CONFIG_CONTENT) as { mcp: Record<string, { command: string[]; environment?: Record<string, string> }> };
    const first = config.mcp.one;
    const result = await runProcess(first.command[0], first.command.slice(1), { cwd: root,
      env: { ...plan.env, ...first.environment, VORTEX_OPENCODE_MODEL_KEY: 'synthetic-model', OTHER_TOKEN: 'synthetic-two' } });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { own: 'synthetic-one', home: root, cwd: root });
    assert(!first.command.some(argument => argument.includes('synthetic-one')));
  } finally { await rm(root, { recursive: true, force: true }); }
});
