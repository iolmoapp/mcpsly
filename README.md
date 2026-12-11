# MCPsly

One shared MCP server catalog and a per-session switch pill for every [Paseo](https://paseo.sh) agent, subagent, and Bot — across Desktop, Web, iOS, and Android.

![MCPsly Hero](assets/hero.png)

## Features

- **Single source of truth for every agent & Bot:** Reads `~/.agents/mcps/mcp.json` (configurable in Settings or via `MCPSLY_CONFIG`) and injects enabled MCP servers into Antigravity, Pi, Codex, Claude Code, OpenCode, GitHub Copilot, OMP, ACP providers, subagents, and Paseo Bots via `agent.open.before`.
- **In-session & pre-send `MCPsly` composer pill (session-only):** Toggle any MCP server on or off right above the composer for **this session only** — before sending the first message in a new conversation (right beside **Import session** and on the New Workspace screen) as well as in any active session, with batch-debounced live reload when idle and automatic apply after busy turns.
- **General defaults in Settings:** Future sessions and Paseo Bots always start from your general defaults in **Settings → Plugins → MCPsly** (also one click away via the **Settings** button inside the **MCPsly** pill).
- **Desktop, Web, iOS & Android:** 100% React Native & Paseo UI components — anchored popover on Desktop/Web, native bottom sheet on iOS/Android, with search filtering, batch `All on` / `All off`, and real-time cross-device sync.
- **Automatic credential resolution & OAuth refresh:** Supports `!` shell command headers (e.g. `!echo Bearer $(gh auth token)`), `${ENV_VAR}` expansion, OAuth refresh with atomic write-back to `~/.pi/agent/mcp-auth.json`, and `auth.provider` lookups from `~/.pi/agent/auth.json`.
- **Slash command & Command Center:** Run `/mcpsly [on|off|toggle <name> | all on|off | reload]` or open **MCPsly: Manage shared MCP servers** from `Cmd+K` / `Ctrl+K`.

![Desktop Popover and Mobile Bottom Sheet](assets/popover.png)

![One Shared Config for Every Agent and Bot](assets/providers.png)

## Supported Providers

| Provider | Delivery | HTTP & Stdio | Per-Session Switches |
| --- | --- | --- | --- |
| **Antigravity** | ACP `mcpServers` | Yes | Yes |
| **Pi** | Paseo Pi extension (`registerMcpServer`) | Yes | Yes |
| **Codex** | Per-session `mcp_servers` | Yes | Yes |
| **Claude Code** | Native `mcpServers` | Yes | Yes |
| **OpenCode / Copilot / OMP / ACP** | Paseo `agent.open.before` | Yes | Yes |
| **Paseo Bots & Subagents** | Inherited via `agent.open.before` | Yes | Yes |

## Requirements

- Paseo `>=0.20.3` (daemon & app)
- Zero external runtime dependencies

## Configuration

Define your MCP servers in `~/.agents/mcps/mcp.json` (or configure another path in **Settings → Plugins → MCPsly**):

```json
{
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": {
        "Authorization": "!echo Bearer $(gh auth token)"
      }
    },
    "postgres": {
      "command": "/usr/local/bin/node",
      "args": ["/path/to/mcp-postgres.mjs"]
    }
  }
}
```

> **Tip:** To ensure MCPsly is the single source of truth (so turning a switch off truly disables that server), clear or remove duplicate entries from provider-specific files like `~/.pi/agent/mcp.json` or `~/.gemini/config/mcp_config.json`.

## Installation

Install directly from GitHub:

```bash
paseo plugin add git:iolmoapp/mcpsly
```

Or once approved in the Paseo plugin marketplace:

```bash
paseo plugin add iolmoapp/mcpsly
```

## License

MIT
