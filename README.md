# vscode-agent-launcher

English | [简体中文](README.zh-CN.md)

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-aattaran-vscode-agent-launcher-e8e32ea8/badge.svg)](https://www.tensorblock.co/mcp/servers/github-aattaran-vscode-agent-launcher-e8e32ea8)

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**Zero-dependency MCP server + VS Code extension that lets any AI agent (Antigravity, Claude Desktop, Cursor, Codex) inspect open VS Code windows and launch visible interactive `claude`, `codex`, `gemini`, `kimi`, or `aider` terminal tabs.**

![vscode-agent-launcher demo](screenshots/demo.gif)

Headless subagents hide their work in background logs. `vscode-agent-launcher` lets one AI agent spawn a **real, visible, interactive terminal tab** inside the matching VS Code window so you can watch, steer, or take over at any time.

---

## Security Model

- **Owner-only IPC:** Each VS Code window binds `~/.local/state/vscode-agent-launcher/vscode-<pid>.sock` (`0600`) inside a `0700` state directory.
- **Per-window 256-bit auth:** Every request must present the window's random 256-bit hex token (`0600` manifest), verified with `crypto.timingSafeEqual`.
- **Workspace allowlist:** Paths are canonicalized with `fs.realpathSync` and restricted to open VS Code workspace folders plus configured workspace roots (`vscodeAgentLauncher.workspaceRoots` or `VSCODE_LAUNCHER_ROOTS`).
- **Strict CLI allowlist + safe quoting:** Only `claude`, `codex`, `gemini`, `kimi`, and `aider` can be launched, with POSIX single-quote escaping on prompts.
- **Zero npm dependencies:** Runs on Node.js 20+ built-ins only.

---

## Quick Start

### 1. Build & install the VS Code extension (no `vsce` needed)

```bash
git clone https://github.com/aattaran/vscode-agent-launcher.git
cd vscode-agent-launcher
npm run install:vscode-ext
```

Reload VS Code once (`Ctrl+Shift+P` -> `Developer: Reload Window`).

### 2. Register the MCP server in any MCP client

```bash
# Example: Claude Code
claude mcp add vscode-launcher -- npx -y github:aattaran/vscode-agent-launcher
```

Or in Antigravity / Claude Desktop / Cursor MCP config:

```json
{
  "mcpServers": {
    "vscode-launcher": {
      "command": "npx",
      "args": ["-y", "github:aattaran/vscode-agent-launcher"]
    }
  }
}
```

---

## MCP Tools

| Tool | Description |
| --- | --- |
| `list_vscode_windows` | Lists live VS Code windows, open workspace folders, and open integrated terminals (auto-prunes dead PIDs). |
| `launch_agent_in_vscode` | Opens a visible terminal tab running `claude`, `codex`, `gemini`, `kimi`, or `aider` in the matching VS Code window (or opens a new VS Code window if needed). |

---

## Development & Tests

```bash
npm test
```

## Built by Ali Attaran

- **Newsletter (new open-source drops & engineering teardowns):** [Subscribe on Substack](https://alizoops.substack.com)
- Follow [@aattaran](https://github.com/aattaran) or browse all tools & apps at [zoops.dev](https://zoops.dev)
- Also see [agent-bridge-mcp](https://github.com/aattaran/agent-bridge-mcp), [subagents-mcp](https://github.com/aattaran/subagents-mcp) ($0 API multi-model MCP bridge), and [deepclaude](https://github.com/aattaran/deepclaude) (★2,200+)
- Contact: `ali@zoops.dev`

## License

MIT
