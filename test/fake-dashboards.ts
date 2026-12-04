import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';

export type Doc = Record<string, any>;
export type StoredDoc = { _id: string; _source: Doc };

export type FakeDashboards = {
  url: string;
  logins: number;
  loginAttempts: number;
  /** Answers the next logins with 403, as a temporary block would. */
  forbidLogin: boolean;
  tenants: string[];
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

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

export async function startFakeDashboards(
  options: { tls?: boolean } = {},
): Promise<FakeDashboards> {
  const sessions = new Set<string>();

  const fake: FakeDashboards = {
    url: '',
    logins: 0,
    loginAttempts: 0,
    forbidLogin: false,
    tenants: [],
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
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };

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
      const { username, password } = JSON.parse(text);
      fake.loginAttempts++;
      if (fake.forbidLogin) {
        return send(403, { message: 'Too many requests from this address' });
      }
      if (username !== 'reader' || password !== PASSWORD) {
        return send(401, { message: 'Unauthorized' });
      }

      fake.logins++;
      const id = `sid${fake.logins}`;
      sessions.add(id);
      return send(
        200,
        { username },
        { 'set-cookie': `security_authentication=${id}; Path=/; HttpOnly` },
      );
    }

    const session = /security_authentication=(\w+)/.exec(req.headers.cookie ?? '')?.[1];
    if (!session || !sessions.has(session)) {
      const delay = fake.rejectionDelaysMs.shift() ?? 0;
      await new Promise((resolve) => setTimeout(resolve, delay));

      // Like the security plugin, a rejected session also clears its cookie.
      const clearCookie = 'security_authentication=; Max-Age=0; Path=/';
      return send(401, { message: 'Unauthorized' }, { 'set-cookie': clearCookie });
    }

    if (fake.redirectTo) {
      return send(302, '', { location: fake.redirectTo });
    }

    if (path === '/api/v1/multitenancy/tenant') {
      fake.tenants.push(JSON.parse(text).tenant);
      return send(200, '');
    }

    if (path === '/api/saved_objects/_find') {
      if (fake.stallBody) {
        return stall();
      }

      const titles = ['logs-*', 'app-*', 'logs-*'];
      const saved = titles.map((title) => ({ attributes: { title } }));
      return send(200, { saved_objects: [...saved, { attributes: {} }] });
    }

    if (path === '/api/index_patterns/_fields_for_wildcard') {
      const pattern = new URL(req.url ?? '', 'http://fake').searchParams.get('pattern');
      fake.fieldReads++;
      if (fake.failFields) {
        return send(500, { message: 'An internal server error occurred.' });
      }
      if (pattern === EMPTY_PATTERN || pattern === PARTLY_EMPTY_PATTERN) {
        return send(404, { message: 'No indices match pattern' });
      }

      return send(200, {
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
        return send(403, { message: 'no permissions for [indices:data/read/msearch]' });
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
      return send(200, { responses });
    }

    send(404, { message: 'Not Found' });
  };

  const listener = (req: IncomingMessage, res: import('node:http').ServerResponse) => {
    const send = (status: number, body: unknown, headers: Doc = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const stall = () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"saved_objects": [');
    };

    void handle(req, send, stall);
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
