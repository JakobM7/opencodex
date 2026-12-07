/**
 * Opt-in local Session Inspector store, persistent settings, and request capture hooks.
 *
 * Privacy & performance boundary:
 * - Default OFF. When disabled, `isSessionInspectorEnabled()` returns a cached boolean
 *   in O(1) without parsing bodies, allocating drafts, or touching disk.
 * - Opt-in persistent settings live in `OPENCODEX_HOME/session-inspector/settings.json`
 *   (0o600 in 0o700 dir) so enabling capture on the dashboard persists across restarts
 *   without touching `config.json`.
 * - Captured sessions live in memory and (when `persistToDisk` is enabled) under
 *   `OPENCODEX_HOME/session-inspector/sessions/<sessionId>.json` (0o600), bounded by
 *   `maxSessions`, `maxTurnsPerSession`, and `maxDiskMb`.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { redactSecretString } from "../lib/redact";
import { computeCacheCutoff, placeTurnInTree } from "./analyzer";
import { parsePromptPayload } from "./parser";
import {
  DEFAULT_SESSION_INSPECTOR_SETTINGS,
  type CapturedTurn,
  type CapturedTurnSummary,
  type CapturedTurnUsage,
  type SessionDetailResponse,
  type SessionInspectorSettings,
  type SessionInspectorSettingsState,
  type SessionSummary,
  type WireFormat,
} from "./types";

const SESSION_INSPECTOR_ENV = "OPENCODEX_SESSION_INSPECTOR";
const ACTIVE_WINDOW_MS = 5 * 60 * 1000;
const FALLBACK_SESSION_WINDOW_MS = 30 * 60 * 1000;
const MAX_RAW_BODY_JSON_CHARS = 512 * 1024;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

interface StoredSession {
  id: string;
  conversationId?: string;
  title: string;
  client?: string;
  startedAt: number;
  lastActivityAt: number;
  turns: CapturedTurn[];
}

interface PendingTurnCapture {
  requestId: string;
  sessionId: string;
  turnId: string;
}

// Per-OPENCODEX_HOME state cache so switching OPENCODEX_HOME in tests stays completely isolated.
let loadedConfigDir: string | null = null;
let cachedSettings: SessionInspectorSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };
const sessions = new Map<string, StoredSession>();
const pendingByRequestId = new Map<string, PendingTurnCapture>();
const turnSessionIndex = new Map<string, string>();
const fallbackSessionIndex = new Map<string, { sessionId: string; lastSeenAt: number }>();

function inspectorDir(): string {
  return join(getConfigDir(), "session-inspector");
}

function settingsPath(): string {
  return join(inspectorDir(), "settings.json");
}

function sessionsDir(): string {
  return join(inspectorDir(), "sessions");
}

function safeSessionFilename(id: string): string {
  const safe = SAFE_ID_RE.test(id) ? id : createHash("sha256").update(id).digest("hex").slice(0, 32);
  return `${safe}.json`;
}

function ensureDirs(): void {
  const cfgDir = getConfigDir();
  const root = inspectorDir();
  const sessDir = sessionsDir();
  recordOwnedConfigPath(cfgDir, root);
  mkdirSync(sessDir, { recursive: true, mode: 0o700 });
  try { chmodSync(root, 0o700); } catch { /* best-effort */ }
  try { chmodSync(sessDir, 0o700); } catch { /* best-effort */ }
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const data = JSON.stringify(payload);
  writeFileSync(tmpPath, data, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch { /* best-effort */ }
  renameSync(tmpPath, filePath);
  try { chmodSync(filePath, 0o600); } catch { /* best-effort */ }
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeSessionInspectorSettings(
  raw: unknown,
  base: SessionInspectorSettings = DEFAULT_SESSION_INSPECTOR_SETTINGS,
): SessionInspectorSettings {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return {
    enabled: typeof rec.enabled === "boolean" ? rec.enabled : base.enabled,
    persistToDisk: typeof rec.persistToDisk === "boolean" ? rec.persistToDisk : base.persistToDisk,
    maxSessions: clampInt(rec.maxSessions, base.maxSessions, 5, 200),
    maxTurnsPerSession: clampInt(rec.maxTurnsPerSession, base.maxTurnsPerSession, 10, 500),
    maxDiskMb: clampInt(rec.maxDiskMb, base.maxDiskMb, 4, 512),
    redactSecrets: typeof rec.redactSecrets === "boolean" ? rec.redactSecrets : base.redactSecrets,
  };
}

function loadFromDiskIfNeeded(): void {
  const currentDir = getConfigDir();
  if (loadedConfigDir === currentDir) return;
  loadedConfigDir = currentDir;
  sessions.clear();
  pendingByRequestId.clear();
  fallbackSessionIndex.clear();
  cachedSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };

  try {
    const sPath = settingsPath();
    if (existsSync(sPath)) {
      const parsed = JSON.parse(readFileSync(sPath, "utf8")) as unknown;
      cachedSettings = normalizeSessionInspectorSettings(parsed, DEFAULT_SESSION_INSPECTOR_SETTINGS);
    }
  } catch {
    cachedSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };
  }

  try {
    const dir = sessionsDir();
    if (existsSync(dir)) {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(dir, file), "utf8")) as StoredSession;
          if (parsed && typeof parsed.id === "string" && Array.isArray(parsed.turns)) {
            // Any turn persisted from a prior process cannot still be in-flight.
            for (const turn of parsed.turns) {
              if (turn.inFlight) turn.inFlight = false;
            }
            sessions.set(parsed.id, parsed);
          }
        } catch {
          /* ignore corrupt session file */
        }
      }
    }
  } catch {
    /* ignore missing dir */
  }
}

