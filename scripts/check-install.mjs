import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'autonpms install '));
const plugin = path.join(root, 'plugin');
const home = path.join(root, 'data');
const cache = path.join(home, '.npms', 'runtime');

async function check() {
  const client = new Client({ name: 'install-check', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [path.join(plugin, 'launch.mjs')], cwd: root,
      env: { ...process.env, AUTONPMS_HOME: home, NODE_PATH: '' }
    }), { timeout: 200000 });
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === 'open_npms_login'));
    const result = await client.callTool({ name: 'get_setup_status', arguments: {} });
    assert.ok(!result.isError);
    console.log('MCP ready', tools.length);
  } finally {
    await client.close();
  }
}

try {
  await fs.cp('plugins/autonpms', plugin, { recursive: true });
  await check();
  const versions = await fs.readdir(cache);
  assert.equal(versions.length, 1);
  const modules = path.join(cache, versions[0], 'node_modules');
  const installed = await fs.stat(modules);
  await check();
  assert.equal((await fs.stat(modules)).mtimeMs, installed.mtimeMs);
  assert.deepEqual(await fs.readdir(cache), versions);
  console.log('独立启动与缓存复用通过');
} finally {
  await fs.rm(root, { force: true, recursive: true, maxRetries: 5 });
}
