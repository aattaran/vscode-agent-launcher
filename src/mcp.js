#!/usr/bin/env node
// Zero-dependency MCP stdio server (JSON-RPC 2.0 over newline-delimited stdin/stdout)
// exposing VS Code window inspection and visible interactive coding-agent terminal launching.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { launchAgentInVscode, listVscodeWindows } from './vscode-client.js';

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
    {
        name: 'list_vscode_windows',
        description: 'List active VS Code windows running the vscode-agent-launcher extension, their open workspace folders, and their open integrated terminals.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
    },
    {
        name: 'launch_agent_in_vscode',
        description: 'Open a new visible interactive coding-agent terminal tab inside VS Code for a workspace (supports claude, codex, gemini, kimi, and aider).',
        inputSchema: {
            type: 'object',
            properties: {
                workspace: {
                    type: 'string',
                    description: 'Workspace folder slug (e.g. "my-app") or absolute path inside an allowed workspace root.',
                },
                agent: {
                    type: 'string',
                    enum: ['claude', 'codex', 'gemini', 'kimi', 'aider'],
                    description: 'Coding agent CLI to launch in the visible VS Code terminal (default: "claude").',
                },
                prompt: {
                    type: 'string',
                    description: 'Optional initial prompt passed to the launched agent.',
                },
                name: {
                    type: 'string',
                    description: 'Optional VS Code terminal tab title.',
                },
                open_window_if_needed: {
                    type: 'boolean',
                    description: 'If no VS Code window is open yet, run `code <workspace>` and wait for it to come up (default true).',
                },
            },
            required: ['workspace'],
            additionalProperties: false,
        },
    },
];

export async function handleJsonRpc(msg, deps = { listVscodeWindows, launchAgentInVscode }) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
        return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    if (msg.id === undefined) return null;

    if (msg.method === 'initialize') {
        return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                protocolVersion: PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: 'vscode-agent-launcher', version: '0.1.0' },
            },
        };
    }

    if (msg.method === 'ping') {
        return { jsonrpc: '2.0', id: msg.id, result: {} };
    }

    if (msg.method === 'tools/list') {
        return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } };
    }

    if (msg.method === 'tools/call') {
        const name = msg.params?.name;
        const args = msg.params?.arguments ?? {};
        try {
            if (name === 'list_vscode_windows') {
                const windows = await deps.listVscodeWindows();
                return {
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: { content: [{ type: 'text', text: JSON.stringify({ windows }, null, 2) }] },
                };
            }
            if (name === 'launch_agent_in_vscode') {
                const launched = await deps.launchAgentInVscode({
                    workspace: args.workspace,
                    agent: args.agent || 'claude',
                    prompt: args.prompt,
                    name: args.name,
                    openWindowIfNeeded: args.open_window_if_needed ?? true,
                });
                return {
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: { content: [{ type: 'text', text: JSON.stringify(launched, null, 2) }] },
                };
            }
            return {
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32602, message: `Unknown tool: ${String(name)}` },
            };
        } catch (err) {
            return {
                jsonrpc: '2.0',
                id: msg.id,
                result: { isError: true, content: [{ type: 'text', text: err.message }] },
            };
        }
    }

    return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${String(msg.method)}` } };
}

function main() {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', async (line) => {
        if (!line.trim()) return;
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
            return;
        }
        const reply = await handleJsonRpc(msg);
        if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    });
}

function isExecutedDirectly() {
    if (!process.argv[1]) return false;
    try {
        return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
    }
}

if (isExecutedDirectly()) main();
