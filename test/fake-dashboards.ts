import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';

export type Doc = Record<string, any>;
export type StoredDoc = { _id: string; _source: Doc };

export type FakeDashboards = {
  url: string;
  /** The password of the user "reader". */
  password: string;
  /**
   * Whether there is a form to post the password to. Without one, as with SAML or OpenID
   * Connect, the password is only taken in a header.
   */
  loginForm: boolean;
  /** Whether Dashboards has tenants. Without them it hands a tenant header on to the cluster. */
  multitenancy: boolean;
  /** Whether Dashboards picks the global tenant when left alone. The stock one picks the private. */
  prefersGlobalTenant: boolean;
  /**
   * Whether Dashboards keeps the saved objects of all tenants in one index. It then cannot
   * take the name of any tenant next to a session cookie.
   */
  aggregationView: boolean;
  /**
   * Whether the private tenant is switched on. Dashboards 1 runs the requests for one that
   * is switched off in the global tenant, without a word.
   */
  privateTenant: boolean;

  /** Logins through the form that worked. */
  logins: number;
  /** Times Dashboards had a password checked, from the form or from a header, right or wrong. */
  passwordsSeen: number;
  /** Answers the next logins with 403, as a temporary block would. */
  forbidLogin: boolean;
  /** What goes wrong when Dashboards asks the cluster, such as "No Living connections". */
  clusterError?: string;
  /** A path that a proxy in front of Dashboards answers itself, with a 404 of its own. */
  blockedPath?: string;
  /** What such a proxy does with that path instead: it redirects, or cuts the connection. */
  blockedWith?: 'redirect' | 'reset';
  /** Whether such a proxy takes the reason out of every 401 that Dashboards gives. */
  hidesReasons: boolean;
  /** The tenants that sessions selected with the tenant route. */
  selectedTenants: string[];
  /**
   * The tenant in which Dashboards ran every request that got past the login, under the
   * name that the cluster knows it by. The global one is the empty text.
   */
  clusterTenants: string[];
  /**
   * The tenant that every such request named in its header, if any. Dashboards asks the
   * cluster about the user under that name before it runs the request.
   */
  namedTenants: (string | undefined)[];
  /** Requests that sent a cookie back although there is no login form. */
  cookiesWithoutForm: number;
  /**
   * How many of the next requests that name the global tenant the cluster refuses, as it
   * does now and then while another request of the same user is under way.
   */
  refusalsOfNamedTenant: number;
  /** The most requests that were open at the same time. */
  peak: number;
  searches: { index: string; body: Doc }[];

  docs: StoredDoc[];
  searchError?: Doc;
  forbidSearch: boolean;
  redirectTo?: string;
  delayMs: number;
  /** Delays of the next rejected-session answers, in order. */
  rejectionDelaysMs: number[];
  /** Shards reported as failed by every search. */
  failedShards: number;
  /** The place in `searches` of the only search that reports them. Every search when unset. */
  failedShardsOnlyAt?: number;
  /** The doc_count_error_upper_bound of every terms aggregation. */
  countError: number;
  /** Answers searches as a cluster that ran out of time does, with what it had. */
  timedOut: boolean;
  /** How often the field list of a pattern was read. */
  fieldReads: number;
  /** Answers the field list, and nothing else, with a server error. */
  failFields: boolean;
  /** Answers searches with a sort value that is not a timestamp. */
  textSortValues: boolean;
  /** Answers searches with the sort value of a document that lacks the time field. */
  sentinelSortValues: boolean;
  /** Starts the index pattern answer and never finishes it. */
  stallBody: boolean;

  expireSessions(): void;
  /** Connections that clients still hold open. */
  connections(): Promise<number>;
  close(): Promise<void>;
};

export const PASSWORD = 's3cret';
export const EMPTY_PATTERN = 'missing-*';
/** Search reads it, but Dashboards refuses its field list, because one part matches no index. */
export const PARTLY_EMPTY_PATTERN = 'logs-*,missing-*';

