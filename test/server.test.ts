import assert from 'node:assert/strict';
import { createServer as createWebServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, mock, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseConfig } from '../src/config.ts';
import { CursorStore } from '../src/paging.ts';
import { createServer } from '../src/server.ts';
import { startForwardProxy } from './forward-proxy.ts';
import {
  EMPTY_PATTERN,
  PARTLY_EMPTY_PATTERN,
  PASSWORD,
  startFakeDashboards,
  type FakeDashboards,
  type StoredDoc,
} from './fake-dashboards.ts';

let fake: FakeDashboards;
const open: { close(): Promise<void> }[] = [];
const logged: string[] = [];

before(async () => {
  fake = await startFakeDashboards();
});

after(async () => {
  // Every one gets its turn: one that fails to close must not keep the run from ending.
  const closed = await Promise.allSettled([...open, fake].map((closable) => closable.close()));

  assert.deepEqual(
    closed.filter(({ status }) => status === 'rejected'),
    [],
  );
});

beforeEach(() => {
  logged.length = 0;
  fake.searches.length = 0;
  fake.docs = [];
  fake.searchError = undefined;
  fake.forbidSearch = false;
  fake.redirectTo = undefined;
  fake.delayMs = 0;
  fake.password = PASSWORD;
  fake.loginForm = true;
  fake.multitenancy = true;
  fake.prefersGlobalTenant = false;
  fake.aggregationView = false;
  fake.privateTenant = true;
  fake.forbidLogin = false;
  fake.clusterError = undefined;
  fake.blockedPath = undefined;
  fake.blockedWith = undefined;
  fake.hidesReasons = false;
  fake.rejectionDelaysMs = [];
  fake.refusalsOfNamedTenant = 0;
  fake.failedShards = 0;
  fake.failedShardsOnlyAt = undefined;
  fake.countError = 0;
  fake.timedOut = false;
  fake.failFields = false;
  fake.textSortValues = false;
  fake.sentinelSortValues = false;
  fake.stallBody = false;
});

type ConnectOptions = { env?: NodeJS.ProcessEnv; url?: string; extra?: string };

async function connect(options: ConnectOptions = {}) {
  const config = parseConfig(`
    [[source]]
    name = "dev"
    url = "${options.url ?? fake.url}/"
    user = "reader"
    password_env = "PW"
    timeout_ms = 1000
    ${options.extra ?? ''}`);

  const server = createServer(config, {
    version: '0.0.0-test',
    env: options.env ?? { PW: PASSWORD },
    log: (line) => logged.push(line),
  });
  const client = new Client({ name: 'test', version: '0' });

  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  open.push(client, server, { close: () => server.closeClients() });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;

    return { error: result.isError === true, text, json: () => JSON.parse(text) };
  };

  return { client, call, server };
}

const SEARCH = { source: 'dev', index_pattern: 'logs-*' };
const BASE = Date.parse('2026-11-25T10:00:00.000Z');

function doc(
  id: string,
  offsetMs: number,
  fields: Partial<Record<string, string>> = {},
): StoredDoc {
  return {
    _id: id,
    _source: {
      '@timestamp': new Date(BASE + offsetMs).toISOString(),
      log: { level: fields.level ?? 'INFO' },
      message: fields.message ?? `message ${id}`,
      kubernetes: {
        namespace_name: fields.namespace ?? 'shop',
        ...(fields.pod ? { pod_name: fields.pod } : {}),
        labels: { app: fields.app ?? 'frontend' },
      },
      trace: { id: fields.trace ?? 't1' },
    },
  };
}

test('the server introduces itself and lists seven read-only tools', async () => {
  const { client } = await connect();

  assert.deepEqual(client.getServerVersion(), {
    name: 'mcp-opensearch-dashboards',
    version: '0.0.0-test',
  });
  assert.match(client.getInstructions() ?? '', /untrusted data/);

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'get_log_context',
    'get_trace',
    'list_fields',
    'list_index_patterns',
    'list_sources',
    'search_logs',
    'summarize_logs',
  ]);

  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
  }
});

test('list_sources never reveals the password or its variable', async () => {
  const { call } = await connect();
  const result = await call('list_sources');

  assert.deepEqual(result.json(), [
    { name: 'dev', url: fake.url, tenant: 'global', user: 'reader' },
  ]);
  assert.doesNotMatch(result.text, /PW|s3cret/);
});

test('concurrent calls share one login', async () => {
  const { call } = await connect();
  const loginsBefore = fake.logins;

  const [first] = await Promise.all([
    call('list_index_patterns', { source: 'dev' }),
    call('list_index_patterns', { source: 'dev' }),
  ]);

  assert.deepEqual(first.json(), ['app-*', 'logs-*']);
  assert.equal(fake.logins, loginsBefore + 1);
  assert.equal(fake.selectedTenants.at(-1), '');
});

test('the private tenant is selected in the session and named with every request', async () => {
  const { call } = await connect({ extra: 'tenant = "private"' });
  // Left alone, this Dashboards reads the global tenant.
  fake.prefersGlobalTenant = true;
  const requestsBefore = fake.namedTenants.length;

  const result = await call('list_index_patterns', { source: 'dev' });

  assert.deepEqual(result.json(), ['private-*']);
  assert.equal(fake.selectedTenants.at(-1), '__user__');
  // Only selected, it would reach the cluster with some requests and not with others.
  assert.deepEqual(new Set(fake.namedTenants.slice(requestsBefore)), new Set(['__user__']));
  assert.deepEqual(new Set(fake.clusterTenants.slice(requestsBefore)), new Set(['__user__']));
});

test('the private tenant goes unnamed where Dashboards cannot take its name next to a cookie', async () => {
  const { call } = await connect({ extra: 'tenant = "private"' });
  fake.prefersGlobalTenant = true;
  fake.aggregationView = true;

  const patterns = await call('list_index_patterns', { source: 'dev' });
  const lines = await call('search_logs', { ...SEARCH, from: 'now-1h' });

  // The session goes by the tenant that it selected.
  assert.deepEqual(patterns.json(), ['private-*']);
  assert.equal(lines.error, false, lines.text);

  // The next login finds a Dashboards that takes the name, and uses it again.
  fake.aggregationView = false;
  fake.expireSessions();

  await call('list_index_patterns', { source: 'dev' });
  assert.equal(fake.namedTenants.at(-1), '__user__');
});

test('the private tenant goes unnamed where Dashboards runs it as another tenant', async () => {
  const { call } = await connect({ extra: 'tenant = "private"' });
  fake.privateTenant = false;

  const patterns = await call('list_index_patterns', { source: 'dev' });

  assert.deepEqual(patterns.json(), ['app-*', 'logs-*']);
  assert.equal(fake.selectedTenants.at(-1), '__user__');
  // With the name, the cluster would be asked for the private tenant after all, and could
  // hand it to a request that runs side by side.
  assert.equal(fake.namedTenants.at(-1), undefined);
});

test('a login does not fail where the name of the private tenant cannot be tried', async () => {
  // A proxy answers that request itself, redirects it, or cuts the connection.
  for (const blockedWith of [undefined, 'redirect', 'reset'] as const) {
    const { call } = await connect({ extra: 'tenant = "private"' });
    fake.prefersGlobalTenant = true;
    fake.blockedPath = '/api/v1/auth/authinfo';
    fake.blockedWith = blockedWith;

    const patterns = await call('list_index_patterns', { source: 'dev' });

    assert.equal(patterns.text, '["private-*"]', `blocked with: ${blockedWith ?? 'a 404'}`);
    assert.equal(fake.namedTenants.at(-1), undefined);
  }
});

test('a session in the global tenant asks the cluster for no other, not even to select it', async () => {
  const { call } = await connect();
  const askedBefore = fake.clusterTenants.length;

  await call('list_index_patterns', { source: 'dev' });
  await call('search_logs', { ...SEARCH, from: 'now-1h' });

  // Left alone, the request that selects the tenant runs in the private one, and the
  // cluster can hand that tenant to another session of the same user.
  assert.deepEqual(new Set(fake.clusterTenants.slice(askedBefore)), new Set(['']));
});

test('a Dashboards without tenants has none to select', async () => {
  const { call } = await connect();
  fake.multitenancy = false;

  const result = await call('list_index_patterns', { source: 'dev' });

  assert.deepEqual(result.json(), ['app-*', 'logs-*']);
});

test('list_fields names the raw field behind each part of a log line', async () => {
  const { call } = await connect();
  const result = (await call('list_fields', SEARCH)).json();

  assert.deepEqual(result.line_fields, {
    time: '@timestamp',
    level: 'log.level',
    message: 'message',
    trace_id: 'trace.id',
    namespace: 'kubernetes.namespace_name',
    app: 'kubernetes.labels.app',
  });
  assert.equal(result.total, 16);
  assert.deepEqual(result.fields.slice(0, 2), [
    { name: '@timestamp', type: 'date' },
    { name: 'client.geo.location', type: 'geo_point' },
  ]);
});

test('list_fields can narrow the list by a part of the name', async () => {
  const { call } = await connect();
  const result = (await call('list_fields', { ...SEARCH, contains: 'Kubernetes' })).json();

  assert.deepEqual(
    result.fields.map((field: { name: string }) => field.name),
    ['kubernetes.labels.app', 'kubernetes.namespace_name', 'kubernetes.namespace_name.keyword'],
  );
});

test('list_fields on a pattern without an index says so', async () => {
  const { call } = await connect();
  const result = await call('list_fields', { source: 'dev', index_pattern: EMPTY_PATTERN });

  assert.ok(result.error);
  assert.match(result.text, /No index matches 'missing-\*'/);
});

test('requests go through HTTP_PROXY, and NO_PROXY exempts a host', async () => {
  const proxy = await startForwardProxy();
  open.push(proxy);

  const proxied = await connect({ env: { PW: PASSWORD, HTTP_PROXY: proxy.url } });
  const viaProxy = await proxied.call('list_index_patterns', { source: 'dev' });

  assert.equal(viaProxy.error, false, viaProxy.text);
  assert.ok(proxy.requests.length > 0, 'the proxy saw the requests');

  const seen = proxy.requests.length;
  const env = { PW: PASSWORD, HTTP_PROXY: proxy.url, NO_PROXY: '127.0.0.1' };
  const direct = await connect({ env });
  const withoutProxy = await direct.call('list_index_patterns', { source: 'dev' });

  assert.equal(withoutProxy.error, false, withoutProxy.text);
  assert.equal(proxy.requests.length, seen, 'the exempt host was reached directly');
});

test('an https source goes through HTTPS_PROXY as a tunnel', async () => {
  const proxy = await startForwardProxy();
  const secure = await startFakeDashboards({ tls: true });
  open.push(proxy, secure);

  const { call } = await connect({
    url: secure.url,
    env: { PW: PASSWORD, HTTPS_PROXY: proxy.url },
    extra: 'allow_self_signed = true',
  });
  const result = await call('list_index_patterns', { source: 'dev' });

  assert.equal(result.error, false, result.text);
  assert.match(proxy.requests[0] ?? '', /^CONNECT 127\.0\.0\.1:\d+$/);
});

