import { z } from 'zod';

export const MAX_LINES = 1_000;
export const DEFAULT_SEARCH = 100;
export const DEFAULT_TRACE = 200;
export const MAX_CONTEXT = 100;
export const DEFAULT_CONTEXT = 20;

export const sourceArg = z.string().describe('Source name from list_sources.');

const indexPatternArg = z
  .string()
  .min(1)
  .describe('Index pattern from list_index_patterns, e.g. "logs-*".');

const fromArg = z
  .string()
  .min(1)
  .optional()
  .describe('Start of the time range, as ISO 8601 (2026-11-25T10:00:00Z) or date math (now-1h).');

const toArg = z
  .string()
  .min(1)
  .optional()
  .describe('End of the time range, same formats. Open-ended when omitted.');

const limitArg = (defaultLimit: number) =>
  z
    .number()
    .int()
    .positive()
    .optional()
    .describe(`Lines to return (default ${defaultLimit}, max ${MAX_LINES}).`);

const cursorArg = z
  .string()
  .optional()
  .describe('next_cursor of the previous result. Keep the other arguments as they were.');

const queryArg = z
  .string()
  .optional()
  .describe(
    'Lucene query_string, e.g. `timeout` or ' +
      '`log.level:ERROR AND kubernetes.namespace_name:payments`. ' +
      'Write AND, OR and NOT in upper case, in lower case they are search words. ' +
      'Field names differ between clusters, get them from list_fields.',
  );

export const listFieldsInput = {
  source: sourceArg,
  index_pattern: indexPatternArg,
  contains: z
    .string()
    .optional()
    .describe('Only fields whose name contains this text, e.g. "kubernetes".'),
};

export const searchLogsInput = {
  source: sourceArg,
  index_pattern: indexPatternArg,
  query: queryArg,
  from: fromArg,
  to: toArg,
  limit: limitArg(DEFAULT_SEARCH),
  cursor: cursorArg,
  include_source: z
    .boolean()
    .optional()
    .describe('Include the full raw document of each line (much larger output).'),
};

export const getTraceInput = {
  source: sourceArg,
  index_pattern: indexPatternArg,
  trace_id: z.string().trim().min(1).describe('Trace id, as in the trace_id of a log line.'),
  from: fromArg.describe(
    'Optional start of a time range to narrow the lookup (ISO 8601 or date math).',
  ),
  to: toArg,
  limit: limitArg(DEFAULT_TRACE),
  cursor: cursorArg,
};

const contextArg = (side: string) =>
  z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(`Lines ${side} the line (default ${DEFAULT_CONTEXT}, max ${MAX_CONTEXT}).`);

export const getLogContextInput = {
  source: sourceArg,
  index_pattern: indexPatternArg,
  id: z.string().describe('The id of a log line from search_logs or get_trace.'),
  before: contextArg('before'),
  after: contextArg('after'),
  scope: z
    .enum(['pod', 'app', 'namespace', 'all'])
    .optional()
    .describe(
      'Which lines count as neighbours: those of the same pod, app or namespace as the ' +
        'line, or all lines of the index pattern. Default: pod when the line has one, ' +
        'otherwise app, otherwise all.',
    ),
};

const MAX_TOP_FIELDS = 10;

export const summarizeLogsInput = {
  source: sourceArg,
  index_pattern: indexPatternArg,
  query: queryArg,
  from: fromArg,
  to: toArg,
  top_fields: z
    .array(z.string().trim().min(1).max(256))
    .min(1)
    .max(MAX_TOP_FIELDS)
    .optional()
    .describe(
      'Fields to list the most common values of instead of level, namespace and app, ' +
        'e.g. ["http.response.status_code"]. Names come from list_fields, ' +
        'and the note of the result names a field that cannot be counted. Text is ' +
        'counted through its .keyword subfield, without values too long for that. A field ' +
        'with very many values, such as a trace id, is expensive to count. A whole ' +
        'number above 2^53 comes back rounded.',
    ),
};

type Args<Shape extends z.ZodRawShape> = z.infer<z.ZodObject<Shape>>;
export type ListFieldsArgs = Args<typeof listFieldsInput>;
export type SearchLogsArgs = Args<typeof searchLogsInput>;
export type SummarizeLogsArgs = Args<typeof summarizeLogsInput>;
export type GetTraceArgs = Args<typeof getTraceInput>;
export type GetLogContextArgs = Args<typeof getLogContextInput>;
