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
 *   `OPENCODEX_HOME/session-inspector/sessions/<sessionId>.json.gz` (0o600), stored as
 *   content-deduplicated gzipped envelopes bounded by `maxSessions`, `maxTurnsPerSession`,
 *   and `maxDiskMb`. Legacy uncompressed `.json` files are migrated automatically on load.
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
import { parsePromptPayload, type ParsedPromptPayload } from "./parser";
import {
  isInferredAnthropicDeltaTurn,
  reconstructThreadContinuation,
  repairSessionThreadContinuations,
} from "./thread-reconstruct";
import {
  DEFAULT_SESSION_INSPECTOR_SETTINGS,
  type CapturedTurn,
  type CapturedTurnSummary,
  type CapturedTurnUsage,
  type PromptBlock,
  type PromptSectionHeading,
  type PromptToolDefinition,
  type SessionDetailResponse,
  type SessionInspectorSettings,
  type SessionInspectorSettingsState,
  type SessionSummary,
  type TurnContinuationMetadata,
  type WireFormat,
} from "./types";

const SESSION_INSPECTOR_ENV = "OPENCODEX_SESSION_INSPECTOR";
const ACTIVE_WINDOW_MS = 5 * 60 * 1000;
const FALLBACK_SESSION_WINDOW_MS = 30 * 60 * 1000;
const MAX_RAW_BODY_JSON_CHARS = 512 * 1024;
const MAX_RAW_BODY_TURNS_PER_SESSION = 3;
const DISK_PRESSURE_MIN_TURNS_PER_SESSION = 20;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

interface PersistedHeading extends Omit<PromptSectionHeading, "id"> {
  /** Omitted when equal to `${block.id}-h-${index}` so shifted blocks still deduplicate. */
  id?: string;
}

interface DeduplicatedBlockBlob {
  text?: string;
  tools?: PromptToolDefinition[];
  rawData?: unknown;
  headings?: PersistedHeading[];
}

type CompactPromptBlock = Omit<PromptBlock, "text" | "tools" | "rawData" | "headings"> & {
  blobKey?: string;
};

type CompactCapturedTurn = Omit<CapturedTurn, "blocks" | "responseBlocks"> & {
  blocks: CompactPromptBlock[];
  responseBlocks?: CompactPromptBlock[];
};

interface PersistedSessionV2 {
  format: 2;
  session: Omit<StoredSession, "turns"> & { turns: CompactCapturedTurn[] };
  blobs: Record<string, DeduplicatedBlockBlob>;
}