test('search_logs sends the query and the time range, and maps the lines', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0, { level: 'ERROR', message: 'boom' })];

  const result = (
    await call('search_logs', { ...SEARCH, query: ' log.level:ERROR ', from: 'now-1h' })
  ).json();

  const { index, body } = fake.searches[0]!;
  assert.equal(index, 'logs-*');
  assert.equal(body.size, 100);
  assert.deepEqual(body.sort, [{ '@timestamp': { order: 'desc', unmapped_type: 'date' } }]);
  assert.deepEqual(body.query.bool.must, [
    { range: { '@timestamp': { gte: 'now-1h', format: 'strict_date_optional_time' } } },
    { query_string: { query: 'log.level:ERROR', analyze_wildcard: true } },
  ]);

  assert.equal(result.total, 1);
  assert.equal(result.next_cursor, null);
  assert.deepEqual(result.logs[0], {
    id: 'logs-2026.11.25/a',
    time: '2026-11-25T10:00:00.000Z',
    level: 'ERROR',
    namespace: 'shop',
    app: 'frontend',
    message: 'boom',
    trace_id: 't1',
  });
});

test('paging returns every line exactly once, even when lines share a timestamp', async () => {
  const { call } = await connect();
  // Five lines in the same millisecond straddle every page boundary.
  fake.docs = [
    doc('a', 0),
    doc('b', 5),
    doc('c', 5),
    doc('d', 5),
    doc('e', 5),
    doc('f', 5),
    doc('g', 9),
  ];

  const ids: string[] = [];
  const counts: unknown[] = [];
  let cursor: string | undefined;

  do {
    const page = (
      await call('search_logs', { ...SEARCH, from: 'now-1h', limit: 2, cursor })
    ).json();
    ids.push(...page.logs.map((line: { id: string }) => line.id.split('/')[1]));
    counts.push(page.total ?? `remaining ${page.remaining}`);
    cursor = page.next_cursor ?? undefined;
  } while (cursor);

  assert.equal(ids[0], 'g', 'newest first');
  assert.equal(ids.at(-1), 'a');
  assert.deepEqual([...ids].sort(), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  assert.deepEqual(counts, [7, 'remaining 5', 'remaining 3', 'remaining 1']);
});

test('search_logs refuses an unbounded search', async () => {
  const { call } = await connect();
  const refused = await call('search_logs', { ...SEARCH, query: '  ' });

  assert.ok(refused.error);
  assert.match(refused.text, /query, a time range/);
  assert.equal(fake.searches.length, 0);
});

test('a match-all query counts as no query', async () => {
  const { call } = await connect();

  for (const query of ['*', ' *:* ']) {
    const refused = await call('search_logs', { ...SEARCH, query });
    assert.ok(refused.error, query);
  }
  assert.equal(fake.searches.length, 0);
});

test('a result stays within the size budget and the cursor continues after the cut', async () => {
  const { call } = await connect();
  const message = 'x'.repeat(1900);
  fake.docs = Array.from({ length: 150 }, (_, i) => doc(`d${i}`, i, { message }));

  const args = { ...SEARCH, from: 'now-1h', limit: 150 };
  const first = await call('search_logs', args);
  const page = first.json();

  assert.ok(first.text.length < 210_000, `${first.text.length} characters`);
  assert.ok(page.returned < 150);
  assert.ok(page.next_cursor);

  const rest = (await call('search_logs', { ...args, cursor: page.next_cursor })).json();
  assert.equal(page.returned + rest.returned, 150);
  assert.equal(rest.logs[0].id, `logs-2026.11.25/d${149 - page.returned}`);
});

test('include_source counts against the size budget too', async () => {
  const { call } = await connect();
  const message = 'x'.repeat(50_000);
  fake.docs = Array.from({ length: 20 }, (_, i) => doc(`d${i}`, i, { message }));

  const result = await call('search_logs', { ...SEARCH, from: 'now-1h', include_source: true });

  assert.ok(result.text.length < 260_000, `${result.text.length} characters`);
  assert.ok(result.json().next_cursor);
});

test('paging stops with a note when too many lines share one timestamp', async () => {
  const { call } = await connect();
  fake.docs = Array.from({ length: 12_000 }, (_, i) => doc(`d${i}`, 0));

  const args = { ...SEARCH, from: 'now-1h', limit: 1000 };
  let page = (await call('search_logs', args)).json();
  let read = page.returned;

  while (page.next_cursor) {
    page = (await call('search_logs', { ...args, cursor: page.next_cursor })).json();
    read += page.returned;
  }

  assert.equal(read, 10_000 + 1000);
  assert.match(page.note, /more than 10000 lines share the timestamp 2026-11-25T10:00:00.000Z/);
});

test('a cursor is a short handle, however many lines share the last timestamp', async () => {
  const { call } = await connect();
  fake.docs = Array.from({ length: 900 }, (_, i) => doc(`d${i}`, 0));

  const page = (await call('search_logs', { ...SEARCH, from: 'now-1h', limit: 700 })).json();

  assert.match(page.next_cursor, /^[\w-]{12}$/);
});

test('a cursor only works for the search that produced it', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1), doc('c', 2)];

  const args = { ...SEARCH, from: 'now-1h', limit: 2 };
  const { next_cursor: cursor } = (await call('search_logs', args)).json();
  const searchesBefore = fake.searches.length;

  const otherQuery = await call('search_logs', { ...args, query: 'timeout', cursor });
  const otherRange = await call('search_logs', { ...args, from: 'now-2h', cursor });
  const otherTool = await call('get_trace', { ...SEARCH, trace_id: 't1', cursor });

  for (const result of [otherQuery, otherRange, otherTool]) {
    assert.ok(result.error);
    assert.match(result.text, /belongs to a different search/);
  }
  assert.equal(fake.searches.length, searchesBefore, 'nothing was sent');

  const sameSearch = await call('search_logs', { ...args, limit: 50, cursor });
  assert.equal(sameSearch.error, false, 'a different limit is still the same search');
});

test('the cursor store forgets the oldest handle when it is full', () => {
  const store = new CursorStore(2);
  const cursor = { at: 1, seen: [] };

  const first = store.save(cursor, 'k')!;
  const second = store.save(cursor, 'k')!;
  const third = store.save(cursor, 'k')!;

  assert.throws(() => store.resolve(first, 'k'), /unknown or has expired/);
  assert.deepEqual(store.resolve(second, 'k'), cursor);
  assert.deepEqual(store.resolve(third, 'k'), cursor);
  assert.equal(store.save(undefined, 'k'), null);
});

test('the limit is capped at 1000 lines', async () => {
  const { call } = await connect();
  await call('search_logs', { ...SEARCH, to: 'now', limit: 999_999 });

  assert.equal(fake.searches[0]!.body.size, 1000);
});

test('include_source adds the raw document', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];

  const result = (
    await call('search_logs', { ...SEARCH, from: 'now-1h', include_source: true })
  ).json();
  assert.equal(result.logs[0].source.kubernetes.labels.app, 'frontend');
});

test('summarize_logs counts the matches without reading them', async () => {
  const { call } = await connect();
  fake.docs = [
    doc('a', 0),
    doc('b', 30_000, { level: 'ERROR', app: 'payments', namespace: 'billing' }),
    doc('c', 60_000, { level: 'ERROR', app: 'payments', namespace: 'billing' }),
    doc('d', 120_000, { level: 'ERROR', app: 'checkout' }),
  ];

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  const { body } = fake.searches[0]!;
  assert.equal(body.size, 0);
  // Without it the cluster stops counting at 10 000 matches.
  assert.equal(body.track_total_hits, true);
  assert.equal(body.timeout, '800ms');
  assert.deepEqual(body.query.bool.must, [
    { range: { '@timestamp': { gte: 'now-1h', format: 'strict_date_optional_time' } } },
  ]);
  // Both places for the level are counted. The namespace is analysed text, so its
  // .keyword subfield is the one counted.
  assert.deepEqual(
    Object.entries(body.aggs)
      .filter(([name]) => name.startsWith('top'))
      .map(([, agg]) => (agg as { terms: unknown }).terms),
    [
      { field: 'log.level', size: 10 },
      { field: 'level', size: 10 },
      { field: 'kubernetes.namespace_name.keyword', size: 10 },
      { field: 'kubernetes.labels.app', size: 10 },
    ],
  );
  assert.deepEqual(body.aggs.first, {
    min: { field: '@timestamp', format: 'strict_date_optional_time' },
  });
  assert.deepEqual(body.aggs.histogram, {
    auto_date_histogram: { field: '@timestamp', buckets: 20, format: 'strict_date_optional_time' },
  });
  assert.deepEqual(body.aggs.without2, {
    missing: { field: 'kubernetes.namespace_name.keyword' },
  });

  assert.deepEqual(result, {
    total: 4,
    first: '2026-11-25T10:00:00.000Z',
    last: '2026-11-25T10:02:00.000Z',
    histogram: {
      interval: '1m',
      counts: [
        { time: '2026-11-25T10:00:00.000Z', count: 2 },
        { time: '2026-11-25T10:01:00.000Z', count: 1 },
        { time: '2026-11-25T10:02:00.000Z', count: 1 },
      ],
    },
    top: {
      level: {
        field: 'log.level',
        values: [
          { value: 'ERROR', count: 3 },
          { value: 'INFO', count: 1 },
        ],
        other: 0,
        missing: 0,
      },
      namespace: {
        field: 'kubernetes.namespace_name.keyword',
        values: [
          { value: 'shop', count: 2 },
          { value: 'billing', count: 2 },
        ],
        other: 0,
        missing: 0,
      },
      app: {
        field: 'kubernetes.labels.app',
        values: [
          { value: 'payments', count: 2 },
          { value: 'frontend', count: 1 },
          { value: 'checkout', count: 1 },
        ],
        other: 0,
        missing: 0,
      },
    },
  });
});

test('summarize_logs counts the top_fields it is given and names the ones it cannot', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0, { trace: 't1' }), doc('b', 1, { trace: 't2' })];

  const result = (
    await call('summarize_logs', {
      ...SEARCH,
      from: 'now-1h',
      top_fields: [
        'trace.id',
        'message',
        'no.such',
        'message',
        'client.geo.location',
        'host.name',
        'items.sku',
        '__proto__',
      ],
    })
  ).json();

  assert.deepEqual(Object.keys(result.top), ['trace.id']);
  assert.equal(result.top['trace.id'].values.length, 2);
  assert.match(
    result.note,
    /Not counted: message, no\.such, client\.geo\.location, host\.name, items\.sku, __proto__\./,
  );
});

