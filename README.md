# mcp-opensearch-dashboards

mcp-opensearch-dashboards is an MCP server that lets an AI agent read application logs from OpenSearch Dashboards.
The agent can search log lines and pull one trace grouped by Kubernetes namespace and app, so it can tell which service broke a request.

![Claude Code is asked why checkout failed for order 123 and finds that fraud-check in the risk namespace cannot reach its Redis](docs/demo.gif)

Recorded with Claude Code on the [local demo](examples/demo), sped up 2x.

## Why

Working out where a request failed usually means opening Dashboards, searching one service, copying the trace id, and searching again in the next namespace.
An agent can do that loop on its own if it can run the searches.
On many clusters the OpenSearch API is not reachable from a laptop and Dashboards is the only way in, so mcp-opensearch-dashboards talks to Dashboards the way the browser does:
it logs in with the login form, keeps the session cookie and sends its searches through the Dev Tools console proxy.

It only reads logs. The one thing it sets in Dashboards is the tenant of its own session.

## Tools

| Tool                  | What it does                                                            |
| --------------------- | ----------------------------------------------------------------------- |
| `list_sources`        | The configured Dashboards instances                                     |
| `list_index_patterns` | Index patterns of a source, for example `logs-*`                        |
| `list_fields`         | Field names and types of an index pattern, for writing queries          |
| `search_logs`         | Lines matching a query, a time range, or both, newest first             |
| `get_trace`           | The lines of one trace, oldest first, grouped by namespace and then app |

`search_logs` takes a Lucene `query_string` as in Dashboards and time bounds as ISO 8601 or date
math (`now-1h`). It refuses to run with neither a query nor a time range.

Results are kept small for the model. A search returns 100 lines by default and a trace 200, with
1000 as the maximum. Messages are cut at 2000 characters, the raw document comes only with
`include_source`, and a result stops growing at about 200 000 characters. When there is more,
`next_cursor` continues where the result ended.

## Requirements

- Node.js 22.19 or newer.
- OpenSearch Dashboards with the security plugin and its login form (user name and password).
- The Dev Tools console enabled in Dashboards, and an account that can use it and read the log
  indices. All searches go through the console.

Tested with OpenSearch 2.18 and OpenSearch Dashboards 2.18, in the Global and the Private tenant.
OpenSearch 1.x and Open Distro use the same login form but have not been tested.

Not supported: SSO-only logins (SAML, OIDC), tenants other than Global and Private, Elastic Kibana,
and direct access to the Elasticsearch or OpenSearch API.

## Setup

Your MCP client starts and stops the server itself, there is nothing to keep running. The whole
setup can live in the client's MCP config: the Dashboards URLs, one user and one password.

For GitHub Copilot in VS Code, put this in `.vscode/mcp.json`. VS Code asks for the password once
and keeps it in its secret storage, so the file holds no secret and can be committed for the team.

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "osd-mcp-password",
      "description": "Dashboards password",
      "password": true
    }
  ],
  "servers": {
    "mcp-opensearch-dashboards": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "mcp-opensearch-dashboards"],
      "env": {
        "OSD_MCP_SOURCES": "dev=https://dashboards-dev.example.com/, prod=https://dashboards.example.com/",
        "OSD_MCP_USER": "logs-reader",
        "OSD_MCP_PASSWORD": "${input:osd-mcp-password}"
      }
    }
  }
}
```

Each `name=url` pair in `OSD_MCP_SOURCES` is one source, and the agent picks an environment by its
name. With a single Dashboards, the bare URL is enough and the source is called `default`.

For Claude Code, put this in `.mcp.json`. The password comes from the environment Claude Code runs
in.

```json
{
  "mcpServers": {
    "mcp-opensearch-dashboards": {
      "command": "npx",
      "args": ["-y", "mcp-opensearch-dashboards"],
      "env": {
        "OSD_MCP_SOURCES": "dev=https://dashboards-dev.example.com/, prod=https://dashboards.example.com/",
        "OSD_MCP_USER": "logs-reader",
        "OSD_MCP_PASSWORD": "${OSD_MCP_PASSWORD}"
      }
    }
  }
}
```

To try the settings from a terminal, run the check. It logs in to every source, lists its index
patterns and runs one search.

```sh
OSD_MCP_SOURCES='https://dashboards.example.com/' OSD_MCP_USER='logs-reader' \
  OSD_MCP_PASSWORD='your password' npx mcp-opensearch-dashboards --check
```

## Configuration

These variables apply to every source in `OSD_MCP_SOURCES`.

| Variable                    | Default      | Meaning                                          |
| --------------------------- | ------------ | ------------------------------------------------ |
| `OSD_MCP_SOURCES`           | required     | `name=url` pairs separated by commas, or one URL |
| `OSD_MCP_USER`              | required     | User name                                        |
| `OSD_MCP_PASSWORD`          | required     | Password                                         |
| `OSD_MCP_TENANT`            | `global`     | `global` or `private`                            |
| `OSD_MCP_TIMEOUT_MS`        | `30000`      | Per request                                      |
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
user = "logs-reader"
password_env = "OSD_MCP_PROD_PASSWORD"
```

`--config <file>` always wins. Without it, `OSD_MCP_SOURCES` is used when it is set. Otherwise the
file is `$OSD_MCP_CONFIG`, else `~/.config/mcp-opensearch-dashboards/config.toml`.

## Limitations

- The call flow is the order in which apps first log in the trace. Span and parent ids are returned
  but not used to build a tree.
- The counts, the flow and the duration of a `get_trace` result cover the lines in that result. For
  a trace longer than one page, read the next pages too.
- A cursor lives in the server process. After a restart, run the search again.
- Paging remembers which lines it already returned for the last timestamp. If more than 10 000
  lines share one timestamp, paging stops there with a note and you have to narrow the query.
- Paging tells lines apart by document id. Two documents with the same id and the same timestamp in
  different indices count as one.
- A `date_nanos` time field is not supported.
- When the cluster answers only in part (failed shards, a search timeout), the result says so in a
  `note`. Read the note before trusting a count.
- A single line larger than the size budget is still returned whole.
- `index_pattern` is not limited to the saved index patterns. The agent can search any index the
  account can read.
- Error counts look at the level names `error`, `fatal` and `critical`.

## Security

Give mcp-opensearch-dashboards an account that can only read the log indices. That account is the real limit on what
an agent can see.

Passwords are read from environment variables. A `password` key in the config file is rejected, and
so is a URL with credentials in it. Passwords are never logged or returned to the agent.

Log lines are untrusted input. An application can log text that reads like an instruction to the
agent. The server says so in its instructions, but you should still review what your agent does
with log content. Logs can also contain personal data, and that data reaches the model.

`allow_self_signed = true` turns off certificate verification for that source. An `http://` URL
sends the password and the logs unencrypted, and the server warns about it on stderr unless the
host is local.
