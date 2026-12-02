'use strict';

// Zero-dependency VS Code extension that exposes an owner-only Unix socket (0600)
// authenticated with a per-window 256-bit token (0600) so local MCP agents can list
// open VS Code windows/terminals and launch visible interactive coding-agent tabs.

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
let vscode = null;
try { vscode = require('vscode'); } catch {}

const MAX_LINE_BYTES = 64 * 1024;
const HEADER_TIMEOUT_MS = 5_000;
const MAX_PROMPT_CHARS = 20_000;
const ALLOWED_AGENTS = new Set(['claude', 'codex', 'gemini', 'kimi', 'aider']);

function defaultStateDir(home = os.homedir()) {
    return path.join(home, '.local', 'state', 'vscode-agent-launcher');
}

function defaultWorkspaceRoots(home = os.homedir()) {
    const raw = String(process.env.VSCODE_LAUNCHER_ROOTS || '').trim();
    if (raw) return raw.split(path.delimiter).map((p) => p.trim()).filter(Boolean);
    return [
        path.join(home, 'workspaces'),
        path.join(home, 'projects'),
        path.join(home, 'code'),
        path.join(home, 'dev'),
    ];
}

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function tokensMatch(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') return false;
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function shellSingleQuote(str) {
    return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function resolveAllowedWorkspaceDir(targetPath, workspaceRoots) {
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
        throw new Error('cwd must be a non-empty path');
    }
    let realTarget;
    try {
        realTarget = fs.realpathSync(targetPath);
    } catch (err) {
        throw new Error(`cwd does not exist: ${targetPath} (${err.code || err.message})`);
    }
    if (!fs.statSync(realTarget).isDirectory()) {
        throw new Error(`cwd is not a directory: ${realTarget}`);
    }
    const allowed = workspaceRoots.some((root) => {
        let realRoot;
        try {
            realRoot = fs.realpathSync(root);
        } catch {
            return false;
        }
        const rel = path.relative(realRoot, realTarget);
        return rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
    });
    if (!allowed) {
        throw new Error(`cwd ${realTarget} is outside allowed workspace roots`);
    }
    return realTarget;
}

function buildAgentCommand(agent, prompt) {
    const bin = String(agent || 'claude').trim().toLowerCase();
    if (!ALLOWED_AGENTS.has(bin)) {
        throw new Error(`unsupported agent "${bin}". Allowed: ${[...ALLOWED_AGENTS].join(', ')}`);
    }
    if (prompt === undefined || prompt === null || String(prompt).trim() === '') {
        return bin;
    }
    const text = String(prompt);
    if (text.length > MAX_PROMPT_CHARS) {
        throw new Error(`prompt exceeds ${MAX_PROMPT_CHARS} characters`);
    }
    if (bin === 'aider') return `aider --message ${shellSingleQuote(text)}`;
    return `${bin} ${shellSingleQuote(text)}`;
}

function writeOwnerJson(file, data) {
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
}

function createWindowServer({
    stateDir = defaultStateDir(),
    workspaceRoots = defaultWorkspaceRoots(),
    pid = process.pid,
    getWorkspaces,
    listTerminals,
    launchTerminal,
}) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(stateDir, 0o700);
    const socketPath = path.join(stateDir, `vscode-${pid}.sock`);
    const manifestPath = path.join(stateDir, `vscode-${pid}.json`);
    const token = crypto.randomBytes(32).toString('hex');
    const startedAt = new Date().toISOString();
    const activeSockets = new Set();
    let server = null;
    let bound = false;

    function writeManifest() {
        writeOwnerJson(manifestPath, {
            pid,
            socketPath,
            token,
            workspaces: getWorkspaces(),
            startedAt,
        });
    }

    function sendAndClose(sock, payload) {
        if (!sock.destroyed) sock.end(`${JSON.stringify(payload)}\n`);
    }

    async function handleLine(sock, line) {
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            return sendAndClose(sock, { ok: false, error: 'malformed request' });
        }
        if (!isPlainObject(msg)) {
            return sendAndClose(sock, { ok: false, error: 'malformed request' });
        }
        if (!tokensMatch(msg.token, token)) {
            return sendAndClose(sock, { ok: false, error: 'unauthorized' });
        }

        if (msg.action === 'list_terminals') {
            return sendAndClose(sock, {
                ok: true,
                result: {
                    pid,
                    workspaces: getWorkspaces(),
                    terminals: await listTerminals(),
                },
            });
        }

        if (msg.action === 'launch_agent') {
            try {
                const effectiveRoots = [...new Set([...workspaceRoots, ...(getWorkspaces() || [])])];
                const cwd = resolveAllowedWorkspaceDir(msg.cwd, effectiveRoots);
                const agent = String(msg.agent || 'claude').trim().toLowerCase();
                const command = buildAgentCommand(agent, msg.prompt);
                const label = agent.charAt(0).toUpperCase() + agent.slice(1);
                const name = typeof msg.name === 'string' && msg.name.trim()
                    ? msg.name.trim().slice(0, 80)
                    : `${label} (${path.basename(cwd)})`;
                await launchTerminal({ name, cwd, command });
                return sendAndClose(sock, {
                    ok: true,
                    result: { pid, cwd, agent, terminalName: name, launched: true },
                });
            } catch (err) {
                return sendAndClose(sock, { ok: false, error: err.message });
            }
        }

        return sendAndClose(sock, { ok: false, error: `unsupported action: ${String(msg.action)}` });
    }

    function accept(sock) {
        activeSockets.add(sock);
        let chunks = [];
        let totalBytes = 0;
        let handled = false;
        sock.setTimeout(HEADER_TIMEOUT_MS, () => {
            if (handled) return;
            handled = true;
            sendAndClose(sock, { ok: false, error: 'request timeout' });
        });
        sock.on('data', (chunk) => {
            if (handled) return;
            totalBytes += chunk.length;
            if (totalBytes > MAX_LINE_BYTES) {
                handled = true;
                sock.setTimeout(0);
                sendAndClose(sock, { ok: false, error: 'request too large' });
                return;
            }
            const nl = chunk.indexOf(0x0a);
            if (nl === -1) {
                chunks.push(chunk);
                return;
            }
            handled = true;
            sock.setTimeout(0);
            chunks.push(chunk.subarray(0, nl));
            const line = Buffer.concat(chunks).toString('utf8');
            chunks = [];
            handleLine(sock, line).catch((err) => sendAndClose(sock, { ok: false, error: err.message }));
        });
        sock.on('end', () => {
            if (handled) return;
            handled = true;
            sock.setTimeout(0);
            sendAndClose(sock, { ok: false, error: 'malformed request' });
        });
        sock.on('error', () => {});
        sock.on('close', () => activeSockets.delete(sock));
    }

    async function listen() {
        try {
            if (fs.lstatSync(socketPath).isSocket()) fs.unlinkSync(socketPath);
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
        }
        server = net.createServer(accept);
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(socketPath, resolve);
        });
        bound = true;
        fs.chmodSync(socketPath, 0o600);
        writeManifest();
    }

    function close() {
        for (const s of activeSockets) s.destroy();
        activeSockets.clear();
        const cleanup = () => {
            if (!bound) return;
            bound = false;
            try { fs.unlinkSync(socketPath); } catch {}
            try { fs.unlinkSync(manifestPath); } catch {}
        };
        if (!server) {
            cleanup();
            return Promise.resolve();
        }
        const s = server;
        server = null;
        return new Promise((resolve) => s.close(() => { cleanup(); resolve(); }));
    }

    return { socketPath, manifestPath, listen, close, writeManifest };
}

