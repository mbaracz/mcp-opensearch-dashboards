import type { Source } from './config.ts';
import type { Dashboards, Field } from './dashboards.ts';
import { DashboardsError, NotFoundError } from './errors.ts';
import {
  DEFAULT_SEARCH,
  DEFAULT_TRACE,
  MAX_LINES,
  type GetTraceArgs,
  type ListFieldsArgs,
  type SearchLogsArgs,
  type SummarizeLogsArgs,
} from './inputs.ts';
import { fitResult, pageCounts, type CursorStore } from './paging.ts';
import { timeRange, type Search } from './search.ts';
import { countableField, parseSummary, summaryAggs, type TopValues } from './summary.ts';
import { groupTrace, toLine } from './trace.ts';

const MAX_FIELDS = 300;

// The parts of a log line that summarize_logs counts when it is not told which fields to count.
const SUMMARY_PARTS = ['level', 'namespace', 'app'] as const;

export function describeSource(source: Source) {
  return {
    name: source.name,
    url: source.url,
    tenant: source.tenant,
    user: source.user,
  };
}

export async function listFields(
  dashboards: Dashboards,
  args: ListFieldsArgs,
  signal: AbortSignal,
) {
  const all = await dashboards.fields(args.index_pattern, signal);
  const names = new Set(all.map((field) => field.name));

  // Which of the configured candidates this index really has, per part of a log line.
  const lineFields: Record<string, string> = { time: dashboards.source.time_field };
  for (const [part, candidates] of Object.entries(dashboards.source.fields)) {
    const present = candidates.find((candidate) => names.has(candidate));
    if (present) {
      lineFields[part] = present;
    }
  }

  const wanted = args.contains?.trim().toLowerCase();
  const matching = wanted ? all.filter((field) => field.name.toLowerCase().includes(wanted)) : all;
  const fields = matching.slice(0, MAX_FIELDS).map(({ name, type }) => ({ name, type }));

  return {
    line_fields: lineFields,
    total: matching.length,
    returned: fields.length,
    ...(fields.length < matching.length
      ? { note: `Only the first ${MAX_FIELDS} fields are listed. Narrow with "contains".` }
      : {}),
    fields,
  };
}

type Filter = { query?: string; from?: string; to?: string };

/**
 * The query and the time range as search clauses. Refuses a search with neither:
 * the whole index is too much for an agent to read, and for the cluster to count.
 * That is no limit on cost. A summary counts every line that matches, however many.
 */
function filterClauses(timeField: string, args: Filter) {
  const typed = args.query?.trim();
  const query = typed === '*' || typed === '*:*' ? '' : typed;
  const hasTimeRange = args.from !== undefined || args.to !== undefined;

  if (!query && !hasTimeRange) {
    throw new DashboardsError(
      'Give a query, a time range (from / to), or both. The whole index is too much.',
    );
  }

  const must = timeRange(timeField, args.from, args.to);
  if (query) {
    must.push({ query_string: { query, analyze_wildcard: true } });
  }

  return { query, must, hasTimeRange };
}

