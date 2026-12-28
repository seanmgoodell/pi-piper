#!/usr/bin/env node
// pi-piper server: a tiny zero-dependency bridge between a browser and a pi
// agent running in RPC mode. Supports MULTIPLE concurrent sessions
// (each = one pi child process with its own cwd, SSE stream, pending map).
//
//   GET  /api/info                   -> { sessions: [...] }
//   GET  /api/sessions               -> [{sid, cwd, name, running, pid}]
//   POST /api/sessions  {cwd?, name?} -> create a new session
//   POST /api/close     {sid}         -> kill a session's pi and drop it
//   POST /api/restart   {sid?, cwd?}  -> restart the pi child (optionally new cwd)
//   GET  /api/events?sid=X           -> SSE stream of every record for that session
//   POST /api/command {sid, command, timeoutMs?} -> forward a command, return its response
//   GET  /api/dirs?path=...          -> directory listing (for the project picker)
//   GET  /api/file?path=...          -> file preview (for the file peek panel)
//   GET  /api/download?path=...      -> raw file transfer (Export HTML; no preview caps)
//   POST /api/backup/export {includeAuth?} -> download Pi setup JSON
//   POST /api/backup/restore?includeAuth=1 -> merge uploaded Pi setup JSON
//   GET  /healthz                    -> { ok, version, sessions } (liveness probe for containers)
//   GET  /                         -> the single-file UI
//
// Env:
//   PI_GUI_HOST       listen address (default 127.0.0.1; 0.0.0.0 in the container image)
//   PI_GUI_PORT       default 4747
//   PI_GUI_ALLOWED_HOSTS  comma-separated extra hostnames accepted in the Host and Origin
//                     checks (e.g. pi.example.com behind a reverse proxy); loopback always is
//   PI_GUI_SSE_KEEPALIVE_MS  interval of the ": keepalive" comment on event streams, so idle
//                     proxies don't drop them (default 25000; 0 disables)
//   PI_GUI_CWD        working directory for the initial session (default: $PWD)
//   PI_BIN            pi executable (default: "pi")
//   PI_GUI_MAX_SESSIONS  most sessions (pi processes) open at once, 1-50 (default 5)
//   PI_GUI_NOTIFY=0   disable native notifications (macOS / Linux)
//   PI_GUI_STATE_DIR  where sessions.json / projects.json live
//                     (default: $XDG_STATE_HOME/pi-piper, ~/.local/state/pi-piper, or %LOCALAPPDATA%\pi-piper)
//   PI_GUI_STATE      override the sessions.json path only (used by the tests)
//   PI_GUI_PEEK_ANYWHERE=1  let /api/file + /api/download read outside the open sessions' folders
//
// By default the server binds 127.0.0.1 only — this is a local tool, not a web service.
// It has NO authentication: if PI_GUI_HOST exposes it on a network, put it behind a reverse
// proxy that authenticates. Browser requests to /api/* must be same-origin (Origin / Sec-Fetch-Site checked) and
// POSTs must be application/json, so other websites can't drive pi through your browser.

import http from "node:http";
import { spawn, execFile } from "node:child_process";
import {
  readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync, renameSync,
  realpathSync, openSync, readSync, closeSync, createReadStream, chmodSync,
} from "node:fs";
import { dirname, basename, resolve, join, relative, isAbsolute } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { BackupError, MAX_BACKUP_BYTES, makeBackup, restoreBackup } from "./backup.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PI_GUI_PORT || 4747);
const SSE_KEEPALIVE_MS = (() => {
  const n = Number(process.env.PI_GUI_SSE_KEEPALIVE_MS ?? 25000);
  return Number.isFinite(n) && n >= 0 ? n : 25000;
})();
const HOST = (process.env.PI_GUI_HOST || "").trim() || "127.0.0.1";
const DEFAULT_CWD = process.env.PI_GUI_CWD || process.cwd();
const PI_BIN = process.env.PI_BIN || "pi";
const MAX_SESSIONS = (() => {
  const n = Number(process.env.PI_GUI_MAX_SESSIONS ?? 5);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : 5;
})();
// single source of truth for the version shown in the UI: package.json
const VERSION = (() => {
  try { return String(JSON.parse(readFileSync(join(__dirname, "package.json"), "utf8")).version || "") || null; }
  catch { return null; }
})();
let piVersion = null;
execFile(PI_BIN, ["--version"], { timeout: 5000 }, (err, stdout) => {
  if (!err && stdout) {
    const m = String(stdout).trim().match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
    if (m) piVersion = m[0];
  }
});
const NOTIFY = process.env.PI_GUI_NOTIFY !== "0" && (process.platform === "darwin" || process.platform === "linux");
const PEEK_ANYWHERE = process.env.PI_GUI_PEEK_ANYWHERE === "1";

const sessions = new Map(); // sid -> session

// ---------------- persisted state ----------------
// Kept out of the repo checkout (and out of a hard-coded ~/pi-piper, which silently
// failed for any other clone location). Older locations are still read once so
// existing sessions/recent projects carry over.
function defaultStateDir() {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "pi-piper");
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-piper");
}
const STATE_DIR = process.env.PI_GUI_STATE_DIR || defaultStateDir();
const RECENT_FILE = join(STATE_DIR, "projects.json");
const SESSIONS_FILE = process.env.PI_GUI_STATE || join(STATE_DIR, "sessions.json");
const LEGACY_DIRS = process.env.PI_GUI_STATE_DIR ? [] : [__dirname, join(homedir(), "pi-piper")];
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const AUTH_FILE = join(AGENT_DIR, "auth.json");
const MODELS_FILE = join(AGENT_DIR, "models.json");
const SETTINGS_FILE = join(AGENT_DIR, "settings.json");
const IN_CONTAINER = existsSync("/.dockerenv") || existsSync("/run/.containerenv");
const CONTAINER_HOST = existsSync("/run/.containerenv") ? "host.containers.internal" : "host.docker.internal";

