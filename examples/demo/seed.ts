import { randomBytes } from 'node:crypto';
import { configFromEnv } from '../../src/config.ts';
import { Session } from '../../src/session.ts';

const INDEX = 'logs-demo';
const READER = 'logs-reader';
const READER_PASSWORD = 'Order-Trace-73!qk';

const MINUTE = 60_000;

const APPS = {
  gateway: { namespace: 'edge', app: 'api-gateway', pod: 'api-gateway-6c9d7f5b8-qk2xz' },
  catalog: { namespace: 'shop', app: 'catalog', pod: 'catalog-84c5d6f7b-t9w2v' },
  checkout: { namespace: 'shop', app: 'checkout', pod: 'checkout-7d9f8c6b5-x2k4p' },
  inventory: { namespace: 'shop', app: 'inventory', pod: 'inventory-5f6b7c8d9-m3n7r' },
  payments: {
    namespace: 'payments',
    app: 'payment-service',
    pod: 'payment-service-7b8c9d6f5-h4j8k',
  },
  fraud: { namespace: 'risk', app: 'fraud-check', pod: 'fraud-check-6d7e8f9a1-p5q6s' },
};
type App = keyof typeof APPS;

const CALLER: Partial<Record<App, App>> = {
  catalog: 'gateway',
  checkout: 'gateway',
  inventory: 'checkout',
  payments: 'checkout',
  fraud: 'payments',
};

type Doc = Record<string, unknown>;
type Step = [offsetMs: number, app: App, level: string, message: string];

const rand = (n: number) => Math.floor(Math.random() * n);
const between = (from: number, to: number) => from + rand(to - from);
const hex = (bytes: number) => randomBytes(bytes).toString('hex');

function line(time: number, app: App, level: string, message: string): Doc {
  const { namespace, app: name, pod } = APPS[app];

  return {
    '@timestamp': new Date(time).toISOString(),
    level,
    message,
    kubernetes: {
      namespace_name: namespace,
      pod_name: pod,
      container_name: name,
      labels: { app: name },
    },
  };
}

function trace(start: number, steps: Step[]): Doc[] {
  const traceId = hex(16);
  const spans = Object.fromEntries(Object.keys(APPS).map((app) => [app, hex(8)]));

  return steps.map(([offset, app, level, message]) => {
    const caller = CALLER[app];

    return {
      ...line(start + offset, app, level, message),
      trace_id: traceId,
      span_id: spans[app],
      parent_span_id: caller && spans[caller],
    };
  });
}

function browse(start: number): Doc[] {
  const page = 1 + rand(20);
  const ms = 20 + rand(80);

  return trace(start, [
    [0, 'gateway', 'INFO', `GET /api/products?page=${page}`],
    [ms - 5, 'catalog', 'INFO', `Listed 24 products for page ${page}`],
    [ms, 'gateway', 'INFO', `GET /api/products?page=${page} 200 in ${ms} ms`],
  ]);
}

function checkout(start: number, order: number, failed: boolean): Doc[] {
  const items = 1 + rand(5);
  const total = (10 + Math.random() * 490).toFixed(2);
  const user = `u-${between(1000, 10_000)}`;

  const begin: Step[] = [
    [0, 'gateway', 'INFO', `POST /api/checkout order=${order} user=${user}`],
    [5, 'checkout', 'INFO', `Checkout started for order ${order}: ${items} items, ${total} EUR`],
    [20, 'inventory', 'INFO', `Reserved ${items} items for order ${order}`],
    [60, 'payments', 'INFO', `Charging ${total} EUR for order ${order}`],
  ];

  if (!failed) {
    const score = (Math.random() * 0.3).toFixed(2);

    return trace(start, [
      ...begin,
      [70, 'fraud', 'INFO', `Order ${order} scored ${score}, allowed`],
      [240, 'payments', 'INFO', `Payment captured for order ${order}`],
      [260, 'checkout', 'INFO', `Order ${order} confirmed`],
      [270, 'gateway', 'INFO', 'POST /api/checkout 200 in 270 ms'],
    ]);
  }

  const noCache = `Cannot score order ${order}: redis-risk.risk.svc:6379 refused the connection`;

  return trace(start, [
    ...begin,
    [65, 'fraud', 'ERROR', noCache],
    [70, 'payments', 'WARN', `fraud-check answered 503 for order ${order}, retry 1 of 2`],
    [1070, 'fraud', 'ERROR', noCache],
    [1075, 'payments', 'WARN', `fraud-check answered 503 for order ${order}, retry 2 of 2`],
    [2075, 'fraud', 'ERROR', noCache],
    [
      2080,
      'payments',
      'ERROR',
      `Declining order ${order}: fraud-check unavailable after 2 retries`,
    ],
    // Read in checkout alone, this looks like a declined card. The trace shows the real cause.
    [2090, 'checkout', 'ERROR', `Checkout failed for order ${order}: payment declined`],
    [2095, 'inventory', 'INFO', `Released ${items} items reserved for order ${order}`],
    [2100, 'gateway', 'WARN', 'POST /api/checkout 502 in 2100 ms'],
  ]);
}

