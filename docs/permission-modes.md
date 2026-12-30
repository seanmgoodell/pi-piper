# Trusted and chat-only Plan sessions

**Trusted** is the default and retains Pi’s normal capabilities. **Plan** is an opt-in, separate chat-only session. It accepts plain text and text attachments; no model tools, shell, slash commands, images, extensions, skills, or MCP run in it. Use the Context panel to preview and explicitly attach workspace excerpts. **Ask** is unavailable.

## Enable Plan

The server needs the verified Pi version (the bundled release in Docker, **1.10.0** for source installs) and a dedicated OpenAI-compatible Chat Completions endpoint. Set these on the **server**, not through the browser’s Trusted provider settings:

```sh
export PI_GUI_PLAN_BASE_URL=http://127.0.0.1:11434/v1
export PI_GUI_PLAN_MODEL=your-local-model-id
node server.mjs
```

Use HTTPS for a non-loopback endpoint. For an authenticated endpoint, inject a literal `PI_GUI_PLAN_API_KEY` through your secret manager or deployment environment. This key isn’t read from or saved to the Trusted Pi configuration. In a container, `127.0.0.1` means the container itself; use an endpoint reachable from it. Only send content to a provider you trust.

Open the project picker and select **Plan — chat only** when creating a tab. You can’t convert a Trusted tab in place. Plan retains its session ID and transcript on restart. Removing the Plan configuration or changing to an unverified Pi version stops existing Plan sessions from starting; they do not become Trusted. Plan transcripts are stored in `plan-sessions` under pi-piper’s state directory, not in the project folder. Closing a tab does not delete its transcript.

**Scope:** This is a restriction on one Pi runtime and its RPC channel, not an OS sandbox, a restricted browser, or multi-user access control. The browser’s provider/admin actions and other Trusted tabs still have their usual capabilities. pi-piper has no authentication. Plan sends prompts and explicitly attached excerpts to its configured model endpoint.

## Enforcement and verification

| Path | Control or test |
| --- | --- |
| Model tools | The isolated Pi advertises zero tools; the loopback fixture’s `read` request must fail without returning the test file’s contents. |
| Direct RPC and manual Bash | The server’s stdin path uses a default-deny, shape-checked allowlist for Plan. The real bridge test verifies 403s for Bash, slash/bang prompts, images, arbitrary exports, session switching, extension responses, model changes, and unknown commands. |
| Extensions, MCP, and provider configuration | The Plan child starts in a separate directory with a clean environment, explicit CLI disable flags, and generated provider config. It doesn’t reuse Trusted settings, packages, or command-backed credentials. User and project extension fixtures and MCP launch under Trusted but not under Plan. |
| Restart and reconnect | Child and server restart keep Plan, restore completed history, and do not replay an interrupted turn. Restart can’t move a Plan workspace or change its mode. Trusted provider updates don’t restart Plan children. |
| Ask | Still gated: approval must suspend the actual effect where it executes and bind the answer to the session, operation, and arguments. Denial, expiry, restart, and repeated answers must not run the effect. |

Run `node test/permissions-spike.mjs` for the upstream startup checks and `node test/plan-real.mjs` for the full real-Pi bridge test. Both use temporary homes, a loopback model, and test-only resources; neither needs a real provider credential. Docker builds record the installed Pi version and run both tests before producing an image. A failed check blocks the build. Source installs retain the reviewed baseline in `plan.mjs`.

The startup proof alone isn’t enough: in Pi 1.10.0, the direct `bash` RPC calls `executeBash` independently of the model tool inventory, resource discovery still resolves packages, and provider configuration can refer to shell commands. The separate runtime **and** the server’s allowlist are both required.