function readJsonArray(file, name) {
  for (const f of [file, ...LEGACY_DIRS.map((d) => join(d, name))]) {
    try {
      const arr = JSON.parse(readFileSync(f, "utf8"));
      if (Array.isArray(arr)) return arr;
    } catch { /* missing or unreadable: try the next location */ }
  }
  return [];
}
const warned = new Set();
function writeJsonAtomic(file, data, mode) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", mode ? { mode } : undefined);
    if (mode) { try { chmodSync(tmp, mode); } catch {} }
    renameSync(tmp, file); // atomic replace: a crash mid-write can't leave half a file
    warned.delete(file);
    return true;
  } catch (e) {
    if (!warned.has(file)) { warned.add(file); console.warn(`pi-piper: can't write ${file}: ${e.message}`); }
    return false;
  }
}

// ---------------- pi provider config (auth.json / models.json) ----------------
function saveProviderConfig(file, data, mode) {
  if (!writeJsonAtomic(file, data, mode)) throw new Error(`Could not save ${basename(file)}; check that pi's config directory and file are writable`);
}
const PROVIDER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const ALLOWED_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]);

function readJsonObj(file) {
  try {
    const o = JSON.parse(readFileSync(file, "utf8"));
    return o && typeof o === "object" && !Array.isArray(o) ? o : {};
  } catch { return {}; }
}
function listProviders() {
  const authRaw = readJsonObj(AUTH_FILE);
  const auth = Object.entries(authRaw)
    .filter(([, v]) => v && typeof v === "object")
    .map(([id, v]) => ({ id, type: String(v.type || "unknown") }));
  const modelsRaw = readJsonObj(MODELS_FILE);
  const provs = modelsRaw.providers && typeof modelsRaw.providers === "object" ? modelsRaw.providers : {};
  const custom = Object.entries(provs)
    .filter(([, v]) => v && typeof v === "object")
    .map(([id, v]) => ({
      id,
      baseUrl: String(v.baseUrl || ""),
      api: String(v.api || "openai-completions"),
      models: Array.isArray(v.models) ? v.models.map((m) => (typeof m === "string" ? m : m?.id)).filter(Boolean) : [],
    }));
  return { inContainer: IN_CONTAINER, containerHost: CONTAINER_HOST, auth, custom };
}
function validateHttpUrl(s) {
  try {
    const u = new URL(String(s || "").trim());
    return (u.protocol === "http:" || u.protocol === "https:") ? u.toString().replace(/\/+$/, "") : null;
  } catch { return null; }
}
async function fetchRemoteModels(baseUrl, apiKey) {
  const clean = validateHttpUrl(baseUrl);
  if (!clean) return { ok: false, error: "baseUrl must be an http:// or https:// URL" };
  const headers = { Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const tryFetch = async (url) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    try {
      const r = await fetch(url, { headers, signal: ctl.signal });
      if (!r.ok) return { ok: false, status: r.status, error: `HTTP ${r.status}` };
      return { ok: true, data: await r.json() };
    } catch (e) {
      return { ok: false, error: e.name === "AbortError" ? "request timed out (8s)" : (e.cause?.message || e.message) };
    } finally { clearTimeout(t); }
  };
  // Try OpenAI-compatible GET <baseUrl>/models first
  const r1 = await tryFetch(`${clean}/models`);
  if (r1.ok) {
    const arr = Array.isArray(r1.data?.data) ? r1.data.data : (Array.isArray(r1.data?.models) ? r1.data.models : []);
    const ids = arr.map((m) => (typeof m === "string" ? m : (m?.id || m?.name))).filter(Boolean);
    if (ids.length) return { ok: true, models: [...new Set(ids)] };
  }
  // Fallback for Ollama native /api/tags (strip trailing /v1 if present)
  const root = clean.replace(/\/v1$/i, "");
  const r2 = await tryFetch(`${root}/api/tags`);
  if (r2.ok && Array.isArray(r2.data?.models)) {
    const ids = r2.data.models.map((m) => m?.name || m?.model).filter(Boolean);
    if (ids.length) return { ok: true, models: [...new Set(ids)] };
  }
  return { ok: false, error: r1.error || "no models returned from endpoint" };
}
async function restartAllSessions() {
  await Promise.all([...sessions.values()].map((s) => restartPi(s)));
}
function runPiSubcommand(args, timeoutMs = 120000) {
  return new Promise((res) => {
    execFile(PI_BIN, args, { timeout: timeoutMs, env: { ...process.env, NO_COLOR: "1", TERM: "dumb" } }, (err, stdout, stderr) => {
      const output = [stdout, stderr].filter(Boolean).join("\n").trim();
      res({ ok: !err, output: output || (err ? err.message : "up to date") });
    });
  });
}
async function fetchJsonQuick(url, timeoutMs = 6000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "pi-piper" }, signal: ctl.signal });
    return r.ok ? await r.json() : null;
  } catch { return null; }
  finally { clearTimeout(t); }
}

const base = (p) => (p || "").split(/[\\/]/).filter(Boolean).pop() || "/";