const now = Date.now();
const hourAgo = now - 60 * MINUTE;
const outage = now - 15 * MINUTE;
// Other orders get four digits, so a search for 123 finds only the one in the demo.
const anyOrder = () => between(1000, 10_000);

const docs: Doc[] = [];
for (let i = 0; i < 120; i++) {
  docs.push(...browse(between(hourAgo, now)));
}
for (let i = 0; i < 30; i++) {
  docs.push(...checkout(between(hourAgo, outage - MINUTE), anyOrder(), false));
}
for (const minutes of [2, 5, 12]) {
  docs.push(...checkout(outage + minutes * MINUTE, anyOrder(), true));
}
docs.push(...checkout(now - 6 * MINUTE, 123, true));
for (let time = outage; time < now; time += 30_000) {
  const message = 'Lost the connection to redis-risk.risk.svc:6379, reconnecting in 30 s';
  docs.push(line(time, 'fraud', 'ERROR', message));
}

const env = {
  OSD_MCP_SOURCES: 'http://localhost:5601',
  OSD_MCP_USER: 'admin',
  OSD_MCP_PASSWORD: process.env.OPENSEARCH_INITIAL_ADMIN_PASSWORD || 'Demo-Cluster-48!kq',
};
const session = new Session(configFromEnv(env)!.sources[0]!, env);

function opensearch(method: string, path: string, body?: unknown): Promise<unknown> {
  const proxy = `/api/console/proxy?${new URLSearchParams({ path, method })}`;
  const ndjson = typeof body === 'string';

  return session.request(`${method} ${path}`, proxy, {
    method: 'POST',
    body: ndjson ? body : JSON.stringify(body),
    contentType: ndjson ? 'application/x-ndjson' : 'application/json',
  });
}

try {
  await opensearch('PUT', '_plugins/_security/api/roles/logs_reader', {
    cluster_permissions: ['cluster_composite_ops_ro'],
    index_permissions: [{ index_patterns: ['logs-*'], allowed_actions: ['read'] }],
    tenant_permissions: [
      { tenant_patterns: ['global_tenant'], allowed_actions: ['kibana_all_read'] },
    ],
  });
  await opensearch('PUT', `_plugins/_security/api/internalusers/${READER}`, {
    password: READER_PASSWORD,
    // Without kibana_user, Dashboards does not let the user read the index patterns.
    opendistro_security_roles: ['kibana_user', 'logs_reader'],
  });

  await opensearch('DELETE', `${INDEX}?ignore_unavailable=true`);

  const lines = docs.map((doc) => `{"index":{}}\n${JSON.stringify(doc)}\n`).join('');
  const bulk = (await opensearch('POST', `${INDEX}/_bulk?refresh=true`, lines)) as {
    errors?: boolean;
  };
  if (bulk.errors !== false) {
    throw new Error(`Some lines were not indexed: ${JSON.stringify(bulk).slice(0, 500)}`);
  }

  await session.request(
    'Saving the index pattern',
    '/api/saved_objects/index-pattern/logs?overwrite=true',
    {
      method: 'POST',
      body: JSON.stringify({ attributes: { title: 'logs-*', timeFieldName: '@timestamp' } }),
      contentType: 'application/json',
    },
  );
} finally {
  await session.close();
}

console.log(`${docs.length} log lines from the last hour are in ${INDEX}.`);
console.log(
  `${READER} (password ${READER_PASSWORD}) can read logs-*, ` +
    'but cannot write to it or read other indices.',
);
