/**
 * Claude Code over ACP for the LongMemEval run, as the context benchmark
 * drives it (context-bench/run.ts connect): one model for every chat, each
 * prompt's tokens from Claude Code's own usage, and only the tools a way
 * allows may run.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { findClaude, loginPath } from "../../packages/desktop/src/agent/find-claude.ts";
import { tempDir } from "../temp.ts";

type Acp =
  typeof import("../../packages/desktop/node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js");
const desktop = createRequire(new URL("../../packages/desktop/package.json", import.meta.url));
const acp = (await import(desktop.resolve("@agentclientprotocol/sdk"))) as Acp;
const adapter = path.join(
  path.dirname(desktop.resolve("@agentclientprotocol/claude-agent-acp/package.json")),
  "dist",
  "index.js",
);
const mcpServer = path.join(import.meta.dirname, "../../packages/desktop/src/agent/mcp-server.ts");

export type Usage = { input: number; cachedRead: number; cachedWrite: number; output: number };
export const NONE: Usage = { input: 0, cachedRead: 0, cachedWrite: 0, output: 0 };
export const add = (a: Usage, b: Usage): Usage => ({
  input: a.input + b.input,
  cachedRead: a.cachedRead + b.cachedRead,
  cachedWrite: a.cachedWrite + b.cachedWrite,
  output: a.output + b.output,
});
/** Everything the model read on a prompt. */
export const context = (u: Usage) => u.input + u.cachedRead + u.cachedWrite;

export type Mcp = { socket: string; token: string } | null;

export async function connect(model: string, allow: RegExp) {
  const pathEnv = await loginPath();
  const claude = await findClaude(pathEnv);
  if (!claude) throw new Error("Claude Code isn't installed.");
  const child = spawn(process.execPath, [adapter], {
    env: { ...process.env, PATH: pathEnv, CLAUDE_CODE_EXECUTABLE: claude },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const text = new Map<string, string>();
  const calls = new Map<string, string[]>();
  const conn = acp
    .client({ name: "anur-longmemeval" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      const u = params.update;
      if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text")
        text.set(params.sessionId, (text.get(params.sessionId) ?? "") + u.content.text);
      if (u.sessionUpdate === "tool_call")
        calls.set(params.sessionId, [...(calls.get(params.sessionId) ?? []), u.title]);
    })
    .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
      const ok = allow.test(params.toolCall.title ?? "");
      const yes = params.options.find((o) => o.kind === "allow_once");
      return ok && yes
        ? { outcome: { outcome: "selected" as const, optionId: yes.optionId } }
        : { outcome: { outcome: "cancelled" as const } };
    })
    .connect(
      acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
      ),
    );
  await conn.agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  });
  const cwd = await tempDir("anur-lme-");
  let modelName = model;
  return {
    modelName: () => modelName,
    /** `alone`: no MCP server but `mcp`, not even the person's own (their live Anur, connectors). */
    async session(
      mcp: Mcp = null,
      tools: readonly string[] | null = null,
      at = cwd,
      alone = false,
    ) {
      const s = await conn.agent.request(acp.methods.agent.session.new, {
        cwd: at,
        ...(tools || alone
          ? {
              _meta: {
                claudeCode: {
                  options: {
                    ...(tools ? { tools: [...tools] } : {}),
                    ...(alone ? { strictMcpConfig: true } : {}),
                  },
                },
              },
            }
          : {}),
        mcpServers: mcp
          ? [
              {
                name: "anur",
                command: process.execPath,
                args: [mcpServer],
                env: [
                  { name: "ANUR_SOCKET", value: mcp.socket },
                  { name: "ANUR_TOKEN", value: mcp.token },
                ],
              },
            ]
          : [],
      });
      const set = await conn.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: s.sessionId,
        configId: "model",
        value: model,
      });
      const option = (
        set.configOptions as {
          id: string;
          currentValue?: unknown;
          options?: { value?: string; name?: string; description?: string }[];
        }[]
      ).find((o) => o.id === "model");
      if (option?.currentValue !== model)
        throw new Error(`Model ${model} wasn't set: ${String(option?.currentValue)}`);
      const named = option.options?.find((o) => o.value === model);
      modelName = [named?.name, named?.description].filter(Boolean).join(" · ") || model;
      let used = NONE;
      return {
        id: s.sessionId,
        async ask(prompt: string): Promise<{ reply: string; usage: Usage; ms: number }> {
          const before = text.get(s.sessionId)?.length ?? 0;
          const started = performance.now();
          const r = await conn.agent.request(acp.methods.agent.session.prompt, {
            sessionId: s.sessionId,
            prompt: [{ type: "text", text: prompt }],
          });
          const u = (r as { usage?: Record<string, number> | null }).usage ?? {};
          const usage = {
            input: u.inputTokens ?? 0,
            cachedRead: u.cachedReadTokens ?? 0,
            cachedWrite: u.cachedWriteTokens ?? 0,
            output: u.outputTokens ?? 0,
          };
          used = add(used, usage);
          const reply = (text.get(s.sessionId) ?? "").slice(before).trim();
          return { reply, usage, ms: Math.round(performance.now() - started) };
        },
        used: () => used,
        calls: () => calls.get(s.sessionId) ?? [],
        async end() {
          await conn.agent
            .request(acp.methods.agent.session.close, { sessionId: s.sessionId })
            .catch(() => null);
        },
      };
    },
    close() {
      child.kill();
    },
  };
}
