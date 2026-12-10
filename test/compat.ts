// Runs the demo on the given OpenSearch versions and reports where the server works.
// It restarts the demo stack for every version and leaves it stopped.
// Next to the Dashboards of the demo it starts three more, see compat-dashboards.yml.
//
//   node test/compat.ts [--rmi] 2.18.0 2.19.8/2.19.7 ...   (OpenSearch[/Dashboards])
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { configFromEnv } from '../src/config.ts';
import { Session } from '../src/session.ts';

type Env = Record<string, string>;

const ROOT = join(import.meta.dirname, '..');
const NODE = process.execPath;
const COMPOSE = [
  'compose',
  '-f',
  'examples/demo/docker-compose.yml',
  '-f',
  'test/compat-dashboards.yml',
];
const READER: Env = {
  OSD_MCP_SOURCES: 'http://localhost:5601',
  OSD_MCP_USER: 'mcp-reader',
  OSD_MCP_PASSWORD: 'Order-Trace-73!qk',
};
// The Dashboards of the demo, and the three of compat-dashboards.yml.
const DASHBOARDS: [name: string, settings: Env][] = [
  ['Dashboards with a login form', {}],
  ['Dashboards with SAML', { OSD_MCP_SOURCES: 'http://localhost:5602' }],
  ['Dashboards without multitenancy', { OSD_MCP_SOURCES: 'http://localhost:5603' }],
  ['Dashboards with SAML and without multitenancy', { OSD_MCP_SOURCES: 'http://localhost:5604' }],
];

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
 * The server as an agent runs it, over stdio, with these settings on top of the reader's.
 */
async function connect(settings: Env = {}) {
  const client = new Client({ name: 'compat', version: '0' });
  const env = { ...process.env, ...READER, ...settings } as Env;
  await client.connect(
    new StdioClientTransport({ command: NODE, args: ['src/cli.ts'], cwd: ROOT, env }),
  );

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: { source: 'default', ...args } });
    const text = (result.content as { text: string }[])[0]!.text;
    assert.ok(!result.isError, `${name}: ${text}`);

    return JSON.parse(text);
  };

  return { call, close: () => client.close() };
}

/**
 * Calls the tools the way an agent does, against the data of the demo seed.
 */
async function checkTools(): Promise<void> {
  const { call, close } = await connect();

  try {
    const logs = { index_pattern: 'logs-*' };

    assert.deepEqual(await call('list_index_patterns'), ['logs-*']);
    assert.equal((await call('list_fields', logs)).line_fields.trace_id, 'trace_id');

    const found = await call('search_logs', { ...logs, query: '"order 123"', from: 'now-1h' });
    assert.equal(found.total, 12, 'lines of order 123');

    const errors = await call('summarize_logs', { ...logs, query: 'level:ERROR', from: 'now-1h' });
    const apps = errors.top.app.values.map((top: { value: string }) => top.value);
    assert.equal(errors.note, undefined, 'a complete summary');
    assert.equal(errors.total, 50, 'error lines');
    assert.equal(apps[0], 'fraud-check', 'the app with the most errors');
    assert.ok(errors.histogram.counts.length > 1, 'errors over time');
    assert.match(errors.first, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/, 'first error as ISO 8601');
    assert.ok(errors.first < errors.last, 'errors span some time');

    const pods = await call('summarize_logs', {
      ...logs,
      query: 'level:ERROR',
      from: 'now-1h',
      top_fields: ['kubernetes.pod_name'],
    });
    const pod = pods.top['kubernetes.pod_name'];
    assert.equal(pod.field, 'kubernetes.pod_name.keyword', 'text counted through .keyword');
    assert.equal(pod.values[0].count, 42, 'error lines of the busiest pod');

    const trace = await call('get_trace', { ...logs, trace_id: found.logs[0].trace_id });
    const namespaces = trace.namespaces.map((group: { namespace: string }) => group.namespace);
    assert.equal(trace.total, 13, 'lines of the trace');
    assert.deepEqual(namespaces, ['edge', 'shop', 'payments', 'risk']);

    // Newest first: the three errors of the one fraud-check pod for order 123, a second apart.
    const scored = await call('search_logs', {
      ...logs,
      query: '"Cannot score order 123"',
      from: 'now-1h',
    });
    const [newest, middle, oldest] = scored.logs.map((line: { id: string }) => line.id);
    const context = await call('get_log_context', { ...logs, id: middle, before: 1, after: 1 });
    const around = context.lines.map((line: { id: string }) => line.id);
    assert.equal(context.scope.by, 'pod', 'the pod of the line by default');
    assert.deepEqual(around, [oldest, middle, newest], 'the neighbours in that pod');
    assert.equal(context.lines[1].anchor, true);

    const page = { ...logs, from: 'now-1h', limit: 5 };
    const first = await call('search_logs', page);
    const second = await call('search_logs', { ...page, cursor: first.next_cursor });
    const ids = [...first.logs, ...second.logs].map((line: { id: string }) => line.id);
    assert.equal(new Set(ids).size, 10, 'two pages without a repeated line');
  } finally {
    await close();
  }
}