test('summarize_logs counts a field once, however often it is named', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];

  const top_fields = [
    'kubernetes.namespace_name',
    'kubernetes.namespace_name.keyword',
    'kubernetes.namespace_name.keyword',
    'log.level',
  ];
  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h', top_fields })).json();

  assert.deepEqual(Object.keys(result.top), ['kubernetes.namespace_name', 'log.level']);
  assert.equal(
    result.note,
    'kubernetes.namespace_name.keyword is the same field as kubernetes.namespace_name ' +
      'and is listed there.',
  );
  assert.deepEqual(Object.keys(fake.searches[0]!.body.aggs).sort(), [
    'first',
    'histogram',
    'last',
    'top0',
    'top1',
    'without0',
    'without1',
  ]);
});

test('a field that is text in one index is counted through its keyword subfield', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];

  const result = (
    await call('summarize_logs', { ...SEARCH, from: 'now-1h', top_fields: ['mixed.level'] })
  ).json();

  // The cluster fails the shards of the text index for a terms aggregation on mixed.level.
  assert.equal(result.top['mixed.level'].field, 'mixed.level.keyword');
});

test('lines of the indices where such a field is a keyword are explained, not just missing', async () => {
  const { call } = await connect();
  fake.docs = [doc('old', 0), doc('new', 1)];
  fake.docs[0]!._source.mixed = { level: 'ERROR' };
  fake.docs[1]!._source.mixed = { level: 'WARN', index: 'keyword' };

  const result = (
    await call('summarize_logs', { ...SEARCH, from: 'now-1h', top_fields: ['mixed.level'] })
  ).json();

  assert.equal(fake.searches.length, 1);
  assert.deepEqual(result.top['mixed.level'].values, [{ value: 'ERROR', count: 1 }]);
  assert.equal(result.top['mixed.level'].missing, 1);
  assert.match(result.note, /mixed\.level is text in some indices and a keyword in others/);
});

test('the field list is read once for several summaries of a pattern', async () => {
  const { call } = await connect();
  await call('summarize_logs', { ...SEARCH, from: 'now-1h' });
  const readsBefore = fake.fieldReads;
  await call('summarize_logs', { ...SEARCH, from: 'now-2h' });

  assert.equal(fake.fieldReads, readsBefore);
});

test('summarize_logs on a pattern without an index says so', async () => {
  const { call } = await connect();
  const result = await call('summarize_logs', {
    source: 'dev',
    index_pattern: EMPTY_PATTERN,
    from: 'now-1h',
  });

  assert.ok(result.error);
  assert.match(result.text, /No index matches 'missing-\*'/);
});

test('a numeric field is counted, and its values stay numbers', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1), doc('c', 2)];
  fake.docs[0]!._source.http = { response: { status_code: 500 } };
  fake.docs[1]!._source.http = { response: { status_code: 500 } };

  const top_fields = ['http.response.status_code'];
  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h', top_fields })).json();

  assert.deepEqual(result.top['http.response.status_code'], {
    field: 'http.response.status_code',
    values: [{ value: 500, count: 2 }],
    other: 0,
    missing: 1,
  });
});

test('a time field that no index has leaves the counting to the cluster', async () => {
  const { call } = await connect({ extra: 'time_field = "no.such.time"' });
  fake.docs = [doc('a', 0)];

  const result = (await call('summarize_logs', { ...SEARCH, query: 'boom' })).json();

  assert.equal(result.total, 1);
  assert.match(result.note, /no index of logs-\* has the field no\.such\.time/);

  const ranged = await call('summarize_logs', { ...SEARCH, from: 'now-1h' });
  assert.ok(!ranged.error);
  assert.match(
    ranged.json().note,
    /has the field no\.such\.time, so the time range matches no line/,
  );
});

test('a field with a different type in each index is not counted', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];

  const result = (
    await call('summarize_logs', { ...SEARCH, from: 'now-1h', top_fields: ['severity'] })
  ).json();

  assert.deepEqual(result.top, {});
  assert.match(result.note, /Not counted: severity\./);
});

test('a part kept in two fields is counted in the one that most lines have', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1), doc('c', 2)];
  // Two of the three lines come from a shipper that writes level, not log.level.
  for (const stored of fake.docs.slice(1)) {
    delete stored._source.log;
    stored._source.level = 'WARN';
  }

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.deepEqual(result.top.level, {
    field: 'level',
    values: [{ value: 'WARN', count: 2 }],
    other: 0,
    missing: 1,
  });
  assert.match(
    result.note,
    /level is counted in level\. Lines without it may keep it in log\.level:/,
  );
});

test('with no field that most lines have, the one that the fewest lack is counted', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1), doc('c', 2), doc('d', 3), doc('e', 4)];
  // One line has log.level, two have level, two have neither.
  for (const stored of fake.docs.slice(1)) {
    delete stored._source.log;
  }
  fake.docs[1]!._source.level = 'WARN';
  fake.docs[2]!._source.level = 'WARN';

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.equal(result.top.level.field, 'level');
  assert.equal(result.top.level.missing, 3);
});

test('lines without the time field are said to be absent from the histogram', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1), doc('c', 2)];
  delete fake.docs[2]!._source['@timestamp'];

  const result = (await call('summarize_logs', { ...SEARCH, query: 'boom' })).json();

  assert.equal(result.total, 3);
  assert.match(result.note, /1 of the lines have no @timestamp and are not in the histogram\./);
});

test('a summary cut short by the cluster does not blame lines without a time', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1)];
  delete fake.docs[1]!._source['@timestamp'];
  fake.timedOut = true;

  const result = (await call('summarize_logs', { ...SEARCH, query: 'boom' })).json();

  assert.match(result.note, /Incomplete result/);
  assert.doesNotMatch(result.note, /are not in the histogram/);
});

test('a field that exactly half of the lines have counts as the one most lines have', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1)];
  delete fake.docs[1]!._source.log;
  fake.docs[1]!._source.level = 'WARN';

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.equal(result.top.level.field, 'log.level');
});

test('a second field is not mentioned when every line has the counted one', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1)];
  for (const stored of fake.docs) {
    stored._source.level = 'WARN';
  }

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.equal(result.top.level.field, 'log.level');
  assert.equal(result.top.level.missing, 0);
  assert.equal(result.note, undefined);
});

test('a partly text field that every line has in its keyword subfield needs no note', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];
  fake.docs[0]!._source.mixed = { level: 'ERROR' };

  const result = (
    await call('summarize_logs', { ...SEARCH, from: 'now-1h', top_fields: ['mixed.level'] })
  ).json();

  assert.equal(result.top['mixed.level'].missing, 0);
  assert.equal(result.note, undefined);
});

test('matches of which none has the time field are explained too', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];
  delete fake.docs[0]!._source['@timestamp'];

  const result = (await call('summarize_logs', { ...SEARCH, query: 'boom' })).json();

  assert.ok(!('histogram' in result));
  assert.match(result.note, /1 of the lines have no @timestamp and are not in the histogram\./);
});

test('a later field that every line has does not replace the one search_logs shows', async () => {
  const { call } = await connect({
    extra: 'fields = { app = ["kubernetes.labels.app", "log.level"] }',
  });
  fake.docs = [doc('a', 0, { app: 'payments' }), doc('b', 1, { app: 'payments' }), doc('c', 2)];
  delete fake.docs[2]!._source.kubernetes.labels;

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();
  const lines = (await call('search_logs', { ...SEARCH, from: 'now-1h' })).json().logs;

  assert.equal(result.top.app.field, 'kubernetes.labels.app');
  assert.deepEqual(result.top.app.values, [{ value: 'payments', count: 2 }]);
  assert.equal(lines.at(-1).app, 'payments');
  assert.match(result.note, /app is counted in kubernetes\.labels\.app\..*log\.level/);
});

test('a part is counted in a later field when no line has the earlier one', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];
  delete fake.docs[0]!._source.log;
  fake.docs[0]!._source.level = 'WARN';

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.equal(result.top.level.field, 'level');
  assert.equal(result.note, undefined);
});

test('a pattern whose field list Dashboards refuses still gets its total', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1)];

  const result = (
    await call('summarize_logs', {
      source: 'dev',
      index_pattern: PARTLY_EMPTY_PATTERN,
      from: 'now-1h',
      top_fields: ['log.level'],
    })
  ).json();

  assert.equal(result.total, 2);
  assert.deepEqual(result.top, {});
  assert.match(
    result.note,
    /^Only the total: Dashboards gave no field list for logs-\*,missing-\*/,
  );
  assert.doesNotMatch(result.note, /Not counted|No index matches/);
  // Nothing to aggregate, so the search asks for the count alone.
  assert.ok(!('aggs' in fake.searches[0]!.body));
});

test('a second field for a part is not mentioned when no line uses it', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];
  delete fake.docs[0]!._source.kubernetes.labels;

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.equal(result.top.level.field, 'log.level');
  assert.equal(result.top.app.missing, 1);
  assert.equal(result.note, undefined);
});

test('two parts configured to the same field are both counted', async () => {
  const { call } = await connect({
    extra: 'fields = { namespace = ["log.level"], app = ["log.level"] }',
  });
  fake.docs = [doc('a', 0)];

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.deepEqual(Object.keys(result.top), ['level', 'namespace', 'app']);
  assert.deepEqual(result.top.app, result.top.level);

  // log.level is counted once for the three parts, next to the other place for the level.
  const counted = Object.entries(fake.searches[0]!.body.aggs)
    .filter(([name]) => name.startsWith('top'))
    .map(([, agg]) => (agg as { terms: { field: string } }).terms.field);
  assert.deepEqual(counted, ['log.level', 'level']);
});

test('counts that the shards could not add up exactly are called approximate', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];
  fake.countError = 3;

  const result = (
    await call('summarize_logs', { ...SEARCH, from: 'now-1h', top_fields: ['trace.id'] })
  ).json();

  assert.match(result.note, /The counts of trace\.id are approximate/);
  assert.ok(!('approximate' in result.top['trace.id']));
});

test('summarize_logs sends the query next to the time range', async () => {
  const { call } = await connect();
  await call('summarize_logs', { ...SEARCH, query: ' log.level:ERROR ', to: 'now' });

  assert.deepEqual(fake.searches[0]!.body.query.bool.must, [
    { range: { '@timestamp': { lte: 'now', format: 'strict_date_optional_time' } } },
    { query_string: { query: 'log.level:ERROR', analyze_wildcard: true } },
  ]);
});

test('summarize_logs says how many lines lack a counted field or have a rarer value', async () => {
  const { call } = await connect();
  fake.docs = Array.from({ length: 12 }, (_, i) => doc(`d${i}`, i, { trace: `t${i}` }));
  delete fake.docs[0]!._source.trace;

  const result = (
    await call('summarize_logs', { ...SEARCH, from: 'now-1h', top_fields: ['trace.id'] })
  ).json();

  const top = result.top['trace.id'];
  assert.equal(top.values.length, 10);
  assert.equal(top.other, 1);
  assert.equal(top.missing, 1);
});

test('another failure to read the field list is an error, not a summary without fields', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];
  fake.failFields = true;

  const result = await call('summarize_logs', { ...SEARCH, from: 'now-1h' });

  assert.ok(result.error);
  assert.match(result.text, /Reading fields failed/);
  assert.equal(fake.searches.length, 0);
});

