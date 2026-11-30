# Other clients

Every client starts the server with `npx -y mcp-opensearch-dashboards` and passes the settings as
environment variables. The [README](../README.md#configuration) lists them all.

Tested with Claude Code and VS Code. The other setups follow each client's documentation as of
November 2026.

Clients differ most in where the password comes from, so each section says it.

## VS Code

GitHub Copilot in VS Code reads `.mcp.json` at the root of the workspace, the same file as Claude
Code. For all your workspaces, use `~/.copilot/mcp-config.json` instead, which Copilot CLI reads
too.

```json
{
  "mcpServers": {
    "mcp-opensearch-dashboards": {
      "type": "stdio",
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

The password comes from the environment of the machine the session runs on, which in a remote
session is the remote host or container. VS Code does not ask for it or store it. Set the variable,
then quit VS Code and start it again.

Claude Code accepts the `type` key, so one committed `.mcp.json` can serve both.

### Legacy: `.vscode/mcp.json`

This file belongs to the Local harness of VS Code, which is deprecated and will be removed in
February 2027. Sessions on the Copilot harness, the default, skip a server that needs
`${input:...}`, so this setup only works with **Local** selected as the session target. There VS
Code asks for the password once and keeps it in its secret storage, so the file holds no secret and
can be committed for the team.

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
        "OSD_MCP_USER": "mcp-reader",
        "OSD_MCP_PASSWORD": "${input:osd-mcp-password}"
      }
    }
  }
}
```

## Cursor

Put this in `.cursor/mcp.json` in the project, or in `~/.cursor/mcp.json` for all projects.

```json
{
  "mcpServers": {
    "mcp-opensearch-dashboards": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "mcp-opensearch-dashboards"],
      "env": {
        "OSD_MCP_SOURCES": "dev=https://dashboards-dev.example.com/, prod=https://dashboards.example.com/",
        "OSD_MCP_USER": "mcp-reader",
        "OSD_MCP_PASSWORD": "${env:OSD_MCP_PASSWORD}"
      }
    }
  }
}
```

The password comes from the environment Cursor was started in. Restart Cursor after you change it.

## Codex

Put this in `~/.codex/config.toml`, which the CLI and the IDE extension share.

```toml
[mcp_servers.mcp-opensearch-dashboards]
command = "npx"
args = ["-y", "mcp-opensearch-dashboards"]
env_vars = ["OSD_MCP_PASSWORD"]
startup_timeout_sec = 30

[mcp_servers.mcp-opensearch-dashboards.env]
OSD_MCP_SOURCES = "dev=https://dashboards-dev.example.com/, prod=https://dashboards.example.com/"
OSD_MCP_USER = "mcp-reader"
```

`env_vars` passes the password on from the environment Codex runs in. Codex waits 10 seconds for a
server to start unless told otherwise, and the first `npx` run has to download the package.

## Gemini CLI

Put this in `~/.gemini/settings.json`, or in `.gemini/settings.json` in the project.

```json
{
  "mcpServers": {
    "mcp-opensearch-dashboards": {
      "command": "npx",
      "args": ["-y", "mcp-opensearch-dashboards"],
      "env": {
        "OSD_MCP_SOURCES": "dev=https://dashboards-dev.example.com/, prod=https://dashboards.example.com/",
        "OSD_MCP_USER": "mcp-reader",
        "OSD_MCP_PASSWORD": "$OSD_MCP_PASSWORD"
      }
    }
  }
}
```

The password comes from the environment Gemini CLI runs in. It has to be named in `env` as above,
because Gemini CLI does not pass variables with `PASSWORD` in their name to a server on its own.

## Claude Desktop

Open the file from Settings, Developer, Edit Config. It is `claude_desktop_config.json` in
`~/Library/Application Support/Claude/` on macOS, `%APPDATA%\Claude\` on Windows and
`~/.config/Claude/` on Linux.

```json
{
  "mcpServers": {
    "mcp-opensearch-dashboards": {
      "command": "npx",
      "args": ["-y", "mcp-opensearch-dashboards"],
      "env": {
        "OSD_MCP_SOURCES": "dev=https://dashboards-dev.example.com/, prod=https://dashboards.example.com/",
        "OSD_MCP_USER": "mcp-reader",
        "OSD_MCP_PASSWORD": "your password"
      }
    }
  }
}
```

The documented format takes literal values, so the password is written in the file. Use an account
that can only read the logs, as [Security](../README.md#security) describes, and quit and reopen
Claude Desktop after editing.
