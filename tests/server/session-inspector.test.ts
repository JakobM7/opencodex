import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureSessionTurn,
  clearCapturedSessions,
  computeCacheCutoff,
  computePrefixDivergence,
  deleteCapturedSession,
  finalizeSessionTurn,
  getCapturedSessionDetail,
  getCapturedSessionTurn,
  getSessionInspectorSettingsState,
  isSessionInspectorEnabled,
  listCapturedSessions,
  parsePromptPayload,
  placeTurnInTree,
  resetSessionInspectorForTests,
  updateSessionInspectorSettings,
} from "../../src/session-inspector";
import {
  recordSessionInspectorPayload,
  wrapSessionInspectorResponse,
  type SessionInspectorLogContext,
} from "../../src/session-inspector/request-log-hook";
import { parseResponseJsonToBlocks, SseResponseAccumulator } from "../../src/session-inspector/response-capture";
import { handleSessionInspectorRoutes } from "../../src/server/management/session-inspector-routes";
import type { ManagementContext } from "../../src/server/management/context";
import type { OcxConfig } from "../../src/types";

let tempHome = "";
const prevHome = process.env.OPENCODEX_HOME;
const prevEnvFlag = process.env.OPENCODEX_SESSION_INSPECTOR;

function makeCtx(method: string, path: string, body?: unknown): ManagementContext {
  const url = new URL(`http://127.0.0.1:10101${path}`);
  const req = new Request(url.toString(), {
    method,
    ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  return {
    req,
    url,
    config: { port: 10101, providers: {} } as OcxConfig,
    deps: {},
    version: "test",
    principal: "admin-token",
    trustedLoopbackIngress: true,
    guiSessionIssuance: null,
    convergeCodexCatalog: async () => ({ status: "skipped", reason: "not-requested", retryable: false }),
    syncClaudeAgentDefsBestEffort: async () => {},
  };
}

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "ocx-session-inspector-"));
  process.env.OPENCODEX_HOME = tempHome;
  delete process.env.OPENCODEX_SESSION_INSPECTOR;
  resetSessionInspectorForTests();
});

afterEach(() => {
  resetSessionInspectorForTests();
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  if (prevEnvFlag === undefined) delete process.env.OPENCODEX_SESSION_INSPECTOR;
  else process.env.OPENCODEX_SESSION_INSPECTOR = prevEnvFlag;
  if (tempHome) rmSync(tempHome, { recursive: true, force: true });
});

describe("Session Inspector parser", () => {
  test("parses Anthropic Messages in exact cache prefix order (tools -> system -> messages) with cache_control and headings", () => {
    const body = {
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      cache_control: { type: "ephemeral", ttl: "5m" },
      tools: [
        { name: "read_file", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
        { name: "run_cmd", description: "Run shell command", input_schema: { type: "object" }, cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
      system: [
        {
          type: "text",
          text: "# Working principles\n\n## General\nAlways check tests before finishing.\n\n## Environment\nWindows PowerShell workspace with Bun runtime.\n\n<agents_md>\nFollow repository guidelines closely and keep diffs minimal and clean.\n</agents_md>",
          cache_control: { type: "ephemeral", ttl: "5m" },
        },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "Inspect the server code." }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Let me read the entry point first." },
            { type: "tool_use", id: "toolu_123", name: "read_file", input: { path: "src/index.ts" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_123", content: "export const ok = true;", cache_control: { type: "ephemeral" } },
          ],
        },
      ],
    };

    const parsed = parsePromptPayload(body, { wireFormatHint: "anthropic" });
    expect(parsed.wireFormat).toBe("anthropic");
    expect(parsed.automaticCacheControl).toEqual({ type: "ephemeral", ttl: "5m" });
    // Exact order: tools (0) -> system (1) -> user (2) -> thinking (3) -> tool-call (4) -> tool-result (5)
    expect(parsed.blocks.map(b => b.kind)).toEqual([
      "tool-definitions",
      "system",
      "user",
      "thinking",
      "tool-call",
      "tool-result",
    ]);
    expect(parsed.blocks[0]!.cacheControl).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(parsed.blocks[1]!.cacheControl).toEqual({ type: "ephemeral", ttl: "5m" });
    expect(parsed.blocks[1]!.headings?.map(h => h.title)).toEqual([
      "Working principles",
      "General",
      "Environment",
      "<agents_md>",
    ]);
    // Tool result resolves its tool name from the prior tool_use block!
    expect(parsed.blocks[5]!.toolName).toBe("read_file");
    expect(parsed.blocks[5]!.label).toBe("Tool Result: read_file");
    expect(parsed.breakpointBlockIndices).toEqual([0, 1, 5]);
  });

  test("parses OpenAI Responses payloads in wire order (instructions -> tools -> input)", () => {
    const body = {
      model: "gpt-5.4",
      instructions: "You are Codex.",
      tools: [{ type: "function", name: "shell", description: "Run shell" }],
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "List files" }] },
        { type: "function_call", call_id: "call_1", name: "shell", arguments: "{\"cmd\":\"ls\"}" },
        { type: "function_call_output", call_id: "call_1", output: "README.md\nsrc/" },
      ],
    };

    const parsed = parsePromptPayload(body, { wireFormatHint: "openai-responses" });
    expect(parsed.wireFormat).toBe("openai-responses");
    expect(parsed.blocks.map(b => b.kind)).toEqual([
      "system",
      "tool-definitions",
      "user",
      "tool-call",
      "tool-result",
    ]);
    expect(parsed.blocks[4]!.toolName).toBe("shell");
  });
});

