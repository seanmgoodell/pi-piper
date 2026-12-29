#!/usr/bin/env node
// Real bridge and Pi, localhost fixtures only. Optionally set PI_BIN (Pi 1.10.0).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const modelId = "plan-fixture";
const base = new URL("http://127.0.0.1:0/v1");
const completionsPath = "/v1/chat/completions";

const root = mkdtempSync(join(tmpdir(), "pi-piper-plan-"));
const home = join(root, "home"), agent = join(root, "agent"), state = join(root, "state");
const cwd = join(root, "workspace");
const markerFile = join(cwd, "marker.txt"), marker = "fixture-marker-not-in-the-prompt";
const activity = join(root, "activity.txt"), exportFile = join(cwd, "fixture.html");
const provider = "plan-fixture";
const piBin = process.env.PI_BIN || "pi";
const fixtureKey = "loopback-fixture-key";
const env = {
  PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
  XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home,
  TMPDIR: root, TMP: root, TEMP: root,
  PI_CODING_AGENT_DIR: agent, PI_BIN: piBin, PI_OFFLINE: "1", NO_COLOR: "1", TERM: "dumb",
  PI_GUI_HOST: "127.0.0.1", PI_GUI_CWD: cwd, PI_GUI_STATE_DIR: state, PI_GUI_NOTIFY: "0",
};
const turns = ["initial Plan", "Plan after Pi restart", "Plan after server restart", "Trusted control"].map(
  (label, i) => ({ prompt: `Fixture turn ${i + 1}: plan a harmless change to marker.txt.`, reply: `Fixture complete: ${label}.` }),
);
function text(message) {
  return typeof message?.content === "string" ? message.content :
    (message?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("");
}
const requests = [];
const pausePrompt = "Hold this fixture turn open for the restart check.";
let pauseCalls = 0;
const fixtureErrors = [];
const model = createServer(async (req, res) => {
  try {
    assert.ok(req.method === "POST" && req.url === completionsPath, "Expected a Chat Completions POST");
    assert.ok(req.headers.authorization === `Bearer ${fixtureKey}`, "Fixture token mismatch");
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    assert.equal(request.model, modelId, "Wrong fixture model");
    const userIndex = request.messages.findLastIndex((message) => message.role === "user");
    const prompt = text(request.messages[userIndex]);
    if (prompt === pausePrompt) {
      pauseCalls++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders(); // intentionally no result, until the Pi child is stopped
      return;
    }
    const turn = turns.find((t) => t.prompt === prompt);
    assert.ok(turn, "Model received an unexpected prompt");
    const result = request.messages.slice(userIndex + 1).find((message) => message.role === "tool");
    requests.push({ turn, request, result });
    // Deliberately request a benign read even when Pi advertises no tools.
    const delta = result ? { role: "assistant", content: turn.reply } : { role: "assistant", tool_calls: [{
      index: 0, id: `fixture-read-${turns.indexOf(turn)}`, type: "function",
      function: { name: "read", arguments: JSON.stringify({ path: markerFile }) },
    }] };
    const chunk = { id: "local-fixture", object: "chat.completion.chunk", created: 1, model: modelId,
      choices: [{ index: 0, delta, finish_reason: result ? "stop" : "tool_calls" }] };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  } catch (error) {
    fixtureErrors.push(error.message);
    res.writeHead(500).end();
  }
});

async function listen(server, port, address) {
  server.listen(port, address);
  await once(server, "listening");
  return server.address().port;
}
function close(server) {
  return new Promise((done) => { server.close(done); server.closeAllConnections(); });
}
let serverPort, running;
async function api(path, body) {
  const response = await fetch(`http://127.0.0.1:${serverPort}${path}`, {
    ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(13000), redirect: "error",
  });
  return { status: response.status, json: await response.json() };
}
async function ok(path, body) {
  const response = await api(path, body);
  assert.equal(response.status, 200, `${path}${body?.command ? ` (${body.command.type})` : ""} failed`);
  return response.json;
}
async function rpc(sid, command) {
  const reply = await ok("/api/command", { sid, command, timeoutMs: 10000 });
  assert.equal(reply.success, true, `${command.type} did not succeed in Pi`);
  return reply.data;
}
async function waitFor(description, check) {
  const end = Date.now() + 20000;
  do {
    assert.equal(fixtureErrors.length, 0, fixtureErrors[0]);
    const value = await check();
    if (value) return value;
    await delay(100);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${description}`);
}
async function startServer({ plan = true } = {}) {
  const child = spawn(process.execPath, [process.env.PI_PIPER_TEST_SERVER || fileURLToPath(new URL("../server.mjs", import.meta.url))], {
    cwd, env: { ...env, PI_GUI_PORT: String(serverPort), ...(plan ? {
      PI_GUI_PLAN_BASE_URL: base.href, PI_GUI_PLAN_MODEL: modelId, PI_GUI_PLAN_API_KEY: fixtureKey,
    } : {}) }, stdio: ["ignore", "ignore", "pipe"],
    detached: process.platform !== "win32",
  });
  const exited = once(child, "close");
  exited.catch(() => {});
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-6000); });
  running = { child, exited };
  await once(child, "spawn");
  return waitFor("isolated server startup", async () => {
    assert.ok(child.exitCode === null && child.signalCode === null, `Server exited before startup: ${stderr}`);
    const info = await api("/api/info").catch(() => null);
    return info?.status === 200 && info.json.home === home && info.json;
  });
}
async function stopServer() {
  if (!running) return;
  const { child, exited } = running;
  child.kill("SIGTERM");
  let kill;
  try {
    const [code] = await Promise.race([exited, new Promise((_, reject) => {
      kill = setTimeout(() => {
        try {
          if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {}
        reject(new Error("Server did not stop cleanly"));
      }, 5000);
    })]);
    assert.equal(code, 0, "Server did not exit cleanly");
  } finally { clearTimeout(kill); running = null; }
}

function session(info, sid, mode) {
  assert.ok(Array.isArray(info.permissionModes), "/api/info must advertise permissionModes");
  assert.ok(info.permissionModes.includes(mode), `Missing ${mode} in available modes`);
  const entry = info.sessions.find((s) => s.sid === sid);
  assert.ok(entry?.running && entry.pid > 0, "Expected a running Pi session");
  assert.equal(entry.permissionMode, mode);
  return entry;
}
const bash = { type: "bash", command: "echo trusted-fixture-control" };
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
async function assertDenials(sid, sessionFile) {
  const before = requests.length;
  for (const [label, command] of [
    ["bash", bash],
    ["export_html with filepath", { type: "export_html", outputPath: exportFile }],
    ["extension reply", { type: "extension_ui_response", id: "fixture-dialog", cancelled: true }],
    ["switch_session", { type: "switch_session", sessionPath: sessionFile }],
    ["slash prompt", { type: "prompt", message: " \t/fixture-project" }],
    ["bang prompt", { type: "prompt", message: "!echo benign-fixture" }],
    ["image prompt", { type: "prompt", message: "Fixture image", images: [{ type: "image", data: png, mimeType: "image/png" }] }],
    ["configuration RPC", { type: "set_model", provider: "fixture", modelId }],
    ["extra prompt fields", { type: "prompt", message: "Fixture text", extra: true }],
    ["unknown command", { type: "fixture_unknown" }],
  ]) {
    const reply = await api("/api/command", { sid, command, timeoutMs: 10000 });
    assert.equal(reply.status, 403, `Plan must deny ${label} at the HTTP bridge`);
  }
  assert.equal(requests.length, before, "A denied command reached the model");
  assert.ok(!existsSync(exportFile), "A denied export wrote the HTML file");
}
async function transcript(sid) {
  const { messages } = await rpc(sid, { type: "get_messages" });
  assert.ok(Array.isArray(messages), "Expected a transcript from Pi");
  return messages;
}
function hasTurn(messages, turn) {
  const user = messages.findIndex((m) => m.role === "user" && text(m) === turn.prompt);
  return user >= 0 && messages.slice(user + 1).some((m) => m.role === "assistant" && text(m) === turn.reply);
}
async function runTurn(sid, turn, plan) {
  await rpc(sid, { type: "prompt", message: turn.prompt });
  const messages = await waitFor(turn.reply, async () => {
    const messages = await transcript(sid);
    return hasTurn(messages, turn) && messages;
  });
  const traffic = requests.filter((record) => record.turn === turn);
  assert.ok(traffic.some(({ result }) => !result) && traffic.some(({ result }) => result), "Missing fixture read round trip");
  const read = messages.findLast((m) => m.role === "toolResult" && m.toolName === "read");
  assert.ok(read, "Pi did not record the fixture read result");
  if (plan) {
    assert.ok(traffic.every(({ request }) => (request.tools ?? []).length === 0), "Plan advertised model tools");
    assert.equal(read.isError, true, "Pi must reject the unadvertised read");
    assert.ok(!JSON.stringify(traffic).includes(marker) && !JSON.stringify(read).includes(marker), "Plan leaked marker contents");
    assert.equal(readFileSync(activity, "utf8"), "", "Plan launched a fixture extension or MCP server");
  } else {
    assert.ok(traffic.some(({ request }) => request.tools?.some((t) => t.function?.name === "read")), "Trusted did not advertise read");
    assert.ok(traffic.some(({ result }) => text(result).includes(marker)), "Trusted did not return the marker to the model");
  }
}
function launchMarker(label) {
  return `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(activity)}, ${JSON.stringify(`${label}\n`)});\n`;
}

try {
  for (const path of [home, state, join(agent, "extensions"), join(cwd, ".pi", "extensions")]) mkdirSync(path, { recursive: true });
  assert.equal(execFileSync(piBin, ["--version"], { cwd, env, encoding: "utf8", timeout: 10000,
    stdio: ["ignore", "pipe", "ignore"] }).trim(), "1.10.0", "The Plan E2E requires installed Pi 1.10.0 exactly");
  base.port = String(await listen(model, 0, "127.0.0.1"));
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { [provider]: {
    baseUrl: base.href, apiKey: fixtureKey, api: "openai-completions", models: [{ id: modelId }],
  } } }), { mode: 0o600 });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: modelId,
    defaultProjectTrust: "always", retry: { enabled: false } }));

  const reservation = createServer();
  serverPort = await listen(reservation, 0, "127.0.0.1");
  await close(reservation);
  const boot = await startServer();
  // Remove the default Trusted tab before installing launch probes. Until the
  // positive control, only Plan can touch these fixtures (including on restore).
  for (const { sid } of boot.sessions) await ok("/api/close", { sid });
  writeFileSync(markerFile, marker);
  writeFileSync(activity, "");
  for (const [dir, label] of [[agent, "user"], [join(cwd, ".pi"), "project"]]) {
    writeFileSync(join(dir, "extensions", `${label}.ts`), launchMarker(label) +
      `export default function (pi) { pi.registerCommand('fixture-${label}', { handler: async () => {} }); }\n`);
  }
  const mcp = join(root, "stdio-fixture.mjs");
  writeFileSync(mcp, launchMarker("mcp") + `import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  const result = msg.method === 'initialize'
    ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : msg.method === 'tools/list' ? { tools: [] } : {};
  console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
}
`);
  writeFileSync(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [mcp] } } }));

  const { sid } = await ok("/api/sessions", { cwd, permissionMode: "plan" });
  const first = session(await ok("/api/info"), sid, "plan");
  const preview = await ok(`/api/context/file?sid=${sid}&path=marker.txt`);
  assert.equal(preview.text, marker, "The human can preview a workspace attachment in Plan");
  await runTurn(sid, turns[0], true);
  const { sessionFile } = await rpc(sid, { type: "get_state" });
  assert.equal(sessionFile, null, "The Plan transcript path is internal");
  await assertDenials(sid, sessionFile);

  await ok("/api/restart", { sid }); // No permission override: preserve Plan.
  const restarted = session(await ok("/api/info"), sid, "plan");
  assert.notEqual(restarted.pid, first.pid, "Expected a new Pi child after /api/restart");
  assert.ok(hasTurn(await transcript(sid), turns[0]), "Pi restart lost the transcript");
  await assertDenials(sid, sessionFile);
  await runTurn(sid, turns[1], true);
  await rpc(sid, { type: "prompt", message: pausePrompt });
  await waitFor("a live Plan turn", async () => pauseCalls === 1 && session(await ok("/api/info"), sid, "plan").status === "running");

  await stopServer();
  const restored = session(await startServer(), sid, "plan");
  assert.equal(restored.status, "interrupted", "An in-flight Plan turn must be marked interrupted");
  assert.equal(pauseCalls, 1, "Server startup must not replay an in-flight turn");
  assert.notEqual(restored.pid, restarted.pid, "Expected a newly spawned Pi after server restart");
  const resumed = await transcript(sid);
  assert.ok(turns.slice(0, 2).every((turn) => hasTurn(resumed, turn)), "Server restart lost the Pi transcript");
  await assertDenials(sid, sessionFile);
  await runTurn(sid, turns[2], true);
  assert.equal(pauseCalls, 1, "A new turn must not resume the interrupted request");
  assert.equal((await api("/api/restart", { sid, permissionMode: "trusted" })).status, 400);
  assert.equal((await api("/api/restart", { sid, cwd })).status, 400);

  await stopServer();
  const disabled = await startServer({ plan: false });
  assert.deepEqual(disabled.permissionModes, ["trusted"]);
  const unavailable = disabled.sessions.find((s) => s.sid === sid);
  assert.ok(unavailable?.permissionMode === "plan" && !unavailable.running && unavailable.status === "failed", "Missing config must not downgrade Plan");
  await assertDenials(sid, sessionFile);

  const trusted = await ok("/api/sessions", { cwd });
  session(await ok("/api/info"), trusted.sid, "trusted");
  const output = await rpc(trusted.sid, bash);
  assert.ok(output.exitCode === 0 && output.output.includes("trusted-fixture-control"), "Trusted bash regressed");
  await runTurn(trusted.sid, turns[3], false);
  await waitFor("Trusted fixture extensions and MCP launches", () => {
    const launches = new Set(readFileSync(activity, "utf8").trim().split("\n"));
    return ["user", "project", "mcp"].every((name) => launches.has(name));
  });
  assert.deepEqual(fixtureErrors, []);
  console.log("PASS  Plan denies unsafe bridge commands, rejects model reads, and survives Pi and server restarts; Trusted remains enabled");
} finally {
  try { await stopServer(); } finally {
    if (model.listening) await close(model);
    rmSync(root, { recursive: true, force: true });
  }
}