function loadRecent() {
  return readJsonArray(RECENT_FILE, "projects.json").filter((p) => typeof p === "string");
}
function saveRecent(dir) {
  writeJsonAtomic(RECENT_FILE, [dir, ...loadRecent().filter((p) => p !== dir)].slice(0, 8));
}
function loadSavedSessions() {
  return readJsonArray(SESSIONS_FILE, "sessions.json").filter((e) => e && typeof e.cwd === "string");
}
function saveSessions() {
  writeJsonAtomic(SESSIONS_FILE, [...sessions.values()]
    .map((s) => ({ cwd: s.cwd, name: s.name, sessionFile: s.sessionFile || null }))
    .slice(0, MAX_SESSIONS));
}
function expand(p) {
  if (p === "~") return homedir();
  if (p?.startsWith("~/")) return join(homedir(), p.slice(2));
  return resolve(p || ".");
}
// Why a session can't run in this folder, or null. Checked before a session is created
// or moved: spawn() with a missing cwd fails as "spawn pi ENOENT", which reads as if pi
// were not installed, and the bad path used to land in sessions.json and recent projects.
function dirError(p) {
  try { return statSync(p).isDirectory() ? null : "not a folder: " + p; }
  catch { return "no such folder: " + p; }
}
// unguessable: a session id is part of what a request needs to drive pi
const makeSid = () => randomUUID();

function notify(title, msg) {
  if (!NOTIFY) return;
  const clean = (s) => String(s).replace(/[\n\r]/g, " ").slice(0, 160);
  if (process.platform === "darwin") {
    // pass text as argv, never spliced into AppleScript source — no quoting/escaping to get wrong
    execFile("osascript", [
      "-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run",
      clean(title), clean(msg),
    ], () => {});
  } else {
    execFile("notify-send", ["-a", "pi-piper", clean(title), clean(msg)], () => {});
  }
}

// ---------------- session lifecycle ----------------

function createSession(cwd, name, sessionFile) {
  if (sessions.size >= MAX_SESSIONS) return null;
  const sess = {
    sid: makeSid(),
    cwd: cwd ? expand(cwd) : DEFAULT_CWD,
    name: name || null,
    sessionFile: sessionFile || null,
    pi: null, piAlive: false, piExitCode: null,
    pending: new Map(),
    clients: new Set(),
    createdAt: Date.now(),
  };
  sessions.set(sess.sid, sess);
  saveSessions();
  if (cwd) saveRecent(sess.cwd);
  startPi(sess);
  return sess;
}

function startPi(sess) {
  sess.piAlive = false;
  sess.piExitCode = null;
  sess.down = null;
  const args = ["--mode", "rpc"];
  if (sess.sessionFile) args.push("--session", sess.sessionFile); // resume the conversation
  const pi = spawn(PI_BIN, args, {
    cwd: sess.cwd,
    env: { ...process.env, NO_COLOR: "1", TERM: "dumb" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  sess.pi = pi;

  pi.on("error", (e) => {
    if (sess.pi !== pi) return; // superseded by a restart
    sess.piAlive = false;
    const hint = e.code === "ENOENT" ? ` ("${PI_BIN}" not found: install pi or set PI_BIN)` : "";
    console.error(`pi-piper: pi failed to start in ${sess.cwd}: ${e.message}${hint}`);
    failPending(sess, `pi failed to start: ${e.message}${hint}`); // "exit" may never follow a spawn error
    sess.down = { type: "pi_spawn_error", error: e.message + hint };
    broadcast(sess, sess.down);
  });
  pi.on("exit", (code, sig) => {
    if (sess.pi !== pi) return; // superseded by a restart — ignore the old child's exit
    sess.piAlive = false;
    sess.piExitCode = code;
    failPending(sess, `pi exited (code ${code})`);
    sess.down = { type: "pi_exited", code, signal: sig };
    broadcast(sess, sess.down);
    if (sessions.has(sess.sid)) notify("pi-piper", `pi exited in ${sess.name || base(sess.cwd)}${code != null ? ` (code ${code})` : ""}`);
  });

  pi.stdout.setEncoding("utf8");
  let buf = "";
  pi.stdout.on("data", (chunk) => {
    if (sess.pi !== pi) return; // stale output from a superseded child
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); }
      catch { broadcast(sess, { type: "parse_error", line: line.slice(0, 500) }); continue; }

      if (rec.type === "response") {
        const p = sess.pending.get(rec.id);
        if (!p) continue;
        sess.pending.delete(rec.id);
        if (p.type === "get_state" && rec.success && rec.data) {
          const file = rec.data.sessionFile || null;
          if (file !== sess.sessionFile) {
            sess.sessionFile = file;
            saveSessions();
          }
        }
        p.resolve(rec);
      } else {
        if (rec.type === "bash_execution_update") {
          const clientId = sess.pending.get(rec.id)?.bashClientId;
          if (clientId !== undefined) rec.id = clientId;
        }
        if (rec.type === "session_info_changed" && typeof rec.name === "string") {
          sess.name = rec.name || null;
          saveSessions();
        }
        if (rec.type === "agent_settled") {
          notify("pi-piper", `Turn complete — ${sess.name || base(sess.cwd)}`);
        }
        broadcast(sess, rec);
      }
    }
  });

  pi.stdin.on("error", () => {}); // swallow EPIPE — the child may die between the alive-check and a write

  sess.piAlive = true;

  // Learn which session file this pi is writing (for restart continuity).
  sendCommand(sess, { type: "get_state" }, 10000).catch(() => {});
}

// documented orderly shutdown: close stdin so pi can dispose and exit, escalate if it lingers
function stopChild(pi) {
  return new Promise((resolve) => {
    if (!pi || pi.exitCode !== null || pi.signalCode !== null) return resolve();
    let done = false;
    const finish = () => { if (!done) { done = true; clearTimeout(t1); clearTimeout(t2); resolve(); } };
    pi.once("exit", finish);
    try { pi.stdin.end(); } catch {}
    const t1 = setTimeout(() => { try { pi.kill("SIGTERM"); } catch {} }, 300);
    const t2 = setTimeout(() => { try { pi.kill("SIGKILL"); } catch {} finish(); }, 2000);
  });
}

