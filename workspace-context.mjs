import { resolve, sep } from "node:path";
import { openPreview } from "./changes.mjs";

const DISPLAY_LIMIT = 100 * 1024;
const RANGE_SCAN_LIMIT = 1024 * 1024;
const MCP_LIMIT = 64 * 1024;
const MCP_ROWS_PER_SCOPE = 100;
const windows = process.platform === "win32";
const serverName = /^[A-Za-z0-9_-]{1,128}$/;

export class ContextError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ContextError";
    this.status = status;
  }
}

function gitMetadata(part) {
  // Include common filesystem aliases (HFS-ignored characters and NTFS short names).
  const name = part.replace(/[\u200b-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "")
    .replace(/[. ]+$/, "").toLowerCase();
  return name === ".git" || (windows && /^git~\d+$/.test(name));
}

function safePath(path) {
  return typeof path === "string" && Buffer.byteLength(path) <= 4096 &&
    !/[\\:\x00-\x1f\x7f\uD800-\uDFFF]/u.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== ".." && !gitMetadata(part) &&
      (!windows || (!/[. ]$|[<>"|?*]/.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))));
}

function absoluteRoot(root) {
  // Don't normalize away an ancestor that could itself be a symlink.
  if (typeof root !== "string" || !root || root.split(windows ? /[\\/]/ : "/").includes("..")) {
    throw new Error("Invalid root");
  }
  return resolve(root);
}

// Read a bounded prefix plus one byte to distinguish exact fit from overflow.
async function readPrefix(root, path, limit) {
  const handle = await openPreview(root, path);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Not a regular file");
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return { bytes: buffer.subarray(0, Math.min(limit, length)), more: length > limit };
  } finally {
    await handle.close();
  }
}

function lineNumber(value) {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,15}$/.test(value)) return NaN;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : NaN;
}

function decodeText(bytes, more = false) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: more });
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text)) throw new Error("Non-text controls");
  return text;
}

export async function workspacePreview(cwd, path, start = null, end = null) {
  if (!safePath(path)) throw new ContextError(400, "Expected a safe workspace-relative path");
  const ranged = start !== null || end !== null;
  if (ranged) {
    start = lineNumber(start);
    end = lineNumber(end);
    if (!(start <= end)) throw new ContextError(400, "Expected both line numbers in an inclusive one-based range");
  }

  let bytes, more;
  try {
    const root = absoluteRoot(cwd);
    if (root.split(sep).some(gitMetadata)) throw new Error();
    ({ bytes, more } = await readPrefix(root, path, ranged ? RANGE_SCAN_LIMIT : DISPLAY_LIMIT));
  } catch {
    throw new ContextError(404, "Workspace file is missing, unreadable, or not a regular file");
  }
  if (!ranged && more) throw new ContextError(413, "File exceeds the 100 KiB preview limit; request a line range");

  let text;
  try {
    // For a bounded scan, a UTF-8 character split at the scan boundary is not an error.
    text = decodeText(bytes, more);
  } catch {
    throw new ContextError(415, "Workspace file is not UTF-8 text");
  }

  // LF delimits lines; retain their original terminators (including CRLF).
  // An empty file has zero lines, and a final LF does not add a phantom line.
  let from = 0, to = 0, line = 0;
  while (to < bytes.length) {
    const lf = bytes.indexOf(10, to);
    if (lf === -1 && more) break; // No complete line at the scan boundary.
    line++;
    if (line === start) from = to;
    to = lf === -1 ? bytes.length : lf + 1;
    if (line === end) break;
  }
  if (!ranged) return { path, text, start: 1, end: line, size: bytes.length };
  if (line < end) {
    if (more) throw new ContextError(413, "Requested lines extend beyond the 1 MiB scan limit");
    throw new ContextError(416, "Requested line range does not exist");
  }
  const size = to - from;
  if (size > DISPLAY_LIMIT) throw new ContextError(413, "Requested range exceeds the 100 KiB preview limit");
  return { path, text: decodeText(bytes.subarray(from, to)), start, end, size };
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

async function serversIn(root, path, scope) {
  try {
    const { bytes, more } = await readPrefix(absoluteRoot(root), path, MCP_LIMIT);
    if (more) return [];
    const json = JSON.parse(decodeText(bytes));
    if (!isObject(json) || !Object.hasOwn(json, "mcpServers") || !isObject(json.mcpServers)) return [];
    const rows = [];
    for (const [name, entry] of Object.entries(json.mcpServers)) {
      if (!serverName.test(name) || !isObject(entry)) continue;
      const enabled = Object.hasOwn(entry, "enabled") ? entry.enabled : true;
      if (typeof enabled !== "boolean") continue;
      rows.push({ name, scope, enabled });
      if (rows.length === MCP_ROWS_PER_SCOPE) break;
    }
    return rows;
  } catch {
    return [];
  }
}

export async function configuredMcp(agentDir, cwd) {
  const [user, project] = await Promise.all([
    serversIn(agentDir, "mcp.json", "user"),
    serversIn(cwd, ".pi/mcp.json", "project"),
  ]);
  return [...user, ...project];
}
