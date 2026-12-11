MCPsly gives every Paseo agent, subagent, and Bot one shared MCP server catalog and a per-session switch menu right above the composer.

Maintain your MCP servers once in `~/.agents/mcps/mcp.json` (or any path configured in Settings) instead of duplicating configs across Antigravity, Pi, Codex, Claude Code, OpenCode, Copilot, ACP providers, and Paseo Bots.

## Per-session switches and general defaults

Click or tap the **MCPsly** pill above the composer on Desktop, Web, iOS, or Android to enable or disable any MCP server for the current session only — both in brand-new draft conversations (before sending the first message, right beside **Import session** and on the New Workspace screen) and in active sessions.

- Changes in the **MCPsly** pill apply only to the current session (never overwriting your general defaults).
- In a new draft conversation, your switches apply once when your first message creates that session.
- In an active session, changes apply immediately when idle (batch-debounced so flipping several switches triggers one clean reload). If a turn is running, MCPsly waits and applies automatically as soon as the turn finishes, or immediately if you tap **Apply now**.
- Future sessions and Paseo Bots always inherit the general defaults configured in **Settings → Plugins → MCPsly** (also reachable directly via the **Settings** button inside the **MCPsly** pill).
- On Desktop and Web the pill opens an anchored popover; on iOS and Android it opens a native bottom sheet. Live changes sync across connected devices automatically.
- Use `/mcpsly [on|off|toggle <name> | all on|off | reload]` or the **MCPsly: Manage shared MCP servers** Command Center action for keyboard control.

## Credential resolution

MCPsly resolves credentials per HTTP or SSE server at session open and reload time:

- Header values starting with `!` run through `/bin/sh -c` (for example `!echo Bearer $(gh auth token)`), and `${ENV_VAR}` placeholders expand from the daemon environment.
- Remote OAuth servers look up stored tokens in `~/.pi/agent/mcp-auth.json` (keyed per server name and URL so personal and work accounts stay separate), refresh expiring tokens automatically, and persist refreshed tokens back to disk with `0600` permissions.
- Servers specifying `auth.provider` read their access token from `~/.pi/agent/auth.json`.

## Setup

Requires Paseo 0.20.3 or later on both daemon and app, and works on macOS, Linux, Windows, Web, iOS, and Android.

1. Place your server definitions under `mcpServers` in `~/.agents/mcps/mcp.json` (standard Pi/Claude MCP JSON shape with `url` or `command`/`args`), or set a custom file path in **Settings → Plugins → MCPsly** (or via `MCPSLY_CONFIG`).
2. Remove or disable duplicate server entries in provider-specific files (such as `~/.pi/agent/mcp.json` or `~/.gemini/config/mcp_config.json`) so providers do not load servers outside MCPsly's switches.
3. Configure default servers for new sessions in **Settings → Plugins → MCPsly**, and override any server per session from the **MCPsly** composer pill.

## Data, permissions, and limits

MCPsly runs locally on the daemon host with zero external runtime dependencies. It reads your configured `mcp.json`, optionally reads and updates OAuth tokens in `$PI_CODING_AGENT_DIR` (`~/.pi/agent/mcp-auth.json` and `auth.json`), executes `!` shell header expressions declared in your `mcp.json`, and stores per-session overrides and general defaults locally in `$PASEO_HOME/plugin-data/mcpsly/state.json`.

MCPsly sends outbound HTTP requests only to OAuth token endpoints defined in your stored OAuth discovery metadata (or `https://oauth2.googleapis.com/token` for Google MCP servers) when refreshing expiring tokens. Tool calls and prompts travel to the MCP servers and model providers you enable.

Providers that report `capabilities.mcpServers: false` and history-only session opens are left unchanged. On Pi, MCP server names must contain only letters, digits, `_`, and `-`.

On draft conversations (before the first message is sent), the New Workspace screen, and local plugin tiles in **Settings → Plugins**, MCPsly wraps the shared `react/jsx-runtime` defensively to display the matching **MCPsly** pill and logo. If a future Paseo release changes those internals, the pill continues working on all active sessions alongside `/mcpsly` and Settings.
