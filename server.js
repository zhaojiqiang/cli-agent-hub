// CLI Agent Hub — local browser console to manage CLI agent conversations.
// Each session spawns a real CLI (claude/gemini/codex) in a PTY, so it uses
// that tool's own login — no API key needed.

import express from 'express';
import { WebSocketServer } from 'ws';
import { spawn } from 'node-pty';
import headless from '@xterm/headless';
import serializeMod from '@xterm/addon-serialize';

const HeadlessTerminal = headless.Terminal;
const SerializeAddon = serializeMod.SerializeAddon || serializeMod.default?.SerializeAddon;
import { createServer } from 'http';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import fs from 'fs';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 7799;

// Add or tweak agents here. `cmd` must be on PATH.
// `yolo` = extra args to auto-approve everything (skip permission prompts).
// claude gets a fixed --session-id at creation so "继续" can --resume EXACTLY
// that conversation (not `--continue`, which grabs whatever ran last in the cwd).
const AGENTS = {
  claude: { label: 'Claude', cmd: 'claude', args: [], yolo: ['--dangerously-skip-permissions'] },
  gemini: { label: 'Gemini', cmd: 'gemini', args: [], yolo: ['--yolo'] },
  codex:  { label: 'Codex',  cmd: 'codex',  args: [], yolo: ['--dangerously-bypass-approvals-and-sandbox'] },
};

// Local persistence: keep the left-side session list + terminal history across
// server restarts. Stored centrally (sessions span many projects).
const DEFAULT_DATA_DIR = path.join(process.env.HOME, '.cli-agent-hub');
const LEGACY_DATA_DIR = path.join(process.env.HOME, '.ai-cli-hub');
const DATA_DIR = process.env.CLI_AGENT_HUB_DATA_DIR
  || (fs.existsSync(DEFAULT_DATA_DIR) || !fs.existsSync(LEGACY_DATA_DIR) ? DEFAULT_DATA_DIR : LEGACY_DATA_DIR);
const LIST_FILE = path.join(DATA_DIR, 'sessions.json');
const snapFile = (id) => path.join(DATA_DIR, `${id}.snap`);
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch { /* ignore */ }

/** @type {Map<string, {id:string,name:string,agent:string,cwd:string,yolo:boolean,pty:import('node-pty').IPty,hterm:any,serial:any,alive:boolean,exitCode:number|null}>} */
const sessions = new Map();
/** @type {Set<import('ws').WebSocket>} */
const clients = new Set();

function sessionList() {
  return [...sessions.values()].map((s) => ({
    id: s.id, name: s.name, agent: s.agent, cwd: s.cwd, yolo: s.yolo, alive: s.alive, exitCode: s.exitCode,
  }));
}

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(data);
}

function broadcastSessions() {
  broadcast({ type: 'sessions', sessions: sessionList() });
}

function resolveCwd(cwd) {
  if (cwd && typeof cwd === 'string') {
    try {
      const abs = path.resolve(cwd.replace(/^~(?=$|\/)/, process.env.HOME));
      if (fs.statSync(abs).isDirectory()) return abs;
    } catch { /* fall through to HOME */ }
  }
  return process.env.HOME;
}

// ---------- Persistence ----------
function persistList() {
  const data = [...sessions.values()].map((s) => ({
    id: s.id, name: s.name, agent: s.agent, cwd: s.cwd, yolo: s.yolo,
    claudeId: s.claudeId || null, createdAt: s.createdAt,
  }));
  try { fs.writeFileSync(LIST_FILE, JSON.stringify(data, null, 2)); } catch { /* ignore */ }
}

function persistSnap(s) {
  if (!s.serial) return; // archived (loaded) sessions keep their existing .snap file
  try { fs.writeFileSync(snapFile(s.id), s.serial.serialize()); } catch { /* ignore */ }
}

function persistAll() {
  for (const s of sessions.values()) persistSnap(s);
  persistList();
}

function loadPersisted() {
  let list;
  try { list = JSON.parse(fs.readFileSync(LIST_FILE, 'utf8')); } catch { return; }
  for (const m of list) {
    let snap = '';
    try { snap = fs.readFileSync(snapFile(m.id), 'utf8'); } catch { /* no snapshot */ }
    sessions.set(m.id, {
      id: m.id, name: m.name, agent: m.agent, cwd: m.cwd, yolo: !!m.yolo,
      claudeId: m.claudeId || null,
      createdAt: m.createdAt || Date.now(),
      pty: null, hterm: null, serial: null, snap,
      alive: false, exitCode: null,
    });
  }
}

