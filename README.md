<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/pi-piper-logo-dark-bg.svg">
    <img src="assets/pi-piper-logo.svg" alt="pi-piper" width="360">
  </picture>
</p>

# pi-piper

A tiny local web GUI for the [pi coding agent](https://github.com/earendil-works/pi).
Zero npm dependencies: Node plus one HTML file. It spawns `pi --mode rpc`,
bridges JSONL ↔ the browser over HTTP + SSE, and renders a full chat
transcript with streaming, tool calls, thinking blocks, and multiple parallel
sessions.

Themes: Dark (Orbital Teal, the default), Nebula Indigo, Graphite Ice, Ember,
Light, Midnight, High contrast, or Match system, from the picker in the header.
The choice is saved in your browser.

```
browser  <--HTTP/SSE-->  node server.mjs  <--stdin/stdout JSONL-->  pi --mode rpc
```

## Quick start

### One-line install (Docker or Podman — recommended)

Pulls the multi-arch container image (`ghcr.io/seanmgoodell/pi-piper:latest`,
with Node 26, `pi`, `pnpm`, `git`, `ripgrep`, and `python3` pre-installed),
asks which local folder to bind-mount at `/workspace`, creates a desktop
launcher + `pi-piper` CLI helper, walks through first-time `/login`, and opens
`http://127.0.0.1:4747`:

**macOS & Linux**
```sh
curl -fsSL https://raw.githubusercontent.com/seanmgoodell/pi-piper/main/install.sh | sh
```

**Windows (PowerShell)**
```powershell
irm https://raw.githubusercontent.com/seanmgoodell/pi-piper/main/install.ps1 | iex
```

To skip the prompt and pick the local folder up front, set `PI_PIPER_WORKSPACE`
(e.g. `PI_PIPER_WORKSPACE=~/code curl -fsSL ... | sh`). After install, manage it
with `pi-piper start|stop|update|login|workspace <path>|logs|uninstall` (or the
macOS `~/Applications/pi-piper.app` / Linux app menu / Windows Start Menu
shortcut).

### Run directly with Node

With Node 22.19 or newer and pi already installed (otherwise see
[Setup on a new machine](#setup-on-a-new-machine)):

```sh
git clone https://github.com/seanmgoodell/pi-piper.git ~/pi-piper
cd ~/pi-piper && node server.mjs
# open http://127.0.0.1:4747
```

Settings are environment variables; see [Configuration](#configuration). To
run it on a server for other people, use the container (see
[Run in a container](#run-in-a-container)).

## Setup on a new machine

Works on macOS, Linux, and Windows (tested targets: macOS + Arch (CachyOS)).
Three requirements: **Node 22.19 or newer**, **pi**, and this folder.

### 1. Node

pi needs Node 22.19 or newer. The current LTS, Node 26 (supported until April
2029), is the best choice; Node 22 reaches end of life in April 2027.

```sh
# macOS (Homebrew)
brew install node

# Arch (CachyOS)
sudo pacman -S --needed nodejs npm git

# Ubuntu 26.04: the distro's Node (22.22) is new enough
sudo apt install -y nodejs npm git

# Debian 13 and Ubuntu 24.04 ship Node 20 and 18, too old for pi: use NodeSource
# (its nodejs package includes npm)
curl -fsSL https://deb.nodesource.com/setup_26.x | sudo -E bash -
sudo apt install -y nodejs git

# Fedora
sudo dnf install -y nodejs npm git

# openSUSE Tumbleweed
sudo zypper install -y nodejs-default npm-default git

# Alpine
sudo apk add nodejs npm git

# Windows (PowerShell)
winget install OpenJS.NodeJS.LTS
winget install Git.Git
```

Check with `node --version`. If your distro's Node is older than 22.19 (common
on LTS and RHEL-family releases), install Node 26 from NodeSource
(deb.nodesource.com / rpm.nodesource.com) or with nvm.

### 2. pi

```sh
# macOS, Windows, or Node from nvm
npm install -g --ignore-scripts @earendil-works/pi-coding-agent

# Linux with the distro's or NodeSource's Node (the global folder belongs to root)
sudo npm install -g --ignore-scripts @earendil-works/pi-coding-agent

pi --version                   # sanity check
command -v pi                  # where it landed: /usr/local/bin on most distros, /usr/bin on Arch
```

Run `pi`, then `/login` to configure your own model provider. Authentication
is private to your account (`~/.pi/agent/auth.json`); do not share it.

### 3. pi-piper

```sh
git clone https://github.com/seanmgoodell/pi-piper.git ~/pi-piper
cd ~/pi-piper && node server.mjs
# open http://127.0.0.1:4747
```

On Windows (PowerShell), clone to the folder the launchers below expect:
`git clone https://github.com/seanmgoodell/pi-piper.git "$HOME\pi-piper"`.

### Start at login (optional)

**macOS** — System Settings → General → Login Items → add a shell script or
`/usr/bin/open http://127.0.0.1:4747` after starting the server, or a LaunchAgent:

```sh
mkdir -p ~/Library/LaunchAgents
cat > ~/Library/LaunchAgents/us.sean.pi-piper.plist <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>us.sean.pi-piper</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>-c</string>
    <string>cd $HOME/pi-piper && exec node server.mjs</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/pi-piper.log</string>
  <key>StandardErrorPath</key><string>/tmp/pi-piper.log</string>
</dict></plist>
EOF
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/us.sean.pi-piper.plist
```

**Linux (systemd --user)** — tested on Arch (CachyOS); works on any systemd
distro. Note the PATH: the folders of both `pi` and `node` must be on it.
`npm install -g` puts `pi` in `/usr/local/bin` on most distros (`/usr/bin` on
Arch); check with `command -v pi` and `command -v node`, and adjust `PATH` and
`ExecStart` if yours differ (nvm, for example, keeps both under `~/.nvm`):

```sh
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/pi-piper.service <<'EOF'
[Unit]
Description=pi-piper local web GUI

[Service]
WorkingDirectory=%h/pi-piper
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/env node server.mjs
Restart=on-failure

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now pi-piper
```

**Windows** — drop a small launcher `.bat` into your Startup folder
(`Win+R` → `shell:startup`):

```bat
@echo off
cd /d %USERPROFILE%\pi-piper
start "" /min node server.mjs
```

Or register a scheduled task that runs at logon:

```powershell
schtasks /create /tn pi-piper /sc onlogon /tr "cmd /c cd /d %USERPROFILE%\pi-piper && node server.mjs"
```

Stop with `Ctrl+C` in the server terminal (that also kills all child `pi`
processes). To kill a detached instance, find the PID on the port, then kill
it:

```powershell
netstat -ano | findstr :4747
taskkill /PID <pid> /F
```

### Updating

```sh
cd ~/pi-piper && git pull                                         # pi-piper
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest   # pi (add sudo as in step 2)
```

Then restart pi-piper (stop and start it, or `systemctl --user restart
pi-piper`, or `launchctl kickstart -k gui/$(id -u)/us.sean.pi-piper`). Open tabs
come back and resume their conversations.

Coming from a release before 0.2.0: state (open tabs, recent projects) used to
live in `~/pi-piper/`. It is read from there on the first start and saved to
`PI_GUI_STATE_DIR` from then on.

## Configuration

Set these in the environment of `node server.mjs` (or in the container):

| Var | Default | Meaning |
| --- | --- | --- |
| `PI_GUI_HOST` | `127.0.0.1` | listen address. Anything but loopback prints a warning: there is no authentication (see [Run in a container](#run-in-a-container)) |
| `PI_GUI_PORT` | `4747` | listen port |
| `PI_GUI_ALLOWED_HOSTS` | none | comma-separated hostnames accepted in the `Host` and `Origin` checks besides loopback, e.g. `pi.example.com`. Case-insensitive; a name without a port matches any port, `name:port` matches exactly; put IPv6 literals in brackets |
| `PI_GUI_SSE_KEEPALIVE_MS` | `25000` | interval of the `: keepalive` comment on each event stream, so proxies with idle timeouts keep it open; `0` disables |
| `PI_GUI_MAX_SESSIONS` | `5` | most sessions (each one a pi process) open at once, `1`–`50` |
| `PI_GUI_CWD` | `$PWD` | working dir for the initial session |
| `PI_BIN` | `pi` | pi executable |
| `PI_GUI_NOTIFY` | on (macOS & Linux) | `0` to disable native notifications (osascript / notify-send) |
| `PI_GUI_STATE_DIR` | `~/.local/state/pi-piper` (`$XDG_STATE_HOME` if set; `%LOCALAPPDATA%\pi-piper` on Windows) | where `sessions.json` and `projects.json` are kept |
| `PI_GUI_PEEK_ANYWHERE` | off | `1` lets file peek / download read outside the open sessions' folders |

## Run in a container

> **Warning: pi-piper has no built-in authentication.** Bash mode and the
> agent's tools give a shell, with the container's permissions, to anyone who
> can reach the port. Publish it on loopback only, and put a reverse proxy that
> terminates TLS and authenticates users in front of it.

Pre-built multi-arch images (`linux/amd64`, `linux/arm64`) are published to
`ghcr.io/seanmgoodell/pi-piper` on every release tag, or you can build locally
using npm’s `latest` Pi release. Use `--no-cache` to refresh Pi on a local rebuild.
Running containers keep their bundled Pi until you redeploy a newly built image.
For a rollback build, you can pass `--build-arg PI_VERSION=<version>`.

```sh
docker pull ghcr.io/seanmgoodell/pi-piper:latest
# or build locally:
docker build --no-cache -t pi-piper .
```

The image is based on `node:26-alpine`, with bash and the GNU core tools
installed so the agent's commands behave as on Debian. Debian bookworm and
trixie both ship an openssh-client with a critical CVE and no fix, which a
registry that blocks critical vulnerabilities (Harbor) refuses to serve.

[`compose.example.yml`](compose.example.yml) is a ready-made service: copy it
to `compose.yml`, adjust, and start it.

```sh
cp compose.example.yml compose.yml
docker compose up -d
```

It publishes `127.0.0.1:4747`, restarts unless stopped, and mounts two named
volumes:

| Path in the container | What lives there |
| --- | --- |
| `/home/pi` | pi's login, model settings and conversations (`~/.pi/agent`), and pi-piper's own state (`~/.local/state/pi-piper`: open tabs and recent projects) |
| `/workspace` | the projects the agent works on (the default folder for new tabs) |

Keep the published host port the same as the container's (4747): the loopback
names are only accepted with pi-piper's own port, so `localhost:8080` mapped to
4747 answers `403 bad host`. To use another port, either change both sides
(`PI_GUI_PORT=8080` with `127.0.0.1:8080:8080`) or add
`PI_GUI_ALLOWED_HOSTS=localhost,127.0.0.1`.

The container runs as the unprivileged user `pi` (uid/gid 1000); bind mounts
need to be writable by that id. The image also carries git, ssh, python3,
curl, jq and ripgrep for the agent's tools.

**pnpm instead of npm.** The image has no `npm` or `npx`: every npm release
bundles a version of `tar` with known vulnerabilities, fixed only in a newer
`tar` that npm can't use yet. pnpm takes their place:

- `pi install npm:<package>` works as usual. On each start the container sets
  `"npmCommand": ["pnpm"]` in `~/.pi/agent/settings.json`, unless you have
  already set `npmCommand` there yourself.
- For JavaScript projects, use `pnpm install`, `pnpm add` and `pnpm dlx` (for
  `npx`). Set the pnpm version with `--build-arg PNPM_VERSION=<version>`.

First start: sign pi in to your model provider once. It is stored in the
`/home/pi` volume, so it survives restarts and image updates.

```sh
docker exec -it <container> pi     # then type /login
```

**Resuming.** On shutdown (`docker stop` sends SIGTERM) pi-piper stops its pi
processes but keeps `sessions.json`. On the next start every tab comes back
with the same folder and name, and pi resumes its conversation
(`--session <file>`), as long as `/home/pi` is the same volume.

### Behind a reverse proxy

pi-piper only answers requests addressed to loopback names unless told
otherwise. List the hostname your proxy serves it under, and pi-piper accepts
it in both the `Host` and the `Origin` check:

```yaml
    environment:
      PI_GUI_ALLOWED_HOSTS: pi.example.com
```

Point the proxy at `127.0.0.1:4747` (or the container's address on a shared
Docker network), pass the `Host` header through unchanged, and switch off
response buffering for `/api/events`, which is a long-lived event stream.
`PI_GUI_SSE_KEEPALIVE_MS` keeps that stream from tripping a proxy's idle
timeout. Require authentication at the proxy for every path.

The image's `HEALTHCHECK` calls `/healthz`.

## Features

### Multiple parallel sessions (tabs)
- **⊕** in the tab bar opens a new pi process in a folder of your choice
  (max 5, server-enforced). Each session has its own cwd, model, history and SSE stream.
- **Double-click a tab** to rename it (persisted via `set_session_name`).
- **✕** closes a tab (kills that pi process). Background sessions keep running;
  a pulsing dot shows when they're mid-turn, a pulsing yellow dot when an
  extension is waiting for your answer.
- **Recent projects** persist in `projects.json` (see `PI_GUI_STATE_DIR`) and appear in the picker.
- Click the **folder pill** in the header to open the project picker (folder
  browser with parent navigation + ⌂ home).

### Chat
- Streaming assistant text (markdown + syntax-highlighted code with copy buttons),
  collapsible thinking blocks, compact one-line tool rows (click to expand args/result,
  ✕ on failed tools).
- **Follows the output**: the transcript stays pinned to the newest output while
  pi streams; scroll up to read and it stops following, **↓ Latest** (or scrolling
  back to the bottom) resumes.
- **Activity line** above the input, always visible: Working / Thinking / Writing /
  Using *tool*, elapsed time for the turn, and a yellow **no output for Ns** warning
  after 30 s of silence. Server disconnects show there too.
- **File peek**: click any file path in a tool row (or "View file") → side drawer
  with the file's contents (≤1MB, text only; files inside an open session's folder).
- **Enter** sends, **Shift+Enter** newline, **Esc** aborts the current run.

### Sessions dashboard and reconnect
Open **Sessions** to see the current tabs grouped by workspace and jump to a
running session or one waiting for input. The active tab survives a browser
refresh. When the connection drops, the browser reloads the transcript from
Pi and restores live unanswered dialogs. Text that was still streaming when
it disconnected may not appear until that message finishes.

If pi-piper restarts during work, the session keeps its ID and resumes the
conversation file, if available. **Interrupted** means the previous work did
not finish: pi-piper does not repeat commands or approval responses.

### Review the working tree
Open **Changes** to inspect staged, unstaged, and untracked files in the active
session’s Git workspace. Select a tracked file to see its unified diff and copy
its patch, or select a new file for a text preview. Use **Refresh** to check for
new changes. Binary and large files may be shown as summaries.

The panel is read-only. It shows current working-tree changes, including edits
that were present before the session started. If a session is opened in a Git
subdirectory, only that subdirectory’s changes are shown.

### Inspect session context and attach workspace files
Open **Context** to see the workspace, selected model, and the skill commands Pi
reports as available. After Pi starts a model turn, the panel also shows the
base instruction file paths reported for that turn, not their contents or the
final prompt sent to the model.

The panel shows user and project MCP file entries separately from the MCP tool
names registered in the running Pi process. A file entry does not mean Pi loaded
it, and a selected tool is not a permission decision. The panel doesn't connect
to servers, probe live connection status, or manage MCP configuration or credentials.

To attach an excerpt, enter a workspace-relative path and, optionally, both
one-based inclusive line numbers. Select **Preview**, then **Attach to composer**.
The attachment stays with that tab and is only shared when you send a message.
Previews are UTF-8 text only, capped at 100 KiB, with line ranges scanned within
the first 1 MiB of a file. Symlinks and Git metadata are not previewed.

### Plan sessions
Trusted sessions behave as before. An administrator can opt into **Plan**, a
separate chat-only session with no model tools, shell, slash commands, images,
extensions, or MCP. It can use text you explicitly attach, and it is not an OS
sandbox or a restriction on other tabs. **Ask** is not available. See the
[configuration and enforcement details](docs/permission-modes.md).

### Slash menu
Type `/` to see available commands (pi built-ins, prompt templates, skills,
extension commands). `↑↓` to navigate, `Tab`/`Enter` to select.
Prompt-template arguments (`/refactor`) are sent as-is — pi expands them.

### Back up or move your Pi setup

Open **Providers → Backup & Restore → Download backup** to save a JSON file.
On the destination, open the same tab and choose **Restore from file**.
The backup includes user skills under `~/.pi/agent/skills/` (or the
`PI_CODING_AGENT_DIR` equivalent), their regular supporting files, custom
provider/model definitions from `models.json`, and model defaults. It works
between native and container installations. The file limit is 12 MiB.

**Include saved API keys and OAuth logins** is off by default. To transfer
`auth.json` entries, enable it when downloading **and** when restoring, or just
sign in again on the destination. Backups are unencrypted, and custom provider
settings can contain keys even with that box off. Keep them private and only
restore trusted files: skills and custom providers can carry instructions or
commands that Pi may use later.

Restore merges into the existing setup. It replaces matching skill files,
provider entries, and (if selected) logins, applies the backed-up model
defaults, preserves unrelated entries, and restarts open Pi sessions. Finish
any active work before restoring. Chat history, extensions, packages, symlinks,
project skills, and skills from other configured directories aren’t included.
Move those separately if needed, and check host-specific model URLs and
environment variables on the destination.

### Bash mode
Type `!` to run a shell command directly in the session's cwd — output streams
live into the transcript (e.g. `!git status`). Bypasses the LLM.

### Queue controls
- **⇢ steer / queue** toggle: while pi is running, new messages either steer the
  current run (delivered after the in-flight tool calls) or queue until it stops.
- Queued messages show as chips above the input; **✕ all** clears the queue.

### Retry controls
On a failed turn an error bar appears: **Retry** (resends the last prompt),
**Stop retries** (`abort_retry`), and an auto-retry toggle (`set_auto_retry`).

### Context gauge
Footer shows context usage (tokens / window, %) and cost, refreshed after each
turn and compaction. Popover offers **Export HTML** (`export_html`, downloads the
saved transcript), **Compact now** (`compact`) and an auto-compaction toggle.

### Attachments
- **📎** button, paste, or drag-and-drop.
- Images (png/jpg/gif/webp, ≤10MB) go to the model natively — vision models only.
  Attaching to a text-only model warns immediately, and sending is blocked with a
  hint to switch to a vision model (input and attachments are kept).
- Text/code files (≤100KB, common extensions) are inlined into the prompt.

### Extension UI
Extension dialogs (`select`, `confirm`, `input`, `editor`) render inline with a
Cancel option; answers go back as pi's `value` / `confirmed` / `cancelled`
responses. Dialogs raised by a background tab are kept until you switch to it.
`notify` shows a toast, `setStatus` fills the footer, `setWidget` shows text
blocks above the input, `setTitle` sets the browser tab title and
`set_editor_text` fills the composer.

### Notifications
Native notification (macOS `osascript`, Linux `notify-send`) when a turn
finishes or pi exits (`PI_GUI_NOTIFY=0` off). Not available on Windows.

## API (server)

| Method & path | Purpose |
| --- | --- |
| `GET /` | the UI (index.html) |
| `GET /healthz` | liveness probe: `{ ok, version, sessions }` (the `Host` check still applies) |
| `GET /api/info` | `{ sessions, maxSessions, home, version }` |
| `GET /api/sessions` | list sessions, including `permissionMode` (`trusted`) |
| `POST /api/sessions` `{cwd?, name?, permissionMode?}` | create a session (409 at the limit) |
| `POST /api/close` `{sid}` | kill a session |
| `POST /api/restart` `{sid?, cwd?, permissionMode?}` | restart a session's pi (optionally new cwd) |
| `GET /api/events?sid=X` | SSE stream for that session, beginning with current status and pending dialogs |
| `POST /api/command` `{sid, command, timeoutMs?}` | forward one RPC command |
| `GET /api/dirs?path=...` | directory listing for the picker |
| `GET /api/file?path=...` | file preview for the peek drawer (≤1MB, first 800 lines; 403 outside the sessions' folders) |
| `GET /api/download?path=...` | raw full-file transfer (Export HTML; same folder rule) |
| `GET /api/changes?sid=...` | list staged, unstaged and untracked files in the session workspace |
| `GET /api/context?sid=...` | workspace, model, skill, instruction-path and MCP metadata |
| `GET /api/context/file?sid=...&path=...&start=...&end=...` | bounded workspace text preview; omit both line parameters for the whole file |
| `GET /api/changes/diff?sid=...&area=...&path=...` | unified diff for a tracked file or text preview for an untracked file |
| `POST /api/backup/export` `{includeAuth?}` | download a versioned setup backup; logins excluded by default |
| `POST /api/backup/restore?includeAuth=1` | merge a setup backup JSON body; omit the query flag to skip saved logins |

Browser requests to `/api/*` must be same-origin (`Origin` / `Sec-Fetch-Site`
are checked) and every `POST` must be `Content-Type: application/json`.
Non-browser clients such as `curl` send neither header and are unaffected.
`/api/info` lists enabled `permissionModes`. `trusted` is the default. `plan`
must be configured on the server and requested at creation; restart never
changes a session’s mode. Unsupported requests are rejected with 400.

## Tests

```sh
node test/smoke.mjs
```

Zero-dependency smoke suite. It runs `server.mjs` against a stub `pi`
(`test/stub-pi.mjs`) that speaks the RPC protocol, so it covers the HTTP/SSE
surface, session lifecycle (restart races, stdin-EPIPE survival, graceful
shutdown, `--session` resume, boot restore), the Host-header, CSRF and
file-access checks, `index.html` script syntax, and that every theme defines
every colour — without any LLM calls.

CI runs the suite on every push, then builds the container image and checks
it: pi and pnpm run, a session starts, the health check passes, a pi package
installs, and a Trivy scan finds no critical vulnerability. GitLab also runs
`test/permissions-spike.mjs` and `test/plan-real.mjs` against the installed Pi,
using temporary homes and loopback fixtures instead of real providers. Run both
with `npm run test:permissions` or invoke the scripts directly with Node.
The optional `test/browser-walkthrough.mjs` uses an independently installed
Playwright and Chromium to exercise all four panels in a browser. Set
`PLAYWRIGHT_MODULE` to Playwright’s `index.mjs` if it’s installed outside this
checkout, or `BROWSER_CHROME` to use a system Chromium.

For a deeper acceptance pass against the real `pi` binary (costs a few LLM
calls):

```sh
node test/e2e-real.mjs
```

It drives a full conversation through the server: tool use, bash mode,
history, stats, steering modes, export_html (full-file download), a restart with
conversation continuity + memory check, and a vision model round-trip.

## Releasing
The version shown in the UI (bottom right) comes from `package.json`. A green
application pipeline does not deploy the homelab stack. A release has two
GitLab reviews and an operator-controlled tag:

1. Open a release merge request in this repository with the `package.json`
   version bump and a summary of the included changes. Review and merge it
   after CI passes.
2. Once the merged `main` pipeline is green, the release operator creates the
   matching `v<version>` tag on that exact tested commit in GitLab. Do not tag
   the review branch or write directly to the GitHub mirror.
3. In [`pi-piper-deploy`](https://gitlab.seanlab.us/sgoodell/pi-piper-deploy),
   open a deployment merge request setting the matching source ref and image
   tag. Run its manual `build` job and confirm Harbor serves the scanned
   image before reviewing and merging the deployment MR.
4. Watch `portainer-redeploy` on the deployment repository's `main` pipeline.
   Check the stack's running image and version in `/healthz` or the UI, and
   smoke-test the changed behavior before calling the release live.

## Notes
- Local-first: binds `127.0.0.1` by default, rejects `Host` headers that are
  neither loopback nor in `PI_GUI_ALLOWED_HOSTS` (DNS-rebinding mitigation) and
  cross-site browser requests (CSRF), serves the UI with a strict
  Content-Security-Policy. No auth — don't port-forward it; if you expose it, do
  so only behind an authenticating reverse proxy.
- Model/thinking-level selectors are per-session; switching tabs updates them
  to that session's state.
- The UI has no CDN dependencies — works fully offline.
