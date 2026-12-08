import type { CapturedTurnSummary } from "./api";

export const TREE_ROW_HEIGHT = 70;
export const TREE_LANE_SPACING = 14;
export const TREE_BASE_X = 12;

export const TREE_LANE_COLORS = [
  "var(--ocx-fg-subtle, rgba(148, 163, 184, 0.7))",
  "var(--ocx-accent, #3b82f6)",
  "var(--ocx-warning, #d97706)",
  "#8b5cf6",
  "#10b981",
] as const;

export interface SwimlaneLayout {
  laneByIndex: number[];
  parentIdxByIndex: Array<number | undefined>;
  maxLane: number;
}

/**
 * Assign non-overlapping vertical swimlane columns to branches (Git Graph interval coloring):
 * - `"main"` always stays pinned to lane 0.
 * - Each side branch gets the lowest lane >= 1 that does not collide with another active branch's
 *   vertical row span, freeing the lane again once the branch ends.
 */
export function computeSwimlaneLayout(turns: readonly CapturedTurnSummary[]): SwimlaneLayout {
  const indexById = new Map<string, number>();
  turns.forEach((turn, idx) => indexById.set(turn.id, idx));

  const parentIdxByIndex = turns.map(turn =>
    turn.tree.parentTurnId ? indexById.get(turn.tree.parentTurnId) : undefined,
  );

  const branchSpans = new Map<string, { start: number; end: number }>();
  turns.forEach((turn, idx) => {
    const branchId = turn.tree.branchId || "main";
    if (branchId === "main") return;
    const parentIdx = parentIdxByIndex[idx];
    const spanStart = parentIdx !== undefined ? Math.min(parentIdx, idx) : idx;
    const existing = branchSpans.get(branchId);
    if (!existing) {
      branchSpans.set(branchId, { start: spanStart, end: idx });
    } else {
      existing.start = Math.min(existing.start, spanStart);
      existing.end = Math.max(existing.end, idx);
    }
  });

  const orderedBranches = [...branchSpans.entries()].sort((a, b) => a[1].start - b[1].start);
  const laneEndByCol: number[] = [];
  const laneByBranchId = new Map<string, number>();
  laneByBranchId.set("main", 0);

  for (const [branchId, span] of orderedBranches) {
    let assigned = -1;
    for (let col = 0; col < laneEndByCol.length; col++) {
      if (laneEndByCol[col]! < span.start) {
        assigned = col;
        laneEndByCol[col] = span.end;
        break;
      }
    }
    if (assigned === -1) {
      assigned = laneEndByCol.length;
      laneEndByCol.push(span.end);
    }
    laneByBranchId.set(branchId, assigned + 1);
  }

  let maxLane = 0;
  const laneByIndex = turns.map(turn => {
    const lane = laneByBranchId.get(turn.tree.branchId || "main") ?? 0;
    if (lane > maxLane) maxLane = lane;
    return lane;
  });

  return { laneByIndex, parentIdxByIndex, maxLane };
}

const SVG_MOVE = String.fromCharCode(77);
const SVG_LINE = String.fromCharCode(76);
const SVG_CURVE = String.fromCharCode(67);

export function buildTreeConnectorPath(px: number, py: number, x: number, y: number): string {
  if (px === x) return `${SVG_MOVE} ${px} ${py} ${SVG_LINE} ${x} ${y}`;
  if (x > px) {
    const bendEnd = Math.min(y - 6, py + 22);
    const midY = py + (bendEnd - py) * 0.5;
    return `${SVG_MOVE} ${px} ${py} ${SVG_CURVE} ${px} ${midY}, ${x} ${midY}, ${x} ${bendEnd} ${SVG_LINE} ${x} ${y}`;
  }
  const bendStart = Math.max(py + 6, y - 22);
  const midY = bendStart + (y - bendStart) * 0.5;
  return `${SVG_MOVE} ${px} ${py} ${SVG_LINE} ${px} ${bendStart} ${SVG_CURVE} ${px} ${midY}, ${x} ${midY}, ${x} ${y}`;
}