// [name, type, types in the indices]. The namespace is analysed text with a .keyword
// subfield, as dynamic mapping makes it. mixed.level is a keyword in one index and
// such a text field in another, and severity a keyword in one and a number in another.
// trace.id comes without its types, as from a Dashboards that does not send them.
// level is a second place for the level, as an index of another shipper has it.
const FIELDS: [string, string, string[] | undefined][] = [
  ['trace.id', 'string', undefined],
  ['@timestamp', 'date', ['date']],
  ['log.level', 'string', ['keyword']],
  ['message', 'string', ['text']],
  ['kubernetes.namespace_name', 'string', ['text']],
  ['kubernetes.namespace_name.keyword', 'string', ['keyword']],
  ['kubernetes.labels.app', 'string', ['keyword']],
  ['http.response.status_code', 'number', ['long']],
  ['mixed.level', 'string', ['keyword', 'text']],
  ['mixed.level.keyword', 'string', ['keyword']],
  ['severity', 'conflict', ['keyword', 'long']],
  ['level', 'string', ['keyword']],
  ['client.geo.location', 'geo_point', ['geo_point']],
  ['host.name', 'string', ['keyword']],
  ['items.sku', 'string', ['keyword']],
  ['event.created', 'date', ['date']],
];

// A keyword inside a nested object, which only a nested aggregation can read.
const NESTED = ['items.sku'];

// A keyword field mapped with doc_values off, which no aggregation can read.
const NOT_AGGREGATABLE = ['host.name'];

const isMixed = (field: string) =>
  esTypesOf(field).includes('text') && esTypesOf(field).includes('keyword');
const inKeywordIndex = (source: Doc) => source.mixed?.index === 'keyword';
const esTypesOf = (field: string) => FIELDS.find(([name]) => name === field)?.[2] ?? [];

// The index patterns of the two tenants that every user has, under the names that the
// cluster knows them by. The global one has none.
const PATTERNS: Record<string, string[]> = {
  '': ['logs-*', 'app-*', 'logs-*'],
  __user__: ['private-*'],
};

// Dashboards also sets a session cookie for a request that brought its user name and
// password in a header. The fake is as strict as Dashboards with OpenID Connect, which
// does not take that cookie when it comes back alone.
const COOKIE_FOR_HEADER = {
  'set-cookie': 'security_authentication=Fe26.2**fake; Path=/; HttpOnly',
};

const NOT_FOUND = { statusCode: 404, error: 'Not Found', message: 'Not Found' };
const unauthorized = (message: string) => ({ statusCode: 401, error: 'Unauthorized', message });

// What OpenSearch's answer to a wrong password comes to in Dashboards.
const REJECTED = 'Authentication Exception';

// How the cluster refuses a tenant it does not know. A directory account has many roles,
// so the tenant comes late in the message.
const BACKEND_ROLES = Array.from({ length: 30 }, (_, i) => `team-${i}`).join(', ');
const TENANT_REFUSED = {
  statusCode: 403,
  error: 'Forbidden',
  message:
    'no permissions for [indices:data/read/search] and ' +
    `User [name=reader, backend_roles=[${BACKEND_ROLES}], requestedTenant=global]: security_exception`,
};

// The password is the one the session was opened with. The cluster checks it with every request.
type FakeSession = { tenant?: string; password: string };

const SERVER_ERROR = {
  statusCode: 500,
  error: 'Internal Server Error',
  message: 'An internal server error occurred.',
};

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