test('the kept field list is read again after a minute', async (t) => {
  const { call } = await connect();
  t.after(() => mock.timers.reset());
  mock.timers.enable({ apis: ['Date'], now: Date.now() });

  await call('summarize_logs', { ...SEARCH, from: 'now-1h' });
  const readsBefore = fake.fieldReads;

  mock.timers.tick(59_000);
  await call('summarize_logs', { ...SEARCH, from: 'now-1h' });
  assert.equal(fake.fieldReads, readsBefore);

  mock.timers.tick(2_000);
  await call('summarize_logs', { ...SEARCH, from: 'now-1h' });
  assert.equal(fake.fieldReads, readsBefore + 1);
});

test('the time span and the histogram use the configured time field', async () => {
  const { call } = await connect({ extra: 'time_field = "event.created"' });
  await call('summarize_logs', { ...SEARCH, query: 'boom' });

  const { aggs } = fake.searches[0]!.body;
  assert.equal(aggs.first.min.field, 'event.created');
  assert.equal(aggs.last.max.field, 'event.created');
  assert.equal(aggs.histogram.auto_date_histogram.field, 'event.created');
});

test('list_fields reads a fresh list each time', async () => {
  const { call } = await connect();
  await call('summarize_logs', { ...SEARCH, from: 'now-1h' });
  const readsBefore = fake.fieldReads;

  await call('list_fields', SEARCH);
  await call('list_fields', SEARCH);

  assert.equal(fake.fieldReads, readsBefore + 2);
});

test('a failed read of the field list is not kept', async () => {
  const { call } = await connect();
  const missing = { source: 'dev', index_pattern: EMPTY_PATTERN, from: 'now-1h' };

  await call('summarize_logs', missing);
  const readsBefore = fake.fieldReads;
  await call('summarize_logs', missing);

  assert.equal(fake.fieldReads, readsBefore + 1);
});

test('a long counted value is cut short', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0, { trace: 'x'.repeat(500) })];

  const result = (
    await call('summarize_logs', { ...SEARCH, from: 'now-1h', top_fields: ['trace.id'] })
  ).json();

  assert.equal(result.top['trace.id'].values[0].value, `${'x'.repeat(200)} ...[truncated]`);
});

test('a date field is not counted, because its top values are single milliseconds', async () => {
  const { call } = await connect();
  const result = (
    await call('summarize_logs', { ...SEARCH, from: 'now-1h', top_fields: ['@timestamp'] })
  ).json();

  assert.deepEqual(result.top, {});
  assert.match(result.note, /Not counted: @timestamp\./);
});

test('more than ten top_fields are rejected by the input schema', async () => {
  const { call } = await connect();
  const top_fields = Array.from({ length: 11 }, (_, i) => `f${i}`);
  const result = await call('summarize_logs', { ...SEARCH, from: 'now-1h', top_fields });

  assert.ok(result.error);
  assert.match(result.text, /top_fields/);
});

test('a line part without a countable field is named, not left out silently', async () => {
  const { call } = await connect({ extra: 'fields = { level = ["message"] }' });
  fake.docs = [doc('a', 0)];

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.deepEqual(Object.keys(result.top), ['namespace', 'app']);
  assert.match(result.note, /Not counted: level \(looked in message\)\./);
});

test('summarize_logs without a match has no time span and no histogram', async () => {
  const { call } = await connect();
  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.equal(result.total, 0);
  assert.equal(result.note, undefined);
  assert.ok(!('first' in result) && !('last' in result) && !('histogram' in result));
  assert.deepEqual(result.top.level, { field: 'log.level', values: [], other: 0, missing: 0 });
});

test('a time range on a time field that is not a date is refused, not compared as text', async () => {
  const { call } = await connect({ extra: 'time_field = "log.level"' });
  const result = await call('summarize_logs', { ...SEARCH, from: 'now-1h' });

  assert.ok(result.error);
  assert.match(result.text, /time range cannot be applied: log\.level is not a date field/);
  assert.equal(fake.searches.length, 0);
});

test('a time field that is a date in only some indices gets advice that fits', async () => {
  const { call } = await connect({ extra: 'time_field = "severity"' });
  const result = await call('summarize_logs', { ...SEARCH, from: 'now-1h' });

  assert.ok(result.error);
  assert.match(result.text, /severity is a date in some indices of logs-\* and another type/);
  assert.doesNotMatch(result.text, /configuration/);
});

test('an earlier field for a part that cannot be counted is named', async () => {
  const { call } = await connect({ extra: 'fields = { level = ["message", "log.level"] }' });
  fake.docs = [doc('a', 0)];

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.equal(result.top.level.field, 'log.level');
  assert.equal(
    result.note,
    'level: message cannot be counted, so log.level is counted instead. ' +
      'search_logs shows the first of these that a line has.',
  );
});

test('a summary that ran out of time on the cluster says so', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];
  fake.timedOut = true;

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.equal(result.total, 1);
  assert.match(result.note, /Incomplete result: the search timed out on the cluster/);
});

test('a time field that is not a date still gives the counts, with a note', async () => {
  const { call } = await connect({ extra: 'time_field = "log.level"' });
  fake.docs = [doc('a', 0, { level: 'ERROR' })];

  const result = (await call('summarize_logs', { ...SEARCH, query: 'boom' })).json();

  assert.equal(result.total, 1);
  assert.deepEqual(result.top.level.values, [{ value: 'ERROR', count: 1 }]);
  assert.ok(!('histogram' in result));
  assert.match(result.note, /log\.level is not a date field in logs-\*/);
});

test('summarize_logs refuses to count the whole index', async () => {
  const { call } = await connect();
  const result = await call('summarize_logs', SEARCH);

  assert.ok(result.error);
  assert.match(result.text, /Give a query, a time range/);
  assert.equal(fake.searches.length, 0);
});

test('summarize_logs reports failed shards next to the counts that came back', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];
  fake.failedShards = 1;

  const result = (await call('summarize_logs', { ...SEARCH, from: 'now-1h' })).json();

  assert.equal(result.total, 1);
  assert.match(result.note, /Incomplete result: 1 of 3 shards failed/);
});

test('an aggregation the cluster refuses is passed on as an error', async () => {
  const { call } = await connect();
  fake.searchError = { reason: 'all shards failed', root_cause: [{ reason: 'too many buckets' }] };

  const result = await call('summarize_logs', { ...SEARCH, from: 'now-1h' });

  assert.ok(result.error);
  assert.match(result.text, /Search error: too many buckets/);
});

test('get_trace finds only the lines of that trace and groups them', async () => {
  const { call } = await connect();
  const id = '4BF92F35-77B3-4DA6-A3CE-929D0E0E4736';
  fake.docs = [
    doc('a', 0, { trace: id, message: '--> /checkout' }),
    doc('b', 7, {
      trace: id,
      namespace: 'payments',
      app: 'gateway',
      level: 'ERROR',
      message: '<-- 502',
    }),
    doc('c', 10, { trace: id, level: 'ERROR', message: '<-- 502' }),
    doc('x', 3, { trace: 'another-trace' }),
  ];

  const trace = (await call('get_trace', { ...SEARCH, trace_id: ` ${id} ` })).json();

  const { body } = fake.searches[0]!;
  assert.equal(body.sort[0]['@timestamp'].order, 'asc');
  assert.equal(body.size, 200);
  assert.deepEqual(body.query.bool.must[0].bool.should[0], { match_phrase: { 'trace.id': id } });

  assert.equal(trace.total, 3);
  assert.equal(trace.returned, 3);
  assert.equal(trace.next_cursor, null);
  assert.equal(trace.duration_ms, 10);
  assert.deepEqual(
    trace.flow.map((step: any) => `${step.at_ms}:${step.namespace}/${step.app}`),
    ['0:shop/frontend', '7:payments/gateway'],
  );

  const [shop, payments] = trace.namespaces;
  assert.deepEqual([shop.namespace, shop.apps[0].lines, shop.apps[0].errors], ['shop', 2, 1]);
  assert.deepEqual(
    [payments.namespace, payments.apps[0].lines, payments.apps[0].errors],
    ['payments', 1, 1],
  );
});

test('lines inside a trace group do not repeat what the group says', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];

  const trace = (await call('get_trace', { ...SEARCH, trace_id: 't1' })).json();
  const line = trace.namespaces[0].apps[0].logs[0];

  assert.deepEqual(line, {
    id: 'logs-2026.11.25/a',
    time: '2026-11-25T10:00:00.000Z',
    level: 'INFO',
    message: 'message a',
  });
});

test('a line of a trace has the id that get_log_context takes', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1_000)];

  const trace = (await call('get_trace', { ...SEARCH, trace_id: 't1' })).json();
  const { id } = trace.namespaces[0].apps[0].logs[1];
  const context = (await call('get_log_context', { ...SEARCH, id })).json();

  assert.deepEqual(
    context.lines.map((line: { id: string; anchor?: boolean }) => [line.id, line.anchor]),
    [
      ['logs-2026.11.25/a', undefined],
      ['logs-2026.11.25/b', true],
    ],
  );
});

test('a result that fills its pages exactly ends without an extra empty page', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1), doc('c', 2), doc('d', 3)];

  for (const [tool, args] of [
    ['search_logs', { ...SEARCH, from: 'now-1h', limit: 2 }],
    ['get_trace', { ...SEARCH, trace_id: 't1', limit: 2 }],
  ] as const) {
    const first = (await call(tool, args)).json();
    assert.ok(first.next_cursor, tool);

    const second = await call(tool, { ...args, cursor: first.next_cursor });
    assert.equal(second.error, false, second.text);
    assert.deepEqual([second.json().returned, second.json().next_cursor], [2, null], tool);
  }
});

test('a long trace comes in pages', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1), doc('c', 2)];

  const first = (await call('get_trace', { ...SEARCH, trace_id: 't1', limit: 2 })).json();
  assert.deepEqual([first.total, first.returned], [3, 2]);
  assert.ok(first.next_cursor);

  const second = (
    await call('get_trace', { ...SEARCH, trace_id: 't1', limit: 2, cursor: first.next_cursor })
  ).json();
  assert.deepEqual([second.remaining, second.returned, second.next_cursor], [1, 1, null]);
  assert.equal(second.namespaces[0].apps[0].logs[0].message, 'message c');
});

test('an unknown trace id is an error that names the fields searched', async () => {
  const { call } = await connect();
  const missing = await call('get_trace', { ...SEARCH, trace_id: 'nope' });

  assert.ok(missing.error);
  assert.match(missing.text, /No log lines with trace id nope .* trace\.id, trace_id/);
});

const ANCHOR = { ...SEARCH, id: 'logs-2026.11.25/x' };
const contextIds = (context: { lines: { id: string }[] }) =>
  context.lines.map((line) => line.id.split('/')[1]).join('');

