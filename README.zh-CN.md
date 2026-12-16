# vscode-agent-launcher

[English](README.md) | 简体中文

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-aattaran-vscode-agent-launcher-e8e32ea8/badge.svg)](https://www.tensorblock.co/mcp/servers/github-aattaran-vscode-agent-launcher-e8e32ea8)

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**零依赖 MCP 服务器 + VS Code 插件：让任意 AI Agent（Antigravity、Claude Desktop、Cursor、Codex）直接列出已打开的 VS Code 窗口与终端，并在对应工作区里启动可见、可交互的 `claude` / `codex` / `gemini` / `kimi` / `aider` 终端标签页。**

![vscode-agent-launcher demo](screenshots/demo.gif)

---

## 安全设计

- **仅限本机用户通信**：每个 VS Code 窗口在 `0700` 目录下绑定 `0600` Unix Socket（`~/.local/state/vscode-agent-launcher/vscode-<pid>.sock`）。
- **每窗口独立 256 位令牌**：每次请求通过 `crypto.timingSafeEqual` 校验 `0600` manifest 中的随机令牌。
- **工作区白名单**：使用 `fs.realpathSync` 校验路径，仅允许已打开的 VS Code 工作区及配置的工作区根目录（`VSCODE_LAUNCHER_ROOTS` 或 `vscodeAgentLauncher.workspaceRoots`）。
- **CLI 白名单 + 安全转义**：仅允许启动 `claude`、`codex`、`gemini`、`kimi`、`aider`，并对提示词做单引号安全转义。
- **零 npm 依赖**：纯 Node.js 20+ 标准库实现。

---

## 快速开始

```bash
git clone https://github.com/aattaran/vscode-agent-launcher.git
cd vscode-agent-launcher
npm run install:vscode-ext
```

在 VS Code 中执行一次 `Developer: Reload Window`，然后在你的 MCP 客户端注册：

```bash
claude mcp add vscode-launcher -- npx -y github:aattaran/vscode-agent-launcher
```

---

## 作者与生态

- 订阅技术通讯：[Substack](https://alizoops.substack.com) · 全部项目：[zoops.dev](https://zoops.dev)
- 关注 [@aattaran](https://github.com/aattaran) 获取后续开源多 Agent 工具
- 同时查看 [subagents-mcp](https://github.com/aattaran/subagents-mcp)（零 API 费用多模型 MCP）与 [deepclaude](https://github.com/aattaran/deepclaude)（★2,200+）

## License

MIT
