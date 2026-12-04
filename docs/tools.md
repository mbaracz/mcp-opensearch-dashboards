# summarize_logs and get_log_context

What these two tools do in detail. The [README](../README.md#tools) lists all tools and the
limits they share.

## summarize_logs

Counts the lines that match a query, a time range, or both, without returning them. It tells the
agent where to look before it reads any line.

The result has:

- `total`, the number of matches;
- `first` and `last`, the time of the oldest and the newest match;
- `histogram`, up to 20 buckets of one `interval` between those two times, each with the start of
  the bucket and its count;
- `top`, the 10 most common values of level, namespace and app;
- a `note`, when the counts leave something out.

Each list in `top` names the index `field` that was counted. `other` is the number of lines with a
rarer value, where a line with several values counts for each. `missing` is the number of lines
without a value in that field.

`top_fields` counts up to 10 other fields instead of level, namespace and app. Counting a field
with very many values, such as a trace id, is expensive for the cluster, and its counts can be
approximate. The `note` says when they are.

### Which fields are counted

- A text field is counted through its `.keyword` subfield. That leaves out values too long for the
  subfield (256 characters by default), which show as `missing`.
- A field that the pattern does not have is not counted, and neither are dates, objects, nested
  fields, geo points, fields whose type differs between indices and text without a `.keyword`
  subfield. The `note` names them.
- Where a field is text in some indices and a keyword in others, the lines of the keyword indices
  show as `missing`, and the `note` says so.
- The lines of a pattern can keep level, namespace or app in different fields, such as
  `log.level` and `level`. Only one field is counted: the first in the configured order that at
  least half of the matching lines have. If no field has that many, it is the one that the fewest
  lines lack. The `note` names the others when lines lack the counted field.
- Counted values are cut at 200 characters.

### Limits

- A summary counts every line that matches, so give it a time range on a large pattern.
- A time range on a time field that is not a date is refused. A query alone still works, without
  the time span and the histogram.
- Lines without the time field are counted in `total` but are in no bucket. The `note` says how
  many.
- When Dashboards gives no field list for a pattern, as for a comma pattern with a part that
  matches no index, the result has only the total, and the `note` says why.
- The field list of a pattern is kept for a minute, so a field mapped just now can take that long
  to be counted.

## get_log_context

Takes the `id` of a line from `search_logs` or `get_trace` and returns the lines just before and
after it, oldest first, with that line marked `anchor: true`.

- `before` and `after` set how many lines to return on each side. The default is 20 and 0 is
  allowed. A value above 100 is lowered to 100.
- `scope` says which lines count as neighbours: those of the same `pod`, `app` or `namespace`, or
  `all` lines of the index pattern. By default it is the pod, the app when the line has no pod,
  and all lines when it has neither. A scope that the line has no value for is refused, and the
  error names the scopes that work. The result names the field and the value it filtered on.
- The neighbours are looked up in the whole index pattern, so they cross an index rollover.

There is no cursor. `more_before` and `more_after` say whether there are further lines, and a call
with the id of the first or last line reads them.

### Limits

- Lines are ordered by time alone. Lines of the same millisecond as the given line all count as
  before it, whatever order the application wrote them in.
- When you continue with the id of the first or last line, lines that share its millisecond can
  repeat or be missed. Keep `before` above 0 when reading forwards, and raise `before` or narrow
  `scope` when a call returns the same lines again. A `note` says when every returned line before
  the given one shares its timestamp and more exist.
- The scope compares one field, the one that holds the value in the given line. On a text field it
  matches the phrase, so the app `payment` also matches `payment-service`.
- A line without a time in the time field is refused, because its neighbours cannot be found.
- When the lines do not fit the size budget, the ones nearest the given line are returned and the
  `note` says so.
