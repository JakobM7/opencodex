import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { resolveAppHashChange } from "../src/app-routing";
import { MarkdownBlockBody } from "../src/components/session-inspector/MarkdownBlockBody";
import Sessions from "../src/pages/Sessions";

const globals = ["document", "window", "navigator", "localStorage", "HTMLElement", "Node", "Element", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
let root: Root | null = null;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    HTMLElement: { configurable: true, value: testWindow.HTMLElement },
    Node: { configurable: true, value: testWindow.Node },
    Element: { configurable: true, value: testWindow.Element },
  });
  testWindow.localStorage.setItem("ocx-lang", "en");
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  if (root) {
    await act(async () => { root!.unmount(); });
    root = null;
  }
  globalThis.fetch = originalFetch;
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
});

describe("Sessions page", () => {
  test("lists sessions and opens the 3-column inspector with tree, divergence banner, cache cutoff, and outline", async () => {
    const settings = {
      settings: { enabled: true, persistToDisk: true, maxSessions: 40, maxTurnsPerSession: 120, maxDiskMb: 64, redactSecrets: true },
      effectiveEnabled: true,
      envForced: false,
      sessionCount: 1,
      activeSessionCount: 1,
      storageBytes: 4096,
    };
    const summary = {
      id: "sess-demo-1",
      title: "Explain prompt caching",
      client: "claude-code",
      providers: ["anthropic"],
      models: ["claude-sonnet-4-6"],
      wireFormats: ["anthropic"],
      startedAt: Date.now() - 20_000,
      lastActivityAt: Date.now() - 2_000,
      active: true,
      inFlightCount: 0,
      turnCount: 2,
      branchCount: 1,
      cacheBreakCount: 1,
      latestInputTokens: 4000,
      totalInputTokens: 6000,
      totalCacheReadTokens: 2000,
      totalCacheWriteTokens: 1000,
      avgCacheHitRate: 0.5,
    };
    const turn2 = {
      id: "turn-2",
      turnNumber: 2,
      timestamp: Date.now() - 2_000,
      inFlight: false,
      status: 200,
      durationMs: 1500,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      wireFormat: "anthropic",
      payloadSource: "outbound",
      usage: { inputTokens: 4000, outputTokens: 200, cacheReadInputTokens: 2000 },
      requestMetadata: { max_tokens: 4096 },
      settingsSnapshot: { model: "claude-sonnet-4-6" },
      settingsFingerprint: "abc123",
      totalEstimatedTokens: 4000,
      blocks: [
        {
          id: "blk-0",
          index: 0,
          section: "system",
          sectionIndex: 0,
          kind: "system",
          label: "System",
          text: "# Working principles\n\nFollow tests.",
          preview: "Working principles",
          headings: [{ id: "blk-0-h-0", level: 1, title: "Working principles", charOffset: 0, estimatedTokens: 2000 }],
          cacheControl: { type: "ephemeral", ttl: "5m" },
          estimatedTokens: 2000,
          cumulativeEstimatedTokens: 2000,
          contentHash: "h1",
          wireHash: "w1",
        },
        {
          id: "blk-1",
          index: 1,
          section: "messages",
          sectionIndex: 0,
          kind: "user",
          label: "User",
          text: "Explain prompt caching",
          preview: "Explain prompt caching",
          estimatedTokens: 2000,
          cumulativeEstimatedTokens: 4000,
          contentHash: "h2",
          wireHash: "w2",
        },
      ],
      divergence: {
        status: "diverged",
        parentTurnId: "turn-1",
        parentTurnNumber: 1,
        firstDivergentBlockIndex: 0,
        firstDivergentSection: "system",
        firstDivergentLabel: "System",
        reason: "system-changed",
        sharedPrefixBlocks: 0,
        parentTotalBlocks: 2,
        overlapRatio: 0,
      },
      cacheCutoff: {
        cachedTokens: 2000,
        totalInputTokens: 4000,
        hitRate: 0.5,
        estimatedCutoffBlockIndex: 0,
        estimatedCutoffPercentInBlock: 100,
        confidence: "reported",
        breakpointBlockIndices: [0],
      },
      tree: { parentTurnId: "turn-1", branchId: "main", branchDepth: 0, isBranchPoint: false },
    };

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/session-inspector/sessions/sess-demo-1")) {
        return new Response(JSON.stringify({
          summary,
          turns: [
            {
              id: "turn-1", turnNumber: 1, timestamp: Date.now() - 20_000, inFlight: false, status: 200,
              provider: "anthropic", model: "claude-sonnet-4-6", wireFormat: "anthropic", blockCount: 2,
              totalEstimatedTokens: 2000, breakpointCount: 1, automaticCache: false,
              divergence: { status: "first", sharedPrefixBlocks: 0, parentTotalBlocks: 0, overlapRatio: 1 },
              tree: { parentTurnId: null, branchId: "main", branchDepth: 0, isBranchPoint: false },
            },
            {
              id: "turn-2", turnNumber: 2, timestamp: Date.now() - 2_000, inFlight: false, status: 200,
              provider: "anthropic", model: "claude-sonnet-4-6", wireFormat: "anthropic", blockCount: 2,
              totalEstimatedTokens: 4000, inputTokens: 4000, cachedTokens: 2000, cacheHitRate: 0.5,
              breakpointCount: 1, automaticCache: false, divergence: turn2.divergence, tree: turn2.tree,
            },
          ],
          selectedTurn: turn2,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ generatedAt: Date.now(), settings, sessions: [summary] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(<LanguageProvider><Sessions apiBase="http://127.0.0.1:10101" /></LanguageProvider>);
    });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });

    expect(host.textContent).toContain("Explain prompt caching");
    expect(host.textContent).toContain("1 breaks");

    // Click session row to open the 3-column inspector
    const sessionBtn = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Explain prompt caching"));
    expect(sessionBtn).toBeDefined();
    await act(async () => { sessionBtn!.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });

    // Verify all 3 columns: Tree, Prompt Inspector (with divergence + cutoff), and Right Outline!
    expect(host.querySelector(".si-col-tree")).not.toBeNull();
    expect(host.querySelector(".si-col-main")).not.toBeNull();
    expect(host.querySelector(".si-col-outline")).not.toBeNull();
    expect(host.querySelector(".si-divergence-banner")?.textContent).toContain("Cache prefix diverged");
    expect(host.querySelector(".si-cutoff-line")?.textContent).toContain("2000");
    expect(host.querySelector(".si-col-outline")?.textContent).toContain("Working principles");
  });

  test("renders blockquotes, GFM tables, syntax-highlighted code blocks, and color-paired XML tags with toggleable formatting", async () => {
    const sample = [
      "> - sdfsdf",
      "> **test**",
      "",
      "| Tool | Status |",
      "| --- | ---: |",
      "| `bash` | **ready** |",
      "",
      "For example:",
      "",
      "```js",
      "const command = [",
      '  "pwd",',
      '].join("\\n");',
      "const result = await tools.bash({ command });",
      "```",
      "",
      "<skill>",
      "  <name>audit-workbench-corrector</name>",
      "  <description>NBHarness Workbench&apos;s automatic corrector.</description>",
      "  <location>I:\\Programming\\NBHarness\\SKILL.md</location>",
      "</skill>",
    ].join("\n");

    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <MarkdownBlockBody
          text={sample}
          formatting={{ markdown: true, syntaxHighlight: true, xmlTags: true }}
        />,
      );
    });

    // Blockquote contains nested list item + bold text
    const quote = host.querySelector("blockquote.si-md-quote");
    expect(quote).not.toBeNull();
    expect(quote?.querySelector("ul li")?.textContent).toContain("sdfsdf");
    expect(quote?.querySelector("strong")?.textContent).toBe("test");

    // GFM table renders header & aligned cells with inline markdown
    const table = host.querySelector("table.si-md-table");
    expect(table).not.toBeNull();
    expect(table?.querySelectorAll("thead th").length).toBe(2);
    expect(table?.querySelector("tbody td code")?.textContent).toBe("bash");
    expect(table?.querySelector("tbody td strong")?.textContent).toBe("ready");

    // Syntax-highlighted JS code block
    const pre = host.querySelector("pre.si-md-pre");
    expect(pre?.querySelector(".si-md-lang")?.textContent).toBe("js");
    expect(pre?.querySelector(".si-tok-kw")?.textContent).toBe("const");
    expect(pre?.querySelector(".si-tok-str")?.textContent).toBe('"pwd"');

    // Paired XML tags share one color class and decode &apos;
    const skillBlock = host.querySelector(".si-xml-block");
    expect(skillBlock).not.toBeNull();
    expect(skillBlock?.querySelector(".si-xml-block-head .si-xml-tag-label")?.textContent).toBe("<skill>");
    expect(skillBlock?.querySelector(".si-xml-block-foot .si-xml-tag-label")?.textContent).toBe("</skill>");
    const pairRows = [...(skillBlock?.querySelectorAll(".si-xml-pair-row") ?? [])];
    expect(pairRows.length).toBe(3);
    expect(pairRows[1]?.textContent).toContain("NBHarness Workbench's automatic corrector.");

    // Disabling all formatting switches to raw verbatim text
    await act(async () => {
      root!.render(
        <MarkdownBlockBody
          text={sample}
          formatting={{ markdown: false, syntaxHighlight: false, xmlTags: false }}
        />,
      );
    });
    expect(host.querySelector("pre.si-raw-text")).not.toBeNull();
    expect(host.querySelector("blockquote")).toBeNull();
    expect(host.querySelector(".si-xml-block")).toBeNull();
    expect(host.textContent).toContain("&apos;");
  });

  test("preserves #sessions?session=<id> deep-link query in app routing", () => {
    const resolved = resolveAppHashChange("sessions?session=conv-123");
    expect(resolved.page).toBe("sessions");
    expect(resolved.replaceTo).toBeNull();
  });
});