const OLD_INDEX = {
  '@timestamp': { type: 'date' },
  c: { properties: { severity: { type: 'keyword' }, size: { type: 'long' } } },
};
const NEW_INDEX = {
  '@timestamp': { type: 'date' },
  c: {
    properties: {
      level: { type: 'keyword' },
      severity: { type: 'long' },
      size: { type: 'double' },
      retried: { type: 'boolean' },
      client: { type: 'ip' },
      items: { type: 'nested', properties: { sku: { type: 'keyword' } } },
    },
  },
};

/**
 * Two indices that map the same fields differently, as a pattern does after a mapping
 * change: c.level is dynamic text in the old one and a keyword in the new one, and
 * c.severity a keyword in one and a number in the other. Their lines are a day old,
 * so the checks on the last hour of logs-* do not see them.
 */
async function seedMixedIndices(env: Env): Promise<void> {
  const admin = {
    OSD_MCP_SOURCES: READER.OSD_MCP_SOURCES,
    OSD_MCP_USER: 'admin',
    OSD_MCP_PASSWORD: env.OPENSEARCH_INITIAL_ADMIN_PASSWORD || 'Demo-Cluster-48!kq',
  };
  const session = new Session(configFromEnv(admin)!.sources[0]!, admin);

  const opensearch = (method: string, path: string, body: unknown) =>
    session.request(
      `${method} ${path}`,
      `/api/console/proxy?${new URLSearchParams({ path, method })}`,
      {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        contentType: typeof body === 'string' ? 'application/x-ndjson' : 'application/json',
      },
    );

  const yesterday = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const lines = (docs: Record<string, unknown>[]) =>
    docs.map((c) => `{"index":{}}\n${JSON.stringify({ '@timestamp': yesterday, c })}\n`).join('');

  try {
    await opensearch('PUT', 'logs-compat-old', { mappings: { properties: OLD_INDEX } });
    await opensearch('PUT', 'logs-compat-new', { mappings: { properties: NEW_INDEX } });

    await opensearch(
      'POST',
      'logs-compat-old/_bulk?refresh=true',
      lines([
        { level: 'ERROR', severity: 'high', size: 1 },
        { level: 'INFO', severity: 'low', size: 2 },
      ]),
    );
    await opensearch(
      'POST',
      'logs-compat-new/_bulk?refresh=true',
      lines([
        { level: 'ERROR', severity: 3, size: 1.5, retried: true, client: '10.0.0.1' },
        { level: 'WARN', severity: 4, size: 1, retried: false, client: '10.0.0.2' },
        { level: 'ERROR', severity: 3, size: 1, retried: true, items: [{ sku: 's1' }] },
      ]),
    );
  } finally {
    await session.close();
  }
}

/**
 * What a summary makes of those indices on a real cluster: the fields it must not send
 * to a terms aggregation, and the keys of the types the demo logs do not have.
 */
async function checkMixedIndices(): Promise<void> {
  const { call, close } = await connect();

  try {
    const { total, note, top } = await call('summarize_logs', {
      index_pattern: 'logs-compat-*',
      from: 'now-7d',
      top_fields: ['c.level', 'c.severity', 'c.size', 'c.retried', 'c.client', 'c.items.sku'],
    });
    assert.equal(total, 5, 'lines of both indices, so no shard failed');
    assert.doesNotMatch(note, /Incomplete/);
    assert.match(note, /Not counted: c\.severity, c\.items\.sku\./);
    assert.match(note, /c\.level is text in some indices and a keyword in others/);

    assert.deepEqual(top['c.level'], {
      field: 'c.level.keyword',
      values: [
        { value: 'ERROR', count: 1 },
        { value: 'INFO', count: 1 },
      ],
      other: 0,
      missing: 3,
    });
    assert.deepEqual(top['c.size'].values, [
      { value: 1, count: 3 },
      { value: 1.5, count: 1 },
      { value: 2, count: 1 },
    ]);
    assert.deepEqual(top['c.retried'].values, [
      { value: 'true', count: 2 },
      { value: 'false', count: 1 },
    ]);
    assert.deepEqual(top['c.client'].values, [
      { value: '10.0.0.1', count: 1 },
      { value: '10.0.0.2', count: 1 },
    ]);
    assert.equal(top['c.client'].missing, 3);
  } finally {
    await close();
  }
}