async function closeSession(sess) {
  for (const res of sess.clients) { try { res.end(); } catch {} }
  sess.clients.clear();
  failPending(sess, "session closed");
  sessions.delete(sess.sid);
  saveSessions();
  await stopChild(sess.pi);
}

// Stop the old child *before* starting the new one: both would otherwise have the same
// --session file open for up to 2s. Concurrent restarts share one in-flight restart.
function restartPi(sess) {
  if (sess.restarting) return sess.restarting;
  sess.restarting = (async () => {
    const old = sess.pi;
    sess.pi = null; // supersede first, so the old child's exit is not reported as a crash
    sess.piAlive = false;
    failPending(sess, "pi restarting"); // its replies will never arrive
    await stopChild(old);
    if (sessions.has(sess.sid)) startPi(sess); // resumes the same session file when known
  })().finally(() => { sess.restarting = null; });
  return sess.restarting;
}

function failPending(sess, msg) {
  for (const [id, p] of sess.pending) { sess.pending.delete(id); p.reject(new Error(msg)); }
}

function broadcast(sess, rec) {
  const line = "data: " + JSON.stringify(rec) + "\n\n";
  for (const res of sess.clients) { try { res.write(line); } catch {} }
}

// ---------------- commands ----------------

const SESSION_CHANGING_COMMANDS = new Set(["new_session", "switch_session", "fork", "clone"]);

async function forwardCommand(sess, cmd, timeout) {
  const child = sess.pi;
  const rec = await sendCommand(sess, cmd, timeout);
  if (rec.success && !rec.data?.cancelled && child === sess.pi && SESSION_CHANGING_COMMANDS.has(cmd.type)) {
    // These responses don’t include the new path. Refresh it before acknowledging the change.
    await sendCommand(sess, { type: "get_state" }, 10000).catch(() => {});
  }
  return rec;
}

function sendCommand(sess, cmd, timeoutMs) {
  if (!sess.piAlive || !sess.pi) return Promise.reject(new Error("pi is not running"));
  if (cmd.type === "extension_ui_response") {
    try { sess.pi.stdin.write(JSON.stringify(cmd) + "\n"); }
    catch (e) { return Promise.reject(e); }
    return Promise.resolve({ type: "response", success: true, command: "extension_ui_response" });
  }
  const id = "req-" + randomUUID();
  return new Promise((res, rej) => {
    const t = setTimeout(() => {
      if (sess.pending.delete(id)) rej(new Error(`timeout after ${timeoutMs}ms: ${cmd.type}`));
    }, timeoutMs);
    sess.pending.set(id, {
      type: cmd.type,
      // Keep the unique bridge ID for RPC matching, but use the caller's ID on SSE updates.
      bashClientId: cmd.type === "bash" && typeof cmd.id === "string" ? cmd.id : undefined,
      resolve: (rec) => { clearTimeout(t); res(rec); },
      reject: (e) => { clearTimeout(t); rej(e); },
    });
    sess.pi.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
  });
}

// ---------------- file preview ----------------

const MIME = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  json: "application/json",
  md: "text/plain; charset=utf-8",
  txt: "text/plain; charset=utf-8",
};
function mimeFor(name) {
  return MIME[(name.split(".").pop() || "").toLowerCase()] || "application/octet-stream";
}

// /api/file and /api/download read only inside an open session's folder (or the temp dir),
// so a stray request can't pull ~/.ssh or ~/.pi/agent/auth.json. Symlinks are resolved
// first so a link inside a project can't point back out. PI_GUI_PEEK_ANYWHERE=1 opts out.
// Resolve symlinks in the deepest part of the path that exists. A missing file under a
// symlinked folder (macOS: /var -> /private/var, so the temp dir) is then still judged by
// where it would really be, and gets "no such file" rather than a 403.
function realOrSelf(p) {
  let cur = resolve(p);
  const rest = [];
  for (;;) {
    try { return join(realpathSync(cur), ...rest); }
    catch {
      const up = dirname(cur);
      if (up === cur) return resolve(p);
      rest.unshift(basename(cur));
      cur = up;
    }
  }
}
function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}
function checkReadable(abs) {
  if (PEEK_ANYWHERE) return null;
  const real = realOrSelf(abs);
  const roots = [...[...sessions.values()].map((s) => s.cwd), tmpdir()].map(realOrSelf);
  return roots.some((r) => isInside(real, r)) ? null : "outside the open sessions' folders: " + abs;
}

