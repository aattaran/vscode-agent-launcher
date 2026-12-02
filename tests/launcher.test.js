import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    launchAgentInVscode,
    listVscodeWindows,
    readWindowManifests,
    resolveWorkspaceDir,
} from '../src/vscode-client.js';

const require = createRequire(import.meta.url);
const {
    buildAgentCommand,
    createWindowServer,
    resolveAllowedWorkspaceDir,
} = require('../vscode-extension/extension.js');

function rawSocketCall(socketPath, line) {
    return new Promise((resolve, reject) => {
        const sock = net.createConnection(socketPath);
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('error', reject);
        sock.on('connect', () => sock.write(line));
        sock.on('data', (c) => { buf += c; });
        sock.on('close', () => resolve(JSON.parse(buf.split('\n')[0])));
    });
}

describe('vscode-agent-launcher (extension socket + client + stdio MCP)', () => {
    let dir;
    let stateDir;
    let wsRoot;
    let appDir;
    let servers;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-launcher-'));
        stateDir = path.join(dir, 'state');
        wsRoot = path.join(dir, 'workspaces');
        appDir = path.join(wsRoot, 'demo-app');
        fs.mkdirSync(appDir, { recursive: true });
        servers = [];
    });

    afterEach(async () => {
        for (const s of servers) await s.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('creates 0600 socket + manifest, routes launch_agent to matching VS Code window, and safely quotes prompts', async () => {
        const launched = [];
        const srv = createWindowServer({
            stateDir,
            workspaceRoots: [wsRoot],
            pid: process.pid,
            getWorkspaces: () => [appDir],
            listTerminals: async () => [{ name: 'Claude (demo-app)', processId: 1234 }],
            launchTerminal: async (entry) => { launched.push(entry); },
        });
        await srv.listen();
        servers.push(srv);

        assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(srv.socketPath).mode & 0o777, 0o600);
        assert.equal(fs.statSync(srv.manifestPath).mode & 0o777, 0o600);

        const windows = await listVscodeWindows({ stateDir });
        assert.equal(windows.length, 1);
        assert.deepEqual(windows[0].workspaces, [appDir]);
        assert.equal(windows[0].terminals[0].name, 'Claude (demo-app)');

        const res = await launchAgentInVscode({
            workspace: 'demo-app',
            agent: 'claude',
            prompt: "check $HOME and `uname` with 'quotes'",
            openWindowIfNeeded: false,
            stateDir,
            workspaceRoots: [wsRoot],
        });
        assert.equal(res.launched, true);
        assert.equal(res.agent, 'claude');
        assert.equal(res.workspace, 'demo-app');
        assert.equal(res.matchedWindowWorkspace, true);
        assert.equal(launched.length, 1);
        assert.equal(launched[0].cwd, fs.realpathSync(appDir));
        assert.equal(launched[0].command, "claude 'check $HOME and `uname` with '\\''quotes'\\'''");

        const codexRes = await launchAgentInVscode({
            workspace: 'demo-app',
            agent: 'codex',
            prompt: 'audit tests',
            openWindowIfNeeded: false,
            stateDir,
            workspaceRoots: [wsRoot],
        });
        assert.equal(codexRes.agent, 'codex');
        assert.equal(launched[1].command, "codex 'audit tests'");
    });

    it('refuses wrong tokens, unsupported agent CLIs, and paths outside allowed workspace roots', async () => {
        const launched = [];
        const srv = createWindowServer({
            stateDir,
            workspaceRoots: [wsRoot],
            pid: process.pid,
            getWorkspaces: () => [appDir],
            listTerminals: async () => [],
            launchTerminal: async (entry) => { launched.push(entry); },
        });
        await srv.listen();
        servers.push(srv);

        const manifest = JSON.parse(fs.readFileSync(srv.manifestPath, 'utf8'));
        const unauth = await rawSocketCall(srv.socketPath, `${JSON.stringify({ token: 'wrong', action: 'list_terminals' })}\n`);
        assert.deepEqual(unauth, { ok: false, error: 'unauthorized' });

        const outside = await rawSocketCall(srv.socketPath, `${JSON.stringify({ token: manifest.token, action: 'launch_agent', cwd: '/etc' })}\n`);
        assert.equal(outside.ok, false);
        assert.match(outside.error, /outside allowed workspace roots/);

        const badAgent = await rawSocketCall(srv.socketPath, `${JSON.stringify({ token: manifest.token, action: 'launch_agent', cwd: appDir, agent: 'rm -rf /' })}\n`);
        assert.equal(badAgent.ok, false);
        assert.match(badAgent.error, /unsupported agent/);
        assert.equal(launched.length, 0);

        assert.throws(() => resolveWorkspaceDir('/etc', [wsRoot]), /outside allowed workspace roots/);
        assert.throws(() => resolveAllowedWorkspaceDir(path.join(appDir, '..', '..'), [wsRoot]), /outside allowed workspace roots/);
        assert.equal(buildAgentCommand('claude'), 'claude');
        assert.equal(buildAgentCommand('aider', 'fix lint'), "aider --message 'fix lint'");
    });

    it('prunes stale manifests for dead PIDs', () => {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        const deadManifest = path.join(stateDir, 'vscode-999999.json');
        fs.writeFileSync(deadManifest, JSON.stringify({ pid: 999999, socketPath: path.join(stateDir, 'vscode-999999.sock'), token: 'dead' }));
        assert.deepEqual(readWindowManifests({ stateDir }), []);
        assert.equal(fs.existsSync(deadManifest), false);
    });

    it('spawns src/mcp.js via a bin symlink over stdio and handles initialize and tools/list', async () => {
        const mcpScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/mcp.js');
        const linkPath = path.join(dir, 'vscode-agent-launcher');
        fs.symlinkSync(mcpScript, linkPath);
        const child = spawn(process.execPath, [linkPath], { stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (c) => { out += c; });

        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
        child.stdin.end();

        await new Promise((resolve) => child.once('exit', resolve));
        const lines = out.trim().split('\n').map((l) => JSON.parse(l));
        assert.equal(lines.length, 2);
        assert.equal(lines[0].result.serverInfo.name, 'vscode-agent-launcher');
        assert.deepEqual(lines[1].result.tools.map((t) => t.name).sort(), ['launch_agent_in_vscode', 'list_vscode_windows']);
    });
});
