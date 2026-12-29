#!/usr/bin/env node
// Minimal fake `pi --mode rpc` for pi-piper's smoke tests.
//
// Env:
//   STUB_LOG            append {"pid":..,"event":..} JSONL here when set
//   STUB_EXIT_DELAY_MS  on SIGTERM, delay exit this long (widens the restart-race window)
//
// Special RPC command used only by the test suite:
//   {"type":"__close_stdin"}  → ack, destroy our stdin, then stay alive forever.
//   Lets the test verify the server survives EPIPE on stdin writes while piAlive is true.
import { appendFileSync, closeSync } from "node:fs";

if (process.argv.includes("--version")) {
  process.stdout.write("0.0.0-stub\n");
  process.exit(0);
}
if (process.argv[2] === "update") {
  process.stdout.write("stub updated: " + process.argv.slice(3).join(" ") + "\n");
  process.exit(0);
}

const LOG = process.env.STUB_LOG;
function log(event) {
  if (!LOG) return;
  try { appendFileSync(LOG, JSON.stringify({ pid: process.pid, event }) + "\n"); } catch {}
}
log("start");
log("argv " + process.argv.slice(2).join(" "));
const sessionArg = process.argv.indexOf("--session");
let sessionFile = (sessionArg >= 0 ? process.argv[sessionArg + 1] : process.env.STUB_SESSION_FILE) || null;

if (process.env.STUB_EXIT_DELAY_MS) {
  process.on("SIGTERM", () => {
    log("sigterm");
    setTimeout(() => process.exit(0), Number(process.env.STUB_EXIT_DELAY_MS));
  });
} else {
  process.on("SIGTERM", () => { log("sigterm"); process.exit(0); });
}

let closeMode = false;
let pendingDialog = null;
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => { log(closeMode ? "stdin-end-forced" : "stdin-end"); if (!closeMode) process.exit(0); });

let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let cmd;
    try { cmd = JSON.parse(line); } catch { continue; }
    handle(cmd);
  }
});

function out(rec) { process.stdout.write(JSON.stringify(rec) + "\n"); }
function respond(cmd, success, data, error) {
  const r = { id: cmd.id, type: "response", command: cmd.type, success };
  if (data !== undefined) r.data = data;
  if (error !== undefined) r.error = error;
  out(r);
}

function emitRun(message) {
  const now = Date.now();
  out({ type: "agent_start" });
  out({ type: "turn_start" });
  out({ type: "message_start", message: { role: "user", content: message, timestamp: now } });
  out({ type: "message_end", message: { role: "user", content: message, timestamp: now } });
  out({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending", timestamp: now } });
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "stub reply" } });
  out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "stub reply" }], usage: { input: 10, output: 5, cacheRead: 0, cost: { total: 0.0001 } }, stopReason: "stop", timestamp: now } });
  out({ type: "agent_end", messages: [], willRetry: false });
  out({ type: "agent_settled" });
}

function handle(cmd) {
  switch (cmd.type) {
    case "prompt":
      emitRun(cmd.message);
      respond(cmd, true, {});
      break;
    case "__pause_for_input": {
      log("pause for input");
      out({ type: "agent_start" });
      const id = `dialog-${cmd.id}`;
      const request = { type: "extension_ui_request", method: "confirm", id, title: "Fixture approval", message: "Continue?" };
      if (cmd.timeout > 0) {
        request.timeout = cmd.timeout;
        setTimeout(() => {
          if (pendingDialog !== id) return;
          pendingDialog = null;
          out({ type: "agent_settled" });
        }, cmd.timeout + 250); // keep the turn open long enough to observe bridge-side dialog expiry
      }
      pendingDialog = id;
      out(request);
      respond(cmd, true, { id });
      break;
    }
    case "extension_ui_response":
      if (cmd.id === pendingDialog) { pendingDialog = null; out({ type: "agent_settled" }); }
      break;
    case "__close_stdin":
      respond(cmd, true, {});
      log("stdin-destroyed");
      closeMode = true;
      // actually close fd 0 so the server's writes hit EPIPE (stream.destroy() keeps the fd open)
      process.stdin.removeAllListeners("data");
      process.stdin.removeAllListeners("end");
      process.stdin.on("error", () => {});
      try { closeSync(0); } catch {}
      setInterval(() => {}, 60000); // stay alive: the server must survive EPIPE, not rely on our exit
      break;
    case "bash":
      out({ type: "bash_execution_update", id: cmd.id, delta: `stub:${cmd.command}\n` });
      respond(cmd, true, { output: `stub:${cmd.command}\n`, exitCode: 0, cancelled: false, truncated: false });
      break;
    case "new_session":
      sessionFile = `${process.env.STUB_SESSION_FILE}.new`;
      respond(cmd, true, { cancelled: false });
      break;
    case "switch_session":
      if (cmd.sessionPath) sessionFile = cmd.sessionPath;
      respond(cmd, true, { cancelled: !cmd.sessionPath });
      break;
    case "get_state":
      respond(cmd, true, { model: { id: "stub-model", name: "Stub Model", provider: "stub", input: ["text"] }, thinkingLevel: "low", sessionFile, isStreaming: !!pendingDialog });
      break;
    case "get_available_models":
      respond(cmd, true, { models: [{ id: "stub-model", name: "Stub Model", provider: "stub", input: ["text"] }] });
      break;
    case "get_messages":
      respond(cmd, true, { messages: [] });
      break;
    case "get_session_stats":
      respond(cmd, true, { contextUsage: { tokens: 1000, contextWindow: 128000, percent: 1 }, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: { total: 0.001 }, totalMessages: 2, toolCalls: 0 });
      break;
    case "get_commands":
      out({ type: "extension_ui_request", method: "setStatus", statusKey: "pi-piper:workspace-context:v1",
        statusText: JSON.stringify({ instructions: [{ path: "AGENTS.md", content: "fixture-secret-instructions" }],
          mcpTools: ["mcp__test__lookup", "not-an-mcp-tool"], mcpActive: ["mcp__test__lookup", "mcp__unknown__tool"] }) });
      respond(cmd, true, { commands: [{ name: "help", description: "stub command", source: "pi" },
        { name: "skill:example", description: "fixture-secret-skill", source: "skill", sourceInfo: { scope: "project" } }] });
      break;
    case "set_model":
      // same contract as the real pi: the key is modelId, and model objects use `provider`
      if (cmd.modelId != null) respond(cmd, true, { model: { id: cmd.modelId, name: cmd.modelId, provider: cmd.provider, input: ["text"] } });
      else respond(cmd, false, undefined, "Model not found: " + cmd.provider + "/undefined");
      break;
    default:
      respond(cmd, true, {});
  }
}