interface StoredSession {
  id: string;
  conversationId?: string;
  parentSessionId?: string;
  subagentThreadId?: string;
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
const upstreamResponseIndex = new Map<string, { sessionId: string; turnId: string }>();
const fallbackSessionIndex = new Map<string, { sessionId: string; lastSeenAt: number }>();

function indexSessionUpstreamResponses(session: StoredSession): void {
  for (const turn of session.turns) {
    if (turn.upstreamResponseId) {
      upstreamResponseIndex.set(turn.upstreamResponseId, { sessionId: session.id, turnId: turn.id });
    }
  }
}

function inspectorDir(): string {
  return join(getConfigDir(), "session-inspector");
}

function settingsPath(): string {
  return join(inspectorDir(), "settings.json");
}

function sessionsDir(): string {
  return join(inspectorDir(), "sessions");
}

function safeSessionStem(id: string): string {
  return SAFE_ID_RE.test(id) ? id : createHash("sha256").update(id).digest("hex").slice(0, 32);
}

function sessionGzPath(id: string): string {
  return join(sessionsDir(), `${safeSessionStem(id)}.json.gz`);
}

function legacySessionJsonPath(id: string): string {
  return join(sessionsDir(), `${safeSessionStem(id)}.json`);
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

function atomicWriteGzipJson(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const compressed = Bun.gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
  writeFileSync(tmpPath, compressed, { mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch { /* best-effort */ }
  renameSync(tmpPath, filePath);
  try { chmodSync(filePath, 0o600); } catch { /* best-effort */ }
}

/**
 * Deduplicate repeated block payloads (`text`, `tools`, `rawData`, `headings`) across all turns
 * of a session so an N-turn conversation persists O(N) unique content instead of O(N^2) copies.
 */
function serializeSessionV2(session: StoredSession): PersistedSessionV2 {
  const blobs: Record<string, DeduplicatedBlockBlob> = {};
  const textOnlyKey = new Map<string, string>();
  const keyByJson = new Map<string, string>();
  let nextBlobId = 0;

  const allocKey = (blob: DeduplicatedBlockBlob): string => {
    const key = `b${nextBlobId++}`;
    blobs[key] = blob;
    return key;
  };

  const compactBlock = (block: PromptBlock): CompactPromptBlock => {
    const { text, tools, rawData, headings, ...rest } = block;
    const hasHeadings = Array.isArray(headings) && headings.length > 0;
    if (text === undefined && tools === undefined && rawData === undefined && !hasHeadings) {
      return rest;
    }
    if (text !== undefined && tools === undefined && rawData === undefined && !hasHeadings) {
      let key = textOnlyKey.get(text);
      if (!key) {
        key = allocKey({ text });
        textOnlyKey.set(text, key);
      }
      return { ...rest, blobKey: key };
    }
    const normHeadings: PersistedHeading[] | undefined = hasHeadings
      ? headings.map((h, idx) => {
        if (h.id === `${block.id}-h-${idx}`) {
          const { id: _omitted, ...hRest } = h;
          return hRest;
        }
        return h;
      })
      : undefined;
    const blob: DeduplicatedBlockBlob = {
      ...(text !== undefined ? { text } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(rawData !== undefined ? { rawData } : {}),
      ...(normHeadings ? { headings: normHeadings } : {}),
    };
    const jsonKey = JSON.stringify(blob);
    let key = keyByJson.get(jsonKey);
    if (!key) {
      key = allocKey(blob);
      keyByJson.set(jsonKey, key);
    }
    return { ...rest, blobKey: key };
  };

  const compactTurns: CompactCapturedTurn[] = session.turns.map(turn => {
    const { blocks, responseBlocks, ...turnRest } = turn;
    return {
      ...turnRest,
      blocks: blocks.map(compactBlock),
      ...(responseBlocks ? { responseBlocks: responseBlocks.map(compactBlock) } : {}),
    };
  });

  const { turns: _turns, ...sessionRest } = session;
  return {
    format: 2,
    session: { ...sessionRest, turns: compactTurns },
    blobs,
  };
}

function hydratePersistedBlock(
  compact: CompactPromptBlock,
  blobs: Record<string, DeduplicatedBlockBlob>,
): PromptBlock {
  const { blobKey, ...rest } = compact;
  const blob = blobKey ? blobs[blobKey] : undefined;
  if (!blob) return rest as PromptBlock;
  const headings: PromptSectionHeading[] | undefined = blob.headings?.length
    ? blob.headings.map((h, idx) => ({
      ...h,
      id: h.id ?? `${rest.id}-h-${idx}`,
    }))
    : undefined;
  return {
    ...rest,
    ...(blob.text !== undefined ? { text: blob.text } : {}),
    ...(blob.tools !== undefined ? { tools: blob.tools } : {}),
    ...(blob.rawData !== undefined ? { rawData: blob.rawData } : {}),
    ...(headings ? { headings } : {}),
  } as PromptBlock;
}

function deserializeSession(parsed: unknown): StoredSession | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (rec.format === 2 && rec.session && typeof rec.session === "object" && rec.blobs && typeof rec.blobs === "object") {
    const envelope = parsed as PersistedSessionV2;
    const sess = envelope.session;
    if (typeof sess.id !== "string" || !Array.isArray(sess.turns)) return null;
    const blobs = envelope.blobs;
    const turns: CapturedTurn[] = sess.turns.map(t => ({
      ...t,
      inFlight: false,
      blocks: Array.isArray(t.blocks) ? t.blocks.map(b => hydratePersistedBlock(b, blobs)) : [],
      ...(Array.isArray(t.responseBlocks)
        ? { responseBlocks: t.responseBlocks.map(b => hydratePersistedBlock(b, blobs)) }
        : {}),
    }));
    return { ...sess, turns };
  }
  const legacy = parsed as StoredSession;
  if (typeof legacy.id === "string" && Array.isArray(legacy.turns)) {
    for (const turn of legacy.turns) {
      if (turn.inFlight) turn.inFlight = false;
    }
    return legacy;
  }
  return null;
}

function trimSessionRawBodies(session: StoredSession, keepLatestCount: number): boolean {
  let changed = false;
  const cutoff = Math.max(0, session.turns.length - Math.max(0, keepLatestCount));
  for (let i = 0; i < cutoff; i++) {
    const turn = session.turns[i]!;
    if (turn.rawBodyJson !== undefined || turn.rawBodyTruncated !== undefined) {
      delete turn.rawBodyJson;
      delete turn.rawBodyTruncated;
      changed = true;
    }
  }
  return changed;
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
    maxSessions: clampInt(rec.maxSessions, base.maxSessions, 5, 500),
    maxTurnsPerSession: clampInt(rec.maxTurnsPerSession, base.maxTurnsPerSession, 10, 1000),
    maxDiskMb: clampInt(rec.maxDiskMb, base.maxDiskMb, 4, 4096),
    redactSecrets: typeof rec.redactSecrets === "boolean" ? rec.redactSecrets : base.redactSecrets,
  };
}

function extractSubagentThreadId(requestMetadata: Record<string, unknown> | undefined): string | undefined {
  if (!requestMetadata) return undefined;
  const headers = requestMetadata._headers && typeof requestMetadata._headers === "object" && !Array.isArray(requestMetadata._headers)
    ? requestMetadata._headers as Record<string, unknown>
    : null;
  const threadId = typeof headers?.["thread-id"] === "string" ? headers["thread-id"].trim() : "";
  if (!threadId) return undefined;
  const rootCandidates = [
    typeof headers?.["session_id"] === "string" ? headers["session_id"].trim() : "",
    typeof headers?.["session-id"] === "string" ? headers["session-id"].trim() : "",
    typeof requestMetadata.prompt_cache_key === "string" ? requestMetadata.prompt_cache_key.trim() : "",
  ].filter(Boolean);
  if (rootCandidates.length === 0) return undefined;
  if (rootCandidates.includes(threadId)) return undefined;
  return threadId;
}

function makeSubagentSessionId(threadId: string): string {
  return `sub-${createHash("sha256").update(threadId).digest("hex").slice(0, 24)}`;
}

function repairTurnNumbersAndTree(turns: CapturedTurn[]): boolean {
  if (turns.length === 0) return false;
  let numbersChanged = false;
  for (let i = 1; i < turns.length; i++) {
    if (turns[i]!.turnNumber <= turns[i - 1]!.turnNumber) {
      numbersChanged = true;
      break;
    }
  }
  if (numbersChanged) {
    const startNum = turns[0]!.turnNumber > 0 && turns[0]!.turnNumber < 10_000 ? turns[0]!.turnNumber : 1;
    // If the very first turn was already stuck at the old cap (e.g. 281 repeated), renumber cleanly from 1.
    const allStuck = turns.length > 1 && turns[0]!.turnNumber === turns[turns.length - 1]!.turnNumber;
    const base = allStuck ? 1 : startNum;
    for (let i = 0; i < turns.length; i++) {
      turns[i]!.turnNumber = base + i;
    }
  }
  let treeChanged = false;
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    const prior = turns.slice(0, i);
    const { tree, divergence } = placeTurnInTree(prior, {
      blocks: turn.blocks,
      settingsSnapshot: turn.settingsSnapshot,
      settingsFingerprint: turn.settingsFingerprint,
    });
    if (
      turn.tree.parentTurnId !== tree.parentTurnId
      || turn.tree.branchId !== tree.branchId
      || turn.tree.branchDepth !== tree.branchDepth
      || turn.tree.branchReason !== tree.branchReason
      || turn.divergence.status !== divergence.status
      || turn.divergence.reason !== divergence.reason
    ) {
      treeChanged = true;
    }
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
  return numbersChanged || treeChanged;
}

function splitMixedSubagentSessionsOnLoad(): void {
  const dirtySessionIds = new Set<string>();
  const emptySessionIds: string[] = [];

  for (const session of [...sessions.values()]) {
    // Only split sessions that aren't already dedicated subagent sessions
    if (session.subagentThreadId) continue;
    const subagentGroups = new Map<string, CapturedTurn[]>();
    const parentTurns: CapturedTurn[] = [];
    for (const turn of session.turns) {
      const subTid = extractSubagentThreadId(turn.requestMetadata);
      if (subTid) {
        const list = subagentGroups.get(subTid) ?? [];
        list.push(turn);
        subagentGroups.set(subTid, list);
      } else {
        parentTurns.push(turn);
      }
    }
    if (subagentGroups.size === 0) continue;

    for (const [subTid, subTurns] of subagentGroups) {
      const subId = makeSubagentSessionId(subTid);
      let subSession = sessions.get(subId);
      if (!subSession) {
        const sorted = [...subTurns].sort((a, b) => a.timestamp - b.timestamp);
        subSession = {
          id: subId,
          parentSessionId: session.id,
          subagentThreadId: subTid,
          title: deriveSessionTitle(sorted, subId),
          ...(session.client ? { client: session.client } : {}),
          startedAt: sorted[0]!.timestamp,
          lastActivityAt: sorted[sorted.length - 1]!.timestamp,
          turns: sorted,
        };
        sessions.set(subId, subSession);
      } else {
        const existingIds = new Set(subSession.turns.map(t => t.id));
        for (const t of subTurns) {
          if (!existingIds.has(t.id)) subSession.turns.push(t);
        }
        subSession.turns.sort((a, b) => a.timestamp - b.timestamp);
        if (!subSession.parentSessionId) subSession.parentSessionId = session.id;
      }
      repairTurnNumbersAndTree(subSession.turns);
      subSession.title = deriveSessionTitle(subSession.turns, subSession.id);
      subSession.startedAt = subSession.turns[0]?.timestamp ?? subSession.startedAt;
      subSession.lastActivityAt = subSession.turns[subSession.turns.length - 1]?.timestamp ?? subSession.lastActivityAt;
      indexSessionUpstreamResponses(subSession);
      dirtySessionIds.add(subId);
    }

    if (parentTurns.length === 0) {
      emptySessionIds.push(session.id);
    } else {
      session.turns = parentTurns;
      repairTurnNumbersAndTree(session.turns);
      session.title = deriveSessionTitle(session.turns, session.id);
      session.startedAt = session.turns[0]?.timestamp ?? session.startedAt;
      session.lastActivityAt = session.turns[session.turns.length - 1]?.timestamp ?? session.lastActivityAt;
      dirtySessionIds.add(session.id);
    }
  }

  for (const emptyId of emptySessionIds) {
    sessions.delete(emptyId);
    removeSessionDiskFile(emptyId);
  }
  if (cachedSettings.persistToDisk) {
    for (const id of dirtySessionIds) {
      const s = sessions.get(id);
      if (s) persistSession(s);
    }
  }
}

function loadFromDiskIfNeeded(): void {
  const currentDir = getConfigDir();
  if (loadedConfigDir === currentDir) return;
  loadedConfigDir = currentDir;
  sessions.clear();
  pendingByRequestId.clear();
  turnSessionIndex.clear();
  upstreamResponseIndex.clear();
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
      const entries = readdirSync(dir);
      const gzFiles = entries.filter(f => f.endsWith(".json.gz"));
      const legacyFiles = entries.filter(f => f.endsWith(".json"));

      for (const file of gzFiles) {
        try {
          const rawBytes = readFileSync(join(dir, file));
          const jsonText = Buffer.from(Bun.gunzipSync(rawBytes)).toString("utf8");
          const session = deserializeSession(JSON.parse(jsonText));
          if (session) {
            const repairedThreads = repairSessionThreadContinuations(session.turns);
            const repairedNumbers = repairTurnNumbersAndTree(session.turns);
            sessions.set(session.id, session);
            indexSessionUpstreamResponses(session);
            if ((repairedThreads || repairedNumbers) && cachedSettings.persistToDisk) {
              persistSession(session);
            }
          }
        } catch {
          /* ignore corrupt gzip session file */
        }
      }

      for (const file of legacyFiles) {
        const legacyPath = join(dir, file);
        try {
          const session = deserializeSession(JSON.parse(readFileSync(legacyPath, "utf8")));
          if (!session) continue;
          if (sessions.has(session.id)) {
            // Already migrated to .json.gz in an earlier run; clean up stale legacy file.
            try { unlinkSync(legacyPath); } catch { /* ignore */ }
            continue;
          }
          trimSessionRawBodies(session, MAX_RAW_BODY_TURNS_PER_SESSION);
          repairSessionThreadContinuations(session.turns);
          repairTurnNumbersAndTree(session.turns);
          sessions.set(session.id, session);
          indexSessionUpstreamResponses(session);
          if (cachedSettings.persistToDisk) {
            persistSession(session);
            if (existsSync(sessionGzPath(session.id))) {
              try { unlinkSync(legacyPath); } catch { /* ignore */ }
            }
          }
        } catch {
          /* ignore corrupt legacy session file */
        }
      }

      splitMixedSubagentSessionsOnLoad();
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

function measureSessionDiskBytes(sessionId: string): number {
  let size = 0;
  for (const file of [sessionGzPath(sessionId), legacySessionJsonPath(sessionId)]) {
    try { if (existsSync(file)) size += statSync(file).size; } catch { /* ignore */ }
  }
  return size;
}

function measureStorageBytes(): number {
  let total = 0;
  try {
    const dir = sessionsDir();
    if (!existsSync(dir)) return 0;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json.gz") && !file.endsWith(".json")) continue;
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
  for (const file of [sessionGzPath(sessionId), legacySessionJsonPath(sessionId)]) {
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch { /* ignore */ }
  }
}

function persistSession(session: StoredSession): void {
  if (!cachedSettings.persistToDisk) return;
  try {
    ensureDirs();
    const gzPath = sessionGzPath(session.id);
    atomicWriteGzipJson(gzPath, serializeSessionV2(session));
    const legacyPath = legacySessionJsonPath(session.id);
    if (existsSync(legacyPath)) {
      try { unlinkSync(legacyPath); } catch { /* ignore */ }
    }
  } catch {
    /* persistence must never break request path */
  }
}

function enforceRetention(): void {
  const ordered = [...sessions.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  // Tier 1: enforce maxTurnsPerSession and keep rawBodyJson only on the latest few turns.
  for (const session of ordered) {
    let dirty = false;
    if (session.turns.length > cachedSettings.maxTurnsPerSession) {
      session.turns = session.turns.slice(-cachedSettings.maxTurnsPerSession);
      dirty = true;
    }
    if (trimSessionRawBodies(session, MAX_RAW_BODY_TURNS_PER_SESSION)) {
      dirty = true;
    }
    if (dirty) persistSession(session);
  }

  // Tier 2: enforce maxSessions (preferring to evict non-inFlight oldest sessions first).
  while (ordered.length > cachedSettings.maxSessions) {
    let evictIdx = ordered.length - 1;
    while (evictIdx > 0 && ordered[evictIdx]!.turns.some(t => t.inFlight)) {
      evictIdx--;
    }
    const [evicted] = ordered.splice(evictIdx, 1);
    if (!evicted) break;
    sessions.delete(evicted.id);
    removeSessionDiskFile(evicted.id);
  }

  // Tier 3: enforce maxDiskMb progressively — compact rawBodyJson and trim oversized sessions
  // before ever deleting whole sessions.
  if (cachedSettings.persistToDisk) {
    const maxBytes = cachedSettings.maxDiskMb * 1024 * 1024;
    let totalBytes = measureStorageBytes();

    // 3a: strip remaining rawBodyJson from oldest sessions first and re-persist.
    if (totalBytes > maxBytes) {
      for (let i = ordered.length - 1; i >= 0 && totalBytes > maxBytes; i--) {
        const session = ordered[i]!;
        if (!trimSessionRawBodies(session, 0)) continue;
        const before = measureSessionDiskBytes(session.id);
        persistSession(session);
        const after = measureSessionDiskBytes(session.id);
        totalBytes = Math.max(0, totalBytes - Math.max(0, before - after));
      }
    }

    // 3b: trim oldest turns on oversized sessions (> 20 turns) before deleting whole sessions.
    if (totalBytes > maxBytes) {
      for (let i = ordered.length - 1; i >= 0 && totalBytes > maxBytes; i--) {
        const session = ordered[i]!;
        if (session.turns.length <= DISK_PRESSURE_MIN_TURNS_PER_SESSION) continue;
        const keep = Math.max(DISK_PRESSURE_MIN_TURNS_PER_SESSION, Math.floor(session.turns.length / 2));
        session.turns = session.turns.slice(-keep);
        const before = measureSessionDiskBytes(session.id);
        persistSession(session);
        const after = measureSessionDiskBytes(session.id);
        totalBytes = Math.max(0, totalBytes - Math.max(0, before - after));
      }
    }

    // 3c: last resort — evict oldest non-inFlight sessions until within maxDiskMb.
    while (totalBytes > maxBytes && ordered.length > 1) {
      let evictIdx = ordered.length - 1;
      while (evictIdx > 0 && ordered[evictIdx]!.turns.some(t => t.inFlight)) {
        evictIdx--;
      }
      const [evicted] = ordered.splice(evictIdx, 1);
      if (!evicted) break;
      const size = measureSessionDiskBytes(evicted.id);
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
    ...(turn.continuation ? {
      isDeltaContinuation: true,
      inheritedBlockCount: turn.continuation.inheritedBlockCount,
      deltaBlockCount: turn.continuation.deltaBlockCount,
    } : {}),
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
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    ...(session.subagentThreadId ? { subagentThreadId: session.subagentThreadId, isSubagent: true } : {}),
  };
}

function resolveSessionId(input: {
  conversationId?: string;
  subagentThreadId?: string;
  previousResponseId?: string;
  client?: string;
  provider?: string;
  blocks: CapturedTurn["blocks"];
  now: number;
}): string {
  if (input.subagentThreadId) {
    return makeSubagentSessionId(input.subagentThreadId);
  }
  if (input.conversationId && input.conversationId.trim()) {
    return input.conversationId.trim().slice(0, 64);
  }
  if (input.previousResponseId) {
    const linked = upstreamResponseIndex.get(input.previousResponseId);
    if (linked && sessions.has(linked.sessionId)) return linked.sessionId;
  }
  // Fallback grouping for headerless clients: group by client + provider + non-volatile system/first-user fingerprint within 30m.
  const firstSys = input.blocks.find(b => (b.section === "system" || b.section === "instructions") && !b.volatileHeader);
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

function resolveReconstructedPayload(
  parsed: ParsedPromptPayload,
  priorTurns: readonly CapturedTurn[],
): {
  blocks: PromptBlock[];
  totalEstimatedTokens: number;
  breakpointBlockIndices: number[];
  continuation?: TurnContinuationMetadata;
} {
  if (priorTurns.length === 0) {
    return {
      blocks: parsed.blocks,
      totalEstimatedTokens: parsed.totalEstimatedTokens,
      breakpointBlockIndices: parsed.breakpointBlockIndices,
    };
  }

  const hint = parsed.continuationHint;
  if (hint?.threadCreate) {
    return {
      blocks: parsed.blocks,
      totalEstimatedTokens: parsed.totalEstimatedTokens,
      breakpointBlockIndices: parsed.breakpointBlockIndices,
    };
  }

  let mode: TurnContinuationMetadata["mode"] | null = null;
  let prevId: string | undefined;

  if (hint && !hint.threadCreate) {
    mode = hint.mode;
    prevId = hint.previousResponseId;
  } else if (isInferredAnthropicDeltaTurn({
    wireFormat: parsed.wireFormat,
    blocks: parsed.blocks,
    requestMetadata: parsed.requestMetadata,
    parentTurn: priorTurns[priorTurns.length - 1],
  })) {
    mode = "inferred-delta";
  }

  if (!mode) {
    return {
      blocks: parsed.blocks,
      totalEstimatedTokens: parsed.totalEstimatedTokens,
      breakpointBlockIndices: parsed.breakpointBlockIndices,
    };
  }

  const linkedParent = prevId
    ? priorTurns.find(t => t.upstreamResponseId === prevId)
    : undefined;
  const parentTurn = linkedParent ?? priorTurns[priorTurns.length - 1]!;
  return reconstructThreadContinuation({
    parentTurn,
    deltaBlocks: parsed.blocks,
    wireFormat: parsed.wireFormat,
    mode,
    previousResponseId: prevId,
  });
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
        const effective = resolveReconstructedPayload(parsed, priorTurns);
        const { tree, divergence } = placeTurnInTree(priorTurns, {
          blocks: effective.blocks,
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
          blocks: effective.blocks,
          totalEstimatedTokens: effective.totalEstimatedTokens,
          ...(effective.continuation ? { continuation: effective.continuation } : {}),
          divergence,
          cacheCutoff: computeCacheCutoff({
            blocks: effective.blocks,
            totalEstimatedTokens: effective.totalEstimatedTokens,
            usage: existingTurn.usage,
            automaticCacheControl: parsed.automaticCacheControl,
            breakpointBlockIndices: effective.breakpointBlockIndices,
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

    const subagentThreadId = extractSubagentThreadId(parsed.requestMetadata);
    const baseConversationId = input.conversationId?.trim().slice(0, 64) || undefined;
    const sessionId = resolveSessionId({
      conversationId: baseConversationId,
      subagentThreadId,
      previousResponseId: parsed.continuationHint?.previousResponseId,
      client: input.client,
      provider: input.provider,
      blocks: parsed.blocks,
      now,
    });

    let session = sessions.get(sessionId);
    if (!session) {
      session = {
        id: sessionId,
        ...(!subagentThreadId && baseConversationId ? { conversationId: baseConversationId } : {}),
        ...(subagentThreadId && baseConversationId ? { parentSessionId: baseConversationId } : {}),
        ...(subagentThreadId ? { subagentThreadId } : {}),
        title: `Session ${sessionId.slice(0, 8)}`,
        ...(input.client ? { client: input.client } : {}),
        startedAt: now,
        lastActivityAt: now,
        turns: [],
      };
      sessions.set(sessionId, session);
    }

    const effective = resolveReconstructedPayload(parsed, session.turns);
    const { tree, divergence } = placeTurnInTree(session.turns, {
      blocks: effective.blocks,
      settingsSnapshot: parsed.settingsSnapshot,
      settingsFingerprint: parsed.settingsFingerprint,
    });

    const prevMaxTurnNumber = session.turns.reduce((m, t) => Math.max(m, t.turnNumber), 0);
    const turnNumber = prevMaxTurnNumber + 1;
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
      blocks: effective.blocks,
      totalEstimatedTokens: effective.totalEstimatedTokens,
      ...(effective.continuation ? { continuation: effective.continuation } : {}),
      divergence,
      cacheCutoff: computeCacheCutoff({
        blocks: effective.blocks,
        totalEstimatedTokens: effective.totalEstimatedTokens,
        automaticCacheControl: parsed.automaticCacheControl,
        breakpointBlockIndices: effective.breakpointBlockIndices,
      }),
      tree,
      ...(rawSerialized.json ? { rawBodyJson: rawSerialized.json } : {}),
      ...(rawSerialized.truncated ? { rawBodyTruncated: true } : {}),
    };

    session.turns.push(turn);
    trimSessionRawBodies(session, MAX_RAW_BODY_TURNS_PER_SESSION);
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
    persistSession(session);
    enforceRetention();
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

/** Attach captured model output blocks (thinking, assistant text, tool calls) and upstream ID to a turn. */
export function attachSessionTurnResponse(
  turnId: string,
  responseBlocks: CapturedTurn["blocks"],
  upstreamResponseId?: string,
): void {
  if (!isSessionInspectorEnabled() || (responseBlocks.length === 0 && !upstreamResponseId)) return;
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
    if (responseBlocks.length > 0) turn.responseBlocks = responseBlocks;
    if (upstreamResponseId) {
      turn.upstreamResponseId = upstreamResponseId;
      upstreamResponseIndex.set(upstreamResponseId, { sessionId, turnId });
      if (upstreamResponseIndex.size > 2048) {
        const oldestKey = upstreamResponseIndex.keys().next().value;
        if (oldestKey) upstreamResponseIndex.delete(oldestKey);
      }
    }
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
  upstreamResponseIndex.clear();
  fallbackSessionIndex.clear();
  return count;
}

/** Test helper: resets in-memory cache so tests get a clean slate. */
export function resetSessionInspectorForTests(): void {
  loadedConfigDir = null;
  sessions.clear();
  pendingByRequestId.clear();
  turnSessionIndex.clear();
  upstreamResponseIndex.clear();
  fallbackSessionIndex.clear();
  cachedSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };
}
