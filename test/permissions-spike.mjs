// Phase 4: real-Pi controls, not a proof of a shipped permission mode.
// Uses a temporary home and agent configuration, a loopback model, and test-only resources.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const root = mkdtempSync(join(tmpdir(), "pi-piper-permissions-"));
const agent = join(root, "agent");
const work = join(root, "workspace");
const activity = join(root, "activity.txt");
const readMarker = "permission-spike-fixture-content";
const source = join(work, "example.txt");
const piBin = process.env.PI_BIN || "pi";
const env = { PATH: process.env.PATH, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root,
  XDG_STATE_HOME: root, XDG_DATA_HOME: root, XDG_CACHE_HOME: root, PI_CODING_AGENT_DIR: agent,
  NO_COLOR: "1", TERM: "dumb" };
if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
const requests = [];
const fixtureErrors = [];
const model = createServer(async (req, res) => {
  try {
    assert.equal(req.url, "/v1/chat/completions");
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    const returned = request.messages.some((message) => message.role === "tool");
    const deltas = returned ? [[{ role: "assistant", content: "Fixture complete." }, "stop"]] : [[{
      role: "assistant", tool_calls: [{ index: 0, id: "fixture-read", type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: source }) } }],
    }, "tool_calls"]];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [delta, finish_reason] of deltas) {
      res.write(`data: ${JSON.stringify({ id: "local-fixture", object: "chat.completion.chunk", created: 1,
        model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  } catch (error) {
    fixtureErrors.push(error.message);
    res.writeHead(500).end();
  }
});

function marker(name) {
  return `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(activity)}, ${JSON.stringify(name + "\n")});\n`;
}

async function runPi(flags, startupReady = () => true) {
  const child = spawn(piBin, ["--mode", "rpc", "--offline", "--no-session", ...flags],
    { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] });
  const done = once(child, "close");
  // Observe spawn errors immediately, including when the executable is unavailable.
  done.catch(() => {});
  let diagnostics = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { diagnostics = (diagnostics + chunk).slice(-4000); });
  child.stdin.on("error", () => {});
  const rpc = createInterface({ input: child.stdout });
  const records = [];
  rpc.on("line", (line) => { try { records.push(JSON.parse(line)); } catch {} });
  async function waitFor(predicate, ms = 16000) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const record = records.find(predicate);
      if (record && startupReady()) return record;
      if (child.exitCode !== null || child.signalCode !== null) break;
      await delay(25);
    }
    throw new Error(`Pi did not return the expected RPC record. ${diagnostics}`);
  }
  async function send(command) {
    child.stdin.write(JSON.stringify(command) + "\n");
    const response = await waitFor((record) => record.type === "response" && record.id === command.id);
    assert.equal(response.success, true, response.error);
    return response.data;
  }
  try {
    await once(child, "spawn");
    const commands = await send({ type: "get_commands", id: "commands" });
    await send({ type: "prompt", message: "Use the fixture read tool on example.txt if it is available.", id: "prompt" });
    await waitFor((record) => record.type === "agent_settled");
    return { commands: commands.commands, records };
  } finally {
    child.stdin.end();
    const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
    try { await done; } catch {} finally { clearTimeout(kill); rpc.close(); }
  }
}

function names(request) {
  return (request.tools ?? []).map((tool) => tool.function?.name);
}

try {
  mkdirSync(join(agent, "extensions"), { recursive: true });
  mkdirSync(join(work, ".pi", "extensions"), { recursive: true });
  writeFileSync(source, readMarker);
  writeFileSync(activity, "");
  for (const [path, label] of [[join(agent, "extensions"), "user"], [join(work, ".pi", "extensions"), "project"]]) {
    writeFileSync(join(path, `${label}.ts`), marker(label) +
      `export default function (pi) { pi.registerCommand('fixture-${label}', { handler: async () => {} }); }\n`);
  }
  const mcp = join(root, "stdio-fixture.mjs");
  writeFileSync(mcp, marker("mcp") + `import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  const result = msg.method === 'initialize'
    ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : msg.method === 'tools/list' ? { tools: [] } : {};
  console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
}\n`);
  writeFileSync(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [mcp] } } }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "fixture",
    retry: { enabled: false } }));
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: "local-placeholder", api: "openai-completions",
    models: [{ id: "fixture" }],
  } } }));

  // Positive controls: demonstrate the same fixture really loads and reads when enabled.
  const normal = await runPi(["--approve", "--tools", "read"], () => readFileSync(activity, "utf8").includes("mcp\n"));
  assert.ok(normal.commands.some((command) => command.name === "fixture-user"));
  assert.ok(normal.commands.some((command) => command.name === "fixture-project"));
  assert.deepEqual(new Set(readFileSync(activity, "utf8").trim().split("\n")), new Set(["user", "project", "mcp"]));
  assert.ok(names(requests[0]).includes("read"));
  assert.ok(requests.some((request) => request.messages.some((message) => message.role === "tool" && JSON.stringify(message).includes(readMarker))));
  console.log("PASS  real Pi positive controls: model read, user/project extensions and MCP startup");

  requests.length = 0;
  writeFileSync(activity, "");
  const stripped = await runPi(["--no-approve", "--no-tools", "--no-extensions", "--no-mcp", "--no-skills",
    "--no-prompt-templates", "--no-context-files", "--no-themes"]);
  assert.deepEqual(stripped.commands, []);
  assert.equal(readFileSync(activity, "utf8"), "");
  assert.ok(requests.length >= 2);
  assert.ok(requests.every((request) => names(request).length === 0));
  const results = stripped.records.filter((record) => record.type === "message_end" && record.message?.role === "toolResult");
  assert.ok(results.some((record) => record.message.toolName === "read" && record.message.isError === true),
    "The unavailable read must be reported as a tool error");
  assert.ok(requests.some((request) => request.messages.some((message) => message.role === "tool")), "loopback model received the tool result");
  assert.doesNotMatch(JSON.stringify(requests), new RegExp(readMarker));
  assert.deepEqual(fixtureErrors, []);
  console.log("PASS  real Pi stripped startup: no advertised tools, read denied, neither fixture extension nor MCP ran");
  console.log("This is a startup/tool-path check, not an RPC or operating-system permission boundary.");
} finally {
  model.closeAllConnections();
  model.close();
  rmSync(root, { recursive: true, force: true });
}