test('get_log_context returns the lines of the same pod around a line, oldest first', async () => {
  const { call } = await connect();
  fake.docs = [
    doc('a', 0, { pod: 'p1' }),
    doc('b', 1, { pod: 'p1' }),
    doc('other', 2, { pod: 'p2' }),
    doc('x', 3, { pod: 'p1', level: 'ERROR', message: 'boom' }),
    doc('c', 4, { pod: 'p1' }),
  ];

  const context = (await call('get_log_context', ANCHOR)).json();

  const [anchor, before, after] = fake.searches;
  assert.equal(fake.searches.length, 3);
  assert.equal(anchor!.index, 'logs-2026.11.25');
  assert.equal(anchor!.body.size, 1);
  assert.deepEqual(anchor!.body.query.bool.must, [{ ids: { values: ['x'] } }]);

  const samePod = { match_phrase: { 'kubernetes.pod_name': 'p1' } };
  assert.equal(before!.index, 'logs-*');
  assert.equal(before!.body.size, 20);
  assert.equal(before!.body.sort[0]['@timestamp'].order, 'desc');
  assert.deepEqual(before!.body.query.bool, {
    must: [samePod, { range: { '@timestamp': { lte: BASE + 3, format: 'epoch_millis' } } }],
    must_not: [{ ids: { values: ['x'] } }],
  });

  assert.equal(after!.index, 'logs-*');
  assert.equal(after!.body.size, 20);
  assert.equal(after!.body.sort[0]['@timestamp'].order, 'asc');
  assert.deepEqual(after!.body.query.bool, {
    must: [samePod, { range: { '@timestamp': { gt: BASE + 3, format: 'epoch_millis' } } }],
    must_not: [],
  });

  assert.deepEqual(context.scope, { by: 'pod', field: 'kubernetes.pod_name', value: 'p1' });
  assert.deepEqual([context.more_before, context.more_after], [false, false]);
  assert.equal('note' in context, false);
  assert.equal(contextIds(context), 'abxc');
  assert.deepEqual(context.lines[2], {
    id: 'logs-2026.11.25/x',
    time: '2026-11-25T10:00:00.003Z',
    level: 'ERROR',
    namespace: 'shop',
    app: 'frontend',
    pod: 'p1',
    message: 'boom',
    trace_id: 't1',
    anchor: true,
  });
  assert.equal('anchor' in context.lines[0], false);
});

test('without a pod the context is that of the app, and without an app all lines', async () => {
  const { call } = await connect();
  const bare = (id: string, offsetMs: number) => ({
    _id: id,
    _source: {
      '@timestamp': new Date(BASE + offsetMs).toISOString(),
      message: id,
      kubernetes: { namespace_name: 'shop' },
    },
  });
  fake.docs = [doc('a', 0, { app: 'cart' }), doc('x', 1), doc('b', 2), bare('y', 3)];

  const ofApp = (await call('get_log_context', ANCHOR)).json();
  assert.deepEqual(ofApp.scope, { by: 'app', field: 'kubernetes.labels.app', value: 'frontend' });
  assert.deepEqual(fake.searches[1]!.body.query.bool.must[0], {
    match_phrase: { 'kubernetes.labels.app': 'frontend' },
  });
  assert.equal(contextIds(ofApp), 'xb');

  const ofAll = (await call('get_log_context', { ...SEARCH, id: 'logs-2026.11.25/y' })).json();
  assert.deepEqual(ofAll.scope, { by: 'all' });
  assert.deepEqual(fake.searches[4]!.body.query.bool.must, [
    { range: { '@timestamp': { lte: BASE + 3, format: 'epoch_millis' } } },
  ]);
  assert.equal(contextIds(ofAll), 'axby');
});

test('get_log_context filters on the scope it is given', async () => {
  const { call } = await connect();
  fake.docs = [
    doc('a', 0, { pod: 'p2', app: 'cart', namespace: 'edge' }),
    doc('b', 1, { pod: 'p2', app: 'cart' }),
    doc('c', 2, { pod: 'p2' }),
    doc('d', 3, { pod: 'p1' }),
    doc('x', 4, { pod: 'p1' }),
  ];

  const expected = {
    pod: [{ 'kubernetes.pod_name': 'p1' }, 'dx'],
    app: [{ 'kubernetes.labels.app': 'frontend' }, 'cdx'],
    namespace: [{ 'kubernetes.namespace_name': 'shop' }, 'bcdx'],
    all: [undefined, 'abcdx'],
  } as const;

  for (const [scope, [phrase, ids]] of Object.entries(expected)) {
    fake.searches.length = 0;
    const context = (await call('get_log_context', { ...ANCHOR, scope })).json();
    const [field, value] = Object.entries(phrase ?? {})[0] ?? [];

    assert.deepEqual(context.scope, phrase ? { by: scope, field, value } : { by: 'all' }, scope);
    assert.equal(contextIds(context), ids, scope);
    for (const { body } of fake.searches.slice(1)) {
      const phrases = body.query.bool.must.filter((clause: any) => clause.match_phrase);
      assert.deepEqual(phrases, phrase ? [{ match_phrase: phrase }] : [], scope);
    }
  }
});

test('a scope the line has no value for is an error that names the ones that work', async () => {
  const { call } = await connect();
  fake.docs = [doc('x', 0)];

  const refused = await call('get_log_context', { ...ANCHOR, scope: 'pod' });

  assert.ok(refused.error);
  assert.match(refused.text, /has no pod \(looked in the fields kubernetes\.pod_name, /);
  assert.match(refused.text, /Scopes that work for it: app, namespace, all\./);
  assert.equal(fake.searches.length, 1, 'only the lookup of the line');
});

test('before and after limit the lines, and say whether there are more', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1), doc('x', 2), doc('c', 3), doc('d', 4)];

  const one = (await call('get_log_context', { ...ANCHOR, before: 1, after: 1 })).json();
  assert.deepEqual(
    fake.searches.slice(1).map(({ body }) => body.size),
    [1, 1],
  );
  assert.equal(contextIds(one), 'bxc');
  assert.deepEqual([one.more_before, one.more_after], [true, true]);

  const none = (await call('get_log_context', { ...ANCHOR, before: 0, after: 2 })).json();
  assert.equal(fake.searches[4]!.body.size, 0);
  assert.equal(contextIds(none), 'xcd');
  assert.deepEqual([none.more_before, none.more_after], [true, false]);

  const alone = (await call('get_log_context', { ...ANCHOR, before: 0, after: 0 })).json();
  assert.equal(contextIds(alone), 'x');
  assert.deepEqual([alone.more_before, alone.more_after], [true, true]);
});

test('before and after are capped at 100 lines', async () => {
  const { call } = await connect();
  fake.docs = [doc('x', 0)];

  await call('get_log_context', { ...ANCHOR, before: 5000, after: 101 });

  assert.deepEqual(
    fake.searches.slice(1).map(({ body }) => body.size),
    [100, 100],
  );
});

test('lines of the same millisecond as the line count as before it, and it comes once', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 5), doc('x', 5), doc('c', 5), doc('d', 6)];

  const context = (await call('get_log_context', ANCHOR)).json();
  const ids = context.lines.map((line: { id: string }) => line.id.split('/')[1]);

  assert.deepEqual(ids.slice(0, 3).sort(), ['a', 'b', 'c']);
  assert.deepEqual(ids.slice(3), ['x', 'd']);
  assert.equal(context.lines.filter((line: { anchor?: boolean }) => line.anchor).length, 1);
});

test('an id that no line has is an error that says where ids come from', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];

  const missing = await call('get_log_context', ANCHOR);
  assert.ok(missing.error);
  assert.match(missing.text, /No log line with id logs-2026\.11\.25\/x was found\. Ids come from/);
  assert.match(missing.text, /search_logs or get_trace\.$/);
  assert.equal(fake.searches.length, 1);

  fake.failedShards = 1;
  const unsure = await call('get_log_context', ANCHOR);
  assert.match(unsure.text, /incomplete: 1 of 3 shards failed.*may still exist/);
});

test('an id without an index or a document id is refused before any request', async () => {
  const { call } = await connect();

  for (const id of ['', 'x', '/x', 'logs-2026.11.25/', 'logs-*/a', 'logs-a,logs-b/a']) {
    const refused = await call('get_log_context', { ...SEARCH, id });
    assert.ok(refused.error, id);
    assert.match(refused.text, /is not the id of a log line.*<index>\/<document id>/, id);
  }
  assert.equal(fake.searches.length, 0);
});

test('a negative number of lines is refused by the input schema', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];

  for (const side of ['before', 'after']) {
    const refused = await call('get_log_context', {
      ...SEARCH,
      id: 'logs-2026.11.25/a',
      [side]: -1,
    });
    assert.ok(refused.error, side);
    assert.match(refused.text, new RegExp(side), side);
  }
  assert.equal(fake.searches.length, 0);
});

test('a document id may contain a slash', async () => {
  const { call } = await connect();
  fake.docs = [doc('x/1', 0)];

  const context = (await call('get_log_context', { ...SEARCH, id: 'logs-2026.11.25/x/1' })).json();

  assert.deepEqual(fake.searches[0]!.body.query.bool.must, [{ ids: { values: ['x/1'] } }]);
  assert.equal(context.lines[0].id, 'logs-2026.11.25/x/1');
});

test('a line without a usable time has no context', async () => {
  const { call } = await connect();
  fake.docs = [doc('x', 0)];
  fake.sentinelSortValues = true;

  const refused = await call('get_log_context', ANCHOR);

  assert.ok(refused.error);
  assert.match(refused.text, /has no usable time in @timestamp/);
  assert.equal(fake.searches.length, 1);
});

test('get_log_context reports failed shards in a note', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('x', 1)];
  fake.failedShards = 2;

  const context = (await call('get_log_context', ANCHOR)).json();

  assert.match(context.note, /Incomplete result: 2 of 3 shards failed \(failed to create query\)/);
  assert.equal(contextIds(context), 'ax');
});

test('each of the three searches of get_log_context can make the result incomplete', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('x', 1), doc('b', 2)];
  fake.failedShards = 2;

  for (const [at, search] of ['the line', 'before', 'after'].entries()) {
    fake.searches.length = 0;
    fake.failedShardsOnlyAt = at;

    const context = (await call('get_log_context', ANCHOR)).json();

    assert.match(context.note ?? '', /Incomplete result: 2 of 3 shards failed/, search);
    assert.equal(contextIds(context), 'axb', search);
  }
});

test('a pod field that is empty counts as no pod', async () => {
  const { call } = await connect();
  const noPod = doc('x', 1, { pod: 'p1' });
  noPod._source.kubernetes.pod_name = '';
  fake.docs = [doc('a', 0, { pod: 'p1' }), noPod];

  const context = (await call('get_log_context', ANCHOR)).json();
  assert.equal(context.scope.by, 'app');
  assert.equal(contextIds(context), 'ax');

  const refused = await call('get_log_context', { ...ANCHOR, scope: 'pod' });
  assert.match(refused.text, /has no pod .*Scopes that work for it: app, namespace, all\./);
});

const SAME_TIME_NOTE = /Every line before the line shares its timestamp, and there are more/;

