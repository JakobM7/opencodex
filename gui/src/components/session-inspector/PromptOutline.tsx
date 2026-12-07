import { useState } from "react";
import { useI18n } from "../../i18n/shared";
import { formatTokens } from "../../format-tokens";
import { IconChevron } from "../../icons";
import { cn } from "@/lib/utils";
import type { CapturedTurn, PromptSectionHeading } from "./api";
import { xmlTagColorIndex } from "./markdown-parser";

function resolveOutlineXmlMeta(heading: PromptSectionHeading): { tagName: string; hint?: string } | null {
  if (heading.xmlTagName) {
    const prefix = `<${heading.xmlTagName}>`;
    const rest = heading.title.startsWith(prefix) ? heading.title.slice(prefix.length).replace(/^\s*·\s*/, "").trim() : "";
    return { tagName: heading.xmlTagName, ...(rest ? { hint: rest } : {}) };
  }
  const m = /^<([A-Za-z][A-Za-z0-9_.:-]*)>(?:\s*·\s*(.+))?$/.exec(heading.title.trim());
  if (!m) return null;
  return { tagName: m[1]!, ...(m[2]?.trim() ? { hint: m[2]!.trim() } : {}) };
}

function OutlineHeadingRow({
  heading,
  blockId,
  activeAnchorId,
  locale,
  onJumpToAnchor,
}: {
  heading: PromptSectionHeading;
  blockId: string;
  activeAnchorId: string | null;
  locale: string;
  onJumpToAnchor: (anchorId: string, parentBlockId?: string) => void;
}) {
  const xml = resolveOutlineXmlMeta(heading);
  const depth = Math.min(4, heading.depth ?? Math.max(0, heading.level - 1));
  const colorIdx = xml ? xmlTagColorIndex(xml.tagName) : undefined;
  const indentPx = 6 + depth * 12;

  return (
    <li>
      <button
        type="button"
        className={cn(
          "si-outline-sublink",
          xml && "si-outline-sublink--xml",
          colorIdx !== undefined && `si-xml-c${colorIdx}`,
          activeAnchorId === heading.id && "si-outline-sublink--active",
        )}
        style={{ paddingLeft: `${indentPx}px` }}
        onClick={() => onJumpToAnchor(heading.id, blockId)}
        title={heading.title}
      >
        <span className="si-outline-sublink-main">
          {depth > 0 && <span className="si-outline-nest-branch" aria-hidden />}
          {xml ? (
            <>
              <span className="si-outline-xml-bar" aria-hidden />
              <code className="si-outline-xml-tag">{`<${xml.tagName}>`}</code>
              {xml.hint && <span className="si-outline-xml-hint">{xml.hint}</span>}
            </>
          ) : (
            <span className={cn("truncate", heading.level === 1 && "font-medium")}>{heading.title}</span>
          )}
        </span>
        {heading.estimatedTokens > 0 && (
          <span className="si-outline-tok">{formatTokens(heading.estimatedTokens, locale)}</span>
        )}
      </button>
    </li>
  );
}

interface PromptOutlineProps {
  turn: CapturedTurn;
  activeAnchorId: string | null;
  onJumpToAnchor: (anchorId: string, parentBlockId?: string) => void;
}

