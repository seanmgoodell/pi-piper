#!/bin/sh
# Container start-up. The image ships without npm (its bundled tar carries
# unfixed CVEs), so point pi at pnpm for `pi install npm:...` packages. Only
# fills in npmCommand when it is unset: a choice made in settings.json wins.
set -e
agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
mkdir -p "$agent_dir"
node -e '
  const fs = require("fs");
  const f = process.argv[1];
  let s = {};
  try { s = JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) {
    if (e.code !== "ENOENT") { console.error(`pi-piper: leaving ${f} alone: ${e.message}`); process.exit(0); }
  }
  if (s.npmCommand) process.exit(0);
  s.npmCommand = ["pnpm"];
  fs.writeFileSync(f + ".tmp", JSON.stringify(s, null, 2) + "\n");
  fs.renameSync(f + ".tmp", f);
' "$agent_dir/settings.json"
exec "$@"
