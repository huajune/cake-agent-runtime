const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readPrivateConfig } = require('./private-config.cjs');
const { previewEnv } = require('./preview.cjs');
const { downstream, permits, upstream } = require('./mcp.cjs');

test('preview requires explicit workspace credentials and keeps background tasks off', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cake-preview-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = fs.realpathSync(path.resolve(__dirname, '../..'));
  const url = 'https://preview.invalid';
  const save = (key) =>
    fs.writeFileSync(path.join(dir, 'preview.json'), JSON.stringify({ workspace, url, key }), {
      mode: 0o600,
    });
  assert.throws(() => previewEnv(dir), /ENOENT/);
  save('');
  assert.throws(() => previewEnv(dir), /Invalid preview/);
  save('test-only');
  const preview = previewEnv(dir);
  assert.equal(preview.SUPABASE_SERVICE_ROLE_KEY, 'test-only');
  assert.equal(preview.READ_ONLY_PREVIEW, 'true');
  assert.equal(preview.ENABLE_GROUP_TASK, 'false');
  assert.equal(preview.REENGAGEMENT_ENABLED, 'false');
  assert.equal(preview.FEISHU_OPS_REPORT_ENABLED, 'false');
});

test('reject credentials from other checkouts, shared files and symlinks', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cake-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mcp.json');
  const save = (workspace) =>
    fs.writeFileSync(file, JSON.stringify({ workspace, upstash: { email: 'test' } }), {
      mode: 0o600,
    });
  save(dir);
  assert.throws(() => readPrivateConfig('mcp.json', dir).upstash, /Wrong workspace/);
  save(fs.realpathSync(path.resolve(__dirname, '../..')));
  assert.deepEqual(readPrivateConfig('mcp.json', dir).upstash, { email: 'test' });
  fs.chmodSync(file, 0o644);
  assert.throws(() => readPrivateConfig('mcp.json', dir).upstash, /Private file/);
  fs.chmodSync(file, 0o600);
  fs.renameSync(file, file + '.original');
  fs.symlinkSync(file + '.original', file);
  assert.throws(() => readPrivateConfig('mcp.json', dir).upstash, /Private file/);
});

test('production database endpoint is project-scoped and read-only', () => {
  const project = 'a'.repeat(20);
  const transport = upstream('supabase', { project, authorization: 'test-only' });
  assert.equal(transport._url.origin, 'https://mcp.supabase.com');
  assert.equal(transport._url.searchParams.get('project_ref'), project);
  assert.equal(transport._url.searchParams.get('read_only'), 'true');
  assert.equal(transport._requestInit.redirect, 'error');
  assert.throws(() => upstream('supabase', { project: '', authorization: 'test' }));
});

test('read-only tools are enforced at discovery and invocation, even for unlisted names', async (t) => {
  for (const [name, reader, writer] of [
    ['feishu-mcp', 'get_feishu_document_info', 'create_feishu_folder'],
    ['supabase', 'list_tables', 'apply_migration'],
    ['upstash', 'redis_database_list_databases', 'redis_database_reset_password'],
  ]) {
    const requests = [];
    const server = downstream(name, {
      listTools: async () => ({
        tools: [reader, writer, 'future_tool'].map((name) => ({
          name,
          inputSchema: { type: 'object' },
        })),
      }),
      callTool: async (params) => {
        requests.push(params.name);
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });
    const client = new Client({ name: 'offline-test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    t.after(async () => {
      await client.close();
      await server.close();
    });
    const result = await client.listTools();
    assert.deepEqual(
      result.tools.map((tool) => tool.name),
      [reader],
    );
    for (const blocked of [writer, 'future_tool']) {
      assert.equal((await client.callTool({ name: blocked, arguments: {} })).isError, true);
    }
    assert.equal((await client.callTool({ name: reader, arguments: {} })).content[0].text, 'ok');
    assert.deepEqual(requests, [reader]);
  }
});

test('Upstash statistics and backups use their native ID fields', () => {
  assert.equal(
    permits('upstash', 'redis_database_get_statistics', { id: 'db-1', period: '1h' }),
    true,
  );
  assert.equal(permits('upstash', 'redis_database_list_backups', { database_id: 'db-1' }), true);
  assert.equal(permits('upstash', 'redis_database_get_statistics', { id: '../x' }), false);
});

test('a Redis pipeline is denied in full if any command writes or replaces credentials', () => {
  const allowed = (commands, fields = {}) =>
    permits('upstash', 'redis_database_run_redis_commands', {
      database_id: 'abc-123',
      commands,
      ...fields,
    });
  const read = [
    ['get', 'key'],
    ['TTL', 'key'],
  ];
  assert.equal(allowed(read), true);
  for (const cmd of ['SET', 'getdel', 'EVAL', 'CONFIG', 'GETEX', 'GET\r\nDEL', 'SCAN', 'FLUSHDB']) {
    assert.equal(allowed([...read, [cmd, 'key']]), false);
  }
  assert.equal(allowed([]), false);
  assert.equal(allowed(read, { database_id: '../other' }), false);
  assert.equal(allowed(read, { database_rest_url: 'https://example.invalid' }), false);
  assert.equal(allowed(read, { database_rest_token: 'test' }), false);
  assert.equal(permits('upstash', 'qstash_get_user_token'), false);
  assert.equal(permits('supabase', 'get_publishable_keys'), false);
});
