import { z } from 'zod';
import type { Field } from './dashboards.ts';
import { DashboardsError } from './errors.ts';
import { cutText } from './trace.ts';

const HISTOGRAM_BUCKETS = 20;
const TOP_VALUES = 10;

// A counted value is there to be recognised, not read, and ten fields of ten values must stay small.
export const MAX_VALUE = 200;

// A time field mapped with another format, such as epoch_millis, would print in that format.
const ISO = 'strict_date_optional_time';

/**
 * The field the cluster can count for a name: the name itself, or its .keyword
 * subfield when the name is analysed text, as dynamic mapping makes it.
 */
export function countableField(fields: Field[], name: string): string | undefined {
  for (const candidate of [name, `${name}.keyword`]) {
    if (fields.some((field) => field.name === candidate && field.countable)) {
      return candidate;
    }
  }

  return undefined;
}

/**
 * Aggregations for the top values of each counted field and, with a date field to
 * measure by, for the time span and the histogram.
 */
export function summaryAggs(
  timeField: string | undefined,
  counted: string[],
): Record<string, unknown> {
  const aggs: Record<string, unknown> = {};

  if (timeField !== undefined) {
    aggs.first = { min: { field: timeField, format: ISO } };
    aggs.last = { max: { field: timeField, format: ISO } };
    // Picks the interval itself, so the agent need not know how long the range is.
    aggs.histogram = {
      auto_date_histogram: { field: timeField, buckets: HISTOGRAM_BUCKETS, format: ISO },
    };
  }

  counted.forEach((field, i) => {
    aggs[`top${i}`] = { terms: { field, size: TOP_VALUES } };
    aggs[`without${i}`] = { missing: { field } };
  });

  return aggs;
}

const timeSchema = z.object({ value_as_string: z.string().optional() }).optional();

const histogramSchema = z.object({
  interval: z.string().optional(),
  buckets: z.array(
    z.object({ key: z.number(), key_as_string: z.string().optional(), doc_count: z.number() }),
  ),
});

const termsSchema = z.object({
  doc_count_error_upper_bound: z.number().optional(),
  sum_other_doc_count: z.number().optional(),
  buckets: z.array(
    z.object({
      key: z.union([z.string(), z.number()]),
      key_as_string: z.string().optional(),
      doc_count: z.number(),
    }),
  ),
});

const missingSchema = z.object({ doc_count: z.number() });

const summarySchema = z.looseObject({
  first: timeSchema,
  last: timeSchema,
  histogram: histogramSchema.optional(),
});

export type TopValues = {
  field: string;
  values: { value: string | number; count: number }[];
  /** Lines with a value that is not in the list. A line with several values counts for each. */
  other: number;
  /** Lines without a value in the counted field. */
  missing: number;
  /** Set when the counts may be off, because each shard reports only its own top values. */
  approximate?: true;
};

const unexpected = () =>
  new DashboardsError('Search returned an unexpected response (aggregations).');

export function parseSummary(aggregations: unknown, counted: string[]) {
  const parsed = summarySchema.safeParse(aggregations ?? {});
  if (!parsed.success) {
    throw unexpected();
  }

  const { first, last, histogram } = parsed.data;
  const aggs: Record<string, unknown> = parsed.data;

  const top = counted.map((field, i): TopValues => {
    const terms = termsSchema.safeParse(aggs[`top${i}`]);
    const without = missingSchema.safeParse(aggs[`without${i}`]);

    // An answer that cannot be read must not pass for a field without values.
    if (!terms.success || !without.success) {
      throw unexpected();
    }

    return {
      field,
      values: terms.data.buckets.map((bucket) => ({
        // A date or boolean key is a number in `key`, and readable only in key_as_string.
        value: cutValue(bucket.key_as_string ?? bucket.key),
        count: bucket.doc_count,
      })),
      other: terms.data.sum_other_doc_count ?? 0,
      missing: without.data.doc_count,
      ...((terms.data.doc_count_error_upper_bound ?? 0) > 0 ? { approximate: true } : {}),
    };
  });

  const counts = (histogram?.buckets ?? []).map((bucket) => ({
    time: bucket.key_as_string ?? new Date(bucket.key).toISOString(),
    count: bucket.doc_count,
  }));

  return {
    first: first?.value_as_string,
    last: last?.value_as_string,
    // Without a bucket the interval of the answer means nothing.
    histogram: counts.length > 0 ? { interval: histogram?.interval, counts } : undefined,
    top,
  };
}

function cutValue<Value>(value: Value): Value | string {
  return typeof value === 'string' ? cutText(value, MAX_VALUE) : value;
}