export async function startFakeDashboards(
  options: { tls?: boolean } = {},
): Promise<FakeDashboards> {
  const sessions = new Map<string, FakeSession>();

  const fake: FakeDashboards = {
    url: '',
    password: PASSWORD,
    loginForm: true,
    multitenancy: true,
    prefersGlobalTenant: false,
    aggregationView: false,
    privateTenant: true,
    logins: 0,
    passwordsSeen: 0,
    forbidLogin: false,
    hidesReasons: false,
    selectedTenants: [],
    clusterTenants: [],
    namedTenants: [],
    cookiesWithoutForm: 0,
    refusalsOfNamedTenant: 0,
    peak: 0,
    searches: [],
    docs: [],
    forbidSearch: false,
    delayMs: 0,
    rejectionDelaysMs: [],
    failedShards: 0,
    countError: 0,
    timedOut: false,
    fieldReads: 0,
    failFields: false,
    textSortValues: false,
    sentinelSortValues: false,
    stallBody: false,
    expireSessions: () => sessions.clear(),
    connections: () => new Promise((resolve) => server.getConnections((_, open) => resolve(open))),
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };

  /**
   * The tenant in which Dashboards runs a request, given the one that the request names
   * and its session. As measured on Dashboards 1.3, 2.18 and 3.10.
   */
  const tenantAskedFor = (named: string | undefined, session: FakeSession | undefined) => {
    // Without multitenancy the name reaches the cluster as it is.
    if (!fake.multitenancy) {
      return named ?? '';
    }

    // Left alone, Dashboards picks the tenant it prefers, unless the session selected another.
    const preferred = fake.prefersGlobalTenant ? '' : '__user__';
    const fromSession = session?.tenant ?? preferred;
    const fromName = named === 'global' ? '' : '__user__';

    const tenant = named ? fromName : fromSession;

    return tenant === '__user__' && !fake.privateTenant ? '' : tenant;
  };

  let open = 0;

  const handle = async (
    req: IncomingMessage,
    send: (status: number, body: unknown, headers?: Doc) => void,
    stall: () => void,
  ) => {
    const text = await readBody(req);
    const path = (req.url ?? '').split('?')[0];

    if (fake.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, fake.delayMs));
    }

    if (req.method === 'POST' && !req.headers['osd-xsrf']) {
      return send(400, { message: 'Request must contain a osd-xsrf header.' });
    }

    if (path === '/auth/login') {
      if (!fake.loginForm) {
        return send(404, NOT_FOUND);
      }

      const { username, password } = JSON.parse(text);
      fake.passwordsSeen++;
      if (fake.forbidLogin) {
        return send(
          403,
          fake.hidesReasons ? '' : { message: 'Too many requests from this address' },
        );
      }

      // The form says why in a header. Its body is the same whatever went wrong.
      const isRight = username === 'reader' && password === fake.password;
      const failure = fake.clusterError ?? (isRight ? undefined : REJECTED);
      if (failure) {
        const reason = fake.hidesReasons ? {} : { 'www-authenticate': failure };
        return send(401, unauthorized('Unauthorized'), reason);
      }

      fake.logins++;
      const id = `sid${fake.logins}`;
      sessions.set(id, { password });
      return send(
        200,
        { username },
        { 'set-cookie': `security_authentication=${id}; Path=/; HttpOnly` },
      );
    }

    if (!fake.loginForm && req.headers.cookie) {
      fake.cookiesWithoutForm++;
    }

    // A request is let in by the user name and password in its header, or by the cookie
    // of a session that the form opened.
    const { authorization } = req.headers;
    let session: FakeSession | undefined;

    if (authorization !== undefined) {
      fake.passwordsSeen++;

      // Dashboards has the cluster check the password of every such request.
      const isRight =
        authorization === `Basic ${Buffer.from(`reader:${fake.password}`).toString('base64')}`;
      const failure = fake.clusterError ?? (isRight ? undefined : REJECTED);
      if (failure) {
        return send(401, fake.hidesReasons ? 'Authorization Required' : unauthorized(failure));
      }
    } else {
      const id = /security_authentication=(\w+)/.exec(req.headers.cookie ?? '')?.[1];
      session = fake.loginForm && id !== undefined ? sessions.get(id) : undefined;

      if (!session) {
        const delay = fake.rejectionDelaysMs.shift() ?? 0;
        await new Promise((resolve) => setTimeout(resolve, delay));

        // Like the security plugin, a rejected session also clears its cookie.
        const clearCookie = 'security_authentication=; Max-Age=0; Path=/';
        return send(401, { message: 'Unauthorized' }, { 'set-cookie': clearCookie });
      }

      // The session is still good, but Dashboards cannot ask the cluster about its user.
      if (fake.clusterError) {
        return send(401, unauthorized('Authentication required'));
      }

      // The cluster rejects the password of the session, which was changed since the login.
      // Without multitenancy, Dashboards 2 and 3 answer that with a 500.
      if (session.password !== fake.password) {
        fake.passwordsSeen++;

        return fake.multitenancy
          ? send(401, unauthorized('Authentication required'))
          : send(500, SERVER_ERROR);
      }
    }

    const reply = (status: number, body: unknown, headers: Doc = {}) =>
      send(status, body, { ...(authorization === undefined ? {} : COOKIE_FOR_HEADER), ...headers });

    // A route that does not check its query takes the tenant from there too.
    const query = new URL(req.url ?? '', 'http://fake').searchParams;
    const namedInHeader = req.headers.securitytenant as string | undefined;
    const named = query.get('security_tenant') ?? namedInHeader;

    // Next to a session cookie, Dashboards 2 and 3 cannot take a name that they turn into
    // another one for the cluster: "global" always, and any name with the aggregation view.
    const turnsNameIntoAnother = namedInHeader === 'global' || fake.aggregationView;
    if (fake.multitenancy && session && namedInHeader !== undefined && turnsNameIntoAnother) {
      return reply(500, SERVER_ERROR);
    }

    const tenant = tenantAskedFor(named, session);
    fake.clusterTenants.push(tenant);
    fake.namedTenants.push(namedInHeader);

    if (fake.redirectTo) {
      return reply(302, '', { location: fake.redirectTo });
    }

    if (path === '/api/v1/auth/authinfo') {
      // The cluster's own answer, which names the tenant that Dashboards asked it for.
      return reply(200, { user_name: 'reader', user_requested_tenant: tenant });
    }

    if (path === '/api/v1/multitenancy/info') {
      return fake.multitenancy ? reply(200, { multitenancy_enabled: true }) : reply(404, NOT_FOUND);
    }

    if (path === '/api/v1/multitenancy/tenant') {
      if (!fake.multitenancy) {
        return reply(404, NOT_FOUND);
      }
      // The tenant is kept in the session, and a header request has none.
      if (!session) {
        return reply(400, { statusCode: 400, error: 'Bad Request', message: 'Invalid cookie' });
      }

      session.tenant = JSON.parse(text).tenant as string;
      fake.selectedTenants.push(session.tenant);
      return reply(200, '');
    }

    if (path === '/api/saved_objects/_find') {
      if (fake.stallBody) {
        return stall();
      }
      // This route checks its query, so the tenant cannot be named there.
      if (query.has('security_tenant')) {
        const message = '[request query.security_tenant]: definition for this key is missing';
        return reply(400, { statusCode: 400, error: 'Bad Request', message });
      }

      const namesGlobal = fake.multitenancy && namedInHeader === 'global';

      if (namesGlobal && fake.refusalsOfNamedTenant > 0) {
        fake.refusalsOfNamedTenant--;
        return reply(403, TENANT_REFUSED);
      }

      // Without multitenancy "global" gets here as it is, and that is no tenant.
      const patterns = PATTERNS[tenant];
      if (!patterns) {
        return reply(403, TENANT_REFUSED);
      }

      const saved = patterns.map((title) => ({ attributes: { title } }));
      return reply(200, { saved_objects: [...saved, { attributes: {} }] });
    }

    if (path === '/api/index_patterns/_fields_for_wildcard') {
      const pattern = new URL(req.url ?? '', 'http://fake').searchParams.get('pattern');
      fake.fieldReads++;
      if (fake.failFields) {
        return reply(500, { message: 'An internal server error occurred.' });
      }
      if (pattern === EMPTY_PATTERN || pattern === PARTLY_EMPTY_PATTERN) {
        return reply(404, { message: 'No indices match pattern' });
      }

      return reply(200, {
        // Like Dashboards: aggregatable when one index can aggregate the field.
        fields: FIELDS.map(([name, type, esTypes]) => ({
          name,
          type,
          esTypes,
          searchable: true,
          ...(NESTED.includes(name) ? { subType: { nested: { path: 'items' } } } : {}),
          aggregatable:
            !NOT_AGGREGATABLE.includes(name) &&
            (!esTypes || esTypes.some((esType) => esType !== 'text')),
        })),
      });
    }

    if (path === '/api/console/proxy') {
      if (fake.forbidSearch) {
        return reply(403, { message: 'no permissions for [indices:data/read/msearch]' });
      }

      // One header line and one body line per search.
      const lines = text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Doc);
      const responses: Doc[] = [];
      for (let i = 0; i < lines.length; i += 2) {
        const header = lines[i]!;
        const body = lines[i + 1]!;
        fake.searches.push({ index: header.index, body });
        responses.push(search(fake, header.index, body));
      }
      return reply(200, { responses });
    }

    reply(404, NOT_FOUND);
  };

  const listener = (req: IncomingMessage, res: import('node:http').ServerResponse) => {
    if (fake.blockedPath !== undefined && req.url?.startsWith(fake.blockedPath)) {
      req.resume();

      if (fake.blockedWith === 'reset') {
        res.destroy();
      } else if (fake.blockedWith === 'redirect') {
        res.writeHead(302, { location: '/login' }).end();
      } else {
        res.writeHead(404, { 'content-type': 'text/html' }).end('<h1>404 Not Found</h1>');
      }
      return;
    }

    // Dashboards puts its name into every answer.
    const send = (status: number, body: unknown, headers: Doc = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', 'osd-name': 'fake', ...headers });
      res.end(JSON.stringify(body));
    };
    const stall = () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"saved_objects": [');
    };

    open++;
    fake.peak = Math.max(fake.peak, open);
    void handle(req, send, stall).finally(() => open--);
  };

  const server: Server = options.tls
    ? createHttpsServer(
        { key: fixture('self-signed.key'), cert: fixture('self-signed.crt') },
        listener,
      )
    : createHttpServer(listener);

  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));

  const { port } = server.address() as AddressInfo;
  fake.url = `${options.tls ? 'https' : 'http'}://127.0.0.1:${port}`;

  return fake;
}