test('stepping back into more same-millisecond lines than `before` gets a note', async () => {
  const { call } = await connect();
  const shared = ['s1', 's2', 's3', 's4', 's5'].map((id) => doc(id, 1000));
  fake.docs = [doc('a', 0), ...shared, doc('x', 2000)];

  const first = (await call('get_log_context', { ...ANCHOR, before: 2, after: 0 })).json();
  assert.equal(first.lines.length, 3);
  assert.equal(first.more_before, true);
  assert.equal('note' in first, false, 'the line itself shares no timestamp');

  const stuck = (
    await call('get_log_context', { ...SEARCH, id: first.lines[0].id, before: 2, after: 0 })
  ).json();
  assert.equal(stuck.more_before, true);
  assert.match(stuck.note, SAME_TIME_NOTE);
  assert.match(stuck.note, /Raise `before`/);

  const raised = (
    await call('get_log_context', { ...SEARCH, id: first.lines[0].id, before: 5, after: 0 })
  ).json();
  assert.equal(raised.lines[0].id, 'logs-2026.11.25/a');
  assert.deepEqual([raised.more_before, 'note' in raised], [false, false]);
});

test('a page that reaches past the timestamp of the line has no such note', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 500), doc('s1', 1000), doc('x', 1000), doc('z', 2000)];

  const past = (await call('get_log_context', { ...ANCHOR, before: 2 })).json();
  assert.equal(past.more_before, true);
  assert.equal('note' in past, false);

  const all = (await call('get_log_context', { ...ANCHOR, before: 1, scope: 'all' })).json();
  assert.match(all.note, SAME_TIME_NOTE, 'not known whether the line left out shares it');
});

test('same-millisecond lines that are all returned need no note', async () => {
  const { call } = await connect();
  fake.docs = [doc('s1', 0), doc('s2', 0), doc('x', 0)];

  const context = (await call('get_log_context', ANCHOR)).json();

  assert.equal(context.lines.length, 3);
  assert.equal(context.more_before, false);
  assert.equal('note' in context, false);
});

test('a cut by the size budget inside one millisecond does not ask for a larger before', async () => {
  const { call } = await connect();
  const message = 'x'.repeat(1900);
  fake.docs = [doc('x', 0), ...Array.from({ length: 100 }, (_, i) => doc(`s${i}`, 0, { message }))];

  const context = (await call('get_log_context', { ...ANCHOR, before: 100 })).json();

  assert.equal(context.more_before, true);
  assert.match(context.note, /did not fit the size budget/);
  assert.doesNotMatch(context.note, SAME_TIME_NOTE);
});

test('reading forwards with before above 0 shows the same-millisecond lines', async () => {
  const { call } = await connect();
  const shared = ['s1', 's2', 's3', 's4'].map((id) => doc(id, 1000));
  fake.docs = [doc('x', 0), ...shared, doc('z', 2000)];

  const first = (await call('get_log_context', { ...ANCHOR, before: 0, after: 2 })).json();
  const last = first.lines.at(-1).id;

  const skipping = (
    await call('get_log_context', { ...SEARCH, id: last, before: 0, after: 2 })
  ).json();
  assert.equal(skipping.lines.length, 2, 'the line and z: the other two are before it');
  assert.equal('note' in skipping, false, 'not detected with before: 0');

  const kept = (await call('get_log_context', { ...SEARCH, id: last, before: 1, after: 2 })).json();
  assert.match(kept.note, SAME_TIME_NOTE);
});

test('a context over the size budget keeps the lines nearest to the line', async () => {
  const { call } = await connect();
  // The lines farthest from the line are short, and would still fit after the cut.
  const message = (distance: number) => 'x'.repeat(distance > 60 ? 10 : 1900);
  const older = Array.from({ length: 100 }, (_, i) =>
    doc(`b${i}`, i - 100, { message: message(100 - i) }),
  );
  const newer = Array.from({ length: 100 }, (_, i) =>
    doc(`a${i}`, i + 1, { message: message(i + 1) }),
  );
  fake.docs = [...older, doc('x', 0), ...newer];

  const result = await call('get_log_context', { ...ANCHOR, before: 100, after: 100 });
  const context = result.json();
  const ids = context.lines.map((line: { id: string }) => line.id.split('/')[1]);
  const at = ids.indexOf('x');

  assert.ok(result.text.length < 210_000, `${result.text.length} characters`);
  assert.ok(at > 30 && at < 100, `${at} lines before`);
  assert.ok(Math.abs(ids.length - 1 - 2 * at) <= 1, 'as many before as after');
  assert.deepEqual(
    ids,
    [
      ...Array.from({ length: at }, (_, i) => `b${100 - at + i}`),
      'x',
      ...Array.from({ length: ids.length - 1 - at }, (_, i) => `a${i}`),
    ],
    'no line left out between the line and the cut',
  );
  assert.deepEqual([context.more_before, context.more_after], [true, true]);
  assert.match(context.note, new RegExp(`only the ${at} before and the \\d+ after`));
});

test('an expired session is renewed once, transparently', async () => {
  const { call } = await connect();
  await call('list_index_patterns', { source: 'dev' });
  const loginsBefore = fake.logins;

  fake.expireSessions();
  const result = await call('search_logs', { ...SEARCH, from: 'now-1h' });

  assert.equal(result.error, false, result.text);
  assert.equal(fake.logins, loginsBefore + 1);
});

test('a late rejection of the old session does not log the new one out', async () => {
  const { call } = await connect();
  await call('list_index_patterns', { source: 'dev' });

  fake.expireSessions();
  // The second call hears about the expired session only after the first one logged in again.
  fake.rejectionDelaysMs = [0, 300];

  const results = await Promise.all([
    call('search_logs', { ...SEARCH, from: 'now-1h' }),
    call('search_logs', { ...SEARCH, from: 'now-1h' }),
  ]);

  assert.deepEqual(
    results.map((result) => result.error),
    [false, false],
    results.map((result) => result.text).join(' | '),
  );
});

test('a forbidden search reports the 403 and its reason after one fresh login', async () => {
  const { call } = await connect();
  await call('list_index_patterns', { source: 'dev' });
  const loginsBefore = fake.logins;

  fake.forbidSearch = true;
  const result = await call('search_logs', { ...SEARCH, from: 'now-1h' });

  assert.ok(result.error);
  assert.match(result.text, /HTTP 403 .*no permissions for \[indices:data\/read\/msearch]/);
  assert.match(result.text, /user 'reader' probably lacks the permission/);
  assert.equal(fake.logins, loginsBefore + 1);
});

test('a missing password variable is named in the error', async () => {
  const { call } = await connect({ env: {} });
  const result = await call('list_index_patterns', { source: 'dev' });

  assert.ok(result.error);
  assert.match(result.text, /set the password in the environment variable PW/);
});

test('an unresolved ${VAR} placeholder is not sent as a password', async () => {
  const { call } = await connect({ env: { PW: '${OSD_MCP_PASSWORD}' } });
  const seenBefore = fake.passwordsSeen;

  const result = await call('list_index_patterns', { source: 'dev' });

  assert.ok(result.error);
  assert.match(result.text, /PW holds an unresolved placeholder/);
  assert.equal(fake.passwordsSeen, seenBefore);
});

test('a wrong password is reported, and a corrected one works without a restart', async () => {
  const env: NodeJS.ProcessEnv = { PW: 'wrong' };
  const { call } = await connect({ env });

  const rejected = await call('list_index_patterns', { source: 'dev' });
  assert.ok(rejected.error);
  assert.match(rejected.text, /wrong user name or password/);
  assert.match(rejected.text, /A single sign-on login does not work/);

  env.PW = PASSWORD;
  const accepted = await call('list_index_patterns', { source: 'dev' });
  assert.equal(accepted.error, false);
});

test('a rejected password is not sent again with every call', async () => {
  const { call } = await connect({ env: { PW: 'wrong' } });
  const seenBefore = fake.passwordsSeen;

  const first = await call('list_index_patterns', { source: 'dev' });
  assert.match(first.text, /wrong user name or password/);

  for (let i = 0; i < 2; i++) {
    const later = await call('list_index_patterns', { source: 'dev' });
    assert.match(later.text, /rejected before and is not sent again.*restart the server/);
  }

  assert.equal(fake.passwordsSeen, seenBefore + 1);
});

test('calls made side by side try a wrong password once', async () => {
  const { call } = await connect({ env: { PW: 'wrong' } });
  const seenBefore = fake.passwordsSeen;

  const results = await Promise.all([
    call('list_index_patterns', { source: 'dev' }),
    call('list_fields', SEARCH),
    call('search_logs', { ...SEARCH, from: 'now-1h' }),
  ]);

  assert.deepEqual(
    results.map((result) => result.error),
    [true, true, true],
  );
  assert.equal(fake.passwordsSeen, seenBefore + 1);
});

test('calls made side by side all go out at once after the login', async () => {
  const { call } = await connect();
  await call('list_index_patterns', { source: 'dev' });

  fake.delayMs = 100;
  fake.peak = 0;
  const results = await Promise.all([
    call('list_index_patterns', { source: 'dev' }),
    call('list_fields', SEARCH),
    call('search_logs', { ...SEARCH, from: 'now-1h' }),
  ]);

  assert.deepEqual(
    results.map((result) => result.error),
    [false, false, false],
  );
  assert.equal(fake.peak, 3);
});

test('calls made side by side give up together when Dashboards does not answer', async () => {
  // A Dashboards of its own: it answers the abandoned login after the test has ended, and
  // the shared one would count that login in a later test.
  const slow = await startFakeDashboards();
  open.push(slow);
  slow.delayMs = 1300;

  const { call } = await connect({ url: slow.url });

  const started = Date.now();
  const results = await Promise.all([
    call('list_index_patterns', { source: 'dev' }),
    call('list_fields', SEARCH),
    call('search_logs', { ...SEARCH, from: 'now-1h' }),
  ]);

  for (const result of results) {
    assert.match(result.text, /did not answer within 1000 ms/);
  }
  // One after the other they would take three timeouts.
  assert.ok(Date.now() - started < 2000);
});

test('a 403 at login is reported as it is and tried again on the next call', async () => {
  // With a reason, and without one, as a firewall in front of Dashboards answers.
  for (const hidesReasons of [false, true]) {
    const { call } = await connect();
    fake.forbidLogin = true;
    fake.hidesReasons = hidesReasons;

    const blocked = await call('list_index_patterns', { source: 'dev' });
    assert.ok(blocked.error);
    assert.match(blocked.text, hidesReasons ? /login failed: HTTP 403/ : /Too many requests/);

    fake.forbidLogin = false;
    const later = await call('list_index_patterns', { source: 'dev' });
    assert.equal(later.error, false, later.text);
  }
});

