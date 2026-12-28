#!/usr/bin/env node
// pi-piper smoke tests — zero-dependency, runs against server.mjs with a stub `pi` (test/stub-pi.mjs).
//
//   node test/smoke.mjs
//
// Scenario order is deliberate: the EPIPE survival test kills a stub's stdin and
// (pre-fix) can crash the whole server, so it runs LAST.
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync, statSync, symlinkSync,
} from "node:fs";
import { tmpdir, networkInterfaces } from "node:os";
import { join, resolve, dirname } from "node:path";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 47711;
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
// Appended to index.html's highlighter (KW/LANG/highlight) by the ReDoS check: tries
// every string and comment pattern on an opener followed by 60 repeats of an awkward
// piece, then highlight() on many repeated unclosed openers, and reports the slowest.
// A backtracking-prone pattern takes seconds to forever here.
const REDOS_PROBE = String.raw`
const openers = ["${"`"}", '"', "'", '"""', "'''", "/*", "--", "#"];
const pieces = ["${"$"}{a}", "\\a", "''", "a", "$", "{}", '\\"', "\n", "*", "${"$"}{"];
let worst = 0, where = "";
for (const [name, l] of Object.entries(LANG)) for (const re of [l.str, l.com]) {
  for (const o of openers) for (const p of pieces) {
    const s = o + p.repeat(60);
    const t = Date.now(); re.test(s); const ms = Date.now() - t;
    if (ms > worst) { worst = ms; where = name + " " + re.source.slice(0, 40) + " on " + JSON.stringify(s.slice(0, 12)); }
  }
}
// One opener is a single match attempt; the highlighter's global scan retries at every
// opener, so a pattern that scans to the end and fails costs O(n²) over n of them.
// Escaped quotes (backslash + any quote) make every quote an opener whose scan escapes
// past the rest of the line.
for (const name of Object.keys(LANG)) for (const o of [...openers, "${"`$"}{", '\\"', "\\'", "\\${"`"}"]) {
  const s = (o + "a").repeat(40000);
  const t = Date.now(); highlight(s, name); const ms = Date.now() - t;
  if (ms > worst) { worst = ms; where = name + " highlight() on 40000 x " + JSON.stringify(o + "a"); }
}
console.log(JSON.stringify({ worst, where }));
`;

function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond ? `  → ${String(detail ?? "")}` : ""}`);
}
const okHostVersion = (r, v) => r.status === 200 && !!v && r.json?.version === v;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function sleepUntil(fn, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (fn()) return true; await sleep(50); }
  return fn();
}

function req(method, path, opts = {}) {
  return new Promise((resolve_) => {
    const headers = {};
    let body;
    if (opts.host) headers.Host = opts.host;
    if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(body);
    }
    Object.assign(headers, opts.headers || {}); // e.g. browser-style Origin / Sec-Fetch-Site
    const u = new URL(path, BASE);
    const r = http.request(
      { host: "127.0.0.1", port: opts.port || PORT, method, path: u.pathname + u.search, headers },
      (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => { let json = null; try { json = JSON.parse(b); } catch {} resolve_({ status: res.statusCode, json, text: b, headers: res.headers }); });
      },
    );
    r.on("error", (e) => resolve_({ status: 0, json: null, err: String(e) }));
    if (body !== undefined) r.write(body);
    r.end();
  });
}

function openSse(sid) {
  return new Promise((resolve_, reject) => {
    const events = [];
    const r = http.request({ host: "127.0.0.1", port: PORT, path: `/api/events?sid=${sid}` }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          for (const line of frame.split("\n")) {
            if (line.startsWith("data: ")) { try { events.push(JSON.parse(line.slice(6))); } catch {} }
          }
        }
      });
      resolve_({ events, has: (t) => events.some((e) => e.type === t), close: () => r.destroy() });
    });
    r.on("error", reject);
    r.end();
  });
}

// Raw text of an SSE stream (comment lines included), for checking keepalives.
function openSseRaw(port, sid) {
  return new Promise((resolve_, reject) => {
    const st = { text: "" };
    const r = http.request({ host: "127.0.0.1", port, path: `/api/events?sid=${sid}` }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (c) => (st.text += c));
      st.close = () => r.destroy();
      resolve_(st);
    });
    r.on("error", reject);
    r.end();
  });
}

