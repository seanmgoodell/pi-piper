#!/usr/bin/env node
// Checks npm for a newer @earendil-works/pi-coding-agent release than ARG PI_VERSION
// in Dockerfile, and (in GitLab CI with PI_UPDATE_TOKEN) opens an MR to bump it.
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const PKG = "@earendil-works/pi-coding-agent";
const DOCKERFILE = "Dockerfile";

const df = readFileSync(DOCKERFILE, "utf8");
const m = df.match(/^ARG PI_VERSION=([^\s]+)$/m);
if (!m) {
  console.error("Could not find ARG PI_VERSION=... in Dockerfile");
  process.exit(1);
}
const current = m[1];

const npmRes = await fetch(`https://registry.npmjs.org/${encodeURIComponent(PKG)}/latest`, {
  headers: { Accept: "application/json" },
});
if (!npmRes.ok) {
  console.error(`npm registry lookup failed: HTTP ${npmRes.status}`);
  process.exit(1);
}
const latest = String((await npmRes.json()).version || "").trim();
if (!/^[0-9A-Za-z._+-]+$/.test(latest)) {
  console.error(`Unexpected npm version: ${latest}`);
  process.exit(1);
}

console.log(`pi version: current=${current} latest=${latest}`);
if (latest === current) {
  console.log("Already up to date.");
  process.exit(0);
}

const token = (process.env.PI_UPDATE_TOKEN || "").trim();
const apiUrl = process.env.CI_API_V4_URL;
const projectId = process.env.CI_PROJECT_ID;
const serverUrl = process.env.CI_SERVER_URL;
const projectPath = process.env.CI_PROJECT_PATH;

if (!token || !apiUrl || !projectId || !serverUrl || !projectPath) {
  console.log(`Update available (${current} -> ${latest}). Set CI/CD variable PI_UPDATE_TOKEN to open MRs automatically.`);
  process.exit(0);
}

const branch = `chore/pi-v${latest}`;
const headers = { "PRIVATE-TOKEN": token, "Content-Type": "application/json" };

// Skip if an open MR already exists for this version
const existing = await (await fetch(
  `${apiUrl}/projects/${projectId}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}`,
  { headers },
)).json();
if (Array.isArray(existing) && existing.length > 0) {
  console.log(`MR already open for ${branch}: ${existing[0].web_url}`);
  process.exit(0);
}

// Update Dockerfile, commit, and push
const updated = df.replace(/^ARG PI_VERSION=[^\s]+$/m, `ARG PI_VERSION=${latest}`);
writeFileSync(DOCKERFILE, updated);

const git = (...args) => execFileSync("git", args, { stdio: "inherit" });
git("config", "user.name", "pi-piper-bot");
git("config", "user.email", "pi-piper-bot@users.noreply.gitlab");
git("checkout", "-B", branch);
git("add", DOCKERFILE);
git("commit", "-m", `chore: bump pi to ${latest}`);

const authRemote = serverUrl.replace(/^https?:\/\//, (proto) => `${proto}oauth2:${encodeURIComponent(token)}@`) + `/${projectPath}.git`;
execFileSync("git", ["push", "--force-with-lease", authRemote, `HEAD:refs/heads/${branch}`], { stdio: ["ignore", "inherit", "pipe"] });

const mrRes = await fetch(`${apiUrl}/projects/${projectId}/merge_requests`, {
  method: "POST",
  headers,
  body: JSON.stringify({
    source_branch: branch,
    target_branch: "main",
    title: `chore: bump pi to ${latest}`,
    description: `Updates \`ARG PI_VERSION\` in \`Dockerfile\` from \`${current}\` to \`${latest}\`.\n\nMerging this MR triggers the GitLab image/Trivy checks, mirrors to GitHub, and automatically rebuilds \`ghcr.io/seanmgoodell/pi-piper:latest\`.`,
    remove_source_branch: true,
  }),
});
const mr = await mrRes.json();
if (!mrRes.ok) {
  console.error("Failed to create MR:", mrRes.status, JSON.stringify(mr));
  process.exit(1);
}
console.log(`Opened MR !${mr.iid}: ${mr.web_url}`);