export function PromptOutline({ turn, activeAnchorId, onJumpToAnchor }: PromptOutlineProps) {
  const { t, locale } = useI18n();
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());

  const toggleGroup = (id: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const diverged = turn.divergence.status === "diverged";
  const divergentIdx = diverged ? turn.divergence.firstDivergentBlockIndex : undefined;
  const cutoffIdx = turn.cacheCutoff.estimatedCutoffBlockIndex;
  const cachedTokens = turn.cacheCutoff.cachedTokens;
  const responseBlocks = turn.responseBlocks ?? [];
  const maxBlockTokens = Math.max(
    1,
    ...turn.blocks.map(b => b.estimatedTokens),
    ...responseBlocks.map(b => b.estimatedTokens),
  );

  return (
    <aside className="si-col si-col-outline" aria-label={t("sessions.outlineTitle")}>
      <div className="si-col-head">
        <span className="si-col-title">{t("sessions.outlineTitle")}</span>
        <span className="font-mono text-[11px] text-fg-subtle tabular-nums">
          ~{formatTokens(turn.totalEstimatedTokens, locale)}
        </span>
      </div>

      {/* Quick Jump Actions for Cache Break, Cutoff, and Model Response */}
      {(divergentIdx !== undefined || (cutoffIdx !== undefined && cachedTokens > 0) || responseBlocks.length > 0) && (
        <div className="si-outline-jumps">
          {divergentIdx !== undefined && turn.blocks[divergentIdx] && (
            <button
              type="button"
              className="si-mini-btn si-mini-btn--danger"
              onClick={() => onJumpToAnchor(turn.blocks[divergentIdx]!.id)}
            >
              {t("sessions.jumpToBreak")}
            </button>
          )}
          {cutoffIdx !== undefined && cachedTokens > 0 && turn.blocks[cutoffIdx] && (
            <button
              type="button"
              className="si-mini-btn si-mini-btn--cache"
              onClick={() => onJumpToAnchor("si-cache-cutoff-marker")}
            >
              {t("sessions.jumpToCutoff")}
            </button>
          )}
          {responseBlocks.length > 0 && (
            <button
              type="button"
              className="si-mini-btn si-mini-btn--response"
              onClick={() => onJumpToAnchor(responseBlocks[0]!.id)}
            >
              {t("sessions.jumpToResponse")}
            </button>
          )}
        </div>
      )}

      <nav className="si-col-scroll si-outline-scroll" aria-label={t("sessions.outlineTitle")}>
        <ul className="si-outline-list">
          {turn.blocks.map(block => {
            const hasHeadings = (block.headings?.length ?? 0) > 0;
            const hasTools = block.kind === "tool-definitions" && (block.tools?.length ?? 0) > 0;
            const hasChildren = hasHeadings || hasTools;
            // Default tools group collapsed if >8 tools so outline stays clean; headings expanded!
            const defaultCollapsed = hasTools && (block.tools?.length ?? 0) > 8;
            const isGroupCollapsed = collapsedGroups.has(block.id) ? !defaultCollapsed : defaultCollapsed;
            const isDivergent = divergentIdx === block.index;
            const isCutoff = cutoffIdx === block.index;
            const isActive = activeAnchorId === block.id
              || (block.headings?.some(h => h.id === activeAnchorId) ?? false);
            const widthPct = Math.min(100, Math.max(4, Math.round((block.estimatedTokens / maxBlockTokens) * 100)));

            return (
              <li key={block.id} className="si-outline-node">
                <div
                  className={cn(
                    "si-outline-row",
                    isActive && "si-outline-row--active",
                    isDivergent && "si-outline-row--diverged",
                  )}
                >
                  {hasChildren ? (
                    <button
                      type="button"
                      className="si-outline-chevron"
                      onClick={() => toggleGroup(block.id)}
                      aria-expanded={!isGroupCollapsed}
                      aria-label={block.label}
                    >
                      <IconChevron className={cn("size-3 transition-transform", !isGroupCollapsed && "rotate-90")} />
                    </button>
                  ) : (
                    <span className="si-outline-spacer" aria-hidden />
                  )}

                  <button
                    type="button"
                    className="si-outline-link"
                    onClick={() => onJumpToAnchor(block.id)}
                    title={block.preview}
                  >
                    <span className={cn("si-outline-dot", `si-outline-dot--${block.kind}`)} aria-hidden />
                    <span className="si-outline-label">{block.label}</span>

                    {isDivergent && (
                      <span className="si-outline-badge si-outline-badge--danger" title={t("sessions.prefixChangedBadge")}>
                        !
                      </span>
                    )}
                    {block.cacheControl && (
                      <span
                        className="si-outline-badge si-outline-badge--cache"
                        title={t("sessions.cacheBreakpointBadge", { ttl: block.cacheControl.ttl ?? "5m" })}
                      >
                        {block.cacheControl.ttl ?? "5m"}
                      </span>
                    )}
                    <span className="si-outline-tok">{formatTokens(block.estimatedTokens, locale)}</span>
                  </button>

                  {/* Subtle proportional token-size bar */}
                  <span
                    aria-hidden
                    className={cn(
                      "si-outline-bar",
                      isDivergent && "si-outline-bar--danger",
                      block.cacheControl && "si-outline-bar--cache",
                    )}
                    style={{ width: `${widthPct}%` }}
                  />
                </div>

                {/* Nested Markdown Headings (like AGENTS.md / Working principles / Environment) */}
                {hasHeadings && !isGroupCollapsed && (
                  <ul className="si-outline-sublist">
                    {block.headings!.map(heading => (
                      <OutlineHeadingRow
                        key={heading.id}
                        heading={heading}
                        blockId={block.id}
                        activeAnchorId={activeAnchorId}
                        locale={locale}
                        onJumpToAnchor={onJumpToAnchor}
                      />
                    ))}
                  </ul>
                )}

                {/* Nested Tool Names */}
                {hasTools && !isGroupCollapsed && (
                  <ul className="si-outline-sublist">
                    {block.tools!.map((tool, ti) => (
                      <li key={`${tool.name}-${ti}`}>
                        <button
                          type="button"
                          className={cn(
                            "si-outline-sublink si-outline-lvl-2",
                            isDivergent && turn.divergence.firstDivergentToolName === tool.name && "text-danger font-semibold",
                          )}
                          onClick={() => onJumpToAnchor(block.id)}
                          title={tool.description ?? tool.name}
                        >
                          <span className="truncate font-mono text-[11.5px]">{tool.name}</span>
                          {tool.cacheControl && (
                            <span className="si-outline-badge si-outline-badge--cache">{tool.cacheControl.ttl ?? "5m"}</span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}

                {/* Estimated Cache Cutoff horizontal marker right in the outline */}
                {isCutoff && cachedTokens > 0 && (
                  <div className="si-outline-cutoff" title={t("sessions.cacheCutoffLabel", { tokens: formatTokens(cachedTokens, locale), pct: "" })}>
                    <span className="si-outline-cutoff-rule" />
                    <span className="si-outline-cutoff-text">~{formatTokens(cachedTokens, locale)}</span>
                    <span className="si-outline-cutoff-rule" />
                  </div>
                )}
              </li>
            );
          })}

          {responseBlocks.length > 0 && (
            <li className="si-outline-response-divider">
              <span className="si-outline-response-rule" />
              <span className="si-outline-response-text">{t("sessions.responseOutputBadge")}</span>
              <span className="si-outline-response-rule" />
            </li>
          )}

          {responseBlocks.map(block => {
            const hasHeadings = (block.headings?.length ?? 0) > 0;
            const isGroupCollapsed = collapsedGroups.has(block.id);
            const isActive = activeAnchorId === block.id
              || (block.headings?.some(h => h.id === activeAnchorId) ?? false);
            const widthPct = Math.min(100, Math.max(4, Math.round((block.estimatedTokens / maxBlockTokens) * 100)));

            return (
              <li key={block.id} className="si-outline-node">
                <div className={cn("si-outline-row", isActive && "si-outline-row--active")}>
                  {hasHeadings ? (
                    <button
                      type="button"
                      className="si-outline-chevron"
                      onClick={() => toggleGroup(block.id)}
                      aria-expanded={!isGroupCollapsed}
                      aria-label={block.label}
                    >
                      <IconChevron className={cn("size-3 transition-transform", !isGroupCollapsed && "rotate-90")} />
                    </button>
                  ) : (
                    <span className="si-outline-spacer" aria-hidden />
                  )}

                  <button
                    type="button"
                    className="si-outline-link"
                    onClick={() => onJumpToAnchor(block.id)}
                    title={block.preview}
                  >
                    <span className={cn("si-outline-dot", `si-outline-dot--${block.kind}`)} aria-hidden />
                    <span className="si-outline-label">{block.label}</span>
                    <span className="si-outline-tok">{formatTokens(block.estimatedTokens, locale)}</span>
                  </button>

                  <span aria-hidden className="si-outline-bar si-outline-bar--response" style={{ width: `${widthPct}%` }} />
                </div>

                {hasHeadings && !isGroupCollapsed && (
                  <ul className="si-outline-sublist">
                    {block.headings!.map(heading => (
                      <OutlineHeadingRow
                        key={heading.id}
                        heading={heading}
                        blockId={block.id}
                        activeAnchorId={activeAnchorId}
                        locale={locale}
                        onJumpToAnchor={onJumpToAnchor}
                      />
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </nav>
    </aside>
  );
}