function stubLogEntries(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

let server = null;
let tmp = null;
const childPids = new Set();
const alive = () => server && server.exitCode === null;

async function main() {
  tmp = mkdtempSync(join(tmpdir(), "pi-piper-smoke-"));
  const stubLog = join(tmp, "stub.log");

  const stubSessionFile = join(tmp, "stub-session.jsonl"); // must exist for boot-restore resume
  const newSessionFile = `${stubSessionFile}.new`;
  for (const file of [stubSessionFile, newSessionFile]) writeFileSync(file, "{\"type\":\"session\",\"version\":3}\n");
  // Exercise server defaults even when the runner is itself a configured pi-piper container.
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^PI_GUI_/i.test(k)));
  const serverEnv = () => ({
    ...baseEnv,
    PI_GUI_PORT: String(PORT),
    PI_GUI_CWD: tmp,
    PI_BIN: join(ROOT, "test", "stub-pi.sh"),
    PI_GUI_NOTIFY: "0",
    PI_GUI_STATE_DIR: tmp, // sessions.json + projects.json — never the user's real state
    PI_CODING_AGENT_DIR: join(tmp, "agent"), // auth.json / models.json — never ~/.pi/agent
    STUB_LOG: stubLog,
    STUB_SESSION_FILE: stubSessionFile,
    STUB_EXIT_DELAY_MS: "400", // widen the restart-race window deterministically
  });

  // Extra server instance on its own port + state dir (env overrides the defaults above).
  // stop() sends SIGTERM like a container runtime would and waits for the exit.
  const extraDirs = [];
  async function startExtra(port, env = {}) {
    const dir = mkdtempSync(join(tmp, "extra-"));
    extraDirs.push(dir);
    const x = { port, dir, out: "", err: "", proc: null };
    x.proc = spawn("node", [join(ROOT, "server.mjs")], {
      env: { ...serverEnv(), PI_GUI_PORT: String(port), PI_GUI_STATE_DIR: dir, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    x.proc.stdout.on("data", (c) => (x.out += c));
    x.proc.stderr.on("data", (c) => (x.err += c));
    for (let i = 0; i < 75; i++) {
      if ((await req("GET", "/healthz", { port })).status === 200) { x.up = true; break; }
      await sleep(200);
    }
    x.get = (path, opts = {}) => req("GET", path, { ...opts, port });
    x.stop = async () => {
      if (x.proc.exitCode === null) x.proc.kill("SIGTERM");
      if (!(await sleepUntil(() => x.proc.exitCode !== null, 5000))) x.proc.kill("SIGKILL");
    };
    return x;
  }

  server = spawn("node", [join(ROOT, "server.mjs")], {
    env: serverEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverErr = "";
  server.stderr.on("data", (c) => (serverErr += c));
  server.on("exit", (code) => { if (code && code !== 0) console.log(`(server exited early, code ${code})\n${serverErr.slice(0, 1500)}`); });

  // ---- startup ----
  let up = false;
  for (let i = 0; i < 75; i++) {
    const r = await req("GET", "/api/info");
    if (r.status === 200) { up = true; break; }
    await sleep(200);
  }
  check("server starts and listens on 127.0.0.1", up);
  if (!up) return;

  // ---- host header validation (DNS-rebinding mitigation) ----
  const badHost = await req("GET", "/api/info", { host: "evil.example.com" });
  check("host: rejects non-loopback Host with 403", badHost.status === 403, `got ${badHost.status}`);
  const okHost = await req("GET", "/api/info");
  const pkgVersion = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  check("info: reports the package.json version", okHostVersion(await req("GET", "/api/info"), pkgVersion), pkgVersion);
  check("host: accepts 127.0.0.1 Host", okHost.status === 200 && okHost.json?.sessions?.length >= 1, `got ${okHost.status}`);
  const lhHost = await req("GET", "/api/info", { host: `localhost:${PORT}` });
  check("host: accepts localhost Host", lhHost.status === 200, `got ${lhHost.status}`);

  // ---- /healthz: liveness probe for container healthchecks ----
  const hz = await req("GET", "/healthz");
  const nSessions = ((await req("GET", "/api/sessions")).json ?? []).length;
  check("healthz: 200 {ok, version, sessions}", hz.status === 200 && hz.json?.ok === true && hz.json?.version === pkgVersion && hz.json?.sessions === nSessions, JSON.stringify(hz.json));
  const hzBad = await req("GET", "/healthz", { host: "evil.example.com" });
  check("healthz: subject to the Host check (403)", hzBad.status === 403, `got ${hzBad.status}`);

  // ---- PI_GUI_HOST: default is loopback only, anything else is announced loudly ----
  check("bind: default server prints no exposure warning", !/NO authentication/.test(serverErr), serverErr.slice(0, 200));
  const lanIp = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  if (lanIp) { // only meaningful on a machine that has a non-loopback address
    const viaLan = await new Promise((res_) => {
      const r = http.get({ host: lanIp, port: PORT, path: "/healthz" }, (res) => { res.resume(); res_({ status: res.statusCode }); });
      r.on("error", (e) => res_({ status: 0, err: e.code }));
    });
    check("bind: default server is not reachable on a non-loopback address", viaLan.status === 0 && viaLan.err === "ECONNREFUSED", JSON.stringify(viaLan));
  }
  const X = await startExtra(PORT + 2, {
    PI_GUI_HOST: "0.0.0.0",
    PI_GUI_ALLOWED_HOSTS: " Pi.Example.com , proxy.example.com:8443,[::1]:9999,, ",
  });
  check("bind: PI_GUI_HOST=0.0.0.0 server starts and answers on loopback", X.up && (await X.get("/healthz")).status === 200);
  check("bind: startup line shows the actual bind address", /http:\/\/0\.0\.0\.0:\d+/.test(X.out), X.out.slice(0, 200));
  check("bind: non-loopback host prints a no-authentication warning", /WARNING.*0\.0\.0\.0/.test(X.err) && /NO authentication/.test(X.err) && /reverse proxy/.test(X.err), X.err.slice(0, 300));

  // ---- PI_GUI_ALLOWED_HOSTS: Host header ----
  const hostOk = async (h) => (await X.get("/api/info", { host: h })).status;
  check("allowed hosts: name without port matches (case-insensitive, entry trimmed)", (await hostOk("pi.example.com")) === 200 && (await hostOk("PI.Example.COM")) === 200);
  check("allowed hosts: name without port matches any port", (await hostOk("pi.example.com:8080")) === 200);
  check("allowed hosts: entry with a port matches exactly", (await hostOk("proxy.example.com:8443")) === 200);
  check("allowed hosts: entry with a port rejects other ports and no port", (await hostOk("proxy.example.com:443")) === 403 && (await hostOk("proxy.example.com")) === 403);
  check("allowed hosts: bracketed IPv6 literal with port", (await hostOk("[::1]:9999")) === 200 && (await hostOk("[::1]:9998")) === 403);
  check("allowed hosts: unlisted and look-alike hosts rejected", (await hostOk("evil.example.com")) === 403 && (await hostOk("pi.example.com.evil.com")) === 403 && (await hostOk("xpi.example.com")) === 403);
  check("allowed hosts: loopback still accepted", (await hostOk(`127.0.0.1:${PORT + 2}`)) === 200 && (await hostOk(`localhost:${PORT + 2}`)) === 200);
  const dflt = await req("GET", "/api/info", { host: "pi.example.com" });
  check("allowed hosts: unset by default (other server still rejects pi.example.com)", dflt.status === 403, `got ${dflt.status}`);

  // ---- PI_GUI_ALLOWED_HOSTS: Origin (same list; browsers send the proxy's name) ----
  const originOk = async (o) => (await X.get("/api/info", { host: "pi.example.com", headers: { Origin: o, "Sec-Fetch-Site": "same-origin" } })).status;
  check("allowed hosts: Origin of an allowed name accepted", (await originOk("https://pi.example.com")) === 200 && (await originOk("https://PI.example.com:8443")) === 200);
  check("allowed hosts: Origin with a port-pinned entry", (await originOk("https://proxy.example.com:8443")) === 200 && (await originOk("https://proxy.example.com")) === 403);
  check("allowed hosts: foreign Origin still refused (403)", (await originOk("https://evil.example.com")) === 403 && (await originOk("null")) === 403);
  check("allowed hosts: loopback Origin still accepted", (await originOk(`http://127.0.0.1:${PORT + 2}`)) === 200);
  const postOrigin = await X.get("/api/sessions", { host: "pi.example.com", headers: { Origin: "https://pi.example.com" } });
  check("allowed hosts: allowed Origin passes the CSRF check on /api", postOrigin.status === 200, `got ${postOrigin.status}`);
  await X.stop();

  // ---- SSE keepalive: comment lines so idle proxies keep the stream open ----
  {
    const count = (st) => (st.text.match(/^: keepalive$/gm) || []).length;
    const K = await startExtra(PORT + 3, { PI_GUI_SSE_KEEPALIVE_MS: "200" });
    const ks = (await K.get("/api/sessions")).json?.[0];
    const kStream = ks ? await openSseRaw(K.port, ks.sid) : { text: "", close() {} };
    await sleep(900);
    check("sse keepalive: ': keepalive' comment arrives at the configured interval", count(kStream) >= 2, JSON.stringify(kStream.text));
    kStream.close();
    await K.stop();
    const Z = await startExtra(PORT + 4, { PI_GUI_SSE_KEEPALIVE_MS: "0" });
    const zs = (await Z.get("/api/sessions")).json?.[0];
    const zStream = zs ? await openSseRaw(Z.port, zs.sid) : { text: "", close() {} };
    await sleep(900);
    check("sse keepalive: 0 disables it (stream stays open, no comments)", zs && zStream.text.includes("retry: 2000") && count(zStream) === 0, JSON.stringify(zStream.text));
    zStream.close();
    await Z.stop();
  }

  // ---- PI_GUI_MAX_SESSIONS ----
  {
    const M = await startExtra(PORT + 8, { PI_GUI_MAX_SESSIONS: "2" });
    const mi = (await M.get("/api/info")).json;
    const m2 = await req("POST", "/api/sessions", { port: M.port, body: {} });
    const m3 = await req("POST", "/api/sessions", { port: M.port, body: {} });
    check("max sessions: PI_GUI_MAX_SESSIONS=2 reported and enforced", mi?.maxSessions === 2 && m2.status === 200 && m3.status === 409, JSON.stringify({ max: mi?.maxSessions, m2: m2.status, m3: m3.status }));
    await M.stop();
    const B = await startExtra(PORT + 9, { PI_GUI_MAX_SESSIONS: "lots" });
    check("max sessions: a bad value falls back to 5", (await B.get("/api/info")).json?.maxSessions === 5);
    await B.stop();
  }

  // ---- a pi that can't start: the failure reaches a page that connects afterwards ----
  {
    const F = await startExtra(PORT + 10, { PI_BIN: join(tmp, "no-such-pi") });
    const fs0 = (await F.get("/api/sessions")).json?.[0];
    await sleep(300);
    const fStream = fs0 ? await openSseRaw(F.port, fs0.sid) : { text: "", close() {} };
    await sleep(300);
    check("spawn error: replayed to a late SSE client, with a hint", /"type":"pi_spawn_error"/.test(fStream.text) && /not found: install pi or set PI_BIN/.test(fStream.text), fStream.text.slice(0, 300));
    const fInfo = (await F.get("/api/sessions")).json?.[0];
    check("spawn error: session reported as not running", fInfo?.running === false, JSON.stringify(fInfo));
    check("spawn error: logged on the server", /pi failed to start/.test(F.err), F.err.slice(0, 300));
    fStream.close();
    await F.stop();
  }

  // ---- graceful shutdown: SIGTERM (what `docker stop` sends) keeps sessions resumable ----
  {
    const G = await startExtra(PORT + 5);
    await req("POST", "/api/sessions", { port: G.port, body: { cwd: tmp, name: "second" } });
    const listed = () => { try { return JSON.parse(readFileSync(join(G.dir, "sessions.json"), "utf8")); } catch { return []; } };
    // sessionFile is learned asynchronously (get_state), so wait until both entries have it
    await sleepUntil(() => listed().length === 2 && listed().every((e) => e.sessionFile), 5000);
    const pids = ((await G.get("/api/sessions")).json ?? []).map((x) => x.pid);
    pids.forEach((pid) => childPids.add(pid));
    const t0 = Date.now();
    G.proc.kill("SIGTERM");
    await sleepUntil(() => G.proc.exitCode !== null, 8000);
    const took = Date.now() - t0;
    check("shutdown: SIGTERM exits 0 in under 5 s", G.proc.exitCode === 0 && took < 5000, `code=${G.proc.exitCode} took=${took}ms`);
    const children = pids.map((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
    check("shutdown: every pi child was stopped", pids.length === 2 && children.every((a) => !a), JSON.stringify({ pids, children }));
    const saved = listed();
    check("shutdown: sessions.json still lists the open sessions with their sessionFile", saved.length === 2 && saved.every((e) => e.sessionFile === stubSessionFile) && saved.some((e) => e.name === "second"), JSON.stringify(saved));
    const G2 = await startExtra(PORT + 5, { PI_GUI_STATE_DIR: G.dir });
    const back = G2.up ? ((await G2.get("/api/sessions")).json ?? []) : [];
    back.forEach((x) => childPids.add(x.pid));
    const entriesG = stubLogEntries(stubLog);
    check("shutdown: restart restores both sessions with --session <file>", back.length === 2 && back.every((x) => entriesG.some((e) => e.pid === x.pid && e.event === `argv --mode rpc --session ${stubSessionFile}`)), JSON.stringify(back.map((x) => x.pid)));
    await G2.stop();
  }

  // ---- second instance on a busy port: clear error, exit 1, no pi spawned ----
  const startsBefore = stubLogEntries(stubLog).filter((e) => e.event === "start").length;
  const dup = spawnSync("node", [join(ROOT, "server.mjs")], { env: serverEnv(), encoding: "utf8", timeout: 10000 });
  await sleep(300); // a stray child would have logged "start" by now
  const startsAfter = stubLogEntries(stubLog).filter((e) => e.event === "start").length;
  check("port in use: second server exits 1 with a clear message", dup.status === 1 && /pi-piper: port \d+ is already in use/.test(dup.stderr), `status=${dup.status} stderr=${(dup.stderr || "").slice(0, 200)}`);
  check("port in use: no pi child spawned (no orphan EPIPE crashes)", startsAfter === startsBefore, `${startsBefore} → ${startsAfter}`);

  // ---- UI missing (folder moved while running): readable 500, not an empty response ----
  {
    const dir = join(tmp, "moved");
    mkdirSync(dir);
    for (const file of ["server.mjs", "backup.mjs"]) writeFileSync(join(dir, file), readFileSync(join(ROOT, file))); // no index.html
    const port2 = PORT + 1;
    const s2 = spawn("node", [join(dir, "server.mjs")], { env: { ...serverEnv(), PI_GUI_PORT: String(port2), PI_GUI_STATE_DIR: join(tmp, "state2") }, stdio: "ignore" });
    const get2 = () => new Promise((res_) => {
      const r = http.get({ host: "127.0.0.1", port: port2, path: "/" }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => res_({ status: res.statusCode, text: b })); });
      r.on("error", (e) => res_({ status: 0, err: e.code }));
    });
    let r2 = { status: 0 };
    for (let i = 0; i < 40 && r2.status === 0 && r2.err !== "ECONNRESET"; i++) { await sleep(150); r2 = await get2(); }
    check("page: missing index.html → 500 with an explanation (not an empty response)", r2.status === 500 && /can't read its UI/.test(r2.text || ""), JSON.stringify(r2).slice(0, 200));
    s2.kill("SIGKILL");
  }

  // ---- CSRF: other websites must not be able to drive pi through the browser ----
  const xOrigin = await req("POST", "/api/sessions", { body: {}, headers: { Origin: "https://evil.example.com" } });
  check("csrf: cross-origin POST refused (403)", xOrigin.status === 403, `got ${xOrigin.status}`);
  const xSite = await req("GET", "/api/sessions", { headers: { "Sec-Fetch-Site": "cross-site" } });
  check("csrf: Sec-Fetch-Site cross-site refused (403)", xSite.status === 403, `got ${xSite.status}`);
  const plain = await req("POST", "/api/sessions", { headers: { "Content-Type": "text/plain" } });
  check("csrf: non-JSON POST refused (415) — no preflight-free form/text POSTs", plain.status === 415, `got ${plain.status}`);
  const sameOrigin = await req("GET", "/api/info", { headers: { Origin: `http://127.0.0.1:${PORT}`, "Sec-Fetch-Site": "same-origin" } });
  check("csrf: same-origin browser request allowed", sameOrigin.status === 200, `got ${sameOrigin.status}`);

  // ---- a request target new URL() rejects ("//[") must not crash the server ----
  const rawStatus = await new Promise((done) => {
    const sock = net.connect(PORT, "127.0.0.1", () =>
      sock.end(`GET //[ HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nConnection: close\r\n\r\n`));
    let buf = "";
    sock.on("data", (c) => (buf += c));
    sock.on("close", () => done(Number(buf.match(/^HTTP\/1\.1 (\d+)/)?.[1] || 0)));
    sock.on("error", () => done(-1));
  });
  await sleep(200);
  check("bad request path: 400, and the server keeps serving", rawStatus === 400 && (await req("GET", "/healthz")).status === 200, `status=${rawStatus}`);
  const page = await req("GET", "/", { headers: { "Sec-Fetch-Site": "cross-site" } });
  check("page: UI served on navigation, with CSP + nosniff", page.status === 200 && /default-src 'none'/.test(page.headers?.["content-security-policy"] || "") && page.headers?.["x-content-type-options"] === "nosniff", JSON.stringify(page.headers));

  const s0 = okHost.json.sessions[0];
  childPids.add(s0.pid);
  check("initial session spawned with stub pi running", s0.running === true);
  check("session ids are UUIDs (unguessable)", /^[0-9a-f-]{36}$/.test(s0.sid), s0.sid);

  // ---- SSE + command flow ----
  const sse0 = await openSse(s0.sid);
  const pr = await req("POST", "/api/command", { body: { sid: s0.sid, command: { type: "prompt", message: "hello" }, timeoutMs: 10000 } });
  check("prompt command succeeds", pr.status === 200 && pr.json?.success === true, JSON.stringify(pr.json));
  await sleepUntil(() => sse0.has("agent_settled"), 5000);
  check("SSE: full run observed (agent_start → agent_settled)", sse0.has("agent_start") && sse0.has("message_end") && sse0.has("agent_settled"), JSON.stringify(sse0.events.map((e) => e.type)));
  const br = await req("POST", "/api/command", { body: { sid: s0.sid, command: { type: "bash", command: "echo hi", id: "b1" }, timeoutMs: 10000 } });
  check("bash command returns stub output + exit code", br.json?.data?.output === "stub:echo hi\n" && br.json?.data?.exitCode === 0, JSON.stringify(br.json));
  await sleepUntil(() => sse0.has("bash_execution_update"), 2000);
  const bashUpdate = sse0.events.find((e) => e.type === "bash_execution_update");
  check("bash SSE: streamed output is tagged with the browser command id", bashUpdate?.id === "b1" && bashUpdate?.delta === "stub:echo hi\n", JSON.stringify(bashUpdate));
  const gm = await req("POST", "/api/command", { body: { sid: s0.sid, command: { type: "get_messages" }, timeoutMs: 5000 } });
  check("get_messages succeeds", gm.json?.success === true, JSON.stringify(gm.json));
  const sm = await req("POST", "/api/command", { body: { sid: s0.sid, command: { type: "set_model", provider: "stub", modelId: "stub-model" }, timeoutMs: 5000 } });
  check("set_model with modelId accepted", sm.json?.success === true, JSON.stringify(sm.json));
  const smBad = await req("POST", "/api/command", { body: { sid: s0.sid, command: { type: "set_model", provider: "stub", model: "stub-model" }, timeoutMs: 5000 } });
  check("set_model with wrong key (model) rejected by stub", smBad.json?.success === false, JSON.stringify(smBad.json));

  // ---- restart race: old child must not clobber the new one ----
  const pidBefore = s0.pid;
  const rr = await req("POST", "/api/restart", { body: { sid: s0.sid } });
  if (rr.json?.pid) childPids.add(rr.json.pid);
  await sleep(1400); // let the old stub's delayed exit fire well after the new child registered
  const after = (await req("GET", "/api/sessions")).json?.find((s) => s.sid === s0.sid);
  check("restart: session still running (superseded child ignored)", after?.running === true, `running=${after?.running}`);
  check("restart: child pid changed", after?.pid && after.pid !== pidBefore, `${pidBefore} → ${after?.pid}`);
  check("restart: no spurious pi_exited broadcast", !sse0.has("pi_exited"), JSON.stringify(sse0.events.map((e) => e.type)));
  const pr2 = await req("POST", "/api/command", { body: { sid: s0.sid, command: { type: "get_state" }, timeoutMs: 5000 } });
  check("restart: commands still work afterwards", pr2.status === 200 && pr2.json?.success === true, JSON.stringify(pr2.json));
  const entriesR = stubLogEntries(stubLog);
  check("restart: resumed with --session <file> (continuity)", entriesR.some((e) => e.pid === rr.json?.pid && e.event === `argv --mode rpc --session ${stubSessionFile}`), JSON.stringify(entriesR.filter((e) => e.pid === rr.json?.pid).map((e) => e.event)));
  sse0.close();

  const storedPath = () => JSON.parse(readFileSync(join(tmp, "sessions.json"), "utf8"))[0]?.sessionFile;
  const sessionCommand = (command) => req("POST", "/api/command", { body: { sid: s0.sid, command } });
  const fresh = await sessionCommand({ type: "new_session" });
  check("sessions: new_session persists the new path before replying", fresh.json?.success && storedPath() === newSessionFile, storedPath());
  const cancelled = await sessionCommand({ type: "switch_session" });
  check("sessions: cancelling switch_session keeps the current path", cancelled.json?.data?.cancelled && storedPath() === newSessionFile, storedPath());
  const switched = await sessionCommand({ type: "switch_session", sessionPath: stubSessionFile });
  check("sessions: switch_session persists the selected path", switched.json?.success && storedPath() === stubSessionFile, storedPath());
  await sessionCommand({ type: "switch_session", sessionPath: newSessionFile });
  const resumed = await req("POST", "/api/restart", { body: { sid: s0.sid } });
  if (resumed.json?.pid) childPids.add(resumed.json.pid);
  const resumedState = await sessionCommand({ type: "get_state" });
  check("restart: resumes the latest conversation after a session change", resumedState.json?.data?.sessionFile === newSessionFile, JSON.stringify(resumedState.json));

  // ---- graceful close (documented orderly shutdown via stdin) ----
  const cs3 = await req("POST", "/api/sessions", { body: { cwd: tmp } });
  if (cs3.json?.pid) childPids.add(cs3.json.pid);
  await sleep(400); // let the stub finish booting so its activity log is meaningful
  const cl3 = cs3.json?.sid ? await req("POST", "/api/close", { body: { sid: cs3.json.sid } }) : null;
  await sleep(500);
  let gone = false;
  try { process.kill(cs3.json?.pid, 0); } catch { gone = true; }
  check("close: session removed and child process exited", cl3?.json?.success === true && gone, `success=${cl3?.json?.success} exited=${gone}`);
  const entries = stubLogEntries(stubLog);
  check("close: child saw orderly stdin shutdown (stdin-end logged)", entries.some((e) => e.pid === cs3.json?.pid && e.event === "stdin-end"), `entries for pid ${cs3.json?.pid}: ` + JSON.stringify(entries.filter((e) => e.pid === cs3.json?.pid)));

  // ---- a missing project folder is refused up front ----
  const nSess = (await req("GET", "/api/sessions")).json.length;
  const ghost = join(tmp, "no-such-project");
  const badCreate = await req("POST", "/api/sessions", { body: { cwd: ghost } });
  check("sessions: missing folder → 400, no session created", badCreate.status === 400 && /no such folder/.test(badCreate.json?.error || "") && (await req("GET", "/api/sessions")).json.length === nSess, JSON.stringify(badCreate.json));
  writeFileSync(join(tmp, "a-file"), "x");
  const fileCreate = await req("POST", "/api/sessions", { body: { cwd: join(tmp, "a-file") } });
  check("sessions: a file as the folder → 400", fileCreate.status === 400 && /not a folder/.test(fileCreate.json?.error || ""), JSON.stringify(fileCreate.json));
  check("sessions: refused folder not added to recent projects", !(existsSync(join(tmp, "projects.json")) ? readFileSync(join(tmp, "projects.json"), "utf8") : "").includes(ghost));
  const badRestart = await req("POST", "/api/restart", { body: { sid: s0.sid, cwd: ghost } });
  const s0After = (await req("GET", "/api/sessions")).json.find((x) => x.sid === s0.sid);
  check("restart: missing folder → 400, session keeps its folder and pi", badRestart.status === 400 && s0After?.cwd !== ghost && s0After?.running === true, JSON.stringify({ r: badRestart.json, s0After }));

  // ---- dirs + file endpoints ----
  mkdirSync(join(tmp, "subdir1"));
  mkdirSync(join(tmp, ".hiddendir"));
  writeFileSync(join(tmp, "note.md"), "# hello\n");
  const dirs = await req("GET", `/api/dirs?path=${encodeURIComponent(tmp)}`);
  check("dirs: lists directories, hides dotdirs", dirs.json?.directories?.some((d) => d.name === "subdir1") && !dirs.json.directories.some((d) => d.name === ".hiddendir"), JSON.stringify(dirs.json?.directories));
  const file = await req("GET", `/api/file?path=${encodeURIComponent(join(tmp, "note.md"))}`);
  check("file: text preview returns content", file.json?.content === "# hello\n", JSON.stringify(file.json));
  writeFileSync(join(tmp, "bin.dat"), Buffer.from([0x00, 0x01, 0x42]));
  const bin = await req("GET", `/api/file?path=${encodeURIComponent(join(tmp, "bin.dat"))}`);
  check("file: binary detection", bin.json?.binary === true, JSON.stringify(bin.json));
  const outside = await req("GET", `/api/file?path=${encodeURIComponent(join(ROOT, "README.md"))}`);
  check("file: path outside the sessions' folders refused (403)", outside.status === 403, `got ${outside.status}`);
  const dlOutside = await req("GET", `/api/download?path=${encodeURIComponent(join(ROOT, "README.md"))}`);
  check("download: path outside the sessions' folders refused (403)", dlOutside.status === 403, `got ${dlOutside.status}`);
  const nf = await req("GET", `/api/file?path=${encodeURIComponent(join(tmp, "nope.txt"))}`);
  check("file: missing file → 400", nf.status === 400, `got ${nf.status}`);

  // ---- /api/download: full-file transfer used by Export HTML ----
  // Regression: the export used to be fetched through /api/file, whose 800-line preview
  // cap cut a real 440 KB export down to 17 KB — and since pi's export puts <body>
  // after the ~1100-line CSS preamble, the downloaded copy rendered as a blank page.
  const bigHtml = "<!DOCTYPE html>\n<html><head><style>\n" + "  .x {}\n".repeat(1200) + "</style></head>\n<body><p>the transcript</p></body></html>\n";
  const bigPath = join(tmp, "pi-session-big.html");
  writeFileSync(bigPath, bigHtml);
  const dl = await req("GET", `/api/download?path=${encodeURIComponent(bigPath)}`);
  check("download: full file, no 800-line preview truncation", dl.text.length === bigHtml.length && dl.text.includes("<body>"), `sent=${dl.text.length} of ${bigHtml.length}`);
  check("download: html content-type + attachment disposition", /text\/html/.test(dl.headers?.["content-type"] || "") && /attachment/.test(dl.headers?.["content-disposition"] || ""), JSON.stringify(dl.headers));
  const huge = "A".repeat(1024 * 1024 + 4096); // > 1MB: /api/file returns empty content here
  writeFileSync(join(tmp, "huge.html"), huge);
  const dlHuge = await req("GET", `/api/download?path=${encodeURIComponent(join(tmp, "huge.html"))}`);
  check("download: > 1MB streams fully (peek cap does not apply)", dlHuge.text.length === huge.length, `sent=${dlHuge.text.length} of ${huge.length}`);
  const dlMissing = await req("GET", `/api/download?path=${encodeURIComponent(join(tmp, "nope.html"))}`);
  check("download: missing file → 400 JSON", dlMissing.status === 400 && !!dlMissing.json?.error, `status=${dlMissing.status}`);
  const dlDir = await req("GET", `/api/download?path=${encodeURIComponent(tmp)}`);
  check("download: directory → 400 JSON", dlDir.status === 400 && !!dlDir.json?.error, `status=${dlDir.status}`);
  const preview = await req("GET", `/api/file?path=${encodeURIComponent(bigPath)}`);
  check("file: peek preview still capped at 800 lines", preview.json?.truncated === true && preview.json.content.length < bigHtml.length, JSON.stringify(preview.json?.truncated));

  // ---- providers: API key & custom server configuration (never leaks secrets) ----
  const p0 = await req("GET", "/api/providers");
  check("providers: GET /api/providers returns empty lists initially", p0.status === 200 && p0.json?.auth?.length === 0 && p0.json?.custom?.length === 0, JSON.stringify(p0.json));
  const pBad = await req("POST", "/api/providers/apikey", { body: { provider: "../bad", apiKey: "sk-test" } });
  check("providers: invalid provider id rejected (400)", pBad.status === 400, `got ${pBad.status}`);
  const agentDir = join(tmp, "agent");
  writeFileSync(agentDir, "not a directory"); // reliably fails writes, even when running as root
  const pidsBefore = (await req("GET", "/api/sessions")).json.map((s) => s.pid);
  const failedWrites = await Promise.all([
    req("POST", "/api/providers/apikey", { body: { provider: "anthropic", apiKey: "sk-test-secret-123" } }),
    req("POST", "/api/providers/custom", { body: { provider: "ollama", baseUrl: "http://localhost:11434/v1", models: ["test"] } }),
    req("POST", "/api/providers/remove", { body: { provider: "anthropic", kind: "auth" } }),
  ]);
  const pidsAfter = (await req("GET", "/api/sessions")).json.map((s) => s.pid);
  check("providers: failed writes return an error without restarting pi or exposing the key", failedWrites.every((r) => r.status === 500 && /Could not save/.test(r.json?.error || "") && !r.text.includes("sk-test-secret-123")) && String(pidsBefore) === String(pidsAfter), JSON.stringify(failedWrites.map((r) => [r.status, r.json?.error])));
  rmSync(agentDir);
  const pKey = await req("POST", "/api/providers/apikey", { body: { provider: "anthropic", apiKey: "sk-test-secret-123" } });
  const pAfterKey = await req("GET", "/api/providers");
  const authOnDisk = existsSync(join(tmp, "agent", "auth.json")) ? JSON.parse(readFileSync(join(tmp, "agent", "auth.json"), "utf8")) : null;
  check("providers: API key saved to auth.json and never echoed back", pKey.status === 200 && authOnDisk?.anthropic?.type === "api_key" && authOnDisk?.anthropic?.key === "sk-test-secret-123" && !pAfterKey.text.includes("sk-test-secret-123") && pAfterKey.json?.auth?.some((a) => a.id === "anthropic"), JSON.stringify({ status: pKey.status, auth: pAfterKey.json?.auth }));
  const pCust = await req("POST", "/api/providers/custom", { body: { provider: "ollama", baseUrl: "http://localhost:11434/v1", api: "openai-completions", models: ["qwen3-coder"], reasoning: true, vision: true, contextWindow: 65536, maxTokens: 8192 } });
  const modelsOnDisk = existsSync(join(tmp, "agent", "models.json")) ? JSON.parse(readFileSync(join(tmp, "agent", "models.json"), "utf8")) : null;
  const settingsOnDisk = existsSync(join(tmp, "agent", "settings.json")) ? JSON.parse(readFileSync(join(tmp, "agent", "settings.json"), "utf8")) : null;
  const m0 = modelsOnDisk?.providers?.ollama?.models?.[0];
  check("providers: custom server saved to models.json + default set", pCust.status === 200 && modelsOnDisk?.providers?.ollama?.baseUrl === "http://localhost:11434/v1" && m0?.reasoning === true && m0?.contextWindow === 65536 && m0?.maxTokens === 8192 && Array.isArray(m0?.input) && m0.input.includes("image") && settingsOnDisk?.defaultProvider === "ollama", JSON.stringify({ status: pCust.status, modelsOnDisk }));
  // ---- portable backups: export from one agent directory, restore into a different one ----
  const demoSkill = join(agentDir, "skills", "demo");
  mkdirSync(demoSkill, { recursive: true });
  writeFileSync(join(demoSkill, "SKILL.md"), "# Demo\n");
  const asset = Buffer.from([0, 1, 250, 255]);
  writeFileSync(join(demoSkill, "asset.bin"), asset, { mode: 0o700 });
  symlinkSync(join(agentDir, "auth.json"), join(demoSkill, "not-a-skill-file"));
  const exp = await req("POST", "/api/backup/export", { body: {} });
  check("backup: exports a private JSON attachment with skills, providers and defaults but without auth or symlinks",
    exp.status === 200 && exp.headers?.["cache-control"] === "no-store" && /^attachment/.test(exp.headers?.["content-disposition"] || "") &&
    exp.json?.skills?.length === 2 && exp.json?.providers?.ollama && exp.json?.defaults?.defaultModel === "qwen3-coder" &&
    !Object.hasOwn(exp.json, "auth") && !exp.text.includes("sk-test-secret-123"), exp.status);
  const sensitive = await req("POST", "/api/backup/export", { body: { includeAuth: true } });
  check("backup: saved logins are exported only by request", sensitive.json?.auth?.anthropic?.key === "sk-test-secret-123", sensitive.status);
  const foreignExport = await req("POST", "/api/backup/export", { body: { includeAuth: true }, headers: { Origin: "https://foreign.example" } });
  check("backup: cross-origin credential export is refused", foreignExport.status === 403, foreignExport.status);

  const destAgent = join(tmp, "backup-target");
  const targetSkill = join(destAgent, "skills", "demo");
  mkdirSync(targetSkill, { recursive: true });
  writeFileSync(join(targetSkill, "SKILL.md"), "old skill content");
  writeFileSync(join(destAgent, "settings.json"), JSON.stringify({ defaultProvider: "existing", theme: "existing-theme" }));
  writeFileSync(join(destAgent, "models.json"), JSON.stringify({ providers: { existing: { baseUrl: "http://localhost" } } }));
  const dest = await startExtra(PORT + 11, { PI_CODING_AGENT_DIR: destAgent });
  try {
    const restore = (body, includeAuth = false) => req("POST", "/api/backup/restore" + (includeAuth ? "?includeAuth=1" : ""), { port: dest.port, body });
    const currentPid = async () => (await dest.get("/api/sessions")).json?.[0]?.pid;
    const originalPid = await currentPid();
    const bad = await restore({ ...exp.json, skills: [...exp.json.skills, { path: "../invalid", data: "", executable: false }] });
    check("restore: invalid paths are rejected before writing or restarting", bad.status === 400 && await currentPid() === originalPid && readFileSync(join(targetSkill, "SKILL.md"), "utf8") === "old skill content", bad.status);
    const future = await restore({ ...exp.json, version: 99 });
    check("restore: unknown backup versions are rejected", future.status === 400, future.status);
    const oversized = await restore("x".repeat(12 * 1024 * 1024));
    check("restore: oversized backup returns 413", oversized.status === 413, oversized.status);
    // A local symlink must not be followed, even when the uploaded path looks normal.
    symlinkSync(demoSkill, join(destAgent, "skills", "linked"), "dir");
    const linked = await restore({ ...exp.json, skills: [{ path: "linked/SKILL.md", data: "", executable: false }] });
    check("restore: existing symlink destinations are refused", linked.status === 409 && await currentPid() === originalPid, linked.status);

    const imported = await restore(sensitive.json);
    const providerMap = JSON.parse(readFileSync(join(destAgent, "models.json"), "utf8")).providers;
    const importedSettings = JSON.parse(readFileSync(join(destAgent, "settings.json"), "utf8"));
    check("restore: merges providers and model defaults, preserves unrelated settings, and restarts pi", imported.status === 200 &&
      imported.json?.restored?.providers === 1 && providerMap.ollama && providerMap.existing && importedSettings.defaultProvider === "ollama" &&
      importedSettings.theme === "existing-theme" && await currentPid() !== originalPid, imported.status);
    check("restore: replaces matching skills and preserves binary assets and executable bits", imported.json?.restored?.skillFiles === 2 &&
      readFileSync(join(targetSkill, "SKILL.md"), "utf8") === "# Demo\n" && readFileSync(join(targetSkill, "asset.bin")).equals(asset) &&
      (process.platform === "win32" || !!(statSync(join(targetSkill, "asset.bin")).mode & 0o100)));
    check("restore: skips logins unless explicitly requested", imported.json?.restored?.credentials === 0 && !existsSync(join(destAgent, "auth.json")));
    const authImport = await restore(sensitive.json, true);
    const loginPath = join(destAgent, "auth.json");
    check("restore: opt-in writes logins privately without echoing the secrets", authImport.json?.restored?.credentials === 1 &&
      !authImport.text.includes("sk-test-secret-123") && JSON.parse(readFileSync(loginPath, "utf8")).anthropic.key === "sk-test-secret-123" &&
      (process.platform === "win32" || (statSync(loginPath).mode & 0o077) === 0), authImport.status);
  } finally { await dest.stop(); }

  const pRm1 = await req("POST", "/api/providers/remove", { body: { provider: "anthropic", kind: "auth" } });
  const pRm2 = await req("POST", "/api/providers/remove", { body: { provider: "ollama", kind: "custom" } });
  check("providers: remove clears auth and custom entries", pRm1.status === 200 && pRm2.status === 200 && pRm2.json?.auth?.length === 0 && pRm2.json?.custom?.length === 0, JSON.stringify(pRm2.json));
  const infoVer = await req("GET", "/api/info");
  check("info: reports installed piVersion", infoVer.status === 200 && infoVer.json?.piVersion === "0.0.0-stub", JSON.stringify(infoVer.json?.piVersion));
  const extUp = await req("POST", "/api/update-extensions", { body: {} });
  check("updates: POST /api/update-extensions runs pi update --extensions & --models", extUp.status === 200 && extUp.json?.success === true && /--extensions/.test(extUp.json?.extensions?.output || "") && /--models/.test(extUp.json?.models?.output || ""), JSON.stringify(extUp.json));
  ((await req("GET", "/api/sessions")).json ?? []).forEach((s) => { if (s.pid) childPids.add(s.pid); });

  // ---- session limit ----
  let saw409 = false;
  let lastCreatedSid = null;
  for (let i = 0; i < 8; i++) {
    const r = await req("POST", "/api/sessions", { body: { cwd: tmp } });
    if (r.status === 200) { if (r.json?.pid) childPids.add(r.json.pid); lastCreatedSid = r.json?.sid ?? lastCreatedSid; } else if (r.status === 409) { saw409 = true; break; }
  }
  check("session limit enforced (409 at cap)", saw409);
  const recent = existsSync(join(tmp, "projects.json")) ? JSON.parse(readFileSync(join(tmp, "projects.json"), "utf8")) : null;
  check("state: recent projects written to PI_GUI_STATE_DIR", Array.isArray(recent) && recent.includes(tmp), JSON.stringify(recent));
  if (lastCreatedSid) await req("POST", "/api/close", { body: { sid: lastCreatedSid } }); // free a slot for the epipe scenario
  console.log("(stub log so far:", existsSync(stubLog) ? JSON.stringify(stubLogEntries(stubLog)) : "FILE MISSING at " + stubLog, ")");

  // ---- index.html inline script parses (server-independent) ----
  const html = readFileSync(join(ROOT, "index.html"), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
  const ui = join(tmp, "ui-check.mjs");
  const bad = scripts.map((src, i) => {
    writeFileSync(ui, src);
    const r = spawnSync("node", ["--check", ui], { encoding: "utf8" });
    return r.status === 0 ? null : `script ${i + 1}: ${(r.stderr || "").slice(0, 300)}`;
  }).filter(Boolean);
  check("index.html: every inline <script> passes node --check", scripts.length >= 2 && !bad.length, bad.join("\n") || `found ${scripts.length}`);

  // ---- themes: every theme in the picker defines every colour the default does ----
  const varsOf = (sel) => {
    const i = html.indexOf(sel + " {");
    if (i < 0) return null;
    const block = html.slice(i, html.indexOf("}", i));
    return new Set([...block.matchAll(/(--[a-z0-9-]+):/g)].map((x) => x[1]));
  };
  const darkVars = varsOf(':root, [data-theme="dark"]');
  const picker = [...(html.match(/<select id="theme"[\s\S]*?<\/select>/)?.[0] || "").matchAll(/value="([a-z]+)"/g)].map((x) => x[1]);
  const gaps = picker.filter((t) => t !== "system" && t !== "dark").flatMap((t) => {
    const v = varsOf(`[data-theme="${t}"]`);
    return v ? [...darkVars].filter((k) => !v.has(k)).map((k) => `${t} lacks ${k}`) : [`${t}: no [data-theme] block`];
  });
  check("themes: each theme defines all the default theme's colours", darkVars?.size > 20 && picker.includes("dark") && picker.length >= 4 && !gaps.length, gaps.join(", ") || `picker=${picker}`);
  const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
  const stray = css.split("\n").filter((l) => /#[0-9a-f]{3,8}\b/i.test(l) && !/^\s*--[a-z0-9-]+:/.test(l) && !/svg\+xml/.test(l));
  check("themes: no hard-coded colours outside the theme blocks", !stray.length, stray.slice(0, 3).join(" | "));

  // ---- syntax-highlighter patterns stay linear on unterminated strings (ReDoS) ----
  // Runs the highlighter from index.html in a child with a hard timeout: an
  // exponential pattern hangs instead of failing, so the timeout is the failure.
  {
    const escAt = html.indexOf("const esc =");
    const escLine = html.slice(escAt, html.indexOf("\n", escAt) + 1);
    const hl = html.slice(html.indexOf("const KW = {"), html.indexOf("const langOfPath"));
    const probe = join(tmp, "redos-probe.mjs");
    writeFileSync(probe, escLine + hl + REDOS_PROBE);
    const r = spawnSync("node", [probe], { encoding: "utf8", timeout: 15000 });
    let out = null; try { out = JSON.parse(r.stdout); } catch {}
    check("highlighter: every pattern stays fast on unterminated and repeated openers (no ReDoS)", r.status === 0 && out && out.worst < 250, r.error ? "timed out: a pattern backtracks exponentially or rescans quadratically" : JSON.stringify(out) + (r.stderr || "").slice(0, 200));
  }

  // ---- boot restore: kill the server, restart it, sessions come back ----
  const beforeBoot = (await req("GET", "/api/sessions")).json ?? [];
  server.kill("SIGKILL");
  await sleepUntil(() => server.exitCode !== null, 5000);
  server = spawn("node", [join(ROOT, "server.mjs")], { env: serverEnv(), stdio: ["ignore", "pipe", "pipe"] });
  serverErr = "";
  server.stderr.on("data", (c) => (serverErr += c));
  let restored = false;
  for (let i = 0; i < 75; i++) { const r = await req("GET", "/api/info"); if (r.status === 200) { restored = true; break; } await sleep(200); }
  const restoredList = restored ? ((await req("GET", "/api/sessions")).json ?? []) : [];
  check("boot: server restarts and restores sessions", restored && restoredList.length >= Math.min(beforeBoot.length, 5), `before=${beforeBoot.length} after=${restoredList.length}`);
  const reopenedChangedSession = await sleepUntil(() => stubLogEntries(stubLog).some((e) =>
    restoredList.some((s) => e.pid === s.pid) && e.event === `argv --mode rpc --session ${newSessionFile}`), 2000);
  check("boot: restored sessions include the changed conversation", reopenedChangedSession, JSON.stringify(restoredList.map((s) => s.pid)));

  // ---- EPIPE survival (destructive: runs last) ----
  const cs = await req("POST", "/api/sessions", { body: { cwd: tmp } });
  const s2 = cs.json;
  if (s2?.pid) childPids.add(s2.pid);
  const sse2 = s2?.sid ? await openSse(s2.sid) : null;
  const killCmd = s2?.sid ? await req("POST", "/api/command", { body: { sid: s2.sid, command: { type: "__close_stdin" }, timeoutMs: 5000 } }) : null;
  check("epipe: close-stdin handshake acked", killCmd?.json?.success === true, JSON.stringify(killCmd?.json));
  await sleep(200);
  let gs = null;
  if (s2?.sid) { try { gs = await req("POST", "/api/command", { body: { sid: s2.sid, command: { type: "get_state" }, timeoutMs: 1200 } }); } catch (e) { gs = { status: 0, err: String(e) }; } }
  check("epipe: write to broken pipe does not crash server", gs && gs.status > 0, `status=${gs?.status} err=${gs?.err ?? ""}`);
  const aliveAfter = await req("GET", "/api/info");
  check("epipe: server still serving requests afterwards", aliveAfter.status === 200, `status=${aliveAfter.status}`);
  if (sse2) sse2.close();
}

main()
  .catch((e) => { check("smoke suite runs to completion", false, e.stack || e); })
  .finally(async () => {
    for (const pid of childPids) { try { process.kill(pid, "SIGKILL"); } catch {} }
    if (server) { try { server.kill("SIGKILL"); } catch {} }
    await sleep(200);
    if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch {} }
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    process.exit(failed.length ? 1 : 0);
  });