# AI CLI Hub

AI CLI Hub is a local browser console for managing multiple AI CLI agent sessions in one place.
It launches real CLI tools in PTYs, so Claude, Gemini, and Codex use their own local login state and do not require API keys in this app.

## Features

- Run multiple Claude, Gemini, and Codex sessions from a browser UI
- Keep terminal scrollback and session metadata locally
- Reopen archived sessions
- Export conversations as plain text
- Choose a project working directory for new sessions
- Optional YOLO mode for supported agents

## Requirements

- Node.js 20 or newer
- npm
- At least one supported CLI installed on your `PATH`:
  - `claude`
  - `gemini`
  - `codex`

## Installation

```bash
npm install
```

## Usage

```bash
npm start
```

Then open:

```text
http://localhost:7799
```

To use another port:

```bash
PORT=7800 npm start
```

## Local Data

Session metadata and terminal snapshots are stored under:

```text
~/.ai-cli-hub
```

These files are local runtime data and are not part of the repository.

## Notes

- The app serves xterm assets from local `node_modules`, so run `npm install` before starting it.
- The toolbar `Ctrl+C` button sends a real interrupt to the active CLI session.
- Keyboard `Ctrl+C` inside the terminal is handled as copy when text is selected, or as prompt cancellation when nothing is selected.

## License

MIT
