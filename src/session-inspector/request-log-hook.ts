/**
 * Thin request/response bridge for Session Inspector capture.
 * Keeps `src/server/request-log.ts` and transport dispatchers compact while
 * correlating outbound/inbound prompts and streaming/JSON model responses via `logCtx`.
 */
import { randomUUID } from "node:crypto";
import {
  attachSessionTurnResponse,
  captureSessionTurn,
  finalizeSessionTurn,
  isSessionInspectorEnabled,
  shouldRedactSessionInspectorSecrets,
} from "./store";
import {
  extractResponseIdFromJson,
  parseResponseJsonToBlocks,
  SseResponseAccumulator,
  type ResponseCaptureProtocol,
} from "./response-capture";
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
  sessionInspectorResponseWrapped?: boolean;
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

/**
 * Tap a client-facing LLM HTTP Response (SSE stream or JSON) to capture the model's
 * thinking, assistant text, and tool calls onto the turn recorded in `logCtx`.
 *
 * Returns `response` untouched in O(1) whenever Session Inspector is disabled or no turn
 * was captured for this request.
 */
export function wrapSessionInspectorResponse(
  logCtx: SessionInspectorLogContext,
  response: Response,
  protocol: ResponseCaptureProtocol,
): Response {
  const turnId = logCtx.sessionInspectorTurnId;
  if (
    !turnId
    || logCtx.sessionInspectorResponseWrapped
    || !isSessionInspectorEnabled()
    || response.status < 200
    || response.status >= 300
    || !response.body
  ) {
    return response;
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const redact = shouldRedactSessionInspectorSecrets();

  if (contentType.includes("application/json")) {
    logCtx.sessionInspectorResponseWrapped = true;
    try {
      const cloned = response.clone();
      void cloned.text().then(raw => {
        try {
          const parsed = JSON.parse(raw);
          const blocks = parseResponseJsonToBlocks(parsed, protocol, redact);
          const upstreamResponseId = extractResponseIdFromJson(parsed, protocol);
          if (blocks.length > 0 || upstreamResponseId) {
            attachSessionTurnResponse(turnId, blocks, upstreamResponseId);
          }
        } catch { /* ignore malformed JSON */ }
      }).catch(() => {});
    } catch { /* response body already locked/used */ }
    return response;
  }

  if (contentType.includes("text/event-stream")) {
    logCtx.sessionInspectorResponseWrapped = true;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const accumulator = new SseResponseAccumulator(protocol);
    let flushed = false;

    const flushAccumulated = () => {
      if (flushed) return;
      flushed = true;
      try {
        const tail = decoder.decode();
        if (tail) accumulator.push(tail);
        const blocks = accumulator.finish(redact);
        const upstreamResponseId = accumulator.getUpstreamResponseId();
        if (blocks.length > 0 || upstreamResponseId) {
          attachSessionTurnResponse(turnId, blocks, upstreamResponseId);
        }
      } catch { /* capture must never disrupt stream */ }
    };

    const tapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            flushAccumulated();
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
            try {
              accumulator.push(decoder.decode(value, { stream: true }));
            } catch { /* diagnostics only */ }
          }
        } catch (err) {
          flushAccumulated();
          controller.error(err);
        }
      },
      cancel(reason) {
        flushAccumulated();
        return reader.cancel(reason);
      },
    });

    return new Response(tapped, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  return response;
}
