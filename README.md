# MCPsly

One shared MCP server catalog to add, toggle, sync, and delete MCPs everywhere — with bidirectional CLI/Bot sync, a top-left sidebar screen, and a per-session switch pill for every [Paseo](https://paseo.sh) agent, subagent, Bot, and standalone terminal CLI across Desktop, Web, iOS, and Android.

![MCPsly Hero](assets/hero.png)

## Features

- **Single source of truth everywhere:** Reads `~/.agents/mcps/mcp.json` (configurable in Settings or via `MCPSLY_CONFIG`) and delivers enabled MCP servers to Antigravity, Gemini (`antigravitly`), Pi, OpenCode, Codex, Claude Code, GitHub Copilot, OMP, ACP providers, subagents, Paseo Bots, and standalone terminal CLIs.
- **Bidirectional CLI & Bot synchronization:** Keeps `~/.pi/agent/mcp.json`, `~/.config/opencode/opencode.json` (v2 `mcp.servers`), `~/.gemini/config/mcp_config.json`, `~/.codex/config.toml` (`# mcpsly:start ... # mcpsly:end`), and `~/.claude.json` in sync with your General Settings defaults. Adding an MCP to any supported CLI or Paseo Bot automatically imports it into `mcp.json` and syncs it everywhere.
- **Paseo per-session isolation & native Code Mode:** OpenCode and Pi sessions receive per-session native config directories (`OPENCODE_CONFIG_DIR/opencode.json` with native Code Mode `codemode: true` and `PI_CODING_AGENT_DIR/mcp.json` preserving `exposure`, `toolExposure`, `description`, and live OAuth/provider auth), avoiding eager tool schema bloat while keeping standalone CLI configs untouched. Codex and Claude Code use per-session stripped shadow directories (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`), and Antigravity uses `--gemini-dir` isolation — all cleaned up automatically on archive.
- **In-session & pre-send `MCPsly` composer pill (session-only):** Toggle any MCP server on or off right above the composer for **this session only** — before sending the first message in a new conversation (right beside **Import session** and on the New Workspace screen) as well as in any active session, with batch-debounced live reload when idle and automatic apply after busy turns.
- **Desktop, Web, iOS & Android:** 100% React Native & Paseo UI components — anchored popover on Desktop/Web, native bottom sheet on iOS/Android, with search filtering, batch `All on` / `All off`, per-platform sync controls, and real-time cross-device sync.
- **Automatic credential resolution & standalone auth bridge:** Supports `!` shell command headers (e.g. `!echo Bearer $(gh auth token)`), `${ENV_VAR}` expansion, OAuth refresh with atomic `0600` write-back to `~/.pi/agent/mcp-auth.json`, and `auth.provider` lookups from `~/.pi/agent/auth.json` — both inside Paseo and in standalone CLIs via MCPsly's bundled zero-dependency `mcp-bridge.mjs`.
- **Create & delete everywhere from Settings:** Add a brand-new HTTP, SSE, or STDIO MCP server directly from the MCPsly screen (`+ Add MCP`) to fan it out across every synced CLI and Bot automatically, or click the trash button beside any server's toggle to permanently remove it from `mcp.json` and every synced platform with confirmation.
- **Top-left sidebar shortcut & full screen:** Opens MCPsly straight from the top-left sidebar header on Desktop, Web, iOS, and Android (toggleable under **Settings → Sidebar**), while also staying available in **Settings → Plugins → MCPsly**.
- **Slash command & Command Center:** Run `/mcpsly [on|off|toggle <name> | all on|off | reload]` or open **MCPsly: Manage shared MCP servers** from `Cmd+K` / `Ctrl+K`.

![Add and Delete Shared MCP Servers Everywhere](assets/manage.png)

![Terminal CLI Parity and Bidirectional Sync](assets/cli-sync.png)

![Desktop Popover and Mobile Bottom Sheet](assets/popover.png)

![One Shared Config for Every Agent, CLI, and Bot](assets/providers.png)

## Supported Platforms

| Platform | Paseo Session Delivery | Standalone CLI Sync | Bidirectional Import | Per-Session Isolation |
| --- | --- | --- | --- | --- |
| **Antigravity (`agy`)** | ACP `mcpServers` | `~/.gemini/config/mcp_config.json` | Yes | `--gemini-dir` shadow |
| **Gemini (`antigravitly`)** | Per-session `MCPSLY_GEMINI_MCP_CONFIG` (`mcp.json` + auth bridge) | `$PASEO_HOME/plugin-data/antigravitly/mcp.json` | Yes | Per-session `antigravitly/mcp.json` |
| **Pi (`pi`)** | Native per-session `mcp.json` (`codemode` / `exposure` preserved) | `~/.pi/agent/mcp.json` | Yes | Per-session `PI_CODING_AGENT_DIR` |
| **OpenCode (`opencode`)** | Native per-session `opencode.json` (`codemode: true`) | `~/.config/opencode/opencode.json` (`mcp.servers`) | Yes | Per-session `OPENCODE_CONFIG_DIR` + dedicated wrap |
| **Codex (`codex`)** | Per-session `mcp_servers` (native deferred) | `~/.codex/config.toml` (`# mcpsly:start..end`) | Yes | Per-session `CODEX_HOME` shadow |
| **Claude Code (`claude`)** | Native `mcpServers` (`ToolSearch` deferred) | `~/.claude.json` (`mcpServers`) | Yes | Per-session `CLAUDE_CONFIG_DIR` shadow |
| **Paseo Bots & Subagents** | Inherited via `agent.open.before` | Automatic via Paseo hook | Yes (`assistants.json`) | Per-session switches |
| **Copilot / OMP / ACP** | Paseo `agent.open.before` | — | — | Per-session switches |

Codex sessions isolate MCP configuration while sharing SQLite storage through
`CODEX_SQLITE_HOME` (defaults to the original Codex home). Existing database
overrides take precedence. Restart existing Codex processes after upgrading.
Legacy shadows with local SQLite files are retained on archive for recovery.
This change does not repair previously corrupted databases.

## Requirements

- Paseo `>=0.20.3` (daemon & app)
- Zero external runtime dependencies

## Configuration

Define your MCP servers in `~/.agents/mcps/mcp.json` (or add a server via any synced CLI or Paseo Bot and let MCPsly import it automatically):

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

## Installation

Install directly from GitHub:

```bash
paseo plugin add git:iolmoapp/mcpsly
```

Or from the Paseo plugin marketplace:

```bash
paseo plugin add iolmoapp/mcpsly
```

## License

MIT