// Full-file transfer for downloads (Export HTML).
// Deliberately NOT fileContents(): that one is a preview with caps (< 1MB, first
// 800 lines) — using it here silently truncated exports, and a real pi export has
// <body> after the CSS preamble, so the truncated copy rendered as a blank page.
function streamFile(res, p) {
  const abs = expand(p);
  const denied = checkReadable(abs);
  if (denied) { sendJson(res, 403, { error: denied }); return; }
  let st;
  try { st = statSync(abs); } catch { sendJson(res, 400, { error: "no such file: " + p }); return; }
  if (!st.isFile()) { sendJson(res, 400, { error: "not a file: " + p }); return; }
  const name = abs.split(/[\\/]/).pop() || "download";
  res.writeHead(200, {
    "Content-Type": mimeFor(name),
    "Content-Length": st.size,
    "Content-Disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "")}"`,
    "Content-Security-Policy": "sandbox", // never let a downloaded file run as this origin
  });
  const rs = createReadStream(abs);
  rs.on("error", () => { try { res.destroy(); } catch {} }); // e.g. deleted between stat and open
  rs.pipe(res);
}

function fileContents(p) {
  const abs = expand(p);
  const denied = checkReadable(abs);
  if (denied) return { error: denied, status: 403 };
  let st;
  try { st = statSync(abs); } catch { return { error: "no such file: " + p }; }
  if (!st.isFile()) return { error: "not a file: " + p };
  const size = st.size;
  if (size > 1024 * 1024) {
    return { path: abs, size, binary: false, content: "", lines: 0, note: "file > 1MB — not previewed" };
  }
  const fd = openSync(abs, "r");
  const buf = Buffer.alloc(Math.min(size, 512 * 1024));
  const n = readSync(fd, buf, 0, buf.length, 0);
  closeSync(fd);
  if ([...buf.slice(0, Math.min(1000, n))].some((b) => b === 0)) {
    return { path: abs, size, binary: true, content: "", lines: 0 };
  }
  const text = buf.slice(0, n).toString("utf8");
  const lines = text.split("\n");
  const truncated = lines.length > 800;
  return { path: abs, size, binary: false, content: lines.slice(0, 800).join("\n"), lines: lines.length, truncated };
}

// ---------------- http plumbing ----------------

function readBody(req, maxBytes = 50e6) {
  return new Promise((res, rej) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      if (size > maxBytes) return; // drain the rest without buffering, so the client can receive the 413
      size += c.length; // byte-accurate (c is a Buffer)
      if (size > maxBytes) { chunks.length = 0; rej(new BackupError("Request body too large", 413)); return; }
      chunks.push(c);
    });
    req.on("end", () => res(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rej);
  });
}
function sendJson(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(s), "Cache-Control": "no-store" });
  res.end(s);
}
async function readJson(req, maxBytes) {
  const body = await readBody(req, maxBytes);
  try { return body ? JSON.parse(body) : {}; } catch { return null; }
}

const LOOPBACK = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);

// "Host:port" or "[v6]:port" -> { name, port|null }, lowercased; null if unusable.
// A bare IPv6 literal (several colons, no brackets) is taken as a name with no port.
function splitHostPort(str) {
  const s = String(str || "").trim().toLowerCase();
  let m = s.match(/^(\[[^\]]+\])(?::(\d+))?$/);
  if (m) return { name: m[1], port: m[2] ?? null };
  if ((s.match(/:/g) || []).length > 1) return { name: `[${s}]`, port: null };
  m = s.match(/^([^:\s/]+)(?::(\d+))?$/);
  return m ? { name: m[1], port: m[2] ?? null } : null;
}
// PI_GUI_ALLOWED_HOSTS: extra names accepted next to the loopback ones (reverse-proxy setups)
const ALLOWED_HOSTS = (process.env.PI_GUI_ALLOWED_HOSTS || "").split(",").map(splitHostPort).filter(Boolean);
// An entry without a port matches that name on any port (or none); with a port, exactly.
function hostAllowed(hostHeader) {
  const h = String(hostHeader || "").trim().toLowerCase();
  if (!h) return false;
  if (LOOPBACK.has(h)) return true;
  const got = splitHostPort(h);
  return !!got && ALLOWED_HOSTS.some((a) => a.name === got.name && (a.port === null || a.port === got.port));
}
function isLoopbackAddr(addr) {
  const a = addr.toLowerCase().replace(/^\[|\]$/g, "");
  return a === "localhost" || a === "::1" || a === "::ffff:127.0.0.1" || /^127\./.test(a);
}

// Why an API request is refused, or null if it's fine. The Host check stops DNS rebinding;
// Origin / Sec-Fetch-Site stop other websites (CSRF). Non-browser clients (curl, the
// tests) send neither header and are allowed. Requiring JSON on POST makes any
// cross-origin browser POST need a CORS preflight, which this server never grants.
function refusal(req) {
  const origin = req.headers.origin;
  if (origin && origin !== "null") {
    let host = "";
    try { host = new URL(origin).host; } catch { /* malformed */ }
    if (!hostAllowed(host)) return [403, "cross-origin request refused"];
  } else if (origin === "null") return [403, "opaque-origin request refused"];
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return [403, "cross-site request refused"];
  if (req.method === "POST" && !/^application\/json\b/i.test(req.headers["content-type"] || ""))
    return [415, "POST body must be application/json"];
  return null;
}
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  // single-file UI: inline script/style only, no third-party anything, no framing
  "Content-Security-Policy": [
    "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
    "img-src 'self' data: blob:", "connect-src 'self'", "base-uri 'none'",
    "form-action 'none'", "frame-ancestors 'none'",
  ].join("; "),
};
function infoOf(sess) {
  return { sid: sess.sid, cwd: sess.cwd, name: sess.name, running: sess.piAlive, pid: sess.pi?.pid ?? null };
}

async function handle(req, res) {
  // DNS-rebinding mitigation: only accept requests addressed to a loopback name or one
  // listed in PI_GUI_ALLOWED_HOSTS
  if (!hostAllowed(req.headers.host)) {
    sendJson(res, 403, { error: "bad host" });
    return;
  }
  try {
    // inside the try: a request target such as "//[" makes new URL() throw, and an
    // exception escaping this async handler would crash the whole server (CWE-248)
    let u;
    try { u = new URL(req.url, "http://localhost"); }
    catch { sendJson(res, 400, { error: "bad request path" }); return; }
    if (req.method === "GET" && u.pathname === "/healthz") {
      // liveness probe (container HEALTHCHECK, proxy checks): no session details, no Origin rules
      sendJson(res, 200, { ok: true, version: VERSION, sessions: sessions.size });
      return;
    }
    if (req.method === "GET" && u.pathname === "/") {
      // a top-level navigation (bookmark, link) is harmless; only /api/* is guarded below
      // read before writeHead: a failed read after the headers were committed used to
      // destroy the socket, so the browser only showed ERR_EMPTY_RESPONSE
      let page;
      try { page = readFileSync(join(__dirname, "index.html")); }
      catch (e) {
        const msg = `pi-piper can't read its UI (${join(__dirname, "index.html")}): ${e.code || e.message}.\n` +
          `If the pi-piper folder was moved or deleted, stop this server and start it from the new location.`;
        console.error(msg);
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end(msg + "\n");
        return;
      }
      res.writeHead(200, PAGE_HEADERS);
      res.end(page);
      return;
    }

    const refused = refusal(req);
    if (refused) { sendJson(res, refused[0], { error: refused[1] }); return; }

    if (req.method === "GET" && (u.pathname === "/api/info" || u.pathname === "/api/sessions")) {
      sendJson(res, 200, u.pathname === "/api/info"
        ? { sessions: [...sessions.values()].map(infoOf), maxSessions: MAX_SESSIONS, home: homedir(), version: VERSION, piVersion, inContainer: IN_CONTAINER, containerHost: CONTAINER_HOST }
        : [...sessions.values()].map(infoOf));
      return;
    }

    if (req.method === "GET" && u.pathname === "/api/update-check") {
      const [gh, npm] = await Promise.all([
        fetchJsonQuick("https://api.github.com/repos/seanmgoodell/pi-piper/releases/latest"),
        fetchJsonQuick("https://registry.npmjs.org/%40earendil-works%2Fpi-coding-agent/latest"),
      ]);
      const latestVersion = typeof gh?.tag_name === "string" ? gh.tag_name.replace(/^v/, "") : null;
      const latestPiVersion = typeof npm?.version === "string" ? npm.version : null;
      sendJson(res, 200, { version: VERSION, latestVersion, piVersion, latestPiVersion, inContainer: IN_CONTAINER });
      return;
    }

    if (req.method === "POST" && u.pathname === "/api/update-extensions") {
      const ext = await runPiSubcommand(["update", "--extensions"], 180000);
      const mods = await runPiSubcommand(["update", "--models"], 60000);
      await restartAllSessions();
      sendJson(res, 200, { success: ext.ok && mods.ok, extensions: ext, models: mods });
      return;
    }

    if (req.method === "GET" && u.pathname === "/api/providers") {
      sendJson(res, 200, listProviders());
      return;
    }

    if (req.method === "POST" && u.pathname === "/api/backup/export") {
      const options = await readJson(req, 1024);
      if (!options || typeof options !== "object" || Array.isArray(options)) throw new BackupError("Invalid backup options");
      const backup = makeBackup(AGENT_DIR, options.includeAuth === true);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Disposition": 'attachment; filename="pi-piper-setup.json"',
        "Content-Length": Buffer.byteLength(backup),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(backup);
      return;
    }

    if (req.method === "POST" && u.pathname === "/api/backup/restore") {
      const backup = await readJson(req, MAX_BACKUP_BYTES);
      let restored;
      try {
        restored = restoreBackup(AGENT_DIR, backup, u.searchParams.get("includeAuth") === "1");
      } catch (e) {
        if (e instanceof BackupError) throw e;
        console.error("SETUP RESTORE ERROR", e.message);
        throw new BackupError("Could not restore the backup. Check permissions and disk space; some files may already have been restored.", 500);
      }
      if (Object.values(restored).some(Boolean)) await restartAllSessions();
      sendJson(res, 200, { success: true, restored, ...listProviders() });
      return;
    }

    if (req.method === "POST" && u.pathname === "/api/providers/apikey") {
      const t = await readJson(req);
      if (!t) { sendJson(res, 400, { error: "invalid JSON body" }); return; }
      const provider = String(t.provider || "").trim();
      const apiKey = String(t.apiKey || "").trim();
      if (!PROVIDER_ID_RE.test(provider)) { sendJson(res, 400, { error: "invalid provider id" }); return; }
      if (!apiKey) { sendJson(res, 400, { error: "apiKey is required" }); return; }
      const cur = readJsonObj(AUTH_FILE);
      cur[provider] = { type: "api_key", key: apiKey };
      saveProviderConfig(AUTH_FILE, cur, 0o600);
      await restartAllSessions();
      sendJson(res, 200, { success: true, provider, ...listProviders() });
      return;
    }

    if (req.method === "POST" && u.pathname === "/api/providers/custom") {
      const t = await readJson(req);
      if (!t) { sendJson(res, 400, { error: "invalid JSON body" }); return; }
      const provider = String(t.provider || "").trim();
      const baseUrl = validateHttpUrl(t.baseUrl);
      const api = String(t.api || "openai-completions").trim();
      const apiKey = String(t.apiKey || "").trim() || provider;
      const modelsList = (Array.isArray(t.models) ? t.models : [])
        .map((m) => String(typeof m === "string" ? m : m?.id || "").trim())
        .filter(Boolean);
      const reasoning = t.reasoning === true;
      const vision = t.vision === true;
      const ctxWin = Number(t.contextWindow);
      const maxTok = Number(t.maxTokens);
      if (!PROVIDER_ID_RE.test(provider)) { sendJson(res, 400, { error: "invalid provider id" }); return; }
      if (!baseUrl) { sendJson(res, 400, { error: "baseUrl must be an http:// or https:// URL" }); return; }
      if (!ALLOWED_APIS.has(api)) { sendJson(res, 400, { error: "unsupported api type: " + api }); return; }
      if (!modelsList.length) { sendJson(res, 400, { error: "at least one model id is required" }); return; }
      const cur = readJsonObj(MODELS_FILE);
      if (!cur.providers || typeof cur.providers !== "object" || Array.isArray(cur.providers)) cur.providers = {};
      cur.providers[provider] = {
        baseUrl,
        api,
        apiKey,
        models: [...new Set(modelsList)].map((id) => {
          const m = { id };
          if (reasoning) m.reasoning = true;
          if (vision) m.input = ["text", "image"];
          if (Number.isInteger(ctxWin) && ctxWin > 0) m.contextWindow = ctxWin;
          if (Number.isInteger(maxTok) && maxTok > 0) m.maxTokens = maxTok;
          return m;
        }),
      };
      saveProviderConfig(MODELS_FILE, cur, 0o600);
      // Set defaultProvider/defaultModel if none is set yet so first-run picks it up automatically
      const settings = readJsonObj(SETTINGS_FILE);
      if (!settings.defaultProvider) {
        settings.defaultProvider = provider;
        settings.defaultModel = modelsList[0];
        saveProviderConfig(SETTINGS_FILE, settings);
      }
      await restartAllSessions();
      sendJson(res, 200, { success: true, provider, models: modelsList, ...listProviders() });
      return;
    }

    if (req.method === "POST" && u.pathname === "/api/providers/fetch-models") {
      const t = await readJson(req);
      if (!t) { sendJson(res, 400, { error: "invalid JSON body" }); return; }
      const r = await fetchRemoteModels(t.baseUrl, String(t.apiKey || "").trim());
      sendJson(res, r.ok ? 200 : 502, r.ok ? { success: true, models: r.models } : { success: false, error: r.error });
      return;
    }

    if (req.method === "POST" && u.pathname === "/api/providers/remove") {
      const t = await readJson(req);
      if (!t) { sendJson(res, 400, { error: "invalid JSON body" }); return; }
      const provider = String(t.provider || "").trim();
      const kind = String(t.kind || "");
      if (!PROVIDER_ID_RE.test(provider)) { sendJson(res, 400, { error: "invalid provider id" }); return; }
      if (kind === "auth") {
        const cur = readJsonObj(AUTH_FILE);
        delete cur[provider];
        saveProviderConfig(AUTH_FILE, cur, 0o600);
      } else if (kind === "custom") {
        const cur = readJsonObj(MODELS_FILE);
        if (cur.providers && typeof cur.providers === "object") delete cur.providers[provider];
        saveProviderConfig(MODELS_FILE, cur, 0o600);
      } else {
        sendJson(res, 400, { error: "kind must be 'auth' or 'custom'" });
        return;
      }
      await restartAllSessions();
      sendJson(res, 200, { success: true, ...listProviders() });
      return;
    }

    if (req.method === "POST" && u.pathname === "/api/sessions") {
      const t = await readJson(req);
      if (!t) { sendJson(res, 400, { error: "invalid JSON body" }); return; }
      const bad = dirError(t.cwd ? expand(t.cwd) : DEFAULT_CWD);
      if (bad) { sendJson(res, 400, { error: bad }); return; }
      const sess = createSession(t.cwd || null, t.name || null);
      if (!sess) { sendJson(res, 409, { error: `session limit reached (${MAX_SESSIONS})` }); return; }
      sendJson(res, 200, infoOf(sess));
      return;
    }

    if (req.method === "POST" && u.pathname === "/api/close") {
      const t = await readJson(req);
      if (!t) { sendJson(res, 400, { error: "invalid JSON body" }); return; }
      const sess = sessions.get(t.sid);
      if (!sess) { sendJson(res, 404, { error: "no such session" }); return; }
      await closeSession(sess);
      sendJson(res, 200, { success: true });
      return;
    }

    if (req.method === "POST" && u.pathname === "/api/restart") {
      const t = await readJson(req);
      if (!t) { sendJson(res, 400, { error: "invalid JSON body" }); return; }
      const sess = t.sid ? sessions.get(t.sid) : sessions.values().next().value;
      if (!sess) { sendJson(res, 404, { error: "no session" }); return; }
      const bad = t.cwd ? dirError(expand(t.cwd)) : null;
      if (bad) { sendJson(res, 400, { error: bad }); return; }
      if (t.cwd) {
        sess.cwd = expand(t.cwd);
        sess.sessionFile = null; // different project → fresh conversation
        saveRecent(sess.cwd);
        for (const r of sess.clients) { try { r.write("data: " + JSON.stringify({ type: "cwd_changed", cwd: sess.cwd }) + "\n\n"); } catch {} }
      }
      saveSessions();
      await restartPi(sess);
      sendJson(res, 200, infoOf(sess));
      return;
    }

    if (req.method === "GET" && u.pathname === "/api/events") {
      const sess = sessions.get(u.searchParams.get("sid"));
      if (!sess) { sendJson(res, 404, { error: "no such session" }); return; }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no", // nginx: pass events through as they come, don't buffer

      });
      res.write("retry: 2000\n\n");
      // pi may have failed before this page connected (a spawn error comes right after
      // POST /api/sessions answers): replay it, or the tab looks alive but does nothing
      if (!sess.piAlive && sess.down) res.write("data: " + JSON.stringify(sess.down) + "\n\n");
      sess.clients.add(res);
      // comment line: ignored by EventSource, but keeps idle-timeout proxies from cutting the stream
      const keep = SSE_KEEPALIVE_MS > 0 ? setInterval(() => { try { res.write(": keepalive\n\n"); } catch {} }, SSE_KEEPALIVE_MS) : null;
      const done = () => { sess.clients.delete(res); if (keep) clearInterval(keep); };
      req.on("close", done); // client went away
      res.on("close", done); // we ended it (session closed, shutdown)
      return;
    }

    if (req.method === "POST" && u.pathname === "/api/command") {
      const t = await readJson(req);
      if (!t) { sendJson(res, 400, { error: "invalid JSON body" }); return; }
      const { sid, command, timeoutMs } = t;
      if (!sid || !command || typeof command !== "object") { sendJson(res, 400, { error: "need { sid, command }" }); return; }
      const sess = sessions.get(sid);
      if (!sess) { sendJson(res, 404, { error: "no such session: " + sid }); return; }
      const timeout = Number(timeoutMs) || 60000;
      const rec = await forwardCommand(sess, command, timeout).catch((e) => ({ type: "response", success: false, error: e.message }));
      sendJson(res, rec.success ? 200 : 502, rec);
      return;
    }

    if (req.method === "GET" && u.pathname === "/api/dirs") {
      const p = expand(u.searchParams.get("path") || "~");
      const st = statSync(p);
      if (!st.isDirectory()) { sendJson(res, 400, { error: "not a directory: " + p }); return; }
      const entries = readdirSync(p, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
      const parent = dirname(p);
      sendJson(res, 200, {
        path: p,
        parent: parent !== p ? parent : null,
        home: homedir(),
        directories: entries.slice(0, 400).map((name) => ({ name })),
        recent: loadRecent(),
      });
      return;
    }

    if (req.method === "GET" && u.pathname === "/api/file") {
      const out = fileContents(u.searchParams.get("path") || "");
      sendJson(res, out.error ? (out.status || 400) : 200, out);
      return;
    }

    if (req.method === "GET" && u.pathname === "/api/download") {
      streamFile(res, u.searchParams.get("path") || "");
      return;
    }

    sendJson(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof BackupError && !res.headersSent) { sendJson(res, e.status, { error: e.message }); return; }
    console.error("HANDLER ERROR", e.stack);
    if (!res.headersSent) sendJson(res, e.code === "ENOENT" ? 400 : 500, { error: e.message });
    else res.destroy();
  }
}