test('without a login form the user name and password go with every request', async () => {
  const { call } = await connect();
  fake.loginForm = false;
  const [loginsBefore, askedBefore] = [fake.logins, fake.clusterTenants.length];
  const cookiesBefore = fake.cookiesWithoutForm;

  const patterns = await call('list_index_patterns', { source: 'dev' });
  const lines = await call('search_logs', { ...SEARCH, from: 'now-1h' });

  assert.deepEqual(patterns.json(), ['app-*', 'logs-*']);
  assert.equal(lines.error, false, lines.text);
  assert.equal(fake.logins, loginsBefore);
  // There is no session to select the tenant in, so every request names it.
  assert.deepEqual(new Set(fake.clusterTenants.slice(askedBefore)), new Set(['']));
  // With OpenID Connect the cookie of such a request is refused when it comes back alone.
  assert.equal(fake.cookiesWithoutForm, cookiesBefore);
});

test('without a login form the private tenant is named as well', async () => {
  const { call } = await connect({ extra: 'tenant = "private"' });
  fake.loginForm = false;
  fake.prefersGlobalTenant = true;

  const result = await call('list_index_patterns', { source: 'dev' });

  assert.deepEqual(result.json(), ['private-*']);
  assert.equal(fake.clusterTenants.at(-1), '__user__');
});

test('without a login form and without tenants the global tenant is not named', async () => {
  const { call } = await connect();
  fake.loginForm = false;
  fake.multitenancy = false;

  const result = await call('list_index_patterns', { source: 'dev' });

  // Such a Dashboards hands the name on to the cluster, which refuses it.
  assert.deepEqual(result.json(), ['app-*', 'logs-*']);
  assert.equal(fake.clusterTenants.at(-1), '');
});

test('a request that the cluster refuses for its tenant by mistake is sent again', async () => {
  const { call } = await connect();
  fake.loginForm = false;
  await call('list_index_patterns', { source: 'dev' });

  fake.refusalsOfNamedTenant = 2;
  const result = await call('list_index_patterns', { source: 'dev' });

  assert.deepEqual(result.json(), ['app-*', 'logs-*']);
  assert.equal(fake.refusalsOfNamedTenant, 0);
});

test('a request refused three times is reported, and the tenant stays named', async () => {
  const { call } = await connect();
  fake.loginForm = false;
  await call('list_index_patterns', { source: 'dev' });

  fake.refusalsOfNamedTenant = 3;
  const refused = await call('list_index_patterns', { source: 'dev' });
  assert.ok(refused.error);
  assert.match(refused.text, /HTTP 403 .*user 'reader' probably lacks the permission/);

  // Dropping the name would make Dashboards pick the private tenant without a word.
  const later = await call('list_index_patterns', { source: 'dev' });
  assert.deepEqual(later.json(), ['app-*', 'logs-*']);
});

test('without a login form a refusal is final where no global tenant is named', async () => {
  const { call } = await connect({ extra: 'tenant = "private"' });
  fake.loginForm = false;
  await call('list_index_patterns', { source: 'dev' });

  fake.forbidSearch = true;
  const seenBefore = fake.passwordsSeen;
  const result = await call('search_logs', { ...SEARCH, from: 'now-1h' });

  assert.match(result.text, /HTTP 403 .*no permissions for \[indices:data\/read\/msearch]/);
  assert.equal(fake.passwordsSeen, seenBefore + 1);
});

test('without a login form calls made side by side try a wrong password once', async () => {
  const { call } = await connect({ env: { PW: 'wrong' } });
  fake.loginForm = false;
  const seenBefore = fake.passwordsSeen;

  const results = await Promise.all([
    call('list_index_patterns', { source: 'dev' }),
    call('list_fields', SEARCH),
    call('search_logs', { ...SEARCH, from: 'now-1h' }),
  ]);

  for (const result of results) {
    assert.match(result.text, /wrong user name or password/);
  }
  assert.equal(fake.passwordsSeen, seenBefore + 1);
});

test('with a login form a password that stops working is not sent again', async () => {
  // The session carries the password, and the cluster checks it with every request. Where
  // Dashboards has no multitenancy, it answers a rejected one with a 500 and not a 401.
  for (const multitenancy of [true, false]) {
    const { call } = await connect();
    fake.multitenancy = multitenancy;
    fake.password = PASSWORD;
    const patterns = () => call('list_index_patterns', { source: 'dev' });

    assert.equal((await patterns()).error, false);

    fake.password = 'changed';
    const seenBefore = fake.passwordsSeen;

    const first = await patterns();
    assert.match(first.text, /wrong user name or password/, `multitenancy: ${multitenancy}`);
    assert.match((await patterns()).text, /rejected before and is not sent again/);
    // Once with the session, and once at the login that followed.
    assert.equal(fake.passwordsSeen, seenBefore + 2);
  }
});

test('a server error is tried once more only where a session can be behind it', async () => {
  for (const loginForm of [true, false]) {
    const { call } = await connect();
    fake.loginForm = loginForm;
    fake.failFields = true;
    const readsBefore = fake.fieldReads;

    const result = await call('list_fields', SEARCH);

    assert.match(result.text, /HTTP 500/);
    assert.equal(fake.fieldReads, readsBefore + (loginForm ? 2 : 1), `login form: ${loginForm}`);
  }
});

test('without a login form a password that stops working is not sent again', async () => {
  const { call } = await connect();
  fake.loginForm = false;
  await call('list_index_patterns', { source: 'dev' });

  // The password was changed on the cluster while the server was running.
  fake.password = 'changed';
  const seenBefore = fake.passwordsSeen;

  const underWay = await Promise.all([
    call('list_index_patterns', { source: 'dev' }),
    call('list_fields', SEARCH),
    call('search_logs', { ...SEARCH, from: 'now-1h' }),
  ]);
  for (const result of underWay) {
    assert.match(result.text, /wrong user name or password/);
  }

  const later = await call('list_index_patterns', { source: 'dev' });
  assert.match(later.text, /rejected before and is not sent again/);
  // Every call that was under way took the password along, and none after them.
  assert.equal(fake.passwordsSeen, seenBefore + 3);
});

test('a password that Dashboards could not get checked is sent again with the next call', async () => {
  // Dashboards answers 401 then too, and names the reason: no cluster, or a late answer.
  const rounds = [
    ['at the login', 'No Living connections'],
    ['after the login', 'Request Timeout after 30000ms'],
  ] as const;

  for (const loginForm of [true, false]) {
    const { call } = await connect();
    fake.loginForm = loginForm;
    const patterns = () => call('list_index_patterns', { source: 'dev' });

    for (const [when, error] of rounds) {
      const where = `login form: ${loginForm}, ${when}`;

      fake.clusterError = error;
      const during = await patterns();
      assert.ok(during.error, where);
      assert.ok(during.text.includes('HTTP 401 ') && during.text.includes(error), during.text);

      fake.clusterError = undefined;
      const after = await patterns();
      assert.deepEqual(after.json(), ['app-*', 'logs-*'], where);
    }
  }
});

test('a rejected password is not sent again where a proxy removes the reason', async () => {
  for (const loginForm of [true, false]) {
    const { call } = await connect({ env: { PW: 'wrong' } });
    fake.loginForm = loginForm;
    fake.hidesReasons = true;
    const seenBefore = fake.passwordsSeen;

    const first = await call('list_index_patterns', { source: 'dev' });
    assert.match(first.text, /wrong user name or password/, `login form: ${loginForm}`);

    const later = await call('list_index_patterns', { source: 'dev' });
    assert.match(later.text, /rejected before and is not sent again/);
    assert.equal(fake.passwordsSeen, seenBefore + 1);
  }
});

test('a 404 from a proxy is not taken for a Dashboards without tenants', async () => {
  // The route that tells whether Dashboards has tenants, with a login form and without.
  const routes = [
    { loginForm: true, path: '/api/v1/multitenancy/tenant', error: /could not select the global/ },
    { loginForm: false, path: '/api/v1/multitenancy/info', error: /login failed: HTTP 404/ },
  ];

  for (const { loginForm, path, error } of routes) {
    const { call } = await connect();
    fake.loginForm = loginForm;
    const patterns = () => call('list_index_patterns', { source: 'dev' });

    // Taken for one, it would leave the source in the tenant that Dashboards prefers.
    fake.blockedPath = path;
    const blocked = await patterns();
    assert.match(blocked.text, error);
    assert.match(blocked.text, /A proxy in front of Dashboards must pass the osd-name header on/);

    fake.blockedPath = undefined;
    const later = await patterns();
    assert.deepEqual(later.json(), ['app-*', 'logs-*'], `login form: ${loginForm}`);
  }
});

