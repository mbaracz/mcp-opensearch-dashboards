# Demo

OpenSearch and OpenSearch Dashboards 2.18 on your machine, with logs from a small shop on
Kubernetes. Only Dashboards is published, on `127.0.0.1:5601`, so the agent reaches the logs the
same way as on a cluster where the OpenSearch API is closed.

You need Docker, Node.js 22.19 or newer and pnpm. Run the commands from the root of the repository.

## Start

```sh
pnpm install
docker compose -f examples/demo/docker-compose.yml up -d --wait
node examples/demo/seed.ts
```

`seed.ts` loads the logs from the last hour, adds the index pattern `logs-*` and creates the user
`mcp-reader` (password `Order-Trace-73!qk`) with a role that only reads `logs-*`. Run it again for
fresh timestamps: it replaces the earlier logs.

For another version, set `OPENSEARCH_VERSION` and `DASHBOARDS_VERSION` for both commands. Before
2.12 also set `OPENSEARCH_INITIAL_ADMIN_PASSWORD=admin`. OpenSearch 2.0 to 2.3 only starts on a
cgroup v2 host with `OPENSEARCH_JAVA_OPTS='-Xms512m -Xmx512m -XX:-UseContainerSupport'`.

## Connect an agent

For Claude Code, put this in `.mcp.json`:

```json
{
  "mcpServers": {
    "mcp-opensearch-dashboards": {
      "command": "npx",
      "args": ["-y", "mcp-opensearch-dashboards"],
      "env": {
        "OSD_MCP_SOURCES": "demo=http://localhost:5601",
        "OSD_MCP_USER": "mcp-reader",
        "OSD_MCP_PASSWORD": "Order-Trace-73!qk"
      }
    }
  }
}
```

From a clone of this repository, use `"command": "node"` with
`"args": ["/full/path/to/the/clone/src/cli.ts"]` instead of npx.

## Ask

> Why did checkout fail for order 123?

The checkout service only logs `payment declined`. The trace shows where it really broke:
payment-service gave up after fraud-check in the `risk` namespace answered 503 three times, because
fraud-check cannot reach `redis-risk`. Orders placed since about 15 minutes before the seed ran fail
the same way.

## Stop

```sh
docker compose -f examples/demo/docker-compose.yml down
```
