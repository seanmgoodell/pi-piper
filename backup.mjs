// Portable Pi setup backups. Not an archive extractor: only the known config
// fields and regular files under the agent's skills directory can be restored.
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export const MAX_BACKUP_BYTES = 12 * 1024 * 1024;
const MAX_SKILL_ENTRIES = 2000;
const FORMAT = "pi-piper-setup";
const DEFAULT_KEYS = ["defaultProvider", "defaultModel", "defaultThinkingLevel"];
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export class BackupError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function statIfPresent(path) {
  try { return lstatSync(path); }
  catch (e) { if (e.code !== "ENOENT") throw e; return null; }
}

function readConfig(path, name) {
  const stat = statIfPresent(path);
  if (!stat) return {};
  if (!stat.isFile() || stat.size > MAX_BACKUP_BYTES) throw new BackupError(`${name} must be a regular file no larger than 12 MiB`, 409);
  let result;
  try { result = JSON.parse(readFileSync(path, "utf8")); }
  catch { /* Do not echo parse errors: they can include credentials. */ }
  if (!isObject(result)) throw new BackupError(`${name} is not a valid JSON object`, 409);
  return result;
}

function skillPath(path) {
  if (typeof path !== "string" || !path || Buffer.byteLength(path) > 1024) throw new BackupError("Invalid skill path");
  const parts = path.split("/");
  // Same archive must be safe on Windows, macOS, and Linux. Reject aliases
  // including parent traversal, drive/stream names, and DOS device names.
  if (parts.length > 24 || parts.some((p) => !p || Buffer.byteLength(p) > 255 || /[\x00-\x1f<>:"\\|?*\x7f]|[. ]$/.test(p) || /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(p))) {
    throw new BackupError("Invalid skill path");
  }
  return parts;
}

function readSkills(root) {
  const stat = statIfPresent(root);
  if (!stat) return [];
  if (!stat.isDirectory()) throw new BackupError("Pi's skills folder must be a directory, not a symlink", 409);
  const files = [];
  let entries = 0, bytes = 0;
  function walk(dir, parent = "") {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (++entries > MAX_SKILL_ENTRIES) throw new BackupError("Too many files or folders in the skills directory", 413);
      if (!entry.isDirectory() && !entry.isFile()) continue;
      const path = parent + entry.name;
      skillPath(path);
      const source = join(dir, entry.name);
      if (entry.isDirectory()) { walk(source, path + "/"); continue; }
      const info = lstatSync(source);
      if (!info.isFile()) continue;
      bytes += Math.ceil(info.size / 3) * 4;
      if (bytes > MAX_BACKUP_BYTES) throw new BackupError("Skills are too large for a setup backup (12 MiB limit)", 413);
      files.push({ path, data: readFileSync(source).toString("base64"), executable: !!(info.mode & 0o100) });
    }
  }
  walk(root);
  return files;
}

function validateSkills(entries) {
  if (!Array.isArray(entries) || entries.length > MAX_SKILL_ENTRIES) throw new BackupError("Invalid list of skill files");
  const paths = new Map();
  return entries.map((entry) => {
    if (!isObject(entry) || typeof entry.data !== "string" || typeof entry.executable !== "boolean") throw new BackupError("Invalid skill file");
    const parts = skillPath(entry.path);
    let key = "", spelling = "";
    for (const [i, segment] of parts.entries()) {
      key += "/" + segment.normalize("NFC").toLowerCase();
      spelling += "/" + segment;
      const file = i === parts.length - 1;
      const seen = paths.get(key);
      if (seen && (seen.file || file || seen.spelling !== spelling)) throw new BackupError("Conflicting skill paths");
      paths.set(key, { file, spelling });
    }
    const data = Buffer.from(entry.data, "base64");
    if (data.toString("base64") !== entry.data) throw new BackupError("Invalid skill file encoding");
    return { parts, data, mode: entry.executable ? 0o700 : 0o600 };
  });
}

function validateConfigMap(map, name) {
  if (!isObject(map) || Object.values(map).some((item) => !isObject(item))) throw new BackupError(`Invalid ${name} in setup backup`);
  function check(value, depth) {
    if (!value || typeof value !== "object") return;
    if (depth > 32) throw new BackupError(`Invalid ${name} in setup backup`);
    for (const [key, child] of Object.entries(value)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") throw new BackupError(`Invalid key in backup ${name}`);
      check(child, depth + 1);
    }
  }
  check(map, 0);
  return map;
}

function modelDefaults(settings) {
  return Object.fromEntries(DEFAULT_KEYS.filter((key) => typeof settings[key] === "string").map((key) => [key, settings[key]]));
}

export function makeBackup(agentDir, includeAuth) {
  const get = (name) => readConfig(join(agentDir, name), name);
  const providers = validateConfigMap(get("models.json").providers ?? {}, "providers");
  const defaults = modelDefaults(get("settings.json"));
  const skills = readSkills(join(agentDir, "skills"));
  validateSkills(skills); // Don't export an archive that can't be restored on another OS.
  const data = { format: FORMAT, version: 1, providers, defaults, skills };
  if (includeAuth) data.auth = validateConfigMap(get("auth.json"), "credentials");
  const json = JSON.stringify(data) + "\n";
  if (Buffer.byteLength(json) > MAX_BACKUP_BYTES) throw new BackupError("Setup backup exceeds the 12 MiB limit", 413);
  return json;
}

function skillDestination(agentDir, parts) {
  let path = agentDir;
  for (const [i, segment] of ["skills", ...parts].entries()) {
    path = join(path, segment);
    const stat = statIfPresent(path);
    if (stat && !(i === parts.length ? stat.isFile() : stat.isDirectory())) {
      throw new BackupError("A skill path conflicts with an existing file, folder, or symlink", 409);
    }
  }
  return path;
}

function writeAtomic(path, data, mode) {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true });
  const tmp = join(parent, `.pi-piper-restore-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, data, { mode, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    try { rmSync(tmp, { force: true }); } catch {}
  }
}

export function restoreBackup(agentDir, data, includeAuth) {
  if (!isObject(data) || data.format !== FORMAT || data.version !== 1) throw new BackupError("Not a supported pi-piper setup backup");
  const providers = validateConfigMap(data.providers, "providers");
  const auth = includeAuth && Object.hasOwn(data, "auth") ? validateConfigMap(data.auth, "credentials") : {};
  if (!isObject(data.defaults) || Object.entries(data.defaults).some(([key, value]) => !DEFAULT_KEYS.includes(key) || typeof value !== "string")) {
    throw new BackupError("Invalid model defaults in setup backup");
  }
  const defaults = modelDefaults(data.defaults);
  const skills = validateSkills(data.skills);
  // Validate destinations and prepare every update before the first write.
  const writes = skills.map(({ parts, data, mode }) => ({ path: skillDestination(agentDir, parts), data, mode }));
  function config(name, patch, merge) {
    if (!Object.keys(patch).length) return;
    const path = join(agentDir, name);
    const json = JSON.stringify(merge(readConfig(path, name), patch), null, 2) + "\n";
    writes.push({ path, data: json, mode: 0o600 });
  }
  const merge = (current, incoming) => ({ ...current, ...incoming });
  config("models.json", providers, (current, incoming) => ({ ...current, providers: merge(current.providers, incoming) }));
  config("settings.json", defaults, merge);
  config("auth.json", auth, merge);
  for (const { path, data, mode } of writes) writeAtomic(path, data, mode);
  return { providers: Object.keys(providers).length, credentials: Object.keys(auth).length, skillFiles: skills.length, defaults: Object.keys(defaults).length };
}
