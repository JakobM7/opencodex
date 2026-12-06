/**
 * Thin request-log bridge for Session Inspector capture.
 * Keeps `src/server/request-log.ts` and transport dispatchers compact while
 * correlating outbound/inbound captures to `writeFinalRequestLog` via `logCtx`.
 */
import { randomUUID } from "node:crypto";
import { captureSessionTurn, finalizeSessionTurn, isSessionInspectorEnabled } from "./store";
import type { CapturedTurnUsage } from "./types";

export interface SessionInspectorLogContext {
  provider: string;
  model: string;
  requestedModel?: string;
  client?: string;
  inboundProtocol?: string;
  conversationId?: string;
  firstOutputMs?: number;
  sessionInspectorTurnId?: string;
}

export function recordSessionInspectorPayload(
  logCtx: SessionInspectorLogContext,
  input: {
    body: unknown;
    headers?: HeadersInit;
    endpointUrl?: string;
    provider?: string;
    model?: string;
    wireFormatHint?: string;
    payloadSource: "outbound" | "inbound-fallback";
  },
): void {
  if (!isSessionInspectorEnabled()) return;
  const turnId = (logCtx.sessionInspectorTurnId ??= randomUUID());
  captureSessionTurn({
    requestId: turnId,
    ...(logCtx.conversationId ? { conversationId: logCtx.conversationId } : {}),
    provider: input.provider ?? logCtx.provider,
    model: input.model ?? logCtx.model,
    ...(logCtx.client ? { client: logCtx.client } : {}),
    ...(logCtx.inboundProtocol ? { inboundProtocol: logCtx.inboundProtocol } : {}),
    ...(input.wireFormatHint ? { wireFormatHint: input.wireFormatHint } : {}),
    payloadSource: input.payloadSource,
    ...(input.endpointUrl ? { endpointUrl: input.endpointUrl } : {}),
    ...(input.headers ? { headers: input.headers } : {}),
    body: input.body,
  });
}

export function finalizeSessionInspectorLog(
  logCtx: SessionInspectorLogContext,
  input: {
    isCombo: boolean;
    status: number;
    durationMs: number;
    usage?: CapturedTurnUsage;
  },
): void {
  if (!logCtx.sessionInspectorTurnId) return;
  finalizeSessionTurn({
    requestId: logCtx.sessionInspectorTurnId,
    ...(logCtx.conversationId ? { conversationId: logCtx.conversationId } : {}),
    provider: input.isCombo ? "combo" : logCtx.provider,
    model: input.isCombo ? (logCtx.requestedModel ?? logCtx.model) : logCtx.model,
    ...(logCtx.client ? { client: logCtx.client } : {}),
    status: input.status,
    durationMs: input.durationMs,
    ...(logCtx.firstOutputMs !== undefined ? { firstOutputMs: logCtx.firstOutputMs } : {}),
    ...(input.usage ? { usage: input.usage } : {}),
  });
}
