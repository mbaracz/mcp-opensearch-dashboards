import type { Source } from './config.ts';
import { msearchBody, nextCursor, parsePage, type Page, type Search } from './search.ts';
import { Session } from './session.ts';

const INDEX_PATTERNS_PATH =
  '/api/saved_objects/_find?type=index-pattern&fields=title&per_page=10000';
const MSEARCH_PATH = '/api/console/proxy?path=_msearch&method=GET';
const FIELDS_PATH = '/api/index_patterns/_fields_for_wildcard';
const FIELDS_KEPT_MS = 60_000;

export type Field = {
  name: string;
  type: string;
  /** Whether the cluster can count its values in every index of the pattern. */
  countable: boolean;
  /** Whether it is analysed text in some indices and a countable type in others. */
  partlyText: boolean;
};

type RawField = {
  name?: unknown;
  type?: unknown;
  aggregatable?: unknown;
  esTypes?: unknown;
  subType?: { nested?: unknown };
};

// The Dashboards field types worth a terms aggregation. A geo_point is aggregatable too,
// but not by terms, "conflict" is a field with a different type in each index, and the
// top values of a date are single milliseconds.
const COUNTABLE_TYPES = ['string', 'number', 'boolean', 'ip'];

/**
 * Dashboards calls a field aggregatable when one index can aggregate it. Where another
 * index maps it as text, a terms aggregation fails the shards of that index.
 */
function isCountable(field: RawField): boolean {
  return (
    field.aggregatable === true &&
    // A field inside a nested object is aggregatable, but only under a nested
    // aggregation. A plain one finds no values and calls every line missing.
    field.subType?.nested === undefined &&
    !isTextSomewhere(field) &&
    COUNTABLE_TYPES.includes(String(field.type))
  );
}

function isTextSomewhere(field: RawField): boolean {
  return Array.isArray(field.esTypes) && field.esTypes.includes('text');
}

function isPartlyText(field: RawField): boolean {
  return isTextSomewhere(field) && (field.esTypes as unknown[]).some((type) => type !== 'text');
}

/** The calls mcp-opensearch-dashboards makes to one Dashboards instance. All of them only read. */
export class Dashboards {
  readonly source: Source;
  readonly #session: Session;
  #kept?: { pattern: string; at: number; fields: Field[] };

  constructor(source: Source, env: NodeJS.ProcessEnv = process.env) {
    this.source = source;
    this.#session = new Session(source, env);
  }

  /**
   * The fields of a pattern for a summary, where the last list is kept for a minute:
   * it covers every index of the pattern, and an agent that narrows a summary down
   * would ask for it with each call. list_fields reads a fresh one.
   */
  async fieldsForCounting(pattern: string, signal?: AbortSignal): Promise<Field[]> {
    const kept = this.#kept;
    if (kept?.pattern === pattern && Date.now() - kept.at < FIELDS_KEPT_MS) {
      return kept.fields;
    }

    const fields = await this.fields(pattern, signal);
    this.#kept = { pattern, at: Date.now(), fields };

    return fields;
  }

  /**
   * Fields of the indices behind a pattern, as Dashboards lists them for Discover.
   */
  async fields(pattern: string, signal?: AbortSignal): Promise<Field[]> {
    const path = `${FIELDS_PATH}?pattern=${encodeURIComponent(pattern)}`;
    const body = (await this.#session.request('Reading fields', path, {
      method: 'GET',
      signal,
      notFound: `No index matches '${pattern}'. Use list_index_patterns.`,
    })) as { fields?: RawField[] } | null;

    return (body?.fields ?? [])
      .filter((field) => typeof field.name === 'string')
      .map((field) => ({
        name: field.name as string,
        type: String(field.type ?? 'unknown'),
        countable: isCountable(field),
        partlyText: isPartlyText(field),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async indexPatterns(signal?: AbortSignal): Promise<string[]> {
    const body = (await this.#session.request('Reading index patterns', INDEX_PATTERNS_PATH, {
      method: 'GET',
      signal,
    })) as { saved_objects?: { attributes?: { title?: unknown } }[] } | null;

    const titles = (body?.saved_objects ?? [])
      .map((savedObject) => savedObject.attributes?.title)
      .filter((title) => typeof title === 'string');

    return [...new Set(titles)].sort();
  }

  async search(search: Search, signal?: AbortSignal): Promise<Page> {
    return (await this.searchAll([search], signal))[0]!;
  }

  /**
   * Several searches in one request. The pages come back in the order of the searches.
   */
  async searchAll(searches: Search[], signal?: AbortSignal): Promise<Page[]> {
    const timeoutMs = this.#clusterTimeoutMs();
    const body = await this.#msearch(
      searches.map((search) => msearchBody(search, this.source.time_field, timeoutMs)).join(''),
      signal,
    );

    return searches.map((search, index) => {
      const page = parsePage(body, this.source, search.pattern, index);
      const next = nextCursor(search, page);

      return next ? { ...page, next } : page;
    });
  }

  /**
   * Counts only: the aggregations of the lines that match, without the lines.
   */
  async aggregate(
    pattern: string,
    must: unknown[],
    aggs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Page> {
    const header = { index: pattern };
    const query = {
      size: 0,
      timeout: `${this.#clusterTimeoutMs()}ms`,
      track_total_hits: true,
      query: { bool: { must } },
      // Left out when there is nothing to count, as an empty object proves nothing here.
      ...(Object.keys(aggs).length > 0 ? { aggs } : {}),
    };

    const body = await this.#msearch(
      `${JSON.stringify(header)}\n${JSON.stringify(query)}\n`,
      signal,
    );

    return parsePage(body, this.source, pattern);
  }

  // A little under the client timeout, so the cluster's partial answer still arrives.
  #clusterTimeoutMs(): number {
    return Math.floor(this.source.timeout_ms * 0.8);
  }

  #msearch(body: string, signal?: AbortSignal): Promise<unknown> {
    return this.#session.request('Search', MSEARCH_PATH, {
      method: 'POST',
      body,
      contentType: 'application/x-ndjson',
      signal,
    });
  }

  async close(): Promise<void> {
    await this.#session.close();
  }
}
