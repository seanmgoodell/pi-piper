// The chat-only Plan runtime is separate from the workspace and Trusted Pi config.
// This is an RPC capability restriction, not an OS sandbox or a boundary against the local user.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, delimiter } from "node:path";
import { tmpdir } from "node:os";

import manifest from "./package.json" with { type: "json" };

// Container builds verify their bundled version; source installs use the reviewed baseline.
const VERIFIED_PI = manifest.planPiVersion ?? "1.10.0";
const STRIPPED = ["--mode", "rpc", "--offline", "--no-approve", "--no-tools", "--no-extensions", "--no-mcp",
  "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes"];
const SAFE_TYPES = new Set(["get_state", "get_commands", "get_messages", "get_session_stats", "get_available_models", "abort", "clear_queue", "abort_retry"]);
const MAX_PROMPT = 512 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HISTORY = /^[0-9TZ_.-]+_([0-9a-f-]{36})\.jsonl$/i;
const PATH = (process.env.PATH || "").split(delimiter).filter(isAbsolute).join(delimiter);

export class PlanError extends Error {
  constructor(message) { super(message); this.status = 403; }
}

export function readPlanConfig(env = process.env) {
  if (!env.PI_GUI_PLAN_BASE_URL && !env.PI_GUI_PLAN_MODEL && env.PI_GUI_PLAN_API_KEY === undefined) return null;
  try {
    const base = new URL(env.PI_GUI_PLAN_BASE_URL);
    if (base.username || base.password || base.search || base.hash ||
        (base.protocol !== "https:" && !(base.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(base.hostname)))) throw new Error();
    const model = env.PI_GUI_PLAN_MODEL;
    if (typeof model !== "string" || !/^[a-z0-9][a-z0-9_.:/-]{0,127}$/i.test(model)) throw new Error();
    const apiKey = env.PI_GUI_PLAN_API_KEY || "local-placeholder";
    if (apiKey.length > 4096 || !/^[\x21-\x7e]+$/.test(apiKey) || /^[!$]/.test(apiKey)) throw new Error();
    return { baseUrl: base.href.replace(/\/$/, ""), model, apiKey };
  } catch {
    throw new Error("Plan requires a model ID, an HTTPS (or loopback HTTP) base URL, and an optional literal API key");
  }
}

function childEnv(home, agentDir) {
  // Do not inherit NODE_OPTIONS, provider keys, PI_* settings, proxies, or executable overrides.
  return { PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_STATE_HOME: home,
    XDG_DATA_HOME: home, PI_CODING_AGENT_DIR: agentDir, TERM: "dumb", NO_COLOR: "1",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
}

export function checkPlanPi(piBin) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "pi-piper-plan-check-"));
  try {
    const version = execFileSync(piBin, ["--version"], { cwd: dir, env: childEnv(dir, dir),
      timeout: 3500, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8192 }).trim();
    return version === VERIFIED_PI;
  } catch { return false; }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

function privateDir(path) {
  try { mkdirSync(path, { mode: 0o700 }); } catch (err) { if (err.code !== "EEXIST") throw err; }
  const st = lstatSync(path);
  if (!st.isDirectory() || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077)))) throw new Error("Plan state must use private real directories");
  return path;
}

export function planLaunch(config, piBin, stateDir, sid) {
  if (!config || !checkPlanPi(piBin)) throw new Error(`Plan unavailable (requires configured Pi ${VERIFIED_PI})`);
  if (typeof sid !== "string" || !UUID.test(sid)) throw new Error("Invalid Plan session ID");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const parent = privateDir(join(realpathSync(stateDir), "plan-sessions"));
  const session = privateDir(join(parent, sid));
  const cwd = privateDir(join(session, "workspace")); // stable for Pi transcript continuation, never the user workspace
  const historyDir = privateDir(join(session, "history"));
  if (readdirSync(cwd).length) throw new Error("Plan runtime workspace must be empty");
  const names = readdirSync(historyDir);
  if (names.length > 1 || names.some((name) => HISTORY.exec(name)?.[1]?.toLowerCase() !== sid.toLowerCase() ||
      !lstatSync(join(historyDir, name)).isFile())) throw new Error("Unexpected Plan transcript in private state");
  const home = mkdtempSync(join(session, "runtime-"));
  const cleanup = () => rmSync(home, { recursive: true, force: true });
  try {
    const agentDir = privateDir(join(home, "agent"));
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "plan", defaultModel: config.model,
      retry: { enabled: false }, compaction: { enabled: false } }), { mode: 0o600 });
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { plan: { baseUrl: config.baseUrl,
      api: "openai-completions", apiKey: "$PI_PIPER_PLAN_PROVIDER_KEY", models: [{ id: config.model, input: ["text"] }] } } }), { mode: 0o600 });
    return { cwd, env: { ...childEnv(home, agentDir), PI_PIPER_PLAN_PROVIDER_KEY: config.apiKey }, cleanup, args: [...STRIPPED,
      "--session-dir", resolve(historyDir), ...(names.length ? ["--session", join(historyDir, names[0])] : ["--session-id", sid]),
      "--system-prompt", "You are a chat-only planning assistant. Propose steps but do not claim to execute them. Use only the text the user sends."] };
  } catch (err) { cleanup(); throw err; }
}

export function planCommand(cmd) {
  const { type } = cmd;
  if (SAFE_TYPES.has(type) && Object.keys(cmd).every((key) => key === "type")) return { type };
  if (type === "prompt") {
    const { message, streamingBehavior } = cmd;
    if (Object.keys(cmd).every((key) => ["type", "message", "streamingBehavior"].includes(key)) &&
        typeof message === "string" && Buffer.byteLength(message) <= MAX_PROMPT && message.trim() &&
        !/^[!/]/.test(message.trimStart()) && (streamingBehavior === undefined || ["steer", "followUp"].includes(streamingBehavior))) {
      return streamingBehavior === undefined ? { type, message } : { type, message, streamingBehavior };
    }
    throw new PlanError("Plan accepts plain text only (no shell, slash commands, images, or extra options)");
  }
  if (type === "set_session_name" && typeof cmd.name === "string" && Buffer.byteLength(cmd.name) <= 200 &&
      Object.keys(cmd).every((key) => key === "type" || key === "name")) return { type, name: cmd.name };
  throw new PlanError("That RPC command is unavailable in a chat-only Plan session");
}