test('a login that a proxy in front of Dashboards refuses is not reported as a wrong password', async () => {
  // As oauth2-proxy answers a request that comes without its session.
  const proxy = createWebServer((req, res) => {
    req.resume();
    res.writeHead(401, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise<void>((ready) => proxy.listen(0, '127.0.0.1', ready));
  open.push({ close: async () => void proxy.close() });

  const { port } = proxy.address() as AddressInfo;
  const { call } = await connect({ url: `http://127.0.0.1:${port}` });

  const first = await call('list_index_patterns', { source: 'dev' });
  assert.match(first.text, /a proxy in front of Dashboards asks for a login of its own/);
  assert.doesNotMatch(first.text, /: wrong user name or password/);

  // It can also be a wrong password behind a proxy that removes the header.
  const later = await call('list_index_patterns', { source: 'dev' });
  assert.match(later.text, /rejected before and is not sent again/);
});

test('a challenge in a 401 is no reason to send the password again', async () => {
  // A proxy can put a challenge of its own into an answer of Dashboards, or answer itself.
  const rejected = '{"statusCode":401,"error":"Unauthorized","message":"Authentication Exception"}';
  const outage = '{"statusCode":401,"error":"Unauthorized","message":"No Living connections"}';
  const answers = [
    {
      challenge: 'X-Security-IdP realm="OpenSearch Security"',
      loginForm: true,
      name: 'behind',
      body: rejected,
      error: /wrong user name or password/,
    },
    {
      challenge: 'Negotiate',
      loginForm: true,
      body: '<h1>401</h1>',
      error: /asks for a login of its own/,
    },
    // What Dashboards says in the body still counts, here that it cannot reach the cluster.
    {
      challenge: 'Basic realm="Restricted"',
      loginForm: false,
      name: 'behind',
      body: outage,
      error: /login failed: HTTP 401 .*No Living connections/,
      again: true,
    },
  ];

  for (const { challenge, loginForm, name, body, error, again } of answers) {
    let asked = 0;
    const proxy = createWebServer((req, res) => {
      req.resume();
      if (req.url === '/auth/login' && !loginForm) {
        res.writeHead(404, { 'osd-name': 'behind' }).end('{}');
        return;
      }

      asked++;
      const osdName = name ? { 'osd-name': name } : {};
      res.writeHead(401, { 'www-authenticate': challenge, ...osdName }).end(body);
    });
    await new Promise<void>((ready) => proxy.listen(0, '127.0.0.1', ready));
    open.push({ close: async () => void proxy.close() });

    const { port } = proxy.address() as AddressInfo;
    const { call } = await connect({ url: `http://127.0.0.1:${port}` });
    const patterns = () => call('list_index_patterns', { source: 'dev' });

    assert.match((await patterns()).text, error);
    assert.match((await patterns()).text, again ? error : /rejected before and is not sent again/);
    assert.equal(asked, again ? 2 : 1);
  }
});

test('a 401 that is cut off counts against the password only when its reason arrived', async () => {
  // Every 401 of this server loses its body on the way.
  let asked = 0;
  let loginForm = false;
  let extra: Record<string, string> = {};
  const cutOff = createWebServer((req, res) => {
    const headers = { 'osd-name': 'cut-off', 'content-type': 'application/json' };
    if (req.url === '/auth/login' && !loginForm) {
      res.writeHead(404, headers).end('{}');
      return;
    }

    asked++;
    res.writeHead(401, { ...headers, ...extra });
    res.write('{"statusCode":401,', () => res.destroy());
  });
  await new Promise<void>((ready) => cutOff.listen(0, '127.0.0.1', ready));
  open.push({ close: async () => void cutOff.close() });

  const { port } = cutOff.address() as AddressInfo;
  const { call } = await connect({ url: `http://127.0.0.1:${port}` });
  const patterns = () => call('list_index_patterns', { source: 'dev' });

  // Without a login form the reason is in the body, also where a proxy adds a challenge.
  const withoutReason: Record<string, string>[] = [{}, { 'www-authenticate': 'Negotiate' }];
  for (const header of withoutReason) {
    extra = header;
    assert.match((await patterns()).text, /login failed: HTTP 401/);
  }
  assert.equal(asked, 2);

  // The login form gives it in a header, which is there before the body.
  loginForm = true;
  extra = { 'www-authenticate': 'Authentication Exception' };
  assert.match((await patterns()).text, /wrong user name or password/);
  assert.match((await patterns()).text, /rejected before and is not sent again/);
  assert.equal(asked, 3);
});

test('the login form is tried again at the next login after it was missing once', async () => {
  const { call } = await connect();
  const patterns = () => call('list_index_patterns', { source: 'dev' });

  // Dashboards gets a login form while the server is running.
  fake.loginForm = false;
  await patterns();
  fake.loginForm = true;

  // An answer like this one makes the session log in again.
  fake.clusterError = 'No Living connections';
  await patterns();
  fake.clusterError = undefined;

  const [loginsBefore, seenBefore] = [fake.logins, fake.passwordsSeen];
  await patterns();
  const later = await patterns();

  assert.deepEqual(later.json(), ['app-*', 'logs-*']);
  assert.equal(fake.logins, loginsBefore + 1);
  // With a session the password goes out once, at the login.
  assert.equal(fake.passwordsSeen, seenBefore + 1);
});

test('a password with letters outside ASCII and a colon goes into the header intact', async () => {
  const password = 'zażółć:gęślą-jaźń';
  const { call } = await connect({ env: { PW: password } });
  fake.loginForm = false;
  fake.password = password;

  const result = await call('list_index_patterns', { source: 'dev' });

  assert.equal(result.error, false, result.text);
});

test('a server that is not a Dashboards with the security plugin is not taken for one', async () => {
  const check = async (
    headers: Record<string, string>,
    passwordInHeader: boolean,
    hint: RegExp,
  ) => {
    let sawHeader = false;
    const other = createWebServer((req, res) => {
      sawHeader ||= req.headers.authorization !== undefined;
      res.writeHead(404, headers).end('Not Found');
    });
    await new Promise<void>((ready) => other.listen(0, '127.0.0.1', ready));
    open.push({ close: async () => void other.close() });

    const { port } = other.address() as AddressInfo;
    const { call } = await connect({ url: `http://127.0.0.1:${port}` });
    const result = await call('list_index_patterns', { source: 'dev' });

    assert.match(result.text, /login failed: HTTP 404/);
    assert.match(result.text, /Is this OpenSearch Dashboards with the security plugin\?/);
    assert.match(result.text, hint);
    assert.equal(sawHeader, passwordInHeader);
  };

  // A Dashboards without the plugin has no login form either, so the header is tried there.
  // A Dashboards under another path than the url names answers the same way.
  await check({ 'osd-name': 'plain' }, true, /Check the path in the url of the source/);
  // Any other web server answers 404 too, but without the name of Dashboards.
  await check({}, false, /A proxy in front of Dashboards must pass the osd-name header on/);
});

test('closing the server closes its connections to Dashboards', async () => {
  const own = await startFakeDashboards();
  open.push(own);

  const { call, server } = await connect({ url: own.url });
  await call('list_index_patterns', { source: 'dev' });
  assert.ok((await own.connections()) > 0);

  // Dashboards can ask to keep a connection for two minutes, long enough to outlive it.
  await server.closeClients();

  // The other side hears of a closed connection a moment later.
  for (let waited = 0; waited < 1000 && (await own.connections()) > 0; waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(await own.connections(), 0);
});

test('closing the server does not wait for a login that is under way', async () => {
  // A Dashboards of its own, as it answers the login after the test has ended.
  const slow = await startFakeDashboards();
  open.push(slow);
  slow.delayMs = 800;

  const { call, server } = await connect({ url: slow.url });

  const pending = call('list_index_patterns', { source: 'dev' });
  for (let waited = 0; waited < 1000 && slow.peak === 0; waited += 5) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  const started = Date.now();
  await server.closeClients();
  assert.ok(Date.now() - started < 400);

  const result = await pending;
  assert.ok(result.error);
});

test('the cluster gets a timeout a little under the client timeout', async () => {
  const { call } = await connect();
  await call('search_logs', { ...SEARCH, from: 'now-1h' });

  assert.equal(fake.searches[0]!.body.timeout, '800ms');
});

test('a trace not found on a cluster that answered in part is not a firm no', async () => {
  const { call } = await connect();
  fake.failedShards = 1;

  const result = await call('get_trace', { ...SEARCH, trace_id: 'nope' });

  assert.ok(result.error);
  assert.match(result.text, /No log lines with trace id nope/);
  assert.match(result.text, /incomplete: 1 of 3 shards failed.*may still exist/);
});

test('lines without a usable time value are returned, and paging stops with a note', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1), doc('c', 2)];
  fake.sentinelSortValues = true;

  const page = (await call('search_logs', { ...SEARCH, from: 'now-1h', limit: 2 })).json();

  assert.deepEqual([page.returned, page.next_cursor], [2, null]);
  assert.match(page.note, /paging needs a date field/);
});

test('failed shards are reported in a note instead of passing as a full result', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];
  fake.failedShards = 2;

  const search = (await call('search_logs', { ...SEARCH, from: 'now-1h' })).json();
  assert.match(search.note, /Incomplete result: 2 of 3 shards failed \(failed to create query\)/);

  const trace = (await call('get_trace', { ...SEARCH, trace_id: 't1' })).json();
  assert.match(trace.note, /Incomplete result: 2 of 3 shards failed/);
});

test('a complete result has no note', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0)];

  const result = (await call('search_logs', { ...SEARCH, from: 'now-1h' })).json();
  assert.equal('note' in result, false);
});

test('when the sort value is not a timestamp, the result says that paging is not possible', async () => {
  const { call } = await connect();
  fake.docs = [doc('a', 0), doc('b', 1), doc('c', 2)];
  fake.textSortValues = true;

  const page = (await call('search_logs', { ...SEARCH, from: 'now-1h', limit: 2 })).json();

  assert.deepEqual([page.total, page.returned, page.next_cursor], [3, 2, null]);
  assert.match(page.note, /more lines, but paging needs a date field/);
});

test('a body that stops halfway is reported as a timeout, not as bad JSON', async () => {
  const { call } = await connect();
  fake.stallBody = true;

  const result = await call('list_index_patterns', { source: 'dev' });

  assert.ok(result.error);
  assert.match(result.text, /did not answer within 1000 ms/);
});

test('a failed tool call is also written to the log, with the tool name', async () => {
  const { call } = await connect();

  await call('list_index_patterns', { source: 'dev' });
  assert.deepEqual(logged, [], 'a call that worked logs nothing');

  await call('list_index_patterns', { source: 'prod' });
  assert.deepEqual(logged, [
    "mcp-opensearch-dashboards: list_index_patterns failed: Unknown source 'prod'. Available: dev.",
  ]);
});

test('an unknown source lists the available ones', async () => {
  const { call } = await connect();
  const result = await call('list_index_patterns', { source: 'prod' });

  assert.match(result.text, /Unknown source 'prod'. Available: dev/);
});

test('a query syntax error from the cluster is passed on', async () => {
  const { call } = await connect();
  fake.searchError = { root_cause: [{ reason: 'Failed to parse query [a:(]' }] };

  const result = await call('search_logs', { ...SEARCH, query: 'a:(' });
  assert.ok(result.error);
  assert.match(result.text, /Search error: Failed to parse query/);
});

test('an index pattern that matches no index is an error, not an empty result', async () => {
  const { call } = await connect();
  const result = await call('search_logs', {
    source: 'dev',
    index_pattern: EMPTY_PATTERN,
    from: 'now-1h',
  });

  assert.ok(result.error);
  assert.match(result.text, /No index matches 'missing-\*'/);
});

test('an unknown cursor is rejected before any request', async () => {
  const { call } = await connect();
  const result = await call('search_logs', { ...SEARCH, from: 'now-1h', cursor: 'not-a-cursor' });

  assert.ok(result.error);
  assert.match(result.text, /cursor is unknown or has expired/);
  assert.equal(fake.searches.length, 0);
});

test('missing required arguments are rejected by the input schema', async () => {
  const { call } = await connect();
  const result = await call('search_logs', { source: 'dev' });

  assert.ok(result.error);
});

test('an unreachable server gives a clear error', async () => {
  const stopped = await startFakeDashboards();
  await stopped.close();

  const { call } = await connect({ url: stopped.url });
  const result = await call('list_index_patterns', { source: 'dev' });

  assert.ok(result.error);
  assert.match(result.text, new RegExp(`Could not reach ${stopped.url}`));
});

test('a server slower than timeout_ms gives a timeout error', async () => {
  const { call } = await connect();
  fake.delayMs = 1300;

  const result = await call('list_index_patterns', { source: 'dev' });

  assert.ok(result.error);
  assert.match(result.text, /did not answer within 1000 ms/);
});

test('a redirect is reported with its target instead of being followed', async () => {
  const { call } = await connect();
  fake.redirectTo = 'https://sso.example/login';

  const result = await call('list_index_patterns', { source: 'dev' });

  assert.ok(result.error);
  assert.match(result.text, /redirect to https:\/\/sso\.example\/login/);
});

test('a self-signed certificate is refused unless allow_self_signed is set', async () => {
  const secure = await startFakeDashboards({ tls: true });
  open.push(secure);

  const strict = await connect({ url: secure.url });
  const refused = await strict.call('list_index_patterns', { source: 'dev' });
  assert.ok(refused.error);
  assert.match(refused.text, /Could not reach https:/);

  const relaxed = await connect({ url: secure.url, extra: 'allow_self_signed = true' });
  const accepted = await relaxed.call('list_index_patterns', { source: 'dev' });
  assert.equal(accepted.error, false, accepted.text);
});
