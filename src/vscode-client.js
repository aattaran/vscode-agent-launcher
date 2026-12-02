// Client for the local VS Code Agent Launcher extension.
// Scans owner-only ~/.local/state/vscode-agent-launcher/vscode-*.json manifests, prunes dead PIDs,
// and talks to live VS Code windows over their 0600 Unix sockets.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_STATE_DIR = path.join(os.homedir(), '.local', 'state', 'vscode-agent-launcher');

export function getWorkspaceRoots(env = process.env) {
    const raw = String(env.VSCODE_LAUNCHER_ROOTS || '').trim();
    if (raw) {
        return raw.split(path.delimiter).map((p) => p.trim()).filter(Boolean);
    }
    const home = os.homedir();
    return [
        path.join(home, 'workspaces'),
        path.join(home, 'projects'),
        path.join(home, 'code'),
        path.join(home, 'dev'),
    ];
}

export function slugFor(name) {
    return path.basename(String(name).trim()).toLowerCase().replace(/\s+/g, '-');
}

function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err.code === 'EPERM';
    }
}

export function resolveWorkspaceDir(workspace, workspaceRoots = getWorkspaceRoots()) {
    if (typeof workspace !== 'string' || !workspace.trim()) {
        throw new Error('workspace must be a non-empty slug or path');
    }
    const trimmed = workspace.trim();

    if (path.isAbsolute(trimmed)) {
        const realTarget = fs.realpathSync(trimmed);
        if (!fs.statSync(realTarget).isDirectory()) throw new Error(`not a directory: ${realTarget}`);
        const allowed = workspaceRoots.some((root) => {
            try {
                const realRoot = fs.realpathSync(root);
                const rel = path.relative(realRoot, realTarget);
                return rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
            } catch {
                return false;
            }
        });
        if (!allowed) throw new Error(`${realTarget} is outside allowed workspace roots (${workspaceRoots.join(', ')})`);
        return realTarget;
    }

    const want = slugFor(trimmed);
    for (const root of workspaceRoots) {
        if (!fs.existsSync(root)) continue;
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const full = path.join(root, entry.name);
            if (slugFor(full) === want) return fs.realpathSync(full);
        }
    }
    throw new Error(`No workspace matching "${workspace}" found under ${workspaceRoots.join(', ')}`);
}

export function readWindowManifests({ stateDir = DEFAULT_STATE_DIR } = {}) {
    if (!fs.existsSync(stateDir)) return [];
    const live = [];
    for (const file of fs.readdirSync(stateDir)) {
        if (!/^vscode-\d+\.json$/.test(file)) continue;
        const full = path.join(stateDir, file);
        let data;
        try {
            data = JSON.parse(fs.readFileSync(full, 'utf8'));
        } catch {
            continue;
        }
        if (!pidAlive(data?.pid) || !data?.socketPath || !data?.token || !fs.existsSync(data.socketPath)) {
            try { fs.unlinkSync(full); } catch {}
            if (data?.socketPath) { try { fs.unlinkSync(data.socketPath); } catch {} }
            continue;
        }
        live.push(data);
    }
    return live.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
}

export function callWindow(manifest, payload, { timeoutMs = 10_000 } = {}) {
    return new Promise((resolve, reject) => {
        const sock = net.createConnection(manifest.socketPath);
        let settled = false;
        let buf = '';
        const done = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            sock.destroy();
            if (err) reject(err);
            else resolve(val);
        };
        const timer = setTimeout(() => done(new Error(`VS Code window ${manifest.pid} timed out after ${timeoutMs} ms`)), timeoutMs);
        sock.setEncoding('utf8');
        sock.on('error', (err) => done(new Error(`Cannot reach VS Code window ${manifest.pid}: ${err.code || err.message}`)));
        sock.on('connect', () => {
            sock.write(`${JSON.stringify({ ...payload, token: manifest.token })}\n`);
        });
        sock.on('data', (chunk) => {
            buf += chunk;
            const nl = buf.indexOf('\n');
            if (nl === -1) return;
            let resp;
            try {
                resp = JSON.parse(buf.slice(0, nl));
            } catch {
                return done(new Error('VS Code extension returned malformed JSON'));
            }
            if (!resp?.ok) return done(new Error(resp?.error || 'VS Code extension rejected request'));
            done(null, resp.result);
        });
        sock.on('close', () => {
            if (!settled) done(new Error(`VS Code window ${manifest.pid} closed connection before answering`));
        });
    });
}

export async function listVscodeWindows({ stateDir = DEFAULT_STATE_DIR } = {}) {
    const manifests = readWindowManifests({ stateDir });
    const windows = [];
    for (const m of manifests) {
        try {
            const info = await callWindow(m, { action: 'list_terminals' });
            windows.push({ ...info, startedAt: m.startedAt });
        } catch {
            // Stale window that exited between scan and connect.
        }
    }
    return windows;
}

function windowMatchesCwd(manifest, cwd) {
    return (manifest.workspaces || []).some((w) => {
        try {
            const realW = fs.realpathSync(w);
            const rel = path.relative(realW, cwd);
            return rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
        } catch {
            return false;
        }
    });
}

export async function launchAgentInVscode({
    workspace,
    agent = 'claude',
    prompt,
    name,
    openWindowIfNeeded = true,
    stateDir = DEFAULT_STATE_DIR,
    workspaceRoots = getWorkspaceRoots(),
    codeBin = 'code',
    waitForWindowMs = 10_000,
}) {
    const manifests = readWindowManifests({ stateDir });
    const openRoots = manifests.flatMap((m) => Array.isArray(m.workspaces) ? m.workspaces : []);
    const allRoots = [...new Set([...workspaceRoots, ...openRoots])];
    const cwd = resolveWorkspaceDir(workspace, allRoots);

    let current = manifests;
    let target = current.find((m) => windowMatchesCwd(m, cwd)) || current[0] || null;

    if (!target && openWindowIfNeeded) {
        const child = spawn(codeBin, [cwd], { detached: true, stdio: 'ignore' });
        child.unref();
        const deadline = Date.now() + waitForWindowMs;
        while (!target && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 250));
            current = readWindowManifests({ stateDir });
            target = current.find((m) => windowMatchesCwd(m, cwd)) || current[0] || null;
        }
    }

    if (!target) {
        throw new Error(
            'No VS Code window with the vscode-agent-launcher extension is active. '
            + 'Install the extension (`npm run install:vscode-ext`) and reload VS Code once.',
        );
    }

    const result = await callWindow(target, {
        action: 'launch_agent',
        agent,
        cwd,
        ...(prompt ? { prompt } : {}),
        ...(name ? { name } : {}),
    });
    return {
        ...result,
        workspace: slugFor(cwd),
        matchedWindowWorkspace: windowMatchesCwd(target, cwd),
    };
}