export async function summarizeLogs(
  dashboards: Dashboards,
  args: SummarizeLogsArgs,
  signal: AbortSignal,
) {
  const { time_field, fields: candidates } = dashboards.source;
  const { must, hasTimeRange } = filterClauses(time_field, args);

  // Dashboards refuses the field list of a pattern that search reads, for one when a
  // part of a comma pattern matches no index. The total needs no field list.
  let fields: Field[] = [];
  let unread: string | undefined;
  try {
    fields = await dashboards.fieldsForCounting(args.index_pattern, signal);
  } catch (e) {
    if (!(e instanceof NotFoundError)) {
      throw e;
    }
    unread = args.index_pattern;
  }

  // min, max and a date histogram fail the whole search on a field that is not a date,
  // and a range on such a field compares text, which counts the wrong lines.
  // A time field that no index has is left to the cluster, as in search_logs: a range
  // on it matches nothing.
  const timeType = fields.find((field) => field.name === time_field)?.type;
  const hasDates = timeType === 'date';
  const notDates =
    timeType === 'conflict'
      ? `${time_field} is a date in some indices of ${args.index_pattern} and another type ` +
        'in others. Use an index pattern that covers only the indices where it is a date'
      : `${time_field} is not a date field in ${args.index_pattern}`;

  if (timeType !== undefined && !hasDates && hasTimeRange) {
    throw new DashboardsError(
      `The time range cannot be applied: ${notDates}. A summary with a query only still works.`,
    );
  }

  // The fields to count, each under the name of the result group it is for. A part of
  // a log line has one per candidate field, and the best one is picked from the answer.
  const counts: { name: string; field: string }[] = [];
  const uncountable = new Set<string>();
  // Per part, the candidates before the first countable one that the index has all the same.
  const uncountedBefore = new Map<string, string[]>();
  const notes: string[] = [];

  if (args.top_fields) {
    for (const name of new Set(args.top_fields)) {
      const field = countableField(fields, name);
      const same = counts.find((count) => count.field === field);

      if (field === undefined) {
        uncountable.add(name);
      } else if (!same) {
        counts.push({ name, field });
      } else if (same.name !== name) {
        notes.push(`${name} is the same field as ${same.name} and is listed there.`);
      }
    }
  } else {
    for (const part of SUMMARY_PARTS) {
      const countable = candidates[part]
        .map((candidate) => countableField(fields, candidate))
        .filter((field) => field !== undefined);

      if (countable.length === 0) {
        uncountable.add(`${part} (looked in ${candidates[part].join(', ')})`);
        continue;
      }

      // search_logs still shows such a field where a line has it.
      const firstCounted = candidates[part].findIndex(
        (candidate) => countableField(fields, candidate) !== undefined,
      );
      const skipped = candidates[part]
        .slice(0, firstCounted)
        .filter((candidate) => fields.some((field) => field.name === candidate));
      if (skipped.length > 0) {
        uncountedBefore.set(part, skipped);
      }
      for (const field of new Set(countable)) {
        counts.push({ name: part, field });
      }
    }
  }

  // Two parts configured to the same field share one aggregation.
  const counted = [...new Set(counts.map((count) => count.field))];
  const page = await dashboards.aggregate(
    args.index_pattern,
    must,
    summaryAggs(hasDates ? time_field : undefined, counted),
    signal,
  );
  const { top, ...summary } = parseSummary(page.aggregations, counted);

  if (page.incomplete) {
    notes.push(`Incomplete result: ${page.incomplete}.`);
  }
  if (unread !== undefined) {
    notes.push(
      `Only the total: Dashboards gave no field list for ${unread}. Either a part of the ` +
        'pattern matches no index, and each part can be summarized on its own, or the ' +
        'account may search the indices but not read their fields.',
    );
  } else if (!hasDates) {
    const why =
      timeType === undefined
        ? `no index of ${args.index_pattern} has the field ${time_field}` +
          (hasTimeRange ? ', so the time range matches no line' : '')
        : notDates;
    notes.push(`No time span and no histogram: ${why}.`);
  }
  if (unread === undefined && uncountable.size > 0) {
    notes.push(
      `Not counted: ${[...uncountable].join(', ')}. Only fields that the index pattern ` +
        'has and the cluster can aggregate are counted, and not dates, objects, nested ' +
        'fields, geo points, fields whose type differs between indices, or analysed text ' +
        'without a .keyword subfield.',
    );
  }

  // The total counts every match. The histogram only has the lines with a time.
  const inHistogram = summary.histogram?.counts.reduce((sum, { count }) => sum + count, 0) ?? 0;
  if (hasDates && inHistogram < page.total && !page.incomplete) {
    notes.push(
      `${page.total - inHistogram} of the lines have no ${time_field} and are not in the histogram.`,
    );
  }

  const topByName: [string, Omit<TopValues, 'approximate'>][] = [];
  const approximate: string[] = [];

  for (const name of new Set(counts.map((count) => count.name))) {
    // search_logs reads the first candidate each line has, and a count takes one field.
    // The first candidate that most matching lines have is what search_logs shows for
    // most of them. Where no candidate has most lines, the one that the fewest lack.
    const ofName = counts
      .filter((count) => count.name === name)
      .map((count) => top[counted.indexOf(count.field)]!);
    const best =
      ofName.find((candidate) => candidate.missing * 2 <= page.total) ??
      ofName.reduce((fewest, candidate) =>
        candidate.missing < fewest.missing ? candidate : fewest,
      );
    const rest = ofName.filter((candidate) => candidate !== best);

    const { approximate: isApproximate, ...values } = best;
    topByName.push([name, values]);

    const skipped = uncountedBefore.get(name);
    if (skipped) {
      notes.push(
        `${name}: ${skipped.join(', ')} cannot be counted, so ${values.field} is counted ` +
          'instead. search_logs shows the first of these that a line has.',
      );
    }

    if (isApproximate) {
      approximate.push(name);
    }

    const alsoIn = rest.filter((other) => other.values.length > 0).map((other) => other.field);
    if (values.missing > 0 && alsoIn.length > 0) {
      notes.push(
        `${name} is counted in ${values.field}. Lines without it may keep it in ` +
          `${alsoIn.join(' or ')}: count those with top_fields.`,
      );
    }

    // The indices that map the field as a keyword have no .keyword subfield to count.
    const parent = values.field.replace(/\.keyword$/, '');
    const isPartlyText = fields.some((field) => field.name === parent && field.partlyText);
    if (isPartlyText && values.missing > 0) {
      notes.push(
        `${parent} is text in some indices and a keyword in others. Only the text ` +
          `indices have ${values.field}, so lines of the others are in missing, not in ` +
          'the values. Read those with search_logs.',
      );
    }
  }

  if (approximate.length > 0) {
    notes.push(
      `The counts of ${approximate.join(', ')} are approximate: the field has many values ` +
        'and each shard reports only its most common ones. Narrow the query for exact counts.',
    );
  }

  return {
    total: page.total,
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
    ...summary,
    // Not an object literal, so that a field called __proto__ stays a key.
    top: Object.fromEntries(topByName),
  };
}

