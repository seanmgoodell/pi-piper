// Passive metadata bridge for Pi RPC. Never registers tools, runs commands, or connects to MCP.
// The server consumes this reserved UI status instead of forwarding it to the browser as a status chip.
export const CONTEXT_STATUS = "pi-piper:workspace-context:v1";

export default function contextExtension(pi) {
  let timer, previous, instructions = null;
  function publish(ctx) {
    const active = new Set(pi.getActiveTools());
    const mcpTools = pi.getAllTools().filter((t) => t.name.startsWith("mcp__"))
      .map((t) => t.name).sort().slice(0, 200);
    const snapshot = JSON.stringify({ instructions, mcpTools, mcpActive: mcpTools.filter((name) => active.has(name)) });
    if (snapshot !== previous) {
      ctx.ui.setStatus(CONTEXT_STATUS, snapshot);
      previous = snapshot;
    }
  }
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "rpc") return;
    clearInterval(timer);
    previous = undefined;
    instructions = null;
    publish(ctx);
    // Native MCP discovers tools asynchronously. Pi 1.10 has no public RPC status
    // query for its MCP manager; inspect the existing inventory, never start another client.
    timer = setInterval(() => publish(ctx), 3000);
    timer.unref();
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.mode !== "rpc") return;
    instructions = event.systemPromptOptions?.contextFiles?.flatMap((file) =>
      typeof file.path === "string" && file.path.length <= 1024 ? [{ path: file.path }] : []).slice(0, 64) ?? null;
    publish(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    clearInterval(timer);
    if (ctx.mode === "rpc") ctx.ui.setStatus(CONTEXT_STATUS, undefined);
  });
}
