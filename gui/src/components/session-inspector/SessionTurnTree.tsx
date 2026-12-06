import { useI18n } from "../../i18n/shared";
import { formatTokens } from "../../format-tokens";
import { cn } from "@/lib/utils";
import type { CapturedTurnSummary } from "./api";

interface SessionTurnTreeProps {
  turns: CapturedTurnSummary[];
  selectedTurnId: string | null;
  onSelectTurn: (turnId: string) => void;
}

const ROW_HEIGHT = 68;
const LANE_SPACING = 14;
const BASE_X = 14;

function formatClock(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

export function SessionTurnTree({ turns, selectedTurnId, onSelectTurn }: SessionTurnTreeProps) {
  const { t, locale } = useI18n();
  const maxDepth = turns.reduce((max, item) => Math.max(max, item.tree.branchDepth), 0);
  const railWidth = BASE_X + maxDepth * LANE_SPACING + 12;
  const totalHeight = Math.max(ROW_HEIGHT, turns.length * ROW_HEIGHT);
  const indexById = new Map<string, number>();
  turns.forEach((turn, idx) => indexById.set(turn.id, idx));

  return (
    <aside className="si-col si-col-tree" aria-label={t("sessions.treeTitle")}>
      <div className="si-col-head">
        <span className="si-col-title">{t("sessions.treeTitle")}</span>
        <span className="text-[11.5px] text-fg-subtle tabular-nums">
          {t("sessions.turnCount", { count: turns.length })}
        </span>
      </div>

      <div className="si-col-scroll">
        <div className="si-tree-wrap" style={{ minHeight: `${totalHeight}px` }}>
          <svg
            className="si-tree-svg"
            width={railWidth}
            height={totalHeight}
            aria-hidden
          >
            {turns.map((turn, idx) => {
              const parentIdx = turn.tree.parentTurnId ? indexById.get(turn.tree.parentTurnId) : undefined;
              const x = BASE_X + turn.tree.branchDepth * LANE_SPACING;
              const y = idx * ROW_HEIGHT + ROW_HEIGHT / 2;
              const parent = parentIdx !== undefined ? turns[parentIdx] : undefined;
              const px = parent ? BASE_X + parent.tree.branchDepth * LANE_SPACING : x;
              const py = parentIdx !== undefined ? parentIdx * ROW_HEIGHT + ROW_HEIGHT / 2 : y;
              const isDiverged = turn.divergence.status === "diverged";
              const strokeColor = isDiverged
                ? "var(--color-danger, #dc2626)"
                : turn.tree.branchDepth > 0
                  ? "var(--color-warning, #d97706)"
                  : "var(--color-line-strong, rgba(128,128,128,0.35))";

              return (
                <g key={turn.id}>
                  {parentIdx !== undefined && (
                    px === x ? (
                      <line
                        x1={px}
                        y1={py}
                        x2={x}
                        y2={y}
                        stroke={strokeColor}
                        strokeWidth={2}
                      />
                    ) : (
                      <path
                        d={`M ${px} ${py} C ${px} ${py + 22}, ${x} ${y - 22}, ${x} ${y}`}
                        fill="none"
                        stroke={strokeColor}
                        strokeWidth={2}
                      />
                    )
                  )}
                  <circle
                    cx={x}
                    cy={y}
                    r={turn.id === selectedTurnId ? 5.5 : 4}
                    className={cn(
                      "si-tree-node-dot",
                      turn.id === selectedTurnId && "si-tree-node-dot--selected",
                      isDiverged && "si-tree-node-dot--diverged",
                      turn.inFlight && "si-tree-node-dot--inflight",
                    )}
                  />
                </g>
              );
            })}
          </svg>

          <div className="si-tree-rows" style={{ paddingLeft: `${railWidth + 4}px` }}>
            {turns.map(turn => {
              const selected = turn.id === selectedTurnId;
              const diverged = turn.divergence.status === "diverged";
              const hitPct = turn.cacheHitRate !== undefined ? Math.round(turn.cacheHitRate * 100) : null;
              const ctxTokens = turn.inputTokens ?? turn.totalEstimatedTokens;

              return (
                <button
                  key={turn.id}
                  type="button"
                  aria-current={selected ? "step" : undefined}
                  onClick={() => onSelectTurn(turn.id)}
                  className={cn(
                    "si-tree-row",
                    selected && "si-tree-row--selected",
                    diverged && "si-tree-row--diverged",
                  )}
                  style={{ height: `${ROW_HEIGHT}px` }}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="font-mono text-[11.5px] font-semibold text-fg tabular-nums">
                        #{turn.turnNumber}
                      </span>
                      {turn.inFlight && (
                        <span className="si-pill si-pill--active si-pill--xs">{t("sessions.statusStreaming")}</span>
                      )}
                      {turn.tree.branchReason === "fork" && (
                        <span className="si-pill si-pill--warn si-pill--xs">{t("sessions.treeFork")}</span>
                      )}
                      {turn.tree.branchReason === "compacted" && (
                        <span className="si-pill si-pill--subtle si-pill--xs">{t("sessions.treeCompacted")}</span>
                      )}
                      {diverged && (
                        <span className="si-pill si-pill--danger si-pill--xs">{t("sessions.treeCacheBreak")}</span>
                      )}
                    </div>
                    <span className="shrink-0 font-mono text-[10.5px] text-fg-subtle tabular-nums">
                      {formatClock(turn.timestamp)}
                    </span>
                  </div>

                  <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-fg-muted tabular-nums">
                    <span className="truncate font-mono">{turn.model}</span>
                    <span className="shrink-0">
                      {formatTokens(ctxTokens, locale)}
                      {hitPct !== null && (
                        <span
                          className={cn(
                            "ml-1.5 font-semibold",
                            hitPct >= 70 ? "text-success" : hitPct >= 30 ? "text-warning" : "text-danger",
                          )}
                        >
                          {hitPct}%
                        </span>
                      )}
                    </span>
                  </div>

                  {turn.lastUserPreview && (
                    <div className="mt-0.5 truncate text-[11px] text-fg-subtle">
                      {turn.lastUserPreview}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </aside>
  );
}
