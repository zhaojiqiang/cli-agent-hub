# CLI Agent Hub

CLI Agent Hub is a local browser console for managing multiple AI CLI agent sessions.
It runs real command-line tools inside PTYs, so Claude, Gemini, and Codex use their own local login state instead of API keys managed by this app.

## What It Does

- Runs Claude, Gemini, and Codex sessions from one browser UI
- Keeps each session in its own real terminal
- Lets you switch between multiple live or archived sessions
- Persists session metadata and terminal snapshots locally
- Reopens archived sessions in their original project directory
- Exports terminal conversations as plain text
- Provides quick stop and interrupt controls for the active session
- Supports optional YOLO mode for agents that provide an auto-approve flag

## Requirements

- Node.js 20 or newer
- npm
- Linux or macOS recommended
- At least one supported CLI installed and authenticated on your `PATH`:

```bash
claude --version
gemini --version
codex --version
```

You do not need all three CLIs. Buttons are shown for the configured agents, but a session only starts if that command exists locally.

## Install

```bash
git clone https://github.com/YOUR_USERNAME/cli-agent-hub.git
cd cli-agent-hub
npm install
```

## Run

```bash
npm start
```

Open:

```text
http://localhost:7799
```

Use another port:

```bash
PORT=7800 npm start
```

## Usage

1. Enter a project directory, or leave it blank to use your home directory.
2. Choose `Claude`, `Gemini`, or `Codex` to create a session.
3. Click sessions in the left sidebar to switch between terminals.
4. Use the session actions to reopen, export, close, or delete a session.

## Keyboard And Controls

- Selecting terminal text and pressing `Ctrl+C` copies the selection.
- Pressing `Ctrl+C` with no terminal selection clears/cancels the current prompt input.
- The toolbar `停止` button sends `Esc` to the active CLI.
- The toolbar `Ctrl+C` button sends a real interrupt to the active CLI process.

## Local Data

By default, session metadata and terminal snapshots are stored in:

```text
~/.cli-agent-hub
```

For compatibility with older local builds, if `~/.cli-agent-hub` does not exist but `~/.ai-cli-hub` does, the app will continue using the old directory.

You can override the data directory:

```bash
CLI_AGENT_HUB_DATA_DIR=/path/to/data npm start
```

Runtime data is local-only and should not be committed to git.

## Agent Configuration

Agents are configured in `server.js`:

```js
const AGENTS = {
  claude: { label: 'Claude', cmd: 'claude', args: [], yolo: ['--dangerously-skip-permissions'] },
  gemini: { label: 'Gemini', cmd: 'gemini', args: [], yolo: ['--yolo'] },
  codex:  { label: 'Codex',  cmd: 'codex',  args: [], yolo: ['--dangerously-bypass-approvals-and-sandbox'] },
};
```

You can add another CLI by adding an entry with a label, command, default args, and optional YOLO args.

## Development

Run syntax checks:

```bash
node --check server.js
node --check public/app.js
```

There is no build step. Static assets are served directly from `public/`, and xterm assets are served from local `node_modules`.

## Open Source Checklist

Before publishing your fork or release:

- Do not commit `node_modules/`
- Do not commit logs or local runtime data
- Review any custom agent commands before publishing
- Update the GitHub URL in this README after creating the repository

Create a GitHub repository and push:

```bash
git remote add origin git@github.com:YOUR_USERNAME/cli-agent-hub.git
git push -u origin main
```

## License

MIT