/**
 * Evaluates the parts of a search that the server's paging and trace lookup rely on:
 * epoch_millis ranges, match_phrase, ids, must_not ids, sort order and size.
 * query_string and date-math ranges are recorded but match everything.
 * Aggregations: min, max, terms, missing, and auto_date_histogram in one-minute
 * buckets. Like a cluster, they fail on a field of the wrong type. A document with
 * `mixed.index: "keyword"` lives in the index that maps mixed.level as a keyword,
 * so it has no mixed.level.keyword.
 */
function search(fake: FakeDashboards, index: string, body: Doc): Doc {
  if (fake.searchError) {
    return { error: fake.searchError, status: 400 };
  }

  if (index === EMPTY_PATTERN) {
    return { _shards: { total: 0 }, hits: { total: { value: 0 }, hits: [] }, status: 200 };
  }

  // A search that asks for no lines is one for counts, with or without aggregations.
  const countsOnly = body.size === 0;
  const timeField = countsOnly
    ? (body.aggs?.first?.min.field ?? '@timestamp')
    : Object.keys(body.sort[0])[0]!;
  const millis = (doc: StoredDoc) => Date.parse(doc._source[timeField]);

  const excluded = new Set<string>(
    (body.query.bool.must_not ?? []).flatMap((clause: Doc) => clause.ids?.values ?? []),
  );

  const filtered = fake.docs
    .filter((doc) => !excluded.has(doc._id))
    .filter((doc) =>
      body.query.bool.must.every((clause: Doc) => matches(doc, clause, millis(doc))),
    );

  const failsHere =
    fake.failedShardsOnlyAt === undefined || fake.failedShardsOnlyAt === fake.searches.length - 1;
  const failed = failsHere ? fake.failedShards : 0;
  const shards = {
    total: 3,
    failed,
    failures: failed ? [{ reason: { reason: 'failed to create query' } }] : [],
  };

  if (countsOnly) {
    const sources = filtered.map((doc) => doc._source);
    const aggregations = aggregate(fake, sources, body.aggs ?? {}, millis);

    if (typeof aggregations === 'string') {
      return { error: { reason: aggregations }, status: 400 };
    }

    return {
      timed_out: fake.timedOut,
      _shards: shards,
      hits: { total: { value: filtered.length, relation: 'eq' }, hits: [] },
      aggregations,
      status: 200,
    };
  }

  const ascending = body.sort[0][timeField].order === 'asc';
  const matching = filtered.sort((a, b) =>
    ascending ? millis(a) - millis(b) : millis(b) - millis(a),
  );

  const hits = matching.slice(0, body.size).map((doc) => ({
    _index: 'logs-2026.11.25',
    _id: doc._id,
    _source: doc._source,
    sort: [sortValue(fake, millis(doc))],
  }));

  return {
    _shards: shards,
    hits: { total: { value: matching.length, relation: 'eq' }, hits },
    status: 200,
  };
}

