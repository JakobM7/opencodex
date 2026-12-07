/**
 * Server-side thread / incremental delta reconstruction for Session Inspector.
 *
 * Modern clients such as Claude Code (`anthropic-beta: message-threads-2026-08-12`,
 * `body.thread = { type: "continue", previous_message_id }`) and OpenAI Responses
 * (`body.previous_response_id`) omit previously sent tools, system prompts, and prior
 * messages on continuation turns because the upstream server holds thread state.
 *
 * This module:
 * 1. Normalizes volatile per-turn billing headers (`x-anthropic-billing-header: ...`)
 *    so changing `cch=` hashes never masquerade as system-prompt cache breaks.
 * 2. Reconstructs the full effective wire-ordered context for delta turns from the
 *    parent turn's blocks + captured model response blocks, resolving tool-result names
 *    from prior tool calls while tagging inherited vs newly sent delta blocks.
 */
import { computeCacheCutoff, placeTurnInTree } from "./analyzer";
import {
  ANTHROPIC_BILLING_HEADER_HASH,
  isAnthropicBillingHeaderText,
} from "./parser";
import type {
  CapturedTurn,
  PromptBlock,
  PromptBlockSection,
  TurnContinuationMetadata,
  WireFormat,
} from "./types";

function isRec(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isVolatileBillingBlock(block: PromptBlock): boolean {
  return Boolean(block.volatileHeader)
    || (block.section === "system" && isAnthropicBillingHeaderText(block.text));
}

export function hasMessageThreadsBeta(requestMetadata: Record<string, unknown> | undefined): boolean {
  if (!requestMetadata) return false;
  const headers = isRec(requestMetadata._headers) ? requestMetadata._headers : null;
  const beta = typeof headers?.["anthropic-beta"] === "string" ? headers["anthropic-beta"] : "";
  return beta.toLowerCase().includes("message-threads");
}

function readThreadDirective(requestMetadata: Record<string, unknown> | undefined): {
  type?: string;
  previousMessageId?: string;
} {
  if (!requestMetadata) return {};
  const thread = isRec(requestMetadata.thread) ? requestMetadata.thread : null;
  if (!thread) return {};
  const type = typeof thread.type === "string" ? thread.type.trim().toLowerCase() : undefined;
  const previousMessageId = typeof thread.previous_message_id === "string" && thread.previous_message_id.trim()
    ? thread.previous_message_id.trim()
    : undefined;
  return { ...(type ? { type } : {}), ...(previousMessageId ? { previousMessageId } : {}) };
}

/**
 * Normalize `x-anthropic-billing-header:` blocks on legacy or un-normalized turns so they
 * get a stable `contentHash`, `volatileHeader: true`, clean `"Billing Header"` label, and
 * non-shifted numbering on the real system prompt blocks.
 */
export function normalizeBillingHeaderBlocks(blocks: PromptBlock[]): { blocks: PromptBlock[]; changed: boolean } {
  let hasBilling = false;
  let changed = false;
  for (const b of blocks) {
    if (isVolatileBillingBlock(b)) {
      hasBilling = true;
      if (!b.volatileHeader || b.label !== "Billing Header" || b.contentHash !== ANTHROPIC_BILLING_HEADER_HASH) {
        changed = true;
      }
    }
  }
  if (!hasBilling) return { blocks, changed: false };

  const realSysBlocks = blocks.filter(b => b.section === "system" && !isVolatileBillingBlock(b));
  const realSysCount = realSysBlocks.length;
  let realSysIdx = 0;

  const updated = blocks.map(b => {
    if (isVolatileBillingBlock(b)) {
      if (b.volatileHeader && b.label === "Billing Header" && b.contentHash === ANTHROPIC_BILLING_HEADER_HASH) {
        return b;
      }
      changed = true;
      return {
        ...b,
        label: "Billing Header",
        contentHash: ANTHROPIC_BILLING_HEADER_HASH,
        volatileHeader: true,
      };
    }
    if (b.section === "system") {
      const expectedLabel = realSysCount > 1 ? `System #${++realSysIdx}` : "System";
      if (b.label !== expectedLabel && /^System(?:\s+#\d+)?$/.test(b.label)) {
        changed = true;
        return { ...b, label: expectedLabel };
      }
      return b;
    }
    return b;
  });

  return { blocks: changed ? updated : blocks, changed };
}

function parentHasSubstantiveContext(parent: CapturedTurn | undefined): boolean {
  if (!parent) return false;
  const hasTools = parent.blocks.some(b => b.section === "tools");
  const hasRealSystem = parent.blocks.some(
    b => (b.section === "system" || b.section === "instructions") && !isVolatileBillingBlock(b),
  );
  const messageCount = parent.blocks.filter(b => b.section === "messages").length;
  return hasTools || hasRealSystem || messageCount >= 2;
}

/**
 * Detect whether an Anthropic turn without an explicit `thread` body field (for example an
 * already-persisted turn whose `rawBodyJson` was trimmed) is a server-side thread delta turn.
 */
export function isInferredAnthropicDeltaTurn(input: {
  wireFormat: WireFormat;
  blocks: readonly PromptBlock[];
  requestMetadata?: Record<string, unknown>;
  parentTurn?: CapturedTurn;
}): boolean {
  if (input.wireFormat !== "anthropic" || !parentHasSubstantiveContext(input.parentTurn)) {
    return false;
  }
  const directive = readThreadDirective(input.requestMetadata);
  if (directive.type === "create") return false;
  if (directive.type === "continue") return true;

  const hasTools = input.blocks.some(b => b.section === "tools");
  if (hasTools) return false;
  const hasRealSystem = input.blocks.some(b => b.section === "system" && !isVolatileBillingBlock(b));
  if (hasRealSystem) return false;
  const msgBlocks = input.blocks.filter(b => b.section === "messages");
  if (msgBlocks.length === 0) return false;

  if (hasMessageThreadsBeta(input.requestMetadata)) return true;

  // Fallback for delta turns with orphan tool_result at the very start of messages
  const hasBilling = input.blocks.some(isVolatileBillingBlock);
  const startsWithOrphanToolResult = msgBlocks[0]?.kind === "tool-result";
  return hasBilling && startsWithOrphanToolResult;
}

function cloneWithInherited(block: PromptBlock, overrides?: Partial<PromptBlock>): PromptBlock {
  const { cacheControl: _dropStaleBp, ...rest } = block;
  return {
    ...rest,
    ...overrides,
    inheritedFromThread: true,
  };
}

function responseBlocksAlreadyInDelta(
  responseBlocks: readonly PromptBlock[],
  deltaMessages: readonly PromptBlock[],
): boolean {
  if (responseBlocks.length === 0 || deltaMessages.length === 0) return false;
  const firstResp = responseBlocks[0]!;
  const firstDelta = deltaMessages[0]!;
  if (firstResp.kind !== firstDelta.kind) return false;
  if (firstResp.contentHash === firstDelta.contentHash) return true;
  if (firstResp.toolCallId && firstResp.toolCallId === firstDelta.toolCallId) return true;
  const a = (firstResp.text ?? "").trim();
  const b = (firstDelta.text ?? "").trim();
  return a.length > 0 && a === b;
}

function reindexBlocks(rawBlocks: PromptBlock[]): {
  blocks: PromptBlock[];
  totalEstimatedTokens: number;
  breakpointBlockIndices: number[];
} {
  const sectionCounters: Record<PromptBlockSection, number> = {
    tools: 0,
    system: 0,
    instructions: 0,
    messages: 0,
    response: 0,
  };
  let cumulative = 0;
  const breakpointBlockIndices: number[] = [];

  const blocks: PromptBlock[] = rawBlocks.map((block, index) => {
    const id = `blk-${index}`;
    const sectionIndex = sectionCounters[block.section]++;
    cumulative += block.estimatedTokens;
    if (block.cacheControl) breakpointBlockIndices.push(index);
    const headings = block.headings?.length
      ? block.headings.map((h, hIdx) => ({ ...h, id: `${id}-h-${hIdx}` }))
      : undefined;
    return {
      ...block,
      id,
      index,
      sectionIndex,
      ...(headings ? { headings } : {}),
      cumulativeEstimatedTokens: cumulative,
    };
  });

  return { blocks, totalEstimatedTokens: cumulative, breakpointBlockIndices };
}

export interface ReconstructedThreadResult {
  blocks: PromptBlock[];
  totalEstimatedTokens: number;
  breakpointBlockIndices: number[];
  continuation: TurnContinuationMetadata;
}

/**
 * Reconstruct the full wire-ordered prompt blocks for a server-side thread continuation turn
 * by combining `parentTurn.blocks` + `parentTurn.responseBlocks` with the newly sent `deltaBlocks`.
 */
export function reconstructThreadContinuation(input: {
  parentTurn: CapturedTurn;
  deltaBlocks: PromptBlock[];
  wireFormat: WireFormat;
  mode: TurnContinuationMetadata["mode"];
  previousResponseId?: string;
}): ReconstructedThreadResult {
  const parentNorm = normalizeBillingHeaderBlocks(input.parentTurn.blocks).blocks;
  const deltaNorm = normalizeBillingHeaderBlocks(input.deltaBlocks).blocks;

  // 1. Tools section
  const deltaTools = deltaNorm.filter(b => b.section === "tools");
  const parentTools = parentNorm.filter(b => b.section === "tools");
  const mergedTools = deltaTools.length > 0
    ? deltaTools
    : parentTools.map(b => cloneWithInherited(b));

  // 2. System / instructions section (separating volatile billing header from real system prompt)
  const deltaBilling = deltaNorm.filter(isVolatileBillingBlock);
  const parentBilling = parentNorm.filter(isVolatileBillingBlock);
  const mergedBilling = deltaBilling.length > 0
    ? deltaBilling
    : parentBilling.map(b => cloneWithInherited(b));

  const deltaRealSys = deltaNorm.filter(
    b => (b.section === "system" || b.section === "instructions") && !isVolatileBillingBlock(b),
  );
  const parentRealSys = parentNorm.filter(
    b => (b.section === "system" || b.section === "instructions") && !isVolatileBillingBlock(b),
  );

  let mergedRealSys: PromptBlock[];
  if (input.mode === "openai-previous-response" && deltaRealSys.length > 0) {
    mergedRealSys = deltaRealSys;
  } else if (deltaRealSys.length === 0) {
    mergedRealSys = parentRealSys.map(b => cloneWithInherited(b));
  } else if (parentRealSys.length > 0 && deltaRealSys[0]!.contentHash === parentRealSys[0]!.contentHash) {
    mergedRealSys = deltaRealSys;
  } else {
    mergedRealSys = [
      ...parentRealSys.map(b => cloneWithInherited(b)),
      ...deltaRealSys,
    ];
  }

  // 3. Messages section: parent messages + parent assistant responseBlocks + new delta messages
  const parentMessages = parentNorm
    .filter(b => b.section === "messages")
    .map(b => cloneWithInherited(b));
  const deltaMessagesRaw = deltaNorm.filter(b => b.section === "messages");

  const parentResp = input.parentTurn.responseBlocks ?? [];
  const inheritedResp: PromptBlock[] = responseBlocksAlreadyInDelta(parentResp, deltaMessagesRaw)
    ? []
    : parentResp.map(rb => cloneWithInherited(rb, { section: "messages" }));

  // Build toolCallId -> toolName map from all inherited tool-calls so delta tool_results resolve real tool names!
  const toolCallNames = new Map<string, string>();
  for (const b of [...parentMessages, ...inheritedResp, ...deltaMessagesRaw]) {
    if (b.kind === "tool-call" && b.toolCallId && b.toolName) {
      toolCallNames.set(b.toolCallId, b.toolName);
    }
  }

  const deltaMessages = deltaMessagesRaw.map(b => {
    if (b.kind === "tool-result" && b.toolCallId && (!b.toolName || b.toolName === "tool")) {
      const resolved = toolCallNames.get(b.toolCallId);
      if (resolved) {
        return {
          ...b,
          toolName: resolved,
          label: `Tool Result: ${resolved}`,
        };
      }
    }
    return b;
  });

  const mergedMessages = [...parentMessages, ...inheritedResp, ...deltaMessages];

  // Assemble in exact wire order
  const ordered = input.wireFormat === "openai-responses"
    ? [...mergedBilling, ...mergedRealSys, ...mergedTools, ...mergedMessages]
    : [...mergedTools, ...mergedBilling, ...mergedRealSys, ...mergedMessages];

  const { blocks, totalEstimatedTokens, breakpointBlockIndices } = reindexBlocks(ordered);
  const inheritedBlockCount = blocks.filter(b => b.inheritedFromThread).length;
  const deltaBlockCount = blocks.filter(b => !b.inheritedFromThread && !b.volatileHeader).length;

  return {
    blocks,
    totalEstimatedTokens,
    breakpointBlockIndices,
    continuation: {
      mode: input.mode,
      ...(input.previousResponseId ? { previousResponseId: input.previousResponseId } : {}),
      inheritedBlockCount,
      deltaBlockCount,
    },
  };
}

/**
 * Idempotent repair pass run on disk load to upgrade previously captured sessions that
 * contained un-normalized `x-anthropic-billing-header` blocks or unreconstructed Anthropic
 * `message-threads` / OpenAI `previous_response_id` delta turns.
 */
export function repairSessionThreadContinuations(turns: CapturedTurn[]): boolean {
  if (turns.length === 0) return false;
  let changed = false;
  const byUpstreamId = new Map<string, CapturedTurn>();

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    if (turn.upstreamResponseId) byUpstreamId.set(turn.upstreamResponseId, turn);

    const norm = normalizeBillingHeaderBlocks(turn.blocks);
    if (norm.changed) {
      turn.blocks = norm.blocks;
      changed = true;
    }

    if (i > 0 && !turn.continuation) {
      const prevTurn = turns[i - 1]!;
      const directive = readThreadDirective(turn.requestMetadata);
      const prevRespId = typeof turn.requestMetadata.previous_response_id === "string"
        ? turn.requestMetadata.previous_response_id.trim()
        : undefined;

      let mode: TurnContinuationMetadata["mode"] | null = null;
      let linkId: string | undefined;

      if (turn.wireFormat === "anthropic" && directive.type === "continue") {
        mode = "anthropic-thread";
        linkId = directive.previousMessageId;
      } else if (turn.wireFormat === "openai-responses" && prevRespId) {
        mode = "openai-previous-response";
        linkId = prevRespId;
      } else if (isInferredAnthropicDeltaTurn({
        wireFormat: turn.wireFormat,
        blocks: turn.blocks,
        requestMetadata: turn.requestMetadata,
        parentTurn: prevTurn,
      })) {
        mode = "inferred-delta";
      }

      if (mode) {
        const parent = (linkId ? byUpstreamId.get(linkId) : undefined) ?? prevTurn;
        const reconstructed = reconstructThreadContinuation({
          parentTurn: parent,
          deltaBlocks: turn.blocks,
          wireFormat: turn.wireFormat,
          mode,
          previousResponseId: linkId,
        });
        turn.blocks = reconstructed.blocks;
        turn.totalEstimatedTokens = reconstructed.totalEstimatedTokens;
        turn.continuation = reconstructed.continuation;
        turn.cacheCutoff = computeCacheCutoff({
          blocks: turn.blocks,
          totalEstimatedTokens: turn.totalEstimatedTokens,
          usage: turn.usage,
          automaticCacheControl: turn.cacheCutoff.automaticCacheControl,
          breakpointBlockIndices: reconstructed.breakpointBlockIndices,
        });
        changed = true;
      }
    }
  }

  if (changed) {
    // Recompute divergence, tree placement, and cache cutoffs across the repaired session
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i]!;
      const prior = turns.slice(0, i);
      const { tree, divergence } = placeTurnInTree(prior, {
        blocks: turn.blocks,
        settingsSnapshot: turn.settingsSnapshot,
        settingsFingerprint: turn.settingsFingerprint,
      });
      turn.tree = tree;
      turn.divergence = divergence;
      const bpIndices = turn.blocks.filter(b => Boolean(b.cacheControl)).map(b => b.index);
      turn.cacheCutoff = computeCacheCutoff({
        blocks: turn.blocks,
        totalEstimatedTokens: turn.totalEstimatedTokens,
        usage: turn.usage,
        automaticCacheControl: turn.cacheCutoff.automaticCacheControl,
        breakpointBlockIndices: bpIndices,
      });
    }
  }

  return changed;
}