// ---------- Session lifecycle ----------
// Spawn the agent CLI and a headless terminal that mirrors it (for scrollback).
function attachPty(session, extraArgs = []) {
  const agent = AGENTS[session.agent];
  const args = [
    ...agent.args,
    ...(session.yolo && agent.yolo ? agent.yolo : []),
    ...extraArgs,
  ];
  const cols = session.cols || 80;
  const rows = session.rows || 24;
  const pty = spawn(agent.cmd, args, {
    name: 'xterm-256color', cols, rows, cwd: session.cwd, env: process.env,
  });
  const hterm = new HeadlessTerminal({ cols, rows, scrollback: 20000, allowProposedApi: true });
  const serial = new SerializeAddon();
  hterm.loadAddon(serial);

  session.pty = pty;
  session.hterm = hterm;
  session.serial = serial;
  session.alive = true;
  session.exitCode = null;
  session.snap = '';

  pty.onData((data) => {
    hterm.write(data);
    broadcast({ type: 'data', id: session.id, data });
  });
  pty.onExit(({ exitCode }) => {
    if (session.deleted) return; // being removed — don't re-save its snapshot
    session.alive = false;
    session.exitCode = exitCode;
    persistSnap(session); // keep the final history on disk
    persistList();
    broadcast({ type: 'exit', id: session.id, code: exitCode });
    broadcastSessions();
  });
}

function createSession(agentKey, name, cwd, yolo) {
  const agent = AGENTS[agentKey];
  if (!agent) throw new Error(`未知的 agent: ${agentKey}`);
  const session = {
    id: randomUUID(),
    name: name?.trim() || `${agent.label} ${sessions.size + 1}`,
    agent: agentKey,
    cwd: resolveCwd(cwd),
    yolo: !!yolo && agent.yolo?.length > 0,
    // Pin claude's conversation id so "继续" resumes exactly this one.
    claudeId: agentKey === 'claude' ? randomUUID() : null,
    createdAt: Date.now(),
    snap: '',
  };
  sessions.set(session.id, session);
  attachPty(session, session.claudeId ? ['--session-id', session.claudeId] : []);
  persistList();
  broadcastSessions();
  return session;
}

// "继续": re-spawn a dead session in its original cwd. For claude we --resume the
// exact pinned conversation; sessions without a pinned id start fresh (use /resume).
function reopenSession(id) {
  const s = sessions.get(id);
  if (!s || s.alive) return;
  let extra = [];
  if (s.agent === 'claude') {
    if (s.claudeId) {
      extra = ['--resume', s.claudeId]; // pinned conversation → resume exactly it
    } else {
      // Legacy session (created before id-pinning): its old conversation can't be
      // precisely resumed. Pin a fresh id now so future reopens work.
      s.claudeId = randomUUID();
      extra = ['--session-id', s.claudeId];
    }
  }
  attachPty(s, extra);
  persistList();
  broadcastSessions();
}

// "关闭": kill the process but keep the session + history (archived).
function closeSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  if (s.alive && s.pty) { try { s.pty.kill(); } catch { /* already gone */ } }
  else { s.alive = false; persistSnap(s); persistList(); broadcastSessions(); }
}

// "删除": remove entirely, from memory and disk.
function deleteSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  s.deleted = true;
  s.serial = null; // so the async onExit's persistSnap becomes a no-op
  if (s.alive && s.pty) { try { s.pty.kill(); } catch { /* ignore */ } }
  sessions.delete(id);
  try { fs.unlinkSync(snapFile(id)); } catch { /* no file */ }
  persistList();
  broadcastSessions();
}

// "导出": write the conversation as plain text into the session's project dir.
function termPlainText(term) {
  const buf = term.buffer.active;
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    out.push(line ? line.translateToString(true) : '');
  }
  return out.join('\n').replace(/\s+$/, '') + '\n';
}

function exportSession(id, cb) {
  const s = sessions.get(id);
  if (!s) return cb(new Error('会话不存在'));
  const write = (term, disposeTemp) => {
    const text = termPlainText(term);
    if (disposeTemp) { try { term.dispose(); } catch { /* ignore */ } }
    const safe = (s.name || s.agent).replace(/[^\w.\-一-龥]+/g, '_').slice(0, 40);
    const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const file = path.join(resolveCwd(s.cwd), `${safe}-${ts}.txt`);
    try { fs.writeFileSync(file, text); cb(null, file); } catch (e) { cb(e); }
  };
  if (s.hterm) write(s.hterm, false);
  else {
    const tmp = new HeadlessTerminal({ cols: 200, rows: 50, scrollback: 20000, allowProposedApi: true });
    tmp.write(s.snap || '', () => write(tmp, true)); // wait for write to flush
  }
}

