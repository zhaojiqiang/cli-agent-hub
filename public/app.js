/* global Terminal, FitAddon */
'use strict';

const termsEl = document.getElementById('terminals');
const listEl = document.getElementById('session-list');
const agentBtnsEl = document.getElementById('agent-buttons');
const emptyEl = document.getElementById('empty');
const statusEl = document.getElementById('conn-status');
const cwdInput = document.getElementById('cwd-input');
const projectListEl = document.getElementById('project-list');
const yoloCheck = document.getElementById('yolo-check');

const CWD_KEY = 'cli-agent-hub:last-cwd';
const YOLO_KEY = 'cli-agent-hub:yolo';
const LEGACY_CWD_KEY = 'ai-cli-hub:last-cwd';
const LEGACY_YOLO_KEY = 'ai-cli-hub:yolo';
const CTRL_U = '\x15';
const ESC = '\x1b';
cwdInput.value = localStorage.getItem(CWD_KEY) || localStorage.getItem(LEGACY_CWD_KEY) || '';
yoloCheck.checked = (localStorage.getItem(YOLO_KEY) || localStorage.getItem(LEGACY_YOLO_KEY)) === '1';
yoloCheck.onchange = () => localStorage.setItem(YOLO_KEY, yoloCheck.checked ? '1' : '0');

// Stop controls: send a control byte to the active session, then refocus it.
const toolbarEl = document.getElementById('term-toolbar');
function sendToActive(data) {
  if (!activeId) return;
  sendWS({ type: 'input', id: activeId, data });
  const v = views.get(activeId);
  if (v) v.term.focus();
}
document.getElementById('btn-esc').onclick = () => sendToActive(ESC);        // Esc
document.getElementById('btn-ctrlc').onclick = () => sendToActive('\x03');   // Ctrl+C

function copyTerminalSelection(term) {
  const selected = term.getSelection();
  if (!selected) return;
  navigator.clipboard?.writeText(selected).catch(() => {});
  term.clearSelection();
}

function cancelTerminalPrompt(id) {
  sendWS({ type: 'input', id, data: CTRL_U + ESC });
}

function hasTextSelection(el) {
  return typeof el.selectionStart === 'number' && el.selectionStart !== el.selectionEnd;
}

function clearFocusedTextInput(el) {
  if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return false;
  if (hasTextSelection(el)) return false; // keep normal copy behavior for selected text
  el.value = '';
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'c') return;
  if (clearFocusedTextInput(document.activeElement)) e.preventDefault();
}, true);

function updateToolbar() {
  const s = sessions.find((x) => x.id === activeId);
  toolbarEl.classList.toggle('hidden', !(s && s.alive));
}

// Populate the project dropdown from Claude history (real cwd paths).
fetch('/api/projects')
  .then((r) => r.json())
  .then((paths) => {
    projectListEl.innerHTML = '';
    for (const p of paths) {
      const opt = document.createElement('option');
      opt.value = p;
      projectListEl.appendChild(opt);
    }
  })
  .catch(() => { /* no history yet */ });

const XTERM_THEME = {
  background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5',
  selectionBackground: '#33467c',
  black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68',
  blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
  brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a',
  brightYellow: '#e0af68', brightBlue: '#7aa2f7', brightMagenta: '#bb9af7',
  brightCyan: '#7dcfff', brightWhite: '#c0caf5',
};

/** id -> { term, fit, wrap, attached } */
const views = new Map();
let agents = {};
let sessions = [];
let activeId = null;
let ws = null;
let editingId = null;   // session id being renamed inline
let editBuffer = '';    // current text while renaming

// ---------- WebSocket ----------
function connect() {
  ws = new WebSocket(`ws://${location.host}`);
  ws.onopen = () => setStatus('已连接', 'ok');
  ws.onclose = () => { setStatus('已断开 — 重连中…', 'off'); setTimeout(connect, 1000); };
  ws.onerror = () => setStatus('连接出错', 'off');
  ws.onmessage = (ev) => handle(JSON.parse(ev.data));
}