export function isSessionInspectorEnvForced(): boolean {
  return process.env[SESSION_INSPECTOR_ENV] === "1";
}

export function isSessionInspectorEnabled(): boolean {
  loadFromDiskIfNeeded();
  return isSessionInspectorEnvForced() || cachedSettings.enabled;
}

export function getSessionInspectorSettings(): SessionInspectorSettings {
  loadFromDiskIfNeeded();
  return { ...cachedSettings };
}

function measureStorageBytes(): number {
  let total = 0;
  try {
    const dir = sessionsDir();
    if (!existsSync(dir)) return 0;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try { total += statSync(join(dir, file)).size; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return total;
}

export function getSessionInspectorSettingsState(): SessionInspectorSettingsState {
  loadFromDiskIfNeeded();
  const now = Date.now();
  let activeSessionCount = 0;
  for (const s of sessions.values()) {
    if (isSessionActive(s, now)) activeSessionCount++;
  }
  return {
    settings: { ...cachedSettings },
    effectiveEnabled: isSessionInspectorEnabled(),
    envForced: isSessionInspectorEnvForced(),
    sessionCount: sessions.size,
    activeSessionCount,
    storageBytes: measureStorageBytes(),
  };
}

export function updateSessionInspectorSettings(patch: Partial<SessionInspectorSettings>): SessionInspectorSettingsState {
  loadFromDiskIfNeeded();
  cachedSettings = normalizeSessionInspectorSettings(patch, cachedSettings);
  try {
    ensureDirs();
    atomicWriteJson(settingsPath(), cachedSettings);
  } catch {
    /* best-effort persistence */
  }
  enforceRetention();
  return getSessionInspectorSettingsState();
}

function removeSessionDiskFile(sessionId: string): void {
  try {
    const file = join(sessionsDir(), safeSessionFilename(sessionId));
    if (existsSync(file)) unlinkSync(file);
  } catch { /* ignore */ }
}

function persistSession(session: StoredSession): void {
  if (!cachedSettings.persistToDisk) return;
  try {
    ensureDirs();
    atomicWriteJson(join(sessionsDir(), safeSessionFilename(session.id)), session);
  } catch {
    /* persistence must never break request path */
  }
}

function enforceRetention(): void {
  const ordered = [...sessions.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  // Trim turns per session
  for (const session of ordered) {
    if (session.turns.length > cachedSettings.maxTurnsPerSession) {
      session.turns = session.turns.slice(-cachedSettings.maxTurnsPerSession);
      persistSession(session);
    }
  }
  // Evict sessions beyond maxSessions
  while (ordered.length > cachedSettings.maxSessions) {
    const evicted = ordered.pop()!;
    sessions.delete(evicted.id);
    removeSessionDiskFile(evicted.id);
  }
  // Evict oldest sessions if disk usage exceeds maxDiskMb
  if (cachedSettings.persistToDisk) {
    const maxBytes = cachedSettings.maxDiskMb * 1024 * 1024;
    let totalBytes = measureStorageBytes();
    while (totalBytes > maxBytes && ordered.length > 1) {
      const evicted = ordered.pop()!;
      const file = join(sessionsDir(), safeSessionFilename(evicted.id));
      let size = 0;
      try { if (existsSync(file)) size = statSync(file).size; } catch { /* ignore */ }
      sessions.delete(evicted.id);
      removeSessionDiskFile(evicted.id);
      totalBytes = Math.max(0, totalBytes - size);
    }
  }
}

function deriveSessionTitle(turns: readonly CapturedTurn[], sessionId: string): string {
  for (const turn of turns) {
    const firstUser = turn.blocks.find(b => b.kind === "user" && b.text && b.text.trim().length > 0);
    if (firstUser?.preview) return firstUser.preview.slice(0, 96);
  }
  const latest = turns[turns.length - 1];
  if (latest) return `${latest.model} · ${sessionId.slice(0, 8)}`;
  return `Session ${sessionId.slice(0, 8)}`;
}

function isSessionActive(session: StoredSession, now: number): boolean {
  if (session.turns.some(t => t.inFlight)) return true;
  return now - session.lastActivityAt <= ACTIVE_WINDOW_MS;
}

function summarizeTurn(turn: CapturedTurn): CapturedTurnSummary {
  const cachedTokens = turn.usage?.cacheReadInputTokens ?? turn.usage?.cachedInputTokens;
  const lastUser = [...turn.blocks].reverse().find(b => b.kind === "user" && b.preview);
  const respBlocks = turn.responseBlocks ?? [];
  const respToolCount = respBlocks.filter(b => b.kind === "tool-call").length;
  const respAssistant = respBlocks.find(b => b.kind === "assistant" && b.preview);
  const respFallback = respBlocks.find(b => b.preview);
  const responsePreview = respAssistant?.preview ?? respFallback?.preview;
  return {
    id: turn.id,
    turnNumber: turn.turnNumber,
    timestamp: turn.timestamp,
    ...(turn.completedAt !== undefined ? { completedAt: turn.completedAt } : {}),
    inFlight: turn.inFlight,
    ...(turn.status !== undefined ? { status: turn.status } : {}),
    ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
    provider: turn.provider,
    model: turn.model,
    wireFormat: turn.wireFormat,
    blockCount: turn.blocks.length,
    totalEstimatedTokens: turn.totalEstimatedTokens,
    ...(turn.usage?.inputTokens !== undefined ? { inputTokens: turn.usage.inputTokens } : {}),
    ...(turn.usage?.outputTokens !== undefined ? { outputTokens: turn.usage.outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(turn.usage?.cacheCreationInputTokens !== undefined ? { cacheWriteTokens: turn.usage.cacheCreationInputTokens } : {}),
    ...(turn.cacheCutoff.hitRate !== undefined ? { cacheHitRate: turn.cacheCutoff.hitRate } : {}),
    breakpointCount: turn.cacheCutoff.breakpointBlockIndices.length,
    automaticCache: turn.cacheCutoff.automaticCacheControl !== undefined,
    divergence: turn.divergence,
    tree: turn.tree,
    ...(lastUser?.preview ? { lastUserPreview: lastUser.preview } : {}),
    ...(responsePreview ? { responsePreview } : {}),
    ...(respToolCount > 0 ? { responseToolCount: respToolCount } : {}),
  };
}

function summarizeSession(session: StoredSession, now = Date.now()): SessionSummary {
  const providers = new Set<string>();
  const models = new Set<string>();
  const wireFormats = new Set<WireFormat>();
  const branches = new Set<string>();
  let inFlightCount = 0;
  let cacheBreakCount = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let cacheRateInputDenom = 0;
  let latestInputTokens: number | undefined;

  for (const turn of session.turns) {
    if (turn.provider) providers.add(turn.provider);
    if (turn.model) models.add(turn.model);
    wireFormats.add(turn.wireFormat);
    branches.add(turn.tree.branchId);
    if (turn.inFlight) inFlightCount++;
    if (turn.divergence.status === "diverged") cacheBreakCount++;
    const inp = turn.usage?.inputTokens;
    const cached = turn.usage?.cacheReadInputTokens ?? turn.usage?.cachedInputTokens;
    const write = turn.usage?.cacheCreationInputTokens;
    if (typeof inp === "number" && inp > 0) {
      totalInputTokens += inp;
      latestInputTokens = inp;
      if (typeof cached === "number" && cached >= 0) {
        totalCacheReadTokens += cached;
        cacheRateInputDenom += inp;
      }
    } else if (typeof cached === "number" && cached > 0) {
      totalCacheReadTokens += cached;
    }
    if (typeof write === "number" && write > 0) totalCacheWriteTokens += write;
  }

  return {
    id: session.id,
    title: session.title,
    ...(session.client ? { client: session.client } : {}),
    providers: [...providers],
    models: [...models],
    wireFormats: [...wireFormats],
    startedAt: session.startedAt,
    lastActivityAt: session.lastActivityAt,
    active: isSessionActive(session, now),
    inFlightCount,
    turnCount: session.turns.length,
    branchCount: Math.max(1, branches.size),
    cacheBreakCount,
    ...(latestInputTokens !== undefined ? { latestInputTokens } : {}),
    totalInputTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    ...(cacheRateInputDenom > 0 ? { avgCacheHitRate: Math.min(1, totalCacheReadTokens / cacheRateInputDenom) } : {}),
    ...(session.conversationId ? { conversationId: session.conversationId } : {}),
  };
}

function resolveSessionId(input: {
  conversationId?: string;
  client?: string;
  provider?: string;
  blocks: CapturedTurn["blocks"];
  now: number;
}): string {
  if (input.conversationId && input.conversationId.trim()) {
    return input.conversationId.trim().slice(0, 64);
  }
  // Fallback grouping for headerless clients: group by client + provider + system/first-user fingerprint within 30m.
  const firstSys = input.blocks.find(b => b.section === "system" || b.section === "instructions");
  const firstUser = input.blocks.find(b => b.kind === "user");
  const fp = createHash("sha256")
    .update(JSON.stringify([input.client ?? "unknown", input.provider ?? "", firstSys?.contentHash ?? "", firstUser?.contentHash ?? ""]))
    .digest("hex")
    .slice(0, 20);
  const existing = fallbackSessionIndex.get(fp);
  if (existing && input.now - existing.lastSeenAt <= FALLBACK_SESSION_WINDOW_MS) {
    existing.lastSeenAt = input.now;
    return existing.sessionId;
  }
  const sessionId = `anon-${fp}`;
  fallbackSessionIndex.set(fp, { sessionId, lastSeenAt: input.now });
  // Bound fallback index
  if (fallbackSessionIndex.size > 256) {
    const oldest = fallbackSessionIndex.keys().next().value;
    if (oldest) fallbackSessionIndex.delete(oldest);
  }
  return sessionId;
}

function sanitizeEndpointPath(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return url.slice(0, 120);
  }
}

function serializeBoundedRawBody(rawBody: unknown, redact: boolean): { json?: string; truncated?: boolean } {
  try {
    let text = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody, null, 2);
    if (!text) return {};
    // Strip base64 blobs from raw dump to avoid multi-MB bloat
    text = text.replace(/("data"\s*:\s*")([A-Za-z0-9+/=]{1024,})(")/g, (_, pre: string, val: string, post: string) =>
      `${pre}[base64: ${val.length} chars]${post}`);
    if (redact) text = redactSecretString(text);
    if (text.length > MAX_RAW_BODY_JSON_CHARS) {
      return {
        json: `${text.slice(0, MAX_RAW_BODY_JSON_CHARS)}\n… [truncated ${text.length - MAX_RAW_BODY_JSON_CHARS} chars]`,
        truncated: true,
      };
    }
    return { json: text };
  } catch {
    return {};
  }
}

export interface CaptureTurnInput {
  requestId: string;
  conversationId?: string;
  provider: string;
  model: string;
  client?: string;
  inboundProtocol?: string;
  wireFormatHint?: string;
  payloadSource: "outbound" | "inbound-fallback";
  endpointUrl?: string;
  headers?: HeadersInit;
  body: unknown;
}

/**
 * Record an inbound or outbound prompt payload for a request.
 * Outbound captures overwrite an earlier inbound-fallback capture for the same requestId
 * so the inspector always shows the exact wire payload delivered to the model.
 */
export function captureSessionTurn(input: CaptureTurnInput): void {
  if (!isSessionInspectorEnabled()) return;
  try {
    const now = Date.now();
    let parsedObj: unknown = input.body;
    if (typeof input.body === "string") {
      try { parsedObj = JSON.parse(input.body); } catch { parsedObj = { raw: input.body }; }
    }
    const parsed = parsePromptPayload(parsedObj, {
      wireFormatHint: input.wireFormatHint,
      modelId: input.model,
      headers: input.headers,
      redactSecrets: cachedSettings.redactSecrets,
    });
    const rawSerialized = serializeBoundedRawBody(parsedObj, cachedSettings.redactSecrets);
    const existingPending = pendingByRequestId.get(input.requestId);

    // If this requestId already captured a turn (e.g. inbound-fallback followed by outbound,
    // or a failover retry), update that same turn in place rather than duplicating nodes!
    if (existingPending) {
      const existingSession = sessions.get(existingPending.sessionId);
      const existingTurnIdx = existingSession?.turns.findIndex(t => t.id === existingPending.turnId) ?? -1;
      if (existingSession && existingTurnIdx >= 0) {
        const priorTurns = existingSession.turns.slice(0, existingTurnIdx);
        const existingTurn = existingSession.turns[existingTurnIdx]!;
        const { tree, divergence } = placeTurnInTree(priorTurns, {
          blocks: parsed.blocks,
          settingsSnapshot: parsed.settingsSnapshot,
          settingsFingerprint: parsed.settingsFingerprint,
        });
        const updatedTurn: CapturedTurn = {
          ...existingTurn,
          provider: input.provider || existingTurn.provider,
          model: input.model || existingTurn.model,
          ...(parsed.wireModel ? { wireModel: parsed.wireModel } : {}),
          ...(input.client ? { client: input.client } : {}),
          ...(input.inboundProtocol ? { inboundProtocol: input.inboundProtocol } : {}),
          wireFormat: parsed.wireFormat,
          payloadSource: input.payloadSource,
          ...(input.endpointUrl ? { endpointPath: sanitizeEndpointPath(input.endpointUrl) } : {}),
          requestMetadata: parsed.requestMetadata,
          settingsSnapshot: parsed.settingsSnapshot,
          settingsFingerprint: parsed.settingsFingerprint,
          blocks: parsed.blocks,
          totalEstimatedTokens: parsed.totalEstimatedTokens,
          divergence,
          cacheCutoff: computeCacheCutoff({
            blocks: parsed.blocks,
            totalEstimatedTokens: parsed.totalEstimatedTokens,
            usage: existingTurn.usage,
            automaticCacheControl: parsed.automaticCacheControl,
            breakpointBlockIndices: parsed.breakpointBlockIndices,
          }),
          tree,
          ...(rawSerialized.json ? { rawBodyJson: rawSerialized.json } : {}),
          ...(rawSerialized.truncated ? { rawBodyTruncated: true } : {}),
        };
        existingSession.turns[existingTurnIdx] = updatedTurn;
        existingSession.lastActivityAt = now;
        existingSession.title = deriveSessionTitle(existingSession.turns, existingSession.id);
        persistSession(existingSession);
        return;
      }
    }

    const sessionId = resolveSessionId({
      conversationId: input.conversationId,
      client: input.client,
      provider: input.provider,
      blocks: parsed.blocks,
      now,
    });

    let session = sessions.get(sessionId);
    if (!session) {
      session = {
        id: sessionId,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        title: `Session ${sessionId.slice(0, 8)}`,
        ...(input.client ? { client: input.client } : {}),
        startedAt: now,
        lastActivityAt: now,
        turns: [],
      };
      sessions.set(sessionId, session);
    }

    const { tree, divergence } = placeTurnInTree(session.turns, {
      blocks: parsed.blocks,
      settingsSnapshot: parsed.settingsSnapshot,
      settingsFingerprint: parsed.settingsFingerprint,
    });

    const turnNumber = session.turns.length + 1;
    const turn: CapturedTurn = {
      id: input.requestId,
      turnNumber,
      timestamp: now,
      inFlight: true,
      provider: input.provider,
      model: input.model,
      ...(parsed.wireModel ? { wireModel: parsed.wireModel } : {}),
      ...(input.client ? { client: input.client } : {}),
      ...(input.inboundProtocol ? { inboundProtocol: input.inboundProtocol } : {}),
      wireFormat: parsed.wireFormat,
      payloadSource: input.payloadSource,
      ...(input.endpointUrl ? { endpointPath: sanitizeEndpointPath(input.endpointUrl) } : {}),
      requestMetadata: parsed.requestMetadata,
      settingsSnapshot: parsed.settingsSnapshot,
      settingsFingerprint: parsed.settingsFingerprint,
      blocks: parsed.blocks,
      totalEstimatedTokens: parsed.totalEstimatedTokens,
      divergence,
      cacheCutoff: computeCacheCutoff({
        blocks: parsed.blocks,
        totalEstimatedTokens: parsed.totalEstimatedTokens,
        automaticCacheControl: parsed.automaticCacheControl,
        breakpointBlockIndices: parsed.breakpointBlockIndices,
      }),
      tree,
      ...(rawSerialized.json ? { rawBodyJson: rawSerialized.json } : {}),
      ...(rawSerialized.truncated ? { rawBodyTruncated: true } : {}),
    };

    session.turns.push(turn);
    session.lastActivityAt = now;
    if (input.client && !session.client) session.client = input.client;
    session.title = deriveSessionTitle(session.turns, session.id);
    pendingByRequestId.set(input.requestId, { requestId: input.requestId, sessionId, turnId: turn.id });
    turnSessionIndex.set(turn.id, sessionId);
    if (pendingByRequestId.size > 1024) {
      const oldestKey = pendingByRequestId.keys().next().value;
      if (oldestKey) pendingByRequestId.delete(oldestKey);
    }
    if (turnSessionIndex.size > 1024) {
      const oldestKey = turnSessionIndex.keys().next().value;
      if (oldestKey) turnSessionIndex.delete(oldestKey);
    }
    enforceRetention();
    persistSession(session);
  } catch {
    /* capture diagnostics must never affect request handling */
  }
}

export interface FinalizeTurnInput {
  requestId: string;
  conversationId?: string;
  provider?: string;
  model?: string;
  client?: string;
  status: number;
  durationMs: number;
  firstOutputMs?: number;
  usage?: CapturedTurnUsage;
}

/** Finalize an in-flight captured turn with authoritative usage, status, and cache cutoff estimate. */
export function finalizeSessionTurn(input: FinalizeTurnInput): void {
  if (!isSessionInspectorEnabled()) return;
  try {
    const pending = pendingByRequestId.get(input.requestId);
    if (!pending) return;
    pendingByRequestId.delete(input.requestId);

    const session = sessions.get(pending.sessionId);
    if (!session) return;
    const turnIdx = session.turns.findIndex(t => t.id === pending.turnId);
    if (turnIdx < 0) return;

    const turn = session.turns[turnIdx]!;
    const now = Date.now();
    turn.inFlight = false;
    turn.completedAt = now;
    turn.status = input.status;
    turn.durationMs = input.durationMs;
    if (input.firstOutputMs !== undefined) turn.firstOutputMs = input.firstOutputMs;
    if (input.provider) turn.provider = input.provider;
    if (input.model) turn.model = input.model;
    if (input.client) {
      turn.client = input.client;
      if (!session.client) session.client = input.client;
    }
    if (input.usage) {
      turn.usage = { ...input.usage };
      turn.cacheCutoff = computeCacheCutoff({
        blocks: turn.blocks,
        totalEstimatedTokens: turn.totalEstimatedTokens,
        usage: turn.usage,
        automaticCacheControl: turn.cacheCutoff.automaticCacheControl,
        breakpointBlockIndices: turn.cacheCutoff.breakpointBlockIndices,
      });
    }
    session.lastActivityAt = now;
    persistSession(session);
  } catch {
    /* capture diagnostics must never affect request handling */
  }
}

export function shouldRedactSessionInspectorSecrets(): boolean {
  loadFromDiskIfNeeded();
  return cachedSettings.redactSecrets;
}

/** Attach captured model output blocks (thinking, assistant text, tool calls) to a turn. */
export function attachSessionTurnResponse(turnId: string, responseBlocks: CapturedTurn["blocks"]): void {
  if (!isSessionInspectorEnabled() || responseBlocks.length === 0) return;
  try {
    loadFromDiskIfNeeded();
    let sessionId = turnSessionIndex.get(turnId) ?? pendingByRequestId.get(turnId)?.sessionId;
    if (!sessionId) {
      for (const candidate of sessions.values()) {
        if (candidate.turns.some(t => t.id === turnId)) {
          sessionId = candidate.id;
          break;
        }
      }
    }
    if (!sessionId) return;
    const session = sessions.get(sessionId);
    if (!session) return;
    const turn = session.turns.find(t => t.id === turnId);
    if (!turn) return;
    turn.responseBlocks = responseBlocks;
    session.lastActivityAt = Math.max(session.lastActivityAt, Date.now());
    persistSession(session);
  } catch {
    /* response capture diagnostics must never affect request handling */
  }
}

export function listCapturedSessions(options?: { query?: string; activeOnly?: boolean }): SessionSummary[] {
  loadFromDiskIfNeeded();
  const now = Date.now();
  const q = options?.query?.trim().toLowerCase() ?? "";
  let list = [...sessions.values()].map(s => summarizeSession(s, now));
  if (options?.activeOnly) list = list.filter(s => s.active);
  if (q) {
    list = list.filter(s =>
      s.title.toLowerCase().includes(q)
      || s.id.toLowerCase().includes(q)
      || (s.client?.toLowerCase().includes(q) ?? false)
      || s.models.some(m => m.toLowerCase().includes(q))
      || s.providers.some(p => p.toLowerCase().includes(q)));
  }
  return list.sort((a, b) => {
    if (a.inFlightCount !== b.inFlightCount) return b.inFlightCount - a.inFlightCount;
    return b.lastActivityAt - a.lastActivityAt;
  });
}

function findSession(sessionId: string): StoredSession | undefined {
  const direct = sessions.get(sessionId);
  if (direct) return direct;
  for (const candidate of sessions.values()) {
    if (candidate.conversationId === sessionId) return candidate;
  }
  return undefined;
}

export function getCapturedSessionDetail(sessionId: string, requestedTurnId?: string): SessionDetailResponse | null {
  loadFromDiskIfNeeded();
  const session = findSession(sessionId);
  if (!session) return null;
  const turns = session.turns.map(summarizeTurn);
  const selectedTurn = requestedTurnId
    ? session.turns.find(t => t.id === requestedTurnId) ?? session.turns[session.turns.length - 1]
    : session.turns[session.turns.length - 1];
  return {
    summary: summarizeSession(session),
    turns,
    ...(selectedTurn ? { selectedTurn } : {}),
  };
}

export function getCapturedSessionTurn(sessionId: string, turnId: string): CapturedTurn | null {
  loadFromDiskIfNeeded();
  const session = findSession(sessionId);
  if (!session) return null;
  return session.turns.find(t => t.id === turnId) ?? null;
}

export function deleteCapturedSession(sessionId: string): boolean {
  loadFromDiskIfNeeded();
  const existed = sessions.delete(sessionId);
  removeSessionDiskFile(sessionId);
  return existed;
}

export function clearCapturedSessions(): number {
  loadFromDiskIfNeeded();
  const count = sessions.size;
  for (const id of sessions.keys()) {
    removeSessionDiskFile(id);
  }
  sessions.clear();
  pendingByRequestId.clear();
  turnSessionIndex.clear();
  fallbackSessionIndex.clear();
  return count;
}

/** Test helper: resets in-memory cache so tests get a clean slate. */
export function resetSessionInspectorForTests(): void {
  loadedConfigDir = null;
  sessions.clear();
  pendingByRequestId.clear();
  turnSessionIndex.clear();
  fallbackSessionIndex.clear();
  cachedSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };
}
