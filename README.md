# mcp-opensearch-dashboards

[![npm version](https://img.shields.io/npm/v/mcp-opensearch-dashboards)](https://www.npmjs.com/package/mcp-opensearch-dashboards)
[![mcp-opensearch-dashboards MCP server](https://glama.ai/mcp/servers/mbaracz/mcp-opensearch-dashboards/badges/score.svg)](https://glama.ai/mcp/servers/mbaracz/mcp-opensearch-dashboards)

MCP server for OpenSearch Dashboards: an AI agent searches your logs and pulls one trace grouped by Kubernetes namespace and app, so it can tell which service broke a request.
It needs only the Dashboards URL, a user name and a password that OpenSearch checks itself, so it also works where the OpenSearch API is closed and where people log in to Dashboards with single sign-on.

![Claude Code is asked why checkout failed for order 123 and finds that fraud-check in the risk namespace cannot reach its Redis](docs/demo.gif)

Recorded with Claude Code on the [local demo](examples/demo), sped up 2x.

## Why

Working out where a request failed usually means opening Dashboards, searching one service, copying the trace id, and searching again in the next namespace.
An agent can do that loop on its own if it can run the searches.

This server needs nothing but Dashboards:
it logs in there with a user name and a password, and its searches go through the Dev Tools console proxy.

## When to use it

Use it when:

- The OpenSearch API is not reachable from where the agent runs, but Dashboards is.
- You have an account with a password that OpenSearch checks itself: an internal user, or a
  directory account (LDAP, Active Directory). People can log in to Dashboards with the login
  form, SAML or OpenID Connect.
- You want the agent to search logs and follow a trace id across namespaces and apps.

Use something else when:

- Your only account is a single sign-on identity (SAML, OpenID Connect) and nobody can give you one
  with a password. The server cannot log in at an identity provider.
- Dashboards is behind a reverse proxy that does the login itself, such as oauth2-proxy, and the
  proxy lets no request through without its own session. The server works where the proxy lets
  the paths `/auth/login` and `/api/` through to Dashboards, which checks the password there itself.
- You run Elastic Kibana or Open Distro. Only OpenSearch Dashboards is supported.
- The agent can reach the OpenSearch API directly. A server that uses the API can do more than
  search logs.
- The agent should change something. This server only reads logs.

[Alternatives](#alternatives) lists other servers and when they fit better.

## Setup

You need:

- Node.js 22.19 or newer.
- OpenSearch Dashboards with the security plugin, and an account whose password OpenSearch checks
  itself: an internal user or a directory account.
- The Dev Tools console enabled in Dashboards, and an account that can use it and read the log
  indices. All searches go through the console.

Tested with the latest patch of every minor release of OpenSearch and OpenSearch Dashboards from 1.0
to 3.10: with and without a login form, with and without multitenancy, in the Global and the
Private tenant. `node test/compat.ts <version>` runs the same test on another version.
[docs/login.md](docs/login.md#tested-with) lists the single sign-on, directory and proxy set-ups it
was tried with.

Your MCP client starts and stops the server itself, so there is nothing to keep running. The whole
setup can live in the client's MCP config: the Dashboards URLs, one user and one password.

### Claude Code

Put this in `.mcp.json` at the root of your project. The password comes from the environment Claude
Code runs in, so export `OSD_MCP_PASSWORD` before you start `claude`. When it is not set, Claude
Code passes the text `${OSD_MCP_PASSWORD}` on instead, and the server refuses to log in with it.

```json
{
  "mcpServers": {
    "mcp-opensearch-dashboards": {
      "command": "npx",
      "args": ["-y", "mcp-opensearch-dashboards"],
      "env": {
        "OSD_MCP_SOURCES": "dev=https://dashboards-dev.example.com/, prod=https://dashboards.example.com/",
        "OSD_MCP_USER": "mcp-reader",
        "OSD_MCP_PASSWORD": "${OSD_MCP_PASSWORD}"
      }
    }
  }
}
```

Each `name=url` pair in `OSD_MCP_SOURCES` is one source, and the agent picks an environment by its
name. With a single Dashboards, the bare URL is enough and the source is called `default`.

### Other clients

VS Code, Cursor, Codex, Gemini CLI and Claude Desktop are covered in
[docs/clients.md](docs/clients.md).

### Check the settings

To try the settings from a terminal, run the check. It logs in to every source, lists its index
patterns and runs one search on the first of them.

```sh
OSD_MCP_SOURCES='https://dashboards.example.com/' OSD_MCP_USER='mcp-reader' \
  OSD_MCP_PASSWORD='your password' npx -y mcp-opensearch-dashboards --check
```

Without a cluster at hand, the [local demo](examples/demo) starts OpenSearch and Dashboards with
sample logs and a user for the agent.

## Tools

| Tool                  | What it does                                                              |
| --------------------- | ------------------------------------------------------------------------- |
| `list_sources`        | The configured Dashboards instances                                       |
| `list_index_patterns` | Index patterns of a source, for example `logs-*`                          |
| `list_fields`         | Field names and types of an index pattern, up to 300, for writing queries |
| `summarize_logs`      | Counts instead of lines: matches over time, top levels, namespaces, apps  |
| `search_logs`         | Lines matching a query, a time range, or both, newest first               |
| `get_trace`           | The lines of one trace, oldest first, grouped by namespace and then app   |
| `get_log_context`     | The lines just before and after one line, from the same pod by default    |

`summarize_logs` and `search_logs` take a Lucene query (`query_string`) and time bounds as ISO 8601
or date math (`now-1h`). It is the syntax of the Dashboards search bar with DQL switched off, so
write `AND`, `OR` and `NOT` in upper case. Both refuse to run with neither a query nor a time range.
A summary counts every line that matches, so give it a time range on a large pattern.

`summarize_logs` tells the agent where to look before it reads any line: how many lines match,
since when, and from which levels, namespaces and apps. `get_log_context` then shows what the same
pod logged just before and after one line. [docs/tools.md](docs/tools.md) describes both in detail.

Results are kept small for the model. A search returns 100 lines by default and a trace 200, with
1000 as the maximum. Messages are cut at 2000 characters and counted values at 200, the raw document
comes only with `include_source`, and a page of lines stops growing at about 200 000 characters.
When `search_logs` or `get_trace` has more, `next_cursor` continues where the result ended.
`get_log_context` has no cursor. It returns 20 lines on each side by default and 100 at most.
[docs/tools.md](docs/tools.md#get_log_context) has the details.

## Configuration

These variables apply to every source in `OSD_MCP_SOURCES`.

| Variable                    | Default      | Meaning                                          |
| --------------------------- | ------------ | ------------------------------------------------ |
| `OSD_MCP_SOURCES`           | required     | `name=url` pairs separated by commas, or one URL |
| `OSD_MCP_USER`              | required     | User name                                        |
| `OSD_MCP_PASSWORD`          | required     | Password                                         |
| `OSD_MCP_TENANT`            | `global`     | `global` or `private`                            |
| `OSD_MCP_TIMEOUT_MS`        | `30000`      | Per request, from 1000 to 300000                 |
| `OSD_MCP_ALLOW_SELF_SIGNED` | `false`      | `true` skips TLS certificate checks              |
| `OSD_MCP_TIME_FIELD`        | `@timestamp` | Date field for time ranges and ordering          |

For a company CA, set `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` and leave `OSD_MCP_ALLOW_SELF_SIGNED`
off.

If Dashboards is only reachable through an HTTP proxy, set `HTTPS_PROXY` (or `HTTP_PROXY` for an
`http://` URL) next to the other variables, for example `"HTTPS_PROXY": "http://localhost:8079"`.
`NO_PROXY` lists hosts to reach directly.

### Config file

Use a file when the sources need different users or settings, or when your logs use other field
names for the trace id, namespace or app. [`config.example.toml`](config.example.toml) lists every
option.

```toml
[[source]]
name = "prod"
url = "https://dashboards.example.com/"
user = "mcp-reader"
password_env = "OSD_MCP_PROD_PASSWORD"
```

`--config <file>` always wins. Without it, `OSD_MCP_SOURCES` is used when it is set. Otherwise the
file is `$OSD_MCP_CONFIG`, else `mcp-opensearch-dashboards/config.toml` in `$XDG_CONFIG_HOME` or in
`~/.config`.

## Security

### Account

Give the server an account that can only read the log indices. That account is the real limit on
what an agent can see: `index_pattern` is not limited to the saved index patterns, so the agent can
search any index the account can read.

The role below is enough, together with the built-in `kibana_user` role that Dashboards needs for
listing index patterns. The role only reads `logs-*`, and `kibana_user` adds the saved objects of
Dashboards. The [demo seed](examples/demo/seed.ts) creates such a user.

```json
{
  "cluster_permissions": ["cluster_composite_ops_ro"],
  "index_permissions": [{ "index_patterns": ["logs-*"], "allowed_actions": ["read"] }],
  "tenant_permissions": [
    { "tenant_patterns": ["global_tenant"], "allowed_actions": ["kibana_all_read"] }
  ]
}
```

Do not name the account after your log indices. The stock security configuration gives every user
full rights to an index with the user's own name (the `own_index` role), so a user called
`logs-reader` could create that index and write lines that show up under `logs-*`.

### What leaves your cluster

The server talks only to the Dashboards URLs you configure and writes nothing to disk. It logs in,
chooses the tenant and then only reads: the saved index patterns, the fields of a pattern, and
searches through the console.

Where Dashboards has a login form, the server logs in there and keeps the session cookie in memory,
as a browser does. Where it has none, because people log in with SAML or OpenID Connect, every
request carries the user name and the password in the `Authorization` header instead.

The model receives what the tools return: log lines (the raw document only with `include_source`),
counts and the most common values of the counted fields, field names, index pattern names, and for
each source its name, URL, tenant and user name. Your MCP client may store these results too: Claude
Code saves a result of more than 50 000 characters to a file.

### Passwords and TLS

Passwords are read from environment variables. A `password` key in the config file is rejected, and
so is a URL with credentials in it. Passwords are never logged or returned to the agent.

A password that OpenSearch rejects is not sent again until you correct it and restart the server.
A wrong password in the settings therefore fails once for each source and not with every tool
call, which matters for a directory account that gets locked after a few failures.
[docs/login.md](docs/login.md#passwords) says what else counts as a rejected password.

`allow_self_signed = true` in the config file turns off certificate verification for one source,
and `OSD_MCP_ALLOW_SELF_SIGNED=true` for all of them. An `http://` URL sends the password and the
logs unencrypted, and the server warns about it on stderr unless the host is local.

### Log content

Log lines are untrusted input. An application can log text that reads like an instruction to the
agent. The server says so in its instructions, but you should still review what your agent does
with log content. Logs can also contain personal data, and that data reaches the model.

## Limitations

- Only the Global and the Private tenant can be used.
- Give the server an account of its own. An account that is used in two tenants at the same
  moment now and then gets a list of index patterns from the wrong one.
- A proxy in front of Dashboards must pass on the `Authorization` and `securitytenant` headers of
  the requests and the `osd-name` header of the answers.
- [docs/login.md](docs/login.md) has the details of these two, and the other limits of tenants
  and proxies.
- The call flow is the order in which apps first appear in the trace. Span and parent ids are
  returned but not used to build a tree.
- The per-app counts, the flow and the duration of a `get_trace` result cover the lines in that
  result. For a trace longer than one page, read the next pages too.
- A cursor lives in the server process. After a restart, run the search again.
- Paging remembers which lines it already returned for the last timestamp. If more than 10 000
  lines share one timestamp, paging stops there with a note and you have to narrow the query.
- Paging tells lines apart by document id. Two documents with the same id and the same timestamp in
  different indices count as one.
- `get_log_context` orders lines by time alone, so lines of one millisecond can come in any order.
  [docs/tools.md](docs/tools.md#get_log_context) says what that means for stepping through them.
- A `date_nanos` time field is not supported.
- When the cluster answers only in part (failed shards, a search timeout), the result says so in a
  `note`. Read the note before trusting a count.
- A single line larger than the size budget is still returned whole.
- Error counts look at the level names `error`, `fatal` and `critical`.

## Alternatives

Other servers read OpenSearch through Dashboards too. This one adds `get_trace`: one trace grouped
by namespace and app, with field names you can configure. Pick another server when it fits better
(as of November 2026):

| Server                                                                                                                       | Reaches the data through                        | Pick it when                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [opensearch-mcp-server-py](https://github.com/opensearch-project/opensearch-mcp-server-py), by the OpenSearch project        | The OpenSearch REST API                         | The agent can reach the API. It covers much more than logs, supports AWS IAM, and can also write.  |
| [In-cluster MCP server](https://docs.opensearch.org/latest/ml-commons-plugin/mcp/in-cluster-mcp-server/), part of OpenSearch | The REST API of the cluster it runs in          | It needs OpenSearch 3.3 or newer and access to the API, and runs without an extra process.         |
| [opensearch-dashboard-mcp](https://pypi.org/project/opensearch-dashboard-mcp/)                                               | Dashboards, the search endpoint behind Discover | Your account cannot use the Dev Tools console, or you need a tenant other than Global and Private. |
| [mcp-opensearch](https://github.com/bunnyiesart/mcp-opensearch)                                                              | The Dashboards console, or the REST API         | You want PPL, alerting data or aggregations of your own, read-only.                                |
