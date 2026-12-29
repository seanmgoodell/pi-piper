import { execFile } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import { devNull } from "node:os";
import { isAbsolute, join, parse, relative, sep } from "node:path";

const STATUS_LIMIT = 1024 * 1024;
const ENTRY_LIMIT = 1000;
const PATCH_LIMIT = 256 * 1024;
const PREVIEW_LIMIT = 128 * 1024;
const utf8 = (bytes) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const windows = process.platform === "win32";
const areas = new Set(["staged", "unstaged", "untracked"]);

export class ChangesError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function git(cwd, env, args, maxBuffer = STATUS_LIMIT) {
  return new Promise((resolve, reject) => {
    execFile("git", ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args], {
      cwd, env, encoding: "buffer", timeout: 5000, killSignal: "SIGKILL", maxBuffer, windowsHide: true,
    }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout, truncated: false });
      if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ stdout, truncated: true });
      if (["ENOENT", "EACCES", "EPERM", "ENOEXEC"].includes(err.code))
        return reject(new ChangesError(503, "Git is unavailable"));
      const diagnostic = stderr.toString("utf8");
      if (/^fatal: (not a git repository|this operation must be run in a work tree)/m.test(diagnostic))
        return reject(new ChangesError(404, "Session workspace is not in a Git working tree"));
      // `git config --get-regexp` exits 1 without output if nothing matches.
      if (args[0] === "config" && err.code === 1 && !stderr.length && !stdout.length)
        return resolve({ stdout, truncated: false });
      reject(new ChangesError(503, err.killed ? "Git operation timed out" : "Unable to read Git working tree"));
    });
  });
}

function gitEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return Object.assign(env, {
    LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "",
  });
}

async function workingTree(cwd) {
  const directory = await fs.realpath(cwd).catch(() => {
    throw new ChangesError(404, "Session workspace no longer exists");
  });
  const env = gitEnvironment();
  const result = await git(directory, env, ["rev-parse", "--show-toplevel"], 64 * 1024);
  let root;
  try {
    const value = utf8(result.stdout);
    if (result.truncated || !value.endsWith("\n") || !isAbsolute(value.slice(0, -1))) throw new Error();
    root = await fs.realpath(value.slice(0, -1));
  } catch {
    throw new ChangesError(503, "Unable to resolve the Git working-tree root");
  }
  const rel = relative(root, directory);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    throw new ChangesError(404, "Session workspace is outside the Git working tree");

  // Even status can invoke a repository's clean/process filters. Disable them so
  // these endpoints don't run project tools. Leave normal ignore rules intact.
  const filters = await git(root, env, ["config", "--includes", "--null", "--name-only", "--get-regexp",
    "^filter\\..*\\.(clean|process|required)$"], 32 * 1024);
  let keys;
  try {
    if (filters.truncated) throw new Error();
    keys = [...new Set(utf8(filters.stdout).split("\0").filter(Boolean))];
    if (keys.length > 128) throw new Error();
  } catch {
    throw new ChangesError(503, "Unable to safely disable Git filters");
  }
  env.GIT_CONFIG_COUNT = String(keys.length);
  keys.forEach((key, i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = key.endsWith(".required") ? "false" : "";
  });
  return { root, scope: rel.split(sep).join("/"), env };
}

function validPath(path) {
  return typeof path === "string" && Buffer.byteLength(path) <= 4096 && !path.includes("\0") &&
    path.split("/").every((part) => part && part !== "." && part !== ".." &&
      (!windows || (!/[\\:]/.test(part) && !/[. ]$/.test(part))));
}

async function status(tree, path) {
  const { root, scope, env } = tree;
  const output = await git(root, env, ["status", "--porcelain=v1", "-z", "--no-renames",
    "--ignore-submodules=all", "--untracked-files=all", "--", path ?? (scope || ".")]);
  const result = { root, staged: [], unstaged: [], untracked: [] };
  if (output.truncated) result.truncated = true;
  const bytes = output.stdout;
  let count = 0;
  for (let start = 0, end; (end = bytes.indexOf(0, start)) !== -1; start = end + 1) {
    if (count >= ENTRY_LIMIT) { result.truncated = true; break; }
    if (end < start + 4) { result.truncated = true; continue; }
    // Drop undecodable filenames rather than aliasing them to paths containing U+FFFD.
    let name;
    try { name = utf8(bytes.subarray(start + 3, end)); }
    catch { result.truncated = true; continue; }
    const x = String.fromCharCode(bytes[start]), y = String.fromCharCode(bytes[start + 1]);
    if (x === "?" && y === "?" && name.endsWith("/")) name = name.slice(0, -1); // nested repository
    if (scope && !name.startsWith(scope + "/")) continue;
    if (path !== undefined && name !== path) continue;
    if (!validPath(name)) { result.truncated = true; continue; }
    count++;
    if (x === "?" && y === "?") result.untracked.push({ path: name, status: "??" });
    else {
      if (x !== " ") result.staged.push({ path: name, status: x });
      if (y !== " ") result.unstaged.push({ path: name, status: y });
    }
  }
  return result;
}