function sendWS(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function handle(msg) {
  switch (msg.type) {
    case 'agents':
      agents = msg.agents;
      renderAgentButtons();
      break;
    case 'sessions':
      sessions = msg.sessions;
      syncViews();
      renderSessionList();
      // A reopened session spawns a fresh PTY (default size) — re-fit the active
      // one so its width matches the pane again (avoids the narrow/black render).
      if (activeId) requestAnimationFrame(() => fitAndResize(activeId));
      break;
    case 'created':
      activate(msg.id);
      break;
    case 'data': {
      const v = views.get(msg.id);
      if (v) {
        if (msg.replay) v.term.reset(); // clean slate before full history
        v.term.write(msg.data);
      }
      break;
    }
    case 'exit':
      renderSessionList();
      break;
    case 'exported':
      toast('已导出: ' + msg.file);
      break;
    case 'error':
      toast(msg.message);
      break;
  }
}

// ---------- Views (xterm per session) ----------
function syncViews() {
  const liveIds = new Set(sessions.map((s) => s.id));
  // create views for new sessions
  for (const s of sessions) {
    if (!views.has(s.id)) createView(s.id);
  }
  // dispose views for gone sessions
  for (const id of [...views.keys()]) {
    if (!liveIds.has(id)) {
      const v = views.get(id);
      v.ro.disconnect();
      v.term.dispose();
      v.wrap.remove();
      views.delete(id);
      if (activeId === id) activeId = null;
    }
  }
  // pick an active session if none
  if (!activeId && sessions.length) activate(sessions[sessions.length - 1].id);
  updateEmpty();
}

function createView(id) {
  const wrap = document.createElement('div');
  wrap.className = 'term-wrap';
  termsEl.appendChild(wrap);

  const term = new Terminal({
    theme: XTERM_THEME,
    fontFamily: '"JetBrains Mono", "Noto Sans Mono CJK SC", monospace',
    fontSize: 14,
    cursorBlink: true,
    scrollback: 20000,
    allowProposedApi: true,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(wrap);

  term.attachCustomKeyEventHandler((ev) => {
    if (!(ev.ctrlKey || ev.metaKey) || ev.key.toLowerCase() !== 'c') return true;
    if (term.hasSelection()) copyTerminalSelection(term);
    else cancelTerminalPrompt(id);
    return false;
  });

  term.onData((data) => sendWS({ type: 'input', id, data }));

  // Auto-fit whenever the container changes size — including when it goes from
  // hidden (display:none) to visible on activation, which is when we can first
  // measure it correctly. This is what keeps the CLI sized to the full pane.
  const ro = new ResizeObserver(() => fitAndResize(id));
  ro.observe(wrap);

  views.set(id, { term, fit, wrap, ro, attached: false });
}

// ---------- Activation ----------
function activate(id) {
  const v = views.get(id);
  if (!v) return;
  activeId = id;

  for (const [vid, view] of views) {
    view.wrap.classList.toggle('active', vid === id);
  }
  updateEmpty();

  requestAnimationFrame(() => {
    fitAndResize(id); // sends resize first so the server serializes at our size
    if (!v.attached) {
      v.attached = true;
      sendWS({ type: 'attach', id }); // replay full serialized history
    }
    v.term.focus();
    setTimeout(() => fitAndResize(id), 60); // re-fit once layout fully settles
  });
  renderSessionList();
}

function fitAndResize(id) {
  const v = views.get(id);
  if (!v || !v.wrap.clientHeight) return; // skip while hidden (size 0)
  try {
    v.fit.fit();
    if (v.term.cols > 0 && v.term.rows > 0) {
      sendWS({ type: 'resize', id, cols: v.term.cols, rows: v.term.rows });
    }
  } catch { /* transient layout */ }
}

// ---------- Rendering ----------
function renderAgentButtons() {
  agentBtnsEl.innerHTML = '';
  for (const [key, label] of Object.entries(agents)) {
    const btn = document.createElement('button');
    btn.className = 'agent-btn';
    btn.textContent = '+ ' + label;
    btn.onclick = () => {
      const cwd = cwdInput.value.trim();
      localStorage.setItem(CWD_KEY, cwd);
      sendWS({ type: 'create', agent: key, cwd, yolo: yoloCheck.checked });
    };
    agentBtnsEl.appendChild(btn);
  }
}

function renderSessionList() {
  listEl.innerHTML = '';
  for (const s of sessions) {
    const li = document.createElement('li');
    li.className = 'session-item' + (s.id === activeId ? ' active' : '');
    li.onclick = () => activate(s.id);

    const dot = document.createElement('span');
    dot.className = 'dot' + (s.alive ? '' : ' dead');

    const meta = document.createElement('div');
    meta.className = 'session-meta';

    let name;
    if (s.id === editingId) {
      name = document.createElement('input');
      name.className = 'session-name-edit';
      name.value = editBuffer;
      name.spellcheck = false;
      name.onclick = (e) => e.stopPropagation();
      name.oninput = () => { editBuffer = name.value; };
      name.onkeydown = (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') commitRename(s);
        else if (e.key === 'Escape') cancelRename();
      };
      name.onblur = () => commitRename(s);
      setTimeout(() => { name.focus(); name.setSelectionRange(name.value.length, name.value.length); }, 0);
    } else {
      name = document.createElement('div');
      name.className = 'session-name';
      name.textContent = s.name;
      name.title = '双击重命名';
      name.ondblclick = (e) => { e.stopPropagation(); startRename(s); };
    }
    const agent = document.createElement('div');
    agent.className = 'session-agent';
    agent.textContent = (agents[s.agent] || s.agent)
      + (s.yolo ? ' · ⚡YOLO' : '')
      + (s.alive ? '' : (s.exitCode == null ? ' · 已归档' : ` · 已退出(${s.exitCode})`));
    meta.appendChild(name);
    meta.appendChild(agent);
    if (s.cwd) {
      const cwd = document.createElement('div');
      cwd.className = 'session-cwd';
      cwd.textContent = s.cwd.replace(/^\/home\/[^/]+/, '~');
      cwd.title = s.cwd;
      meta.appendChild(cwd);
    }

    const actions = document.createElement('div');
    actions.className = 'session-actions';
    const act = (txt, title, type) => {
      const b = document.createElement('span');
      b.className = 'session-act';
      b.textContent = txt;
      b.title = title;
      b.onclick = (e) => { e.stopPropagation(); sendWS({ type, id: s.id }); };
      return b;
    };
    if (s.alive) {
      actions.appendChild(act('📋', '导出对话为 txt', 'export'));
      actions.appendChild(act('×', '关闭(归档,保留历史)', 'close'));
      actions.appendChild(act('🗑', '删除(结束进程并从清单/磁盘移除)', 'delete'));
    } else {
      actions.appendChild(act('▶', '继续(原目录重开,claude 自动续上次对话)', 'reopen'));
      actions.appendChild(act('📋', '导出对话为 txt', 'export'));
      actions.appendChild(act('🗑', '删除(从清单和磁盘移除)', 'delete'));
    }

    li.appendChild(dot);
    li.appendChild(meta);
    li.appendChild(actions);
    listEl.appendChild(li);
  }
  updateToolbar();
}

function startRename(s) {
  editingId = s.id;
  editBuffer = s.name;
  renderSessionList();
}

function cancelRename() {
  editingId = null;
  renderSessionList();
}

function commitRename(s) {
  if (editingId !== s.id) return; // already committed/cancelled
  const v = editBuffer.trim();
  editingId = null;
  if (v && v !== s.name) sendWS({ type: 'rename', id: s.id, name: v });
  else renderSessionList(); // nothing changed — restore the label
}

let toastTimer = null;
function toast(message) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}

function updateEmpty() {
  emptyEl.classList.toggle('hidden', sessions.length > 0);
}

function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.className = 'conn-status ' + (cls || '');
}

// ---------- Window resize ----------
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (activeId) fitAndResize(activeId); }, 120);
});

connect();
