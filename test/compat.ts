// Runs the demo on the given OpenSearch versions and reports where the server works.
// It restarts the demo stack for every version and leaves it stopped.
//
//   node test/compat.ts [--rmi] 2.18.0 2.19.8/2.19.7 ...   (OpenSearch[/Dashboards])
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

type Env = Record<string, string>;

const ROOT = join(import.meta.dirname, '..');
const NODE = process.execPath;
const COMPOSE = ['compose', '-f', 'examples/demo/docker-compose.yml'];
const READER: Env = {
  OSD_MCP_SOURCES: 'http://localhost:5601',
  OSD_MCP_USER: 'mcp-reader',
  OSD_MCP_PASSWORD: 'Order-Trace-73!qk',
};

function run(command: string, args: string[], env: Env = {}): string {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

  if (result.status !== 0) {
    const output = `${result.stdout}${result.stderr}`.trim().split('\n').slice(-8).join('\n');
    throw new Error(output || `${command} exited with ${result.status}`);
  }

  return result.stdout;
}

function stackEnv(spec: string): Env {
  const [opensearch = '', dashboards = opensearch] = spec.split('/');
  const [major = 0, minor = 0] = opensearch.split('.').map(Number);
  // Before 2.12 the admin password is always "admin" and the variable is ignored.
  const fixedPassword = major < 2 || (major === 2 && minor < 12);
  // The Java bundled with 2.0 to 2.3 fails to read cgroup v2 limits and does not start.
  const oldJava = major === 2 && minor <= 3;

  return {
    OPENSEARCH_VERSION: opensearch,
    DASHBOARDS_VERSION: dashboards,
    ...(fixedPassword ? { OPENSEARCH_INITIAL_ADMIN_PASSWORD: 'admin' } : {}),
    ...(oldJava ? { OPENSEARCH_JAVA_OPTS: '-Xms512m -Xmx512m -XX:-UseContainerSupport' } : {}),
  };
}

/**
 * Calls the tools the way an agent does, over stdio, against the data of the demo seed.
 */
async function checkTools(): Promise<void> {
  const client = new Client({ name: 'compat', version: '0' });
  const env = { ...process.env, ...READER } as Env;
  await client.connect(
    new StdioClientTransport({ command: NODE, args: ['src/cli.ts'], cwd: ROOT, env }),
  );

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: { source: 'default', ...args } });
    const text = (result.content as { text: string }[])[0]!.text;
    assert.ok(!result.isError, `${name}: ${text}`);

    return JSON.parse(text);
  };

  try {
    const logs = { index_pattern: 'logs-*' };

    assert.deepEqual(await call('list_index_patterns'), ['logs-*']);
    assert.equal((await call('list_fields', logs)).line_fields.trace_id, 'trace_id');

    const found = await call('search_logs', { ...logs, query: '"order 123"', from: 'now-1h' });
    assert.equal(found.total, 12, 'lines of order 123');

    const trace = await call('get_trace', { ...logs, trace_id: found.logs[0].trace_id });
    const namespaces = trace.namespaces.map((group: { namespace: string }) => group.namespace);
    assert.equal(trace.total, 13, 'lines of the trace');
    assert.deepEqual(namespaces, ['edge', 'shop', 'payments', 'risk']);

    const page = { ...logs, from: 'now-1h', limit: 5 };
    const first = await call('search_logs', page);
    const second = await call('search_logs', { ...page, cursor: first.next_cursor });
    const ids = [...first.logs, ...second.logs].map((line: { id: string }) => line.id);
    assert.equal(new Set(ids).size, 10, 'two pages without a repeated line');
  } finally {
    await client.close();
  }
}

async function tryVersion(spec: string, removeImages: boolean): Promise<string> {
  const env = stackEnv(spec);
  let step = 'start';

  try {
    run('docker', [...COMPOSE, 'up', '-d', '--wait', '--wait-timeout', '300'], env);
    step = 'seed';
    run(NODE, ['examples/demo/seed.ts'], env);
    step = 'check';
    run(NODE, ['src/cli.ts', '--check'], READER);
    step = 'private tenant';
    run(NODE, ['src/cli.ts', '--check'], { ...READER, OSD_MCP_TENANT: 'private' });
    step = 'tools';
    await checkTools();

    return 'ok';
  } catch (e) {
    // A stack that does not start says why in its own logs, not in the error.
    const logs =
      step === 'start' ? `\n${run('docker', [...COMPOSE, 'logs', '--tail', '12'], env)}` : '';

    return `FAILED at ${step}: ${(e as Error).message}${logs}`;
  } finally {
    run('docker', [...COMPOSE, 'down', ...(removeImages ? ['--rmi', 'all'] : [])], env);
  }
}

const args = process.argv.slice(2);
const versions = args.filter((arg) => arg !== '--rmi');

if (versions.length === 0) {
  console.error('Usage: node test/compat.ts [--rmi] <opensearch[/dashboards] version>...');
  process.exit(2);
}

const results: string[] = [];
for (const spec of versions) {
  const result = `${spec}: ${await tryVersion(spec, args.includes('--rmi'))}`;

  console.log(result);
  results.push(result.split('\n')[0]!);
}

console.log(`\n${results.join('\n')}`);
process.exitCode = results.every((result) => result.endsWith(': ok')) ? 0 : 1;