// Last line of defence: an error that still escapes handle() answers 500 (or drops the
// connection) instead of becoming an unhandled rejection, which would end the process
// and every pi session with it.
const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error("UNCAUGHT HANDLER ERROR", e?.stack || e);
    try { if (!res.headersSent) sendJson(res, 500, { error: "internal error" }); else res.destroy(); } catch {}
  });
});

// Claim the port FIRST, then start pi. Restoring sessions before listen() meant a busy
// port crashed the server after the pi children were already running; they then died
// writing to a closed pipe (EPIPE), one stack trace per restored tab.
server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    const find = process.platform === "win32" ? `netstat -ano | findstr :${PORT}` : `lsof -nP -iTCP:${PORT} -sTCP:LISTEN`;
    console.error(`pi-piper: port ${PORT} is already in use on ${HOST}: another pi-piper (or other app) is running.\n` +
      `  find it:  ${find}\n  or use another port:  PI_GUI_PORT=${PORT + 1} node server.mjs`);
  } else {
    console.error(`pi-piper: can't listen on ${HOST}:${PORT}: ${e.message}`);
  }
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  if (!isLoopbackAddr(HOST)) {
    console.warn(`pi-piper: WARNING: listening on ${HOST}, not just loopback. pi-piper has NO authentication, and anyone who can\n` +
      `  reach it gets a shell via bash mode and the agent's tools. Run it only behind a reverse proxy that authenticates.`);
  }
  // restore previous sessions (or start one fresh)
  // a project folder deleted or unmounted since the last run is dropped, not respawned
  const saved = loadSavedSessions().filter((e) => {
    const bad = dirError(e.cwd);
    if (bad) console.warn(`pi-piper: not restoring a session: ${bad}`);
    return !bad;
  });
  if (saved.length) {
    for (const e of saved.slice(0, MAX_SESSIONS)) {
      // resume only if the session file still exists; otherwise fresh in the same cwd
      const sf = e.sessionFile && existsSync(e.sessionFile) ? e.sessionFile : null;
      createSession(e.cwd, e.name || null, sf);
    }
  } else {
    createSession(null, null);
  }
  const shown = HOST.includes(":") && !HOST.startsWith("[") ? `[${HOST}]` : HOST;
  const allowed = ALLOWED_HOSTS.length ? `, allowed hosts: ${ALLOWED_HOSTS.map((a) => a.name + (a.port ? ":" + a.port : "")).join(" ")}` : "";
  console.log(`pi-piper${VERSION ? " v" + VERSION : ""}: http://${shown}:${PORT}  (initial cwd: ${DEFAULT_CWD}, ${sessions.size} session${sessions.size === 1 ? "" : "s"}, restored ${Math.min(saved.length, MAX_SESSIONS)}, state: ${STATE_DIR}${allowed})`);
});
let shuttingDown = false;
async function killAll() {
  if (shuttingDown) return; // second Ctrl+C while children are still exiting
  shuttingDown = true;
  const all = [...sessions.values()];
  for (const s of all) for (const res of s.clients) { try { res.end(); } catch {} }
  server.close();
  // same orderly stop as closing a tab: stdin EOF, SIGTERM at 300ms, SIGKILL at 2s
  await Promise.all(all.map((s) => stopChild(s.pi)));
  process.exit(0);
}
process.on("SIGINT", killAll);
process.on("SIGTERM", killAll);