/**
 * The aggregations, or the reason why the cluster refuses one of them.
 */
function aggregate(
  fake: FakeDashboards,
  sources: Doc[],
  aggs: Doc,
  millis: (doc: StoredDoc) => number,
): Doc | string {
  // A document without the time field is in no time aggregation.
  const times = sources
    .map((source) => millis({ _id: '', _source: source }))
    .filter((time) => !Number.isNaN(time));

  const result: Doc = {};

  for (const [name, agg] of Object.entries(aggs) as [string, Doc][]) {
    const refusal = whyRefused(agg);
    if (refusal) {
      return refusal;
    }

    if (agg.missing) {
      result[name] = missing(sources, agg.missing.field);
    } else if (agg.min) {
      result[name] = timeValue(times, Math.min);
    } else if (agg.max) {
      result[name] = timeValue(times, Math.max);
    } else if (agg.auto_date_histogram) {
      result[name] = histogram(times);
    } else if (agg.terms) {
      result[name] = terms(fake, sources, agg.terms);
    }
  }

  return result;
}

/**
 * The error of a cluster for an aggregation on a field of the wrong type.
 */
function whyRefused(agg: Doc): string | undefined {
  const kind = Object.keys(agg)[0]!;
  const { field } = agg[kind] as { field: string };
  const esTypes = esTypesOf(field);

  const needsDate = !agg.terms && !agg.missing;
  if (needsDate && esTypes.some((esType) => esType !== 'date')) {
    return `Field [${field}] of type [${esTypes[0]}] is not supported for aggregation [${kind}]`;
  }

  if (agg.terms && esTypes.includes('long') && esTypes.length > 1) {
    return `Failed to reduce: field [${field}] has the types [${esTypes.join(', ')}]`;
  }

  if (agg.terms && (esTypes.includes('geo_point') || NOT_AGGREGATABLE.includes(field))) {
    return `Field [${field}] cannot be aggregated by terms`;
  }

  if (esTypes.includes('text')) {
    return (
      'Text fields are not optimised for operations that require per-document field data. ' +
      `Use a keyword field instead of [${field}].`
    );
  }

  return undefined;
}