export async function searchLogs(
  dashboards: Dashboards,
  cursors: CursorStore,
  args: SearchLogsArgs,
  signal: AbortSignal,
) {
  const { query, must } = filterClauses(dashboards.source.time_field, args);

  const searchKey = JSON.stringify([
    'search_logs',
    dashboards.source.name,
    args.index_pattern,
    query,
    args.from,
    args.to,
  ]);

  const search: Search = {
    pattern: args.index_pattern,
    must,
    size: Math.min(args.limit ?? DEFAULT_SEARCH, MAX_LINES),
    oldestFirst: false,
    cursor: cursors.resolve(args.cursor, searchKey),
  };

  const page = await dashboards.search(search, signal);
  const { hits, next, note } = fitResult(search, page, args.include_source);

  return {
    ...pageCounts(page.total, hits.length, args.cursor),
    next_cursor: cursors.save(next, searchKey),
    ...(note ? { note } : {}),
    logs: hits.map((hit) => toLine(hit, args.include_source)),
  };
}

export async function getTrace(
  dashboards: Dashboards,
  cursors: CursorStore,
  args: GetTraceArgs,
  signal: AbortSignal,
) {
  const { fields, time_field } = dashboards.source;
  const traceFields = fields.trace_id;

  // match_phrase finds the id in a keyword field and in an analysed text field,
  // where `term` misses ids with upper case or dashes. It takes no query syntax.
  const matchesTraceId = {
    bool: {
      should: traceFields.map((field) => ({
        match_phrase: { [field]: args.trace_id },
      })),
      minimum_should_match: 1,
    },
  };

  const searchKey = JSON.stringify([
    'get_trace',
    dashboards.source.name,
    args.index_pattern,
    args.trace_id,
    args.from,
    args.to,
  ]);

  const search: Search = {
    pattern: args.index_pattern,
    must: [matchesTraceId, ...timeRange(time_field, args.from, args.to)],
    size: Math.min(args.limit ?? DEFAULT_TRACE, MAX_LINES),
    oldestFirst: true,
    cursor: cursors.resolve(args.cursor, searchKey),
  };

  const page = await dashboards.search(search, signal);

  if (page.hits.length === 0) {
    const hasTimeRange = args.from !== undefined || args.to !== undefined;
    const scope = hasTimeRange ? ' within the time range' : '';

    const notFound =
      `No log lines with trace id ${args.trace_id} in ${args.index_pattern} ` +
      `(looked in the fields ${traceFields.join(', ')}${scope}).`;

    // Not finding it on a cluster that answered only in part proves nothing.
    const caveat = page.incomplete
      ? ` The result is incomplete: ${page.incomplete}. The trace may still exist.`
      : '';

    throw new DashboardsError(notFound + caveat);
  }

  const { hits, next, note } = fitResult(search, page);
  const { trace_id, flow, namespaces, ...times } = groupTrace(args.trace_id, hits);

  return {
    trace_id,
    ...pageCounts(page.total, hits.length, args.cursor),
    next_cursor: cursors.save(next, searchKey),
    ...(note ? { note } : {}),
    ...times,
    flow,
    namespaces,
  };
}