// Read the real project directories from Claude Code's history. Each
// ~/.claude/projects/<encoded>/<session>.jsonl line carries a `cwd` field,
// so we recover actual paths (decoding the dir name would be lossy).
function recentProjects(limit = 30) {
  const base = path.join(process.env.HOME, '.claude', 'projects');
  const found = new Map(); // cwd -> mtimeMs (newest)
  let dirs;
  try { dirs = fs.readdirSync(base, { withFileTypes: true }); } catch { return []; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(base, d.name);
    let files;
    try {
      files = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => { const p = path.join(dir, f); return { p, m: fs.statSync(p).mtimeMs }; })
        .sort((a, b) => b.m - a.m);
    } catch { continue; }
    if (!files.length) continue;
    const cwd = firstCwd(files[0].p);
    if (cwd) found.set(cwd, Math.max(found.get(cwd) || 0, files[0].m));
  }
  return [...found.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([cwd]) => cwd);
}

// The `cwd` field is the same throughout a session file but only appears on
// message lines (not the first metadata line, and after a large hook line).
// Scan up to 2MB and pull the first "cwd":"..." occurrence.
function firstCwd(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(2_000_000);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const text = buf.toString('utf8', 0, n);
    const m = text.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
    if (!m) return null;
    return JSON.parse(`"${m[1]}"`); // unescape JSON string
  } catch { return null; }
}

const app = express();
app.get('/favicon.ico', (_req, res) => res.redirect(301, '/favicon.svg'));
app.get('/api/projects', (_req, res) => res.json(recentProjects()));
app.use(express.static(path.join(__dirname, 'public')));
// Serve xterm assets straight from node_modules (local tool, fine).
app.use('/nm', express.static(path.join(__dirname, 'node_modules')));

const server = createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  clients.add(ws);
  send(ws, { type: 'agents', agents: Object.fromEntries(
    Object.entries(AGENTS).map(([k, v]) => [k, v.label])) });
  send(ws, { type: 'sessions', sessions: sessionList() });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const s = msg.id ? sessions.get(msg.id) : null;

    switch (msg.type) {
      case 'create':
        try {
          const created = createSession(msg.agent, msg.name, msg.cwd, msg.yolo);
          send(ws, { type: 'created', id: created.id });
        } catch (e) {
          send(ws, { type: 'error', message: e.message });
        }
        break;
      case 'attach': // replay full history (live: serialize; archived: saved snap)
        if (s) send(ws, { type: 'data', id: s.id, replay: true,
          data: s.serial ? s.serial.serialize() : (s.snap || '') });
        break;
      case 'input':
        if (s && s.alive && s.pty) s.pty.write(msg.data);
        break;
      case 'resize':
        if (s && msg.cols > 0 && msg.rows > 0) {
          s.cols = msg.cols; s.rows = msg.rows; // remember so reopen starts at this size
          if (s.hterm) { try { s.hterm.resize(msg.cols, msg.rows); } catch { /* ignore */ } }
          if (s.alive && s.pty) { try { s.pty.resize(msg.cols, msg.rows); } catch { /* race on exit */ } }
        }
        break;
      case 'rename':
        if (s && msg.name?.trim()) { s.name = msg.name.trim(); persistList(); broadcastSessions(); }
        break;
      case 'close':
        if (msg.id) closeSession(msg.id);
        break;
      case 'reopen':
        if (msg.id) reopenSession(msg.id);
        break;
      case 'delete':
        if (msg.id) deleteSession(msg.id);
        break;
      case 'export':
        if (s) exportSession(s.id, (err, file) => {
          if (err) send(ws, { type: 'error', message: '导出失败: ' + err.message });
          else send(ws, { type: 'exported', id: s.id, file });
        });
        break;
    }
  });

  ws.on('close', () => clients.delete(ws));
});

loadPersisted(); // restore the left-side list (as archived/dead sessions)
setInterval(() => { for (const s of sessions.values()) persistSnap(s); }, 10000);

server.listen(PORT, () => {
  console.log(`\n  CLI Agent Hub 已启动  →  http://localhost:${PORT}\n`);
  console.log(`  可管理的 agent: ${Object.keys(AGENTS).join(', ')}`);
  console.log(`  会话持久化目录: ${DATA_DIR}  (已恢复 ${sessions.size} 个会话)`);
  console.log(`  停止: Ctrl+C\n`);
});

function shutdown() {
  persistAll(); // save list + final snapshots before exiting
  for (const s of sessions.values()) { try { s.pty?.kill(); } catch { /* ignore */ } }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