/**
 * The value a field has for counting. A .keyword subfield has the value of its parent.
 */
function valueOf(source: Doc, field: string): unknown {
  const parent = field.replace(/\.keyword$/, '');
  const isSubfield = parent !== field;

  if (isSubfield && isMixed(parent) && inKeywordIndex(source)) {
    return undefined;
  }

  return parent.split('.').reduce((node: any, key) => node?.[key], source);
}

function missing(sources: Doc[], field: string): Doc {
  const without = sources.filter((source) => valueOf(source, field) === undefined);

  return { doc_count: without.length };
}

function timeValue(times: number[], pick: (...values: number[]) => number): Doc {
  if (times.length === 0) {
    return { value: null };
  }

  const value = pick(...times);

  return { value, value_as_string: iso(value) };
}

function histogram(times: number[]): Doc {
  const counts = new Map<number, number>();

  for (const time of times) {
    const minute = Math.floor(time / 60_000) * 60_000;
    counts.set(minute, (counts.get(minute) ?? 0) + 1);
  }

  const buckets = [...counts.entries()]
    .sort(([earlier], [later]) => earlier - later)
    .map(([key, doc_count]) => ({ key_as_string: iso(key), key, doc_count }));

  return { buckets, interval: '1m' };
}

function terms(fake: FakeDashboards, sources: Doc[], request: Doc): Doc {
  const counts = new Map<unknown, number>();

  for (const source of sources) {
    const value = valueOf(source, request.field);
    if (value !== undefined) {
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
  }

  const mostCommonFirst = [...counts.entries()].sort(([, a], [, b]) => b - a);
  const kept = mostCommonFirst.slice(0, request.size);
  const rest = mostCommonFirst.slice(request.size);

  return {
    doc_count_error_upper_bound: fake.countError,
    sum_other_doc_count: rest.reduce((sum, [, count]) => sum + count, 0),
    buckets: kept.map(([key, doc_count]) => ({ key, doc_count })),
  };
}

const iso = (millis: number) => new Date(millis).toISOString();

function sortValue(fake: FakeDashboards, millis: number): unknown {
  if (fake.textSortValues) {
    return 'not-a-timestamp';
  }

  return fake.sentinelSortValues ? -9223372036854775808 : millis;
}

function matches(doc: StoredDoc, clause: Doc, millis: number): boolean {
  if (clause.bool?.should) {
    return clause.bool.should.some((option: Doc) => matches(doc, option, millis));
  }

  if (clause.match_phrase) {
    const [[field, value]] = Object.entries(clause.match_phrase) as [[string, string]];
    const actual = field.split('.').reduce((node: any, key) => node?.[key], doc._source);
    return actual === value;
  }

  if (clause.ids) {
    return clause.ids.values.includes(doc._id);
  }

  const bounds = clause.range && (Object.values(clause.range)[0] as Doc);
  if (bounds?.format === 'epoch_millis') {
    return (
      (bounds.gt === undefined || millis > bounds.gt) &&
      (bounds.gte === undefined || millis >= bounds.gte) &&
      (bounds.lte === undefined || millis <= bounds.lte)
    );
  }

  return true;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks).toString('utf8');
}