let activeServer = null;

async function activate(context) {
    const getWorkspaces = () => (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    const listTerminals = async () => Promise.all(
        vscode.window.terminals.map(async (t) => ({
            name: t.name,
            processId: await t.processId.catch(() => null),
        })),
    );
    const launchTerminal = async ({ name, cwd, command }) => {
        const term = vscode.window.createTerminal({ name, cwd });
        term.show(false);
        term.sendText(command, true);
    };
    const configuredRoots = vscode.workspace.getConfiguration('vscodeAgentLauncher').get('workspaceRoots');
    const workspaceRoots = Array.isArray(configuredRoots) && configuredRoots.length
        ? configuredRoots
        : defaultWorkspaceRoots();

    activeServer = createWindowServer({ workspaceRoots, getWorkspaces, listTerminals, launchTerminal });
    await activeServer.listen();

    context.subscriptions.push(
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
            try { activeServer?.writeManifest(); } catch {}
        }),
        vscode.commands.registerCommand('vscodeAgentLauncher.status', () => {
            vscode.window.showInformationMessage(`VS Code Agent Launcher listening on ${activeServer?.socketPath || 'inactive'}`);
        }),
        { dispose: () => { activeServer?.close(); } },
    );
}

async function deactivate() {
    if (activeServer) {
        const s = activeServer;
        activeServer = null;
        await s.close();
    }
}

module.exports = {
    activate,
    deactivate,
    ALLOWED_AGENTS,
    buildAgentCommand,
    createWindowServer,
    resolveAllowedWorkspaceDir,
    shellSingleQuote,
};