/**
 * Checks the index patterns of the tenant, first alone and then four times next to four
 * searches, round after round. OpenSearch can mix up the tenants of requests that one
 * user makes side by side. A session that leaves room for that reads another tenant's
 * patterns now and then, or is refused.
 */
async function checkTenant(settings: Env, expected: string[]): Promise<void> {
  const { call, close } = await connect(settings);
  const patterns = () => call('list_index_patterns');
  const search = () => call('search_logs', { index_pattern: 'logs-*', from: 'now-1h', limit: 1 });

  try {
    assert.deepEqual(await patterns(), expected);

    for (let round = 1; round <= 40; round++) {
      const [lists] = await Promise.all([
        Promise.all(Array.from({ length: 4 }, patterns)),
        Promise.all(Array.from({ length: 4 }, search)),
      ]);

      for (const list of lists) {
        assert.deepEqual(list, expected, `round ${round} of calls side by side`);
      }
    }
  } finally {
    await close();
  }
}

/**
 * A wrong password has to be told from a login that Dashboards could not get checked,
 * as only the first is held back. Dashboards words the two differently, and the server
 * goes by those words.
 */
function checkWrongPassword(settings: Env): void {
  const env = { ...process.env, ...READER, ...settings, OSD_MCP_PASSWORD: 'not-the-password' };
  const { stderr } = spawnSync(NODE, ['src/cli.ts', '--check'], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });

  assert.match(stderr, /wrong user name or password/);
}

/**
 * An index pattern that only the private tenant of the reader has. An empty list would
 * not tell that tenant from a failed choice, and the global one has logs-*.
 */
async function savePrivatePattern(): Promise<void> {
  const env = { ...READER, OSD_MCP_TENANT: 'private' };
  const session = new Session(configFromEnv(env)!.sources[0]!, env);

  try {
    await session.request(
      'Saving an index pattern',
      '/api/saved_objects/index-pattern/private?overwrite=true',
      {
        method: 'POST',
        body: JSON.stringify({ attributes: { title: 'private-*' } }),
        contentType: 'application/json',
      },
    );
  } finally {
    await session.close();
  }
}

/**
 * A session with a cookie names the private tenant only where Dashboards is seen to ask the
 * cluster for it when a request names it. A session that goes without the name still reads
 * the right tenant most of the time, so the check of the tenant would not tell.
 */
async function checkPrivateTenantName(): Promise<void> {
  const { OSD_MCP_SOURCES: url, OSD_MCP_USER: username, OSD_MCP_PASSWORD: password } = READER;
  const headers = { 'osd-xsrf': 'true', 'content-type': 'application/json' };

  const login = await fetch(`${url}/auth/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ username, password }),
  });
  const cookie = login.headers
    .getSetCookie()
    .map((setCookie) => setCookie.split(';', 1)[0])
    .join('; ');

  const account = await fetch(`${url}/api/v1/auth/authinfo`, {
    headers: { ...headers, cookie, securitytenant: '__user__' },
  });
  const { user_requested_tenant: asked } = (await account.json()) as Record<string, unknown>;

  assert.equal(asked, '__user__');
}

async function tryVersion(spec: string, removeImages: boolean): Promise<string> {
  const env = stackEnv(spec);
  let step = 'start';

  try {
    run('docker', [...COMPOSE, 'up', '-d', '--wait', '--wait-timeout', '300'], env);
    step = 'seed';
    run(NODE, ['examples/demo/seed.ts'], env);
    step = 'tools';
    await checkTools();
    step = 'private pattern';
    await savePrivatePattern();
    step = 'private tenant name';
    await checkPrivateTenantName();

    for (const [name, settings] of DASHBOARDS) {
      step = `${name}, check`;
      run(NODE, ['src/cli.ts', '--check'], { ...READER, ...settings });
      step = `${name}, global tenant`;
      await checkTenant(settings, ['logs-*']);
      step = `${name}, private tenant`;
      await checkTenant({ ...settings, OSD_MCP_TENANT: 'private' }, ['private-*']);
      step = `${name}, wrong password`;
      checkWrongPassword(settings);
    }
    step = 'mixed mappings';
    await seedMixedIndices(env);
    await checkMixedIndices();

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