const summary = (binary, truncated, note) => ({ patch: "", binary, truncated, note });
const missingPath = () => new ChangesError(404, "Path is no longer a change in the requested area or is not a regular file");
const readFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const sameFile = (a, b) => a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino;

// Callers must validate the relative path and supply an absolute root.
export async function openPreview(root, path) {
  const file = join(root, path);
  if (process.platform === "linux") {
    // Anchor each lookup to its open parent; O_NOFOLLOW on the final file alone
    // would still follow a parent swapped for a symlink after validation.
    let dir = await fs.open("/", readFlags | constants.O_DIRECTORY);
    try {
      const parts = file.slice(1).split("/");
      for (const part of parts.slice(0, -1)) {
        const next = await fs.open(`/proc/self/fd/${dir.fd}/${part}`, readFlags | constants.O_DIRECTORY);
        await dir.close();
        dir = next;
      }
      const target = `/proc/self/fd/${dir.fd}/${parts.at(-1)}`;
      if (!(await fs.lstat(target)).isFile()) throw missingPath();
      return await fs.open(target, readFlags);
    } finally { await dir.close(); }
  }
  // Elsewhere Node has no directory-relative open. Check the canonical path
  // and verify the opened file identity before reading from the handle.
  const parent = parse(file).dir;
  if (relative(parent, await fs.realpath(parent))) throw missingPath();
  const before = await fs.lstat(file, { bigint: true });
  if (!before.isFile()) throw missingPath();
  const handle = await fs.open(file, readFlags);
  try {
    if (!sameFile(before, await handle.stat({ bigint: true })) || relative(file, await fs.realpath(file)) ||
        !sameFile(before, await fs.lstat(file, { bigint: true }))) throw missingPath();
    return handle;
  } catch (err) { await handle.close(); throw err; }
}

async function preview(root, path) {
  let handle;
  try {
    handle = await openPreview(root, path);
    if (!(await handle.stat()).isFile()) throw missingPath();
    const buffer = Buffer.alloc(PREVIEW_LIMIT + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const truncated = size > PREVIEW_LIMIT;
    const bytes = buffer.subarray(0, Math.min(size, PREVIEW_LIMIT));
    try {
      if (bytes.includes(0)) throw new Error();
      const patch = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: truncated });
      return { patch, binary: false, truncated, ...(truncated ? { note: "Preview limited to 128 KiB" } : {}) };
    } catch { return summary(true, truncated, "Binary or non-UTF-8 file"); }
  } catch {
    throw missingPath();
  } finally { if (handle) await handle.close(); }
}

export async function listChanges(cwd) {
  return status(await workingTree(cwd));
}

export async function changeDiff(cwd, area, path) {
  if (!areas.has(area) || !validPath(path)) throw new ChangesError(400, "Expected a valid area and repo-relative path");
  const tree = await workingTree(cwd);
  if (tree.scope && !path.startsWith(tree.scope + "/")) throw missingPath();
  const changes = await status(tree, path);
  if (!changes[area].length) throw missingPath();
  if (area === "untracked") return preview(tree.root, path);
  const { stdout, truncated } = await git(tree.root, tree.env, ["diff", "--patch", "--no-color", "--no-renames",
    "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/",
    `-O${devNull}`, ...(area === "staged" ? ["--cached"] : []), "--", path], PATCH_LIMIT);
  if (truncated) return summary(false, true, "Diff exceeds 256 KiB");
  try {
    if (stdout.includes(0)) throw new Error();
    const patch = utf8(stdout);
    if (/^Binary files .* differ$/m.test(patch)) return summary(true, false, "Binary file");
    return { patch, binary: false, truncated: false };
  } catch { return summary(true, false, "Binary or non-UTF-8 diff"); }
}
