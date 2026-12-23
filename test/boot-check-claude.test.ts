// The deploy boot check's claude stand-in (#661): a launch that passes --settings as inline JSON is
// refused with a report that says so, not parsed and failed later on something else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test('boot-check-claude fails a launch whose --settings is inline JSON, naming it', () => {
  const cwd = mkdtempSync(join(resolve(tmpdir()), 'boot-check-claude-'));
  try {
    const r = spawnSync(process.execPath, [resolve('tools/boot-check-claude.ts'), '--settings', '{"hooks":{}}'], { cwd, encoding: 'utf8', timeout: 20_000 });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const report = JSON.parse(readFileSync(join(cwd, 'report.json'), 'utf8'));
    assert.equal(report.ok, false);
    assert.match(report.error, /inline JSON/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// #2899: a tool server that died before the next call was written to it broke the pipe, and the stand-in crashed on that
// with no report.json, so the boot check blamed the launch. This one closes its input before it answers the first call.
test('boot-check-claude names a tool server that stopped reading before its next call', () => {
  const cwd = mkdtempSync(join(resolve(tmpdir()), 'boot-check-claude-'));
  try {
    const server = 'read line; exec 0<&-; echo \'{"jsonrpc":"2.0","id":1,"result":{}}\'';
    writeFileSync(join(cwd, 'settings.json'), '{"hooks":{}}');
    writeFileSync(join(cwd, 'mcp.json'), JSON.stringify({ mcpServers: { thread: { command: 'sh', args: ['-c', server] } } }));
    const r = spawnSync(process.execPath, [resolve('tools/boot-check-claude.ts'), '--settings', join(cwd, 'settings.json'), '--mcp-config', join(cwd, 'mcp.json')], {
      cwd,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, COORDINATOR_ROLE: 'thread' },
    });
    assert.ok(existsSync(join(cwd, 'report.json')), r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'report.json'), 'utf8')), { ok: false, error: 'The thread MCP server exited before answering tools/list' });
  } finally {
    rmSync(cwd, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
