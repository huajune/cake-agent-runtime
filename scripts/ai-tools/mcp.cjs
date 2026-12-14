// One project-local MCP policy for Claude Code, Codex and Antigravity.
const { readPrivateConfig, secretsDir } = require('./private-config.cjs');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const {
  StreamableHTTPClientTransport,
} = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');

const allowed = new Map([
  [
    'feishu-mcp',
    new Set([
      'get_feishu_document_info',
      'get_feishu_document_blocks',
      'get_feishu_folder_files',
      'get_feishu_image_resource',
      'get_feishu_root_folder_info',
      'get_feishu_whiteboard_content',
      'search_feishu_documents',
    ]),
  ],
  [
    'supabase',
    new Set([
      'get_project_url',
      'list_tables',
      'list_extensions',
      'list_migrations',
      'execute_sql',
      'query_logs',
      'get_logs',
      'get_advisors',
      'get_issues',
      'search_docs',
    ]),
  ],
  [
    'upstash',
    new Set([
      'redis_database_list_databases',
      'redis_database_get_statistics',
      'redis_database_list_backups',
      'redis_database_run_redis_commands',
    ]),
  ],
]);

// Never accept replacement endpoints, tokens or arbitrary command pipelines from a model.
const redisReads = new Set([
  'GET',
  'MGET',
  'TYPE',
  'TTL',
  'PTTL',
  'EXISTS',
  'STRLEN',
  'HGET',
  'HMGET',
  'HLEN',
  'HEXISTS',
  'LLEN',
  'LINDEX',
  'SCARD',
  'SISMEMBER',
  'ZCARD',
  'ZSCORE',
]);
function permits(name, tool, args = {}) {
  if (!allowed.get(name)?.has(tool)) return false;
  if (name !== 'upstash' || tool === 'redis_database_list_databases') return true;
  const id = tool === 'redis_database_get_statistics' ? args.id : args.database_id;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) return false;
  if (tool !== 'redis_database_run_redis_commands') return true;
  return (
    Object.keys(args).every((k) => ['database_id', 'commands'].includes(k)) &&
    Array.isArray(args.commands) &&
    args.commands.length > 0 &&
    args.commands.length <= 20 &&
    args.commands.every(
      (cmd) =>
        Array.isArray(cmd) &&
        cmd.length > 1 &&
        cmd.every((x) => typeof x === 'string') &&
        redisReads.has(cmd[0].toUpperCase()),
    )
  );
}

function upstream(name, secret) {
  if (name === 'supabase') {
    if (!/^[a-z0-9]{20}$/.test(secret.project) || !secret.authorization)
      throw Error('Missing credential');
    const url = new URL('https://mcp.supabase.com/mcp');
    url.searchParams.set('project_ref', secret.project);
    url.searchParams.set('read_only', 'true');
    return new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: secret.authorization }, redirect: 'error' },
    });
  }
  const feishu = name === 'feishu-mcp';
  const env = feishu
    ? { FEISHU_APP_ID: secret.appId, FEISHU_APP_SECRET: secret.appSecret }
    : { UPSTASH_EMAIL: secret.email, UPSTASH_API_KEY: secret.apiKey };
  if (!Object.values(env).every(Boolean)) throw Error('Missing credential');
  const args = feishu
    ? ['feishu-mcp@0.3.2', '--stdio']
    : ['@upstash/mcp-server@0.5.0', '--disable-telemetry'];
  const bin = path.dirname(process.execPath);
  return new StdioClientTransport({
    command: path.join(bin, 'npx'),
    args: ['--yes', '--ignore-scripts', ...args],
    env: {
      ...env,
      PATH: bin + path.delimiter + process.env.PATH,
      npm_config_update_notifier: 'false',
    },
    cwd: secretsDir,
    stderr: 'ignore',
  });
}

function downstream(name, client) {
  const server = new Server({ name, version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const { tools } = await client.listTools();
    return {
      tools: tools
        .filter((t) => allowed.get(name).has(t.name))
        .map((t) => {
          if (t.name !== 'redis_database_run_redis_commands') return t;
          return {
            name: t.name,
            description:
              'Read Redis by database_id. Allowed commands: ' + [...redisReads].join(', '),
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              required: ['database_id', 'commands'],
              properties: {
                database_id: { type: 'string' },
                commands: {
                  type: 'array',
                  maxItems: 20,
                  items: { type: 'array', items: { type: 'string' } },
                },
              },
            },
          };
        }),
    };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    if (!permits(name, params.name, params.arguments)) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Denied by Cake read-only MCP policy.' }],
      };
    }
    try {
      return await client.callTool({ name: params.name, arguments: params.arguments }, undefined, {
        signal,
      });
    } catch {
      return {
        isError: true,
        content: [{ type: 'text', text: 'MCP call failed. Check the service and credentials.' }],
      };
    }
  });
  return server;
}

async function main(name) {
  if (!allowed.has(name)) throw Error('Unknown service');
  const client = new Client({ name: 'cake-local', version: '1.0.0' });
  const server = downstream(name, client);
  server.onclose = () => client.close();
  try {
    await client.connect(upstream(name, readPrivateConfig('mcp.json')[name]));
    await server.connect(new StdioServerTransport());
  } catch (error) {
    await client.close();
    throw error;
  }
}

if (require.main === module) {
  main(process.argv[2]).catch(() => {
    console.error('Cake MCP failed to start. Check workspace, private credentials and connection.');
    process.exitCode = 1;
  });
}
module.exports = { downstream, permits, upstream };