describe("Session Inspector divergence, cache cutoff, and tree placement", () => {
  test("ignores sliding Anthropic cache_control breakpoints for append-only continuation, but flags content/tool edits", () => {
    const turn1 = parsePromptPayload({
      model: "claude-sonnet-4-6",
      tools: [{ name: "read", description: "Read file" }],
      system: [{ type: "text", text: "Base prompt", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "Hi", cache_control: { type: "ephemeral" } }] }],
    }, { wireFormatHint: "anthropic" });

    // Turn 2 moves cache_control from message 0 to message 2 (normal Anthropic caching!)
    const turn2 = parsePromptPayload({
      model: "claude-sonnet-4-6",
      tools: [{ name: "read", description: "Read file" }],
      system: [{ type: "text", text: "Base prompt", cache_control: { type: "ephemeral" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Hi" }] },
        { role: "assistant", content: [{ type: "text", text: "Hello!" }] },
        { role: "user", content: [{ type: "text", text: "Next question", cache_control: { type: "ephemeral" } }] },
      ],
    }, { wireFormatHint: "anthropic" });

    const div2 = computePrefixDivergence(
      { id: "t1", turnNumber: 1, blocks: turn1.blocks, settingsSnapshot: turn1.settingsSnapshot, settingsFingerprint: turn1.settingsFingerprint },
      { blocks: turn2.blocks, settingsSnapshot: turn2.settingsSnapshot, settingsFingerprint: turn2.settingsFingerprint },
    );
    expect(div2.status).toBe("append-only");

    // Turn 3 mutates a tool definition -> must flag tools-changed with exact tool name!
    const turn3 = parsePromptPayload({
      model: "claude-sonnet-4-6",
      tools: [{ name: "read", description: "Read file (updated description)" }],
      system: [{ type: "text", text: "Base prompt", cache_control: { type: "ephemeral" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Hi" }] },
        { role: "assistant", content: [{ type: "text", text: "Hello!" }] },
        { role: "user", content: [{ type: "text", text: "Next question" }] },
      ],
    }, { wireFormatHint: "anthropic" });

    const div3 = computePrefixDivergence(
      { id: "t2", turnNumber: 2, blocks: turn2.blocks, settingsSnapshot: turn2.settingsSnapshot, settingsFingerprint: turn2.settingsFingerprint },
      { blocks: turn3.blocks, settingsSnapshot: turn3.settingsSnapshot, settingsFingerprint: turn3.settingsFingerprint },
    );
    expect(div3.status).toBe("diverged");
    expect(div3.reason).toBe("tools-changed");
    expect(div3.firstDivergentBlockIndex).toBe(0);
    expect(div3.firstDivergentToolName).toBe("read");
  });

  test("estimates cache cutoff block calibrated against reported input tokens", () => {
    const parsed = parsePromptPayload({
      model: "claude-sonnet-4-6",
      system: "A".repeat(4000),
      messages: [
        { role: "user", content: "B".repeat(4000) },
        { role: "assistant", content: "C".repeat(4000) },
        { role: "user", content: "D".repeat(4000) },
      ],
    }, { wireFormatHint: "anthropic" });

    const cutoff = computeCacheCutoff({
      blocks: parsed.blocks,
      totalEstimatedTokens: parsed.totalEstimatedTokens,
      usage: { inputTokens: 4000, cacheReadInputTokens: 2000 },
      breakpointBlockIndices: parsed.breakpointBlockIndices,
    });
    expect(cutoff.confidence).toBe("reported");
    expect(cutoff.hitRate).toBe(0.5);
    expect(cutoff.estimatedCutoffBlockIndex).toBe(1);
  });

  test("keeps linear sessions on main trunk and branches only on genuine rewind/fork", () => {
    const makeTurn = (id: string, turnNumber: number, msgs: string[], existing: any[]) => {
      const parsed = parsePromptPayload({
        model: "gpt-5.4",
        instructions: "System",
        input: msgs.map((text, idx) => ({ type: "message", role: idx % 2 === 0 ? "user" : "assistant", content: text })),
      }, { wireFormatHint: "openai-responses" });
      const placed = placeTurnInTree(existing, parsed);
      const turn = {
        id,
        turnNumber,
        blocks: parsed.blocks,
        settingsSnapshot: parsed.settingsSnapshot,
        settingsFingerprint: parsed.settingsFingerprint,
        divergence: placed.divergence,
        tree: placed.tree,
      };
      return turn;
    };

    const turns: any[] = [];
    turns.push(makeTurn("t1", 1, ["u1"], turns));
    turns.push(makeTurn("t2", 2, ["u1", "a1", "u2"], turns));
    turns.push(makeTurn("t3", 3, ["u1", "a1", "u2", "a2", "u3", "a3", "u4"], turns));
    // Rewind back to turn 2 and take a completely different path
    turns.push(makeTurn("t4", 4, ["u1", "a1", "u2", "a2_alt", "u3_alt"], turns));

    expect(turns[0].tree.branchDepth).toBe(0);
    expect(turns[1].tree.branchDepth).toBe(0);
    expect(turns[2].tree.branchDepth).toBe(0);
    expect(turns[3].tree.parentTurnId).toBe("t2");
    expect(turns[3].tree.branchDepth).toBe(1);
    expect(turns[3].tree.isBranchPoint).toBe(true);
    expect(turns[3].tree.branchReason).toBe("fork");
  });
});

describe("Session Inspector store, persistence, redaction, and management API", () => {
  test("stays disabled by default and persists settings + sessions across reload when enabled", async () => {
    expect(isSessionInspectorEnabled()).toBe(false);
    captureSessionTurn({
      requestId: "ignored-1",
      conversationId: "conv-ignored",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      payloadSource: "outbound",
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "ignored" }] },
    });
    expect(listCapturedSessions()).toEqual([]);

    // Enable via management API
    const putRes = await handleSessionInspectorRoutes(makeCtx("PUT", "/api/session-inspector/settings", { enabled: true }));
    expect(putRes?.status).toBe(200);
    expect(isSessionInspectorEnabled()).toBe(true);

    // Capture a turn with an embedded synthetic token to verify redaction
    const syntheticSecret = ["sk", "ant", "api03", "testfixture12345678901234567890"].join("-");
    captureSessionTurn({
      requestId: "req-1",
      conversationId: "conv-alpha",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      client: "claude-code",
      wireFormatHint: "anthropic",
      payloadSource: "outbound",
      endpointUrl: "https://api.anthropic.com/v1/messages",
      body: {
        model: "claude-sonnet-4-6",
        system: [{ type: "text", text: "System instructions", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: `Do not leak ${syntheticSecret}` }],
      },
    });
    finalizeSessionTurn({
      requestId: "req-1",
      status: 200,
      durationMs: 1240,
      firstOutputMs: 310,
      usage: { inputTokens: 1200, outputTokens: 150, cacheReadInputTokens: 900, cacheCreationInputTokens: 300 },
    });

    // Simulate proxy restart (clear in-memory cache and reload from OPENCODEX_HOME)
    resetSessionInspectorForTests();
    expect(isSessionInspectorEnabled()).toBe(true);
    const reloaded = listCapturedSessions();
    expect(reloaded.length).toBe(1);
    expect(reloaded[0]!.id).toBe("conv-alpha");
    expect(reloaded[0]!.avgCacheHitRate).toBeCloseTo(0.75, 2);

    const detail = getCapturedSessionDetail("conv-alpha");
    expect(detail?.selectedTurn?.blocks[1]?.text).not.toContain("testfixture12345678901234567890");
    expect(getCapturedSessionTurn("conv-alpha", "req-1")?.status).toBe(200);

    // Verify management GET/DELETE/POST routes
    const listRes = await handleSessionInspectorRoutes(makeCtx("GET", "/api/session-inspector/sessions"));
    expect(listRes?.status).toBe(200);
    const listJson = await listRes!.json() as { sessions: unknown[] };
    expect(listJson.sessions.length).toBe(1);

    const detailRes = await handleSessionInspectorRoutes(makeCtx("GET", "/api/session-inspector/sessions/conv-alpha"));
    expect(detailRes?.status).toBe(200);

    const turnRes = await handleSessionInspectorRoutes(makeCtx("GET", "/api/session-inspector/sessions/conv-alpha/turns/req-1"));
    expect(turnRes?.status).toBe(200);

    const delRes = await handleSessionInspectorRoutes(makeCtx("DELETE", "/api/session-inspector/sessions/conv-alpha"));
    expect(delRes?.status).toBe(200);
    expect(deleteCapturedSession("conv-alpha")).toBe(false);
    expect(clearCapturedSessions()).toBe(0);
    expect(getSessionInspectorSettingsState().sessionCount).toBe(0);
  });

  test("captures final model response (thinking, assistant text, tool calls) across SSE and JSON protocols", async () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });

    // 1. OpenAI Responses SSE (streaming final turn with reasoning + tool call + assistant answer)
    const logCtx: SessionInspectorLogContext = {
      provider: "openai",
      model: "gpt-5.4",
      client: "pi",
      conversationId: "conv-resp-final",
    };
    recordSessionInspectorPayload(logCtx, {
      body: { model: "gpt-5.4", instructions: "Be helpful", input: [{ role: "user", content: "Ping google" }] },
      wireFormatHint: "openai-responses",
      payloadSource: "outbound",
    });

    const ssePayload = [
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          output: [
            { type: "reasoning", summary: [{ type: "summary_text", text: "Let us run ping." }] },
            { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: '{"command":"ping -n 1 google.com"}' },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ping succeeded in 12ms." }] },
          ],
        },
      })}\n\n`,
    ].join("");
    const rawResp = new Response(
      new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(ssePayload));
          ctrl.close();
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
    );

    const wrapped = wrapSessionInspectorResponse(logCtx, rawResp, "openai-responses");
    const clientReceived = await wrapped.text();
    expect(clientReceived).toBe(ssePayload);

    const detail = getCapturedSessionDetail("conv-resp-final");
    expect(detail?.selectedTurn?.responseBlocks?.length).toBe(3);
    expect(detail?.selectedTurn?.responseBlocks?.[0]?.kind).toBe("thinking");
    expect(detail?.selectedTurn?.responseBlocks?.[1]?.kind).toBe("tool-call");
    expect(detail?.selectedTurn?.responseBlocks?.[1]?.toolName).toBe("bash");
    expect(detail?.selectedTurn?.responseBlocks?.[2]?.kind).toBe("assistant");
    expect(detail?.selectedTurn?.responseBlocks?.[2]?.text).toContain("Ping succeeded in 12ms.");

    // 2. Anthropic SSE accumulator (thinking + tool_use + text)
    const antAcc = new SseResponseAccumulator("anthropic");
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n`);
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1" } })}\n\n`);
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_9", name: "read_file", input: {} } })}\n\n`);
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"README.md"}' } })}\n\n`);
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } })}\n\n`);
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Done." } })}\n\n`);
    const antBlocks = antAcc.finish(true);
    expect(antBlocks.map(b => b.kind)).toEqual(["thinking", "tool-call", "assistant"]);
    expect(antBlocks[1]?.toolName).toBe("read_file");
    expect(antBlocks[2]?.text).toBe("Done.");

    // 3. OpenAI Chat JSON extractor
    const chatBlocks = parseResponseJsonToBlocks({
      choices: [{
        message: {
          role: "assistant",
          reasoning_content: "Thinking through answer",
          content: "Final answer here",
          tool_calls: [{ id: "tc_1", type: "function", function: { name: "search", arguments: '{"q":"ocx"}' } }],
        },
      }],
    }, "openai-chat", true);
    expect(chatBlocks.map(b => b.kind)).toEqual(["thinking", "assistant", "tool-call"]);
    expect(chatBlocks[2]?.toolName).toBe("search");
  });

  test("extracts nested XML tag hierarchy with skill name hints and exact offsets", () => {
    const body = {
      model: "claude-sonnet-4-6",
      system: [
        "Intro guidance for agent.\n",
        "<available_skills>",
        "  <skill>",
        "    <name>audit-workbench-corrector</name>",
        "    <description>Check corrector quality in real Pi sessions.</description>",
        "    <location>I:\\Programming\\NBHarness\\SKILL.md</location>",
        "  </skill>",
        "  <skill>",
        "    <name>benchmark-nbharness-ui-input</name>",
        "    <description>Measure UI input responsiveness.</description>",
        "  </skill>",
        "</available_skills>",
      ].join("\n"),
      messages: [{ role: "user", content: "Hi" }],
    };
    const parsed = parsePromptPayload(body, { wireFormatHint: "anthropic" });
    const sysHeadings = parsed.blocks[0]?.headings ?? [];
    expect(sysHeadings.length).toBe(3);
    expect(sysHeadings[0]?.xmlTagName).toBe("available_skills");
    expect(sysHeadings[0]?.depth).toBe(0);
    expect(sysHeadings[1]?.xmlTagName).toBe("skill");
    expect(sysHeadings[1]?.depth).toBe(1);
    expect(sysHeadings[1]?.title).toBe("<skill> · audit-workbench-corrector");
    expect(sysHeadings[2]?.xmlTagName).toBe("skill");
    expect(sysHeadings[2]?.depth).toBe(1);
    expect(sysHeadings[2]?.title).toBe("<skill> · benchmark-nbharness-ui-input");
  });

  test("persists multi-turn sessions as deduplicated .json.gz, trims old rawBodyJson, and round-trips losslessly", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    const bigSystem = [
      "# Workspace System Prompt",
      "## Architecture",
      "A".repeat(12_000),
      "<available_skills>",
      "  <skill>",
      "    <name>storage-compaction</name>",
      "    <description>Verify deduplicated gzip storage preserves headings and blocks.</description>",
      "  </skill>",
      "</available_skills>",
    ].join("\n");
    const tools = [
      { name: "read_file", description: "Read a file from disk", input_schema: { type: "object", properties: { path: { type: "string" } } } },
      { name: "run_cmd", description: "Execute a command", input_schema: { type: "object", properties: { cmd: { type: "string" } } } },
    ];

    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (let i = 1; i <= 10; i++) {
      messages.push({ role: "user", content: `Turn ${i} user question with context ${"U".repeat(1200)}` });
      captureSessionTurn({
        requestId: `dedup-req-${i}`,
        conversationId: "conv-dedup-gz",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        wireFormatHint: "anthropic",
        payloadSource: "outbound",
        body: {
          model: "claude-sonnet-4-6",
          tools,
          system: [{ type: "text", text: bigSystem, cache_control: { type: "ephemeral" } }],
          messages: [...messages],
        },
      });
      finalizeSessionTurn({
        requestId: `dedup-req-${i}`,
        status: 200,
        durationMs: 250,
        usage: { inputTokens: 2000 + i * 200, outputTokens: 100 },
      });
      messages.push({ role: "assistant", content: `Turn ${i} assistant answer ${"R".repeat(800)}` });
    }

    const sessDir = join(tempHome, "session-inspector", "sessions");
    const files = readdirSync(sessDir);
    expect(files).toEqual(["conv-dedup-gz.json.gz"]);
    const gzSize = statSync(join(sessDir, "conv-dedup-gz.json.gz")).size;
    // 10 turns with a 12 KB system prompt + cumulative messages would be >400 KB raw JSON;
    // deduplicated + gzipped must stay tiny (<20 KB).
    expect(gzSize).toBeLessThan(20 * 1024);

    // Reload from disk and verify 100% structured fidelity across all 10 turns
    resetSessionInspectorForTests();
    const detail = getCapturedSessionDetail("conv-dedup-gz");
    expect(detail?.turns.length).toBe(10);
    const turn1 = getCapturedSessionTurn("conv-dedup-gz", "dedup-req-1");
    const turn10 = getCapturedSessionTurn("conv-dedup-gz", "dedup-req-10");
    expect(turn1?.blocks[0]?.kind).toBe("tool-definitions");
    expect(turn1?.blocks[0]?.tools?.map(t => t.name)).toEqual(["read_file", "run_cmd"]);
    expect(turn1?.blocks[1]?.text).toBe(bigSystem);
    expect(turn1?.blocks[1]?.headings?.length).toBeGreaterThanOrEqual(3);
    expect(turn1?.blocks[1]?.headings?.[0]?.id).toBe(`${turn1?.blocks[1]?.id}-h-0`);
    // Older turns drop rawBodyJson while keeping full structured blocks; latest 3 turns keep rawBodyJson.
    expect(turn1?.rawBodyJson).toBeUndefined();
    expect(turn10?.rawBodyJson).toBeDefined();
    expect(turn10?.blocks[1]?.text).toBe(bigSystem);
    expect(turn10?.blocks.length).toBeGreaterThan(turn1!.blocks.length);
  });

  test("automatically migrates legacy uncompressed .json session files to .json.gz on load without losing turns", () => {
    const inspectorRoot = join(tempHome, "session-inspector");
    const sessDir = join(inspectorRoot, "sessions");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      join(inspectorRoot, "settings.json"),
      JSON.stringify({ enabled: true, persistToDisk: true, maxSessions: 40, maxTurnsPerSession: 120, maxDiskMb: 64, redactSecrets: true }),
      "utf8",
    );

    const parsed = parsePromptPayload({
      model: "claude-sonnet-4-6",
      system: "Legacy system prompt ".repeat(200),
      messages: [{ role: "user", content: "Legacy user message" }],
    }, { wireFormatHint: "anthropic" });

    const legacySession = {
      id: "legacy-conv-1",
      title: "Legacy user message",
      startedAt: Date.now() - 60_000,
      lastActivityAt: Date.now() - 10_000,
      turns: Array.from({ length: 5 }, (_, idx) => ({
        id: `legacy-turn-${idx + 1}`,
        turnNumber: idx + 1,
        timestamp: Date.now() - (5 - idx) * 1000,
        inFlight: idx === 4,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        wireFormat: "anthropic",
        payloadSource: "outbound",
        requestMetadata: parsed.requestMetadata,
        settingsSnapshot: parsed.settingsSnapshot,
        settingsFingerprint: parsed.settingsFingerprint,
        blocks: parsed.blocks,
        totalEstimatedTokens: parsed.totalEstimatedTokens,
        divergence: { status: idx === 0 ? "first" : "equal", sharedPrefixBlocks: parsed.blocks.length, parentTotalBlocks: parsed.blocks.length, overlapRatio: 1 },
        cacheCutoff: { cachedTokens: 0, confidence: "none", breakpointBlockIndices: [] },
        tree: { parentTurnId: idx === 0 ? null : `legacy-turn-${idx}`, branchId: "main", branchDepth: 0, isBranchPoint: false },
        rawBodyJson: JSON.stringify({ turn: idx + 1, pad: "X".repeat(20_000) }),
      })),
    };
    const legacyPath = join(sessDir, "legacy-conv-1.json");
    writeFileSync(legacyPath, JSON.stringify(legacySession), "utf8");
    const legacySize = statSync(legacyPath).size;

    resetSessionInspectorForTests();
    const list = listCapturedSessions();
    expect(list.length).toBe(1);
    expect(list[0]?.id).toBe("legacy-conv-1");
    expect(list[0]?.turnCount).toBe(5);
    expect(existsSync(legacyPath)).toBe(false);
    const gzPath = join(sessDir, "legacy-conv-1.json.gz");
    expect(existsSync(gzPath)).toBe(true);
    expect(statSync(gzPath).size).toBeLessThan(legacySize / 5);

    const turn5 = getCapturedSessionTurn("legacy-conv-1", "legacy-turn-5");
    expect(turn5?.inFlight).toBe(false);
    expect(turn5?.blocks[1]?.text).toBe("Legacy user message");
    // Turn 1 rawBodyJson trimmed on migration, turn 5 preserved
    expect(getCapturedSessionTurn("legacy-conv-1", "legacy-turn-1")?.rawBodyJson).toBeUndefined();
    expect(turn5?.rawBodyJson).toBeDefined();
  });

  test("keeps multiple multi-turn sessions under a tight maxDiskMb cap instead of evicting siblings", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true, maxDiskMb: 4, maxSessions: 50 });
    const sharedPrompt = "System policy rule ".repeat(500);
    for (let s = 1; s <= 12; s++) {
      for (let t = 1; t <= 8; t++) {
        captureSessionTurn({
          requestId: `multi-s${s}-t${t}`,
          conversationId: `multi-session-${s}`,
          provider: "openai",
          model: "gpt-5.4",
          wireFormatHint: "openai-responses",
          payloadSource: "outbound",
          body: {
            model: "gpt-5.4",
            instructions: sharedPrompt,
            input: Array.from({ length: t }, (_, k) => ({
              type: "message",
              role: "user",
              content: `Session ${s} turn ${k + 1} message body`,
            })),
          },
        });
      }
    }
    const state = getSessionInspectorSettingsState();
    expect(state.sessionCount).toBe(12);
    expect(state.storageBytes).toBeLessThan(4 * 1024 * 1024);
  });
});
