import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DataFrame, Field, GrafanaTheme2, LinkModel, PanelProps } from '@grafana/data';
import { PanelDataErrorView } from '@grafana/runtime';
import { RadioButtonGroup, useTheme2 } from '@grafana/ui';
import { CellModel, FleetGridOptions, normalizeCategoryStyle } from '../types';
import { buildModel, PanelModel } from '../data/model';
import { MetricInfo } from '../data/display';
import { CategoryModel } from '../data/categories';
import { computeLayout, LayoutResult } from '../layout/layout';
import { renderCanvas } from '../render/renderer';
import { hitTest } from '../render/hitTest';
import { splitRects } from '../render/split';
import { drilldownSeries, getCellLinks } from '../drilldown/series';
import { fetchDrilldownFrames } from '../drilldown/requery';
import { FlowLayers } from './FlowLayers';
import { FlowLegend } from './FlowLegend';
import { FlowTooltipSection, flowTooltipRows } from './FlowTooltipSection';
import { useCellQueries, useFlowModel, useFlowOverlay, withFlowWarnings } from './useFlowOverlay';
import { useCellSelection, useSelectionBarHeight } from './useCellSelection';
import { useSelectionExport } from './useSelectionExport';
import { SelectionFooter } from './SelectionBar';
import { SelectionBand } from './SelectionBand';
import { CellTooltip } from './CellTooltip';
import { DrilldownPopover } from './DrilldownPopover';
import { RangeLegend } from './RangeLegend';
import { SplitLegend } from './SplitLegend';
import { CategoryLegend } from './CategoryLegend';
import { placeOverlay, VisibleBounds } from './overlay';
import { cellRangeFor } from '../data/cellRange';

// Header height fallback for when showHeader is on (the actual height is measured after layout and overwrites this)
const HEADER_H = 32;
// Height of the banner showing warnings such as partial exclusions (subtracted from the canvas area)
const WARN_H = 20;
const LINK_MENU_W = 240;
const LINK_MENU_ROW_H = 28;
// Fixed dimensions for deterministically computing the menu height (assumes box-sizing: border-box)
const LINK_MENU_PAD = 4;
const LINK_MENU_BORDER = 1;

const measureVisibleBounds = (el: HTMLElement): VisibleBounds => {
  const minX = el.scrollLeft;
  const minY = el.scrollTop;
  return { minX, minY, maxX: minX + el.clientWidth, maxY: minY + el.clientHeight };
};

// The width that the scroll container shows: the panel's width without a vertical scrollbar. Before the
// first measurement it is the panel's width.
const visibleWidth = (bounds: VisibleBounds, width: number): number => {
  const measured = bounds.maxX - bounds.minX;
  return measured > 0 ? Math.min(width, measured) : width;
};

const sameVisibleBounds = (a: VisibleBounds, b: VisibleBounds): boolean =>
  a.minX === b.minX && a.minY === b.minY && a.maxX === b.maxX && a.maxY === b.maxY;

// fitContent is on PanelProps only after the Auto Grid API lands in @grafana/data.
// Older hosts omit it; treat missing as false so the fixed-height path stays default.
type FleetGridPanelProps = PanelProps<FleetGridOptions> & { fitContent?: boolean };

// Honor a hover only while the legend is visible and the value still exists in the current category model,
// so a stale hover (chip unmounted by hiding the legend, a category-model change, or a data update that
// never fired mouseleave/blur) can't leave a highlight stuck on.
function resolveEffectiveHover(
  legendVisible: boolean,
  hoverCategory: string | undefined,
  category: CategoryModel | undefined
): string | undefined {
  if (!legendVisible || !hoverCategory) {
    return undefined;
  }
  return category?.colorByValue.has(hoverCategory) ? hoverCategory : undefined;
}

// Keep the user's selection while it is still one of the panel's refIds; otherwise fall back to the first refId.
function resolveSelectedRefId(selected: string | undefined, refIds: string[]): string {
  if (selected && refIds.includes(selected)) {
    return selected;
  }
  return refIds[0] ?? 'A';
}

function scrollContainerStyle(width: number, viewportH: number, layout: LayoutResult): React.CSSProperties {
  return {
    width,
    height: viewportH,
    position: 'relative',
    // Scrolls when the cells do not fit even at S_MIN, and when the selection bar takes the bottom of the box.
    overflowY: layout.scrollable || layout.contentHeight > viewportH ? 'auto' : 'hidden',
    // For configurations that don't fit within the width even at S_MIN (e.g. too many columns), prevent clipping with horizontal scroll
    overflowX: layout.contentWidth > width ? 'auto' : 'hidden',
  };
}

// Shown instead of the canvas when no cell qualifies for rendering: the warnings if any, otherwise a generic data error.
const NoCellsMessage: React.FC<{ warnings: string[] }> = ({ warnings }) => (
  <div role="alert" style={{ padding: 8 }}>
    {warnings.length > 0 ? (
      warnings.map((w) => (
        <p key={w} style={{ margin: '2px 0' }}>
          {w}
        </p>
      ))
    ) : (
      <p>
        Could not build numeric cells from the query results. Check that your queries return numeric values and that the
        hierarchy levels match your labels.
      </p>
    )}
  </div>
);

// Always show warnings (e.g. partial exclusion) even when cells render successfully. Keep it to a single-line banner so it isn't intrusive.
const WarningBanner: React.FC<{ warnings: string[]; theme: GrafanaTheme2 }> = ({ warnings, theme }) => {
  if (warnings.length === 0) {
    return null;
  }
  return (
    <div
      role="alert"
      style={{
        height: WARN_H,
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        overflow: 'hidden',
        padding: '0 6px',
        fontSize: 11,
        color: theme.colors.warning.text,
        background: theme.colors.warning.transparent,
      }}
    >
      {warnings.map((w) => (
        // The banner is one line and cuts a long warning with an ellipsis; the title has it in full.
        <span key={w} title={w} style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {w}
        </span>
      ))}
    </div>
  );
};

interface PanelHeaderProps {
  headerRef: React.RefObject<HTMLDivElement>;
  model: PanelModel;
  isSplit: boolean;
  selectedRefId: string;
  selectedMetricInfo: MetricInfo | undefined;
  onSelectRefId: (refId: string) => void;
  width: number;
  categoryLegendVisible: boolean;
  effectiveSelection: string[];
  setSelectedCategories: React.Dispatch<React.SetStateAction<string[]>>;
  onHoverCategory: (value: string | undefined) => void;
  /** Further legends shown after the built-in ones (the flow overlay's legend). */
  children?: React.ReactNode;
}

const PanelHeader: React.FC<PanelHeaderProps> = ({
  headerRef,
  model,
  isSplit,
  selectedRefId,
  selectedMetricInfo,
  onSelectRefId,
  width,
  categoryLegendVisible,
  effectiveSelection,
  setSelectedCategories,
  onHoverCategory,
  children,
}) => (
  <div ref={headerRef} style={{ minHeight: HEADER_H, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
    {isSplit ? (
      // In split mode, each position entry carries its own metric range.
      <SplitLegend metricInfos={model.metricInfos} rangeInfosByRef={model.rangeInfosByRef} />
    ) : (
      <>
        {model.refIds.length > 1 && (
          <RadioButtonGroup
            size="sm"
            // Choices are based on refId. A 0-series query has no metricInfo, so it falls back to using the refId as the display name
            options={model.refIds.map((refId) => ({
              value: refId,
              label: model.metricInfos.find((m) => m.refId === refId)?.name ?? refId,
            }))}
            value={selectedRefId}
            onChange={onSelectRefId}
          />
        )}
        <RangeLegend
          metricInfo={selectedMetricInfo}
          metricName={selectedRefId}
          width={width}
          rangeInfos={selectedMetricInfo ? model.rangeInfosByRef.get(selectedMetricInfo.refId) : undefined}
        />
      </>
    )}
    {categoryLegendVisible && model.category && (
      <CategoryLegend
        category={model.category}
        selectedValues={effectiveSelection}
        onToggle={(value) =>
          setSelectedCategories((current) =>
            current.includes(value) ? current.filter((selectedValue) => selectedValue !== value) : [...current, value]
          )
        }
        onClear={() => setSelectedCategories([])}
        onHover={onHoverCategory}
      />
    )}
    {children}
  </div>
);

export const FleetGridPanel: React.FC<FleetGridPanelProps> = (props) => {
  const { data, width, height, options, timeZone, fitContent } = props;
  const theme = useTheme2();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const setScrollRef = useCallback((element: HTMLDivElement | null) => {
    setScrollElement((current) => (current === element ? current : element));
  }, []);
  const [scrollTop, setScrollTop] = useState(0);
  const [selected, setSelected] = useState<string | undefined>(options.defaultMetric || undefined);
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [hoverCategory, setHoverCategory] = useState<string | undefined>(undefined);
  const [hover, setHover] = useState<{ cell: CellModel; x: number; y: number } | null>(null);
  // Popover/link menu origins are kept in content coordinates. Visible bounds are measured separately so an open overlay follows panel resizes.
  const [popover, setPopover] = useState<{
    cell: CellModel;
    x: number;
    y: number;
  } | null>(null);
  const [linkMenu, setLinkMenu] = useState<{
    links: Array<LinkModel<Field>>;
    x: number;
    y: number;
  } | null>(null);
  const [visibleBounds, setVisibleBounds] = useState<VisibleBounds>({ minX: 0, minY: 0, maxX: 0, maxY: 0 });
  const updateVisibleBounds = useCallback((el: HTMLElement) => {
    const measured = measureVisibleBounds(el);
    setVisibleBounds((current) => (sameVisibleBounds(current, measured) ? current : measured));
    return measured;
  }, []);
  // Range frames fetched on demand for drilldown during instant queries (cached per panel)
  const [drillFrames, setDrillFrames] = useState<DataFrame[] | null>(null);
  const [drillLoading, setDrillLoading] = useState(false);
  const [drillError, setDrillError] = useState(false);
  const drillCacheId = useRef<string | undefined>(undefined);
  // Requery generation token. Advanced every time requestId changes, used to decide whether to discard responses from stale in-flight requests
  const drillGen = useRef(0);

  // The flow overlay's edge query is not a cell metric: the cells are built without it. While no edge
  // query is named, these are the panel's own frames, target refIds and request, and `model` is the cell
  // model itself.
  const { series: cellSeries, targetRefIds, request: cellRequest } = useCellQueries(data, options);
  const cellModel = useMemo(
    () => buildModel(cellSeries, options, theme, timeZone, targetRefIds),
    [cellSeries, options, theme, timeZone, targetRefIds]
  );
  const flowModel = useFlowModel(data, options, cellModel.root, theme, timeZone);
  const model = useMemo(() => withFlowWarnings(cellModel, flowModel), [cellModel, flowModel]);
  const effectiveSelection = useMemo(
    () => selectedCategories.filter((value) => model.category?.colorByValue.has(value) ?? false),
    [selectedCategories, model.category]
  );
  // The category legend is the only source of hover, so hover is meaningful only while it is shown.
  const categoryLegendVisible = !!model.category && options.showCategoryLegend !== false;
  const effectiveHover = resolveEffectiveHover(categoryLegendVisible, hoverCategory, model.category);
  useEffect(() => {
    // The selection/hover are view-only state and must be cleared when the category meaning changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelectedCategories([]);
    setHoverCategory(undefined);
  }, [options.categoryLabel]);
  useEffect(() => {
    // Discard a lingering hover as soon as it stops being valid — the legend is hidden, or the hovered value
    // dropped out of the current category model (e.g. a data update removed just that value). Otherwise the
    // stale value survives and would re-fire, with no mouse interaction, if the same value later returns.
    // Guarded, so it settles in one pass rather than cascading.
    const hoverStillValid = categoryLegendVisible && (model.category?.colorByValue.has(hoverCategory ?? '') ?? false);
    if (hoverCategory !== undefined && !hoverStillValid) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setHoverCategory(undefined);
    }
  }, [categoryLegendVisible, model.category, hoverCategory]);

  // displayMode was already registered in Task 14, but dashboards saved before that registration lack the key. Normalize it to single by default
  const displayMode = options.displayMode ?? 'single';
  // Align the split determination with renderer (draws zones when metricInfos>0). A refId with 0 series has no MetricInfo and is excluded from zones/legend
  const isSplit = displayMode === 'split' && model.metricInfos.length > 0;
  // The range is part of the panel's visual encoding, so reserve header space even when only one metric is available.
  const showHeader = true;
  // Measure the actual header height and subtract it from the canvas area. Prevents overlap even when the legend wraps past 32px with many metrics.
  // In environments where measurement isn't possible (jsdom), fall back to HEADER_H. Track changes with ResizeObserver since wrapping changes with width.
  const [headerH, setHeaderH] = useState(0);
  useLayoutEffect(() => {
    const el = showHeader ? headerRef.current : null;
    const measure = () => {
      // Sync the actual DOM measurement after layout is finalized into React state (measure-then-set).
      setHeaderH(el && el.offsetHeight ? el.offsetHeight : showHeader ? HEADER_H : 0);
    };
    measure();
    if (el && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [showHeader, model, width]);
  // If there's a warning (e.g. partial exclusion), also subtract the banner height
  const warnH = model.warnings.length > 0 ? WARN_H : 0;
  const bodyH = Math.max(0, height - headerH - warnH);
  // Fit-content: Grafana's innerHeight is 0 by design. Ignore it and lay out at
  // unbounded height so cell size follows width (typically S_MAX) and contentHeight
  // becomes the panel's natural height. The Auto Grid cell CSS enforces min/max.
  const layoutHeight = fitContent ? Number.POSITIVE_INFINITY : bodyH;

  const layout = useMemo(
    () => computeLayout(model.root, options.levels, width, layoutHeight),
    [model.root, options.levels, width, layoutHeight]
  );
  const viewportH = fitContent ? layout.contentHeight : bodyH;

  useLayoutEffect(() => {
    if (!scrollElement) {
      return undefined;
    }
    const measure = () => updateVisibleBounds(scrollElement);
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure);
      observer.observe(scrollElement);
      return () => observer.disconnect();
    }
    return undefined;
  }, [scrollElement, width, viewportH, updateVisibleBounds]);

  const selectedRefId = resolveSelectedRefId(selected, model.refIds);
  const selectedMetricInfo = model.metricInfos.find((info) => info.refId === selectedRefId);

  // Cell selection (Shift+click, Shift+drag): viewer-local state, like the metric and category selections.
  // A Shift press takes the pointer for as long as the button is down: it ends the hover, and with the
  // hover the tooltip and the focus that the flow overlay gives the hovered cell, and the pointer does not
  // hover again until the press ends. The focus that an open popover keeps lasts as long as the popover.
  const hideHover = useCallback(() => setHover(null), []);
  const {
    selection: selectionState,
    resolved: cellSelection,
    selectedSet: selectedCells,
    gestures: selectionGestures,
    bandRef: selectionBandRef,
    barRef: selectionBarRef,
    clear: clearSelection,
  } = useCellSelection(model.root, layout, options.levels, hideHover);
  const selectionExport = useSelectionExport(
    selectionState,
    cellSelection,
    options.selectionLabel,
    options.selectionVariable,
    options.levels
  );
  // The selection bar appears under the grid. The layout above ignores it on purpose: the cells stay
  // where they are when the first cell is selected, and the grid scrolls if the bar takes its last rows.
  const gridViewportH = Math.max(0, viewportH - useSelectionBarHeight(selectionBarRef, cellSelection, fitContent));

  // The flow overlay paints its own canvases. The hovered cell's edges are emphasised; an open popover
  // keeps its cell's edges emphasised while the pointer is elsewhere. The selected cells are not passed:
  // a selection changes neither the arcs at rest nor the arcs in focus. The layers get the height of the
  // grid's box without the selection bar, like the cell canvas, so that all three canvases stay one size.
  const flowRestRef = useRef<HTMLCanvasElement>(null);
  const flowFocusRef = useRef<HTMLCanvasElement>(null);
  const flow = useFlowOverlay({
    model: flowModel,
    restRef: flowRestRef,
    focusRef: flowFocusRef,
    layout,
    viewportW: visibleWidth(visibleBounds, width),
    viewportH: gridViewportH,
    theme,
    hovered: hover,
    pinned: popover,
  });
  const flowLegend = useMemo(
    () => <FlowLegend model={flowModel} tooLarge={flow.tooLarge} />,
    [flowModel, flow.tooLarge]
  );

  useEffect(() => {
    if (canvasRef.current) {
      renderCanvas(canvasRef.current, {
        layout,
        metricInfos: model.metricInfos,
        selectedRefId,
        displayMode,
        showValues: options.showValues,
        missingColor: options.missingColor,
        category: model.category,
        selectedCells,
        categoryStyle: normalizeCategoryStyle(options.categoryStyle),
        selectedCategoryValues: effectiveSelection,
        hoverCategoryValue: effectiveHover,
        theme,
        scrollTop,
        viewportH: gridViewportH,
      });
    }
  }, [
    layout,
    model,
    selectedCells,
    selectedRefId,
    displayMode,
    options,
    theme,
    scrollTop,
    gridViewportH,
    effectiveSelection,
    effectiveHover,
  ]);

  // When panel data updates, discard the cache/error/loading state and advance the generation (cache is invalidated per panel via requestId).
  // Advancing the generation ensures that responses from stale in-flight requests (success/failure/finally) are reliably discarded by the guard downstream.
  // Loading is also reset, so even if a stale request's finally is skipped by the guard, the new loading state doesn't get stuck (no deadlock).
  useEffect(() => {
    if (data.request?.requestId !== drillCacheId.current) {
      drillGen.current += 1;
      setDrillFrames(null);
      setDrillError(false);
      setDrillLoading(false);
    }
  }, [data.request?.requestId]);

  // When the popover opens, requery (once per refresh) if there's a metric from an instant query with no time series on hand.
  // Don't requery for range-only cases (range data may already be on hand). The drillError guard prevents a retry loop on failure.
  // The response captures the generation at fetch start, and is only applied when it matches the generation at arrival time; otherwise it's discarded as stale.
  useEffect(() => {
    if (!popover || drillFrames || drillLoading || drillError || !cellRequest) {
      return;
    }
    // No requery needed if the data on hand comes from a range query. Only run it when there's an instant target
    const hasInstant = (cellRequest.targets ?? []).some((t) => (t as { instant?: boolean }).instant);
    if (!hasInstant) {
      return;
    }
    const cellLabels = popover.cell.labelSets ?? popover.cell.labels;
    const missing = model.metricInfos.some(
      (info) => drilldownSeries(data.series, info.refId, cellLabels, options.spatialAggregation).frame === null
    );
    if (!missing) {
      return;
    }
    const gen = drillGen.current;
    const requestId = cellRequest.requestId;
    // Intentional async fetch triggered from the popover. loading is both the in-progress UI and a re-entrancy guard, so it must be set synchronously
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDrillLoading(true);
    fetchDrilldownFrames(cellRequest)
      .then((frames) => {
        if (drillGen.current !== gen) {
          return; // Discard stale responses that arrive after requestId has changed
        }
        drillCacheId.current = requestId;
        setDrillFrames(frames);
      })
      .catch(() => {
        if (drillGen.current !== gen) {
          return; // Don't reflect an old request's failure into the new error state
        }
        setDrillError(true);
      })
      .finally(() => {
        if (drillGen.current !== gen) {
          return; // Don't let an old request's finally clear the new loading state
        }
        setDrillLoading(false);
      });
  }, [
    popover,
    drillFrames,
    drillLoading,
    drillError,
    data,
    cellRequest,
    model.metricInfos,
    options.spatialAggregation,
  ]);

  // Close the popover/menu on an outside pointer-down (the popover side guards with stopPropagation)
  useEffect(() => {
    const close = () => {
      setPopover(null);
      setLinkMenu(null);
    };
    document.addEventListener('pointerdown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
    };
  }, []);

  // Close the popover/menu on Esc. Grafana's keyboard shortcuts handle Esc on document and stop it there, so a
  // window listener in the bubble phase never sees it, and the same key press would also leave the panel view.
  // While an overlay is open, take Esc first (window, capture phase) and stop it so that it only closes the overlay.
  const overlayOpen = popover !== null || linkMenu !== null;
  useEffect(() => {
    if (!overlayOpen) {
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setPopover(null);
        setLinkMenu(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [overlayOpen]);

  // Link execution: for links that carry a LinkModel.onClick (e.g. in-panel SPA navigation), prefer that
  const followLink = (link: LinkModel<Field>, e: React.MouseEvent) => {
    if (link.onClick) {
      link.onClick(e);
      return;
    }
    window.open(link.href, link.target ?? '_self');
  };

  if (data.series.length === 0) {
    return <PanelDataErrorView panelId={props.id} data={data} />;
  }
  if (options.levels.length === 0) {
    return <p>Please configure hierarchy levels in the panel options.</p>;
  }
  // When no cells qualify for rendering at all, don't silently show an empty canvas — state the reason explicitly.
  // If there's a warning, show it; otherwise show a data error to the effect of "unable to build numeric cells" (spec: never silently show an empty display).
  if (layout.cells.length === 0) {
    return <NoCellsMessage warnings={model.warnings} />;
  }

  return (
    <div
      style={{ width, height: fitContent ? 'auto' : height, overflow: 'hidden' }}
      onKeyDown={(e) => selectionGestures.onKeyDown(e, popover !== null || linkMenu !== null)}
    >
      {showHeader && (
        <PanelHeader
          headerRef={headerRef}
          model={model}
          isSplit={isSplit}
          selectedRefId={selectedRefId}
          selectedMetricInfo={selectedMetricInfo}
          onSelectRefId={setSelected}
          width={width}
          categoryLegendVisible={categoryLegendVisible}
          effectiveSelection={effectiveSelection}
          setSelectedCategories={setSelectedCategories}
          onHoverCategory={setHoverCategory}
        >
          {flowLegend}
        </PanelHeader>
      )}
      <WarningBanner warnings={model.warnings} theme={theme} />
      <div
        ref={setScrollRef}
        style={scrollContainerStyle(width, gridViewportH, layout)}
        {...selectionGestures.containerProps}
        onScroll={(e) => {
          selectionGestures.onScroll(e.currentTarget);
          setScrollTop(e.currentTarget.scrollTop);
          // Close it because scrolling would make the held coordinates diverge from reality
          setPopover(null);
          setLinkMenu(null);
        }}
        onMouseMove={(e) => {
          if (selectionGestures.isGesturing()) {
            return; // A Shift press is selecting cells: no tooltip until it ends
          }
          const rect = e.currentTarget.getBoundingClientRect();
          // Both hitTest and the tooltip are handled in the scroll container's content coordinate system.
          // The absolutely-positioned tooltip child is placed in content coordinates, and hitTest's hit detection also uses content coordinates, so
          // failing to account for the scroll amounts (scrollTop/scrollLeft) causes wrong-cell detection and misplacement while scrolling.
          const cx = e.clientX - rect.left + e.currentTarget.scrollLeft;
          const cy = e.clientY - rect.top + e.currentTarget.scrollTop;
          const hit = hitTest(layout, cx, cy);
          setHover(hit ? { cell: hit.cell, x: cx, y: cy } : null);
        }}
        onMouseLeave={() => setHover(null)}
        onClick={(e) => {
          if (selectionGestures.consumeClick()) {
            return; // This click ends a Shift press, which edits the selection and never drills down
          }
          const rect = e.currentTarget.getBoundingClientRect();
          // Hit-test clicks in the same content coordinate system as hover (including scrollLeft/scrollTop)
          const cx = e.clientX - rect.left + e.currentTarget.scrollLeft;
          const cy = e.clientY - rect.top + e.currentTarget.scrollTop;
          const hit = hitTest(layout, cx, cy);
          if (!hit) {
            setPopover(null);
            setLinkMenu(null);
            return;
          }
          // In split mode, target the metric of the clicked zone for the link
          let clickRefId = selectedRefId;
          if (isSplit) {
            const rects = splitRects(model.metricInfos.length);
            const rel = { x: (cx - hit.x) / hit.w, y: (cy - hit.y) / hit.h };
            const idx = rects.findIndex((r) => rel.x >= r.x && rel.x < r.x + r.w && rel.y >= r.y && rel.y < r.y + r.h);
            if (idx >= 0 && model.metricInfos[idx]) {
              clickRefId = model.metricInfos[idx].refId;
            }
          }
          const info = model.metricInfos.find((m) => m.refId === clickRefId);
          const v = hit.cell.values.get(clickRefId);
          // Data Links take priority: only fields with getLinks return links (the contract is the presence of getLinks, not config.links length).
          // Search across all original label sets, including those from extraction-key collisions.
          const links = getCellLinks(
            data.series,
            clickRefId,
            hit.cell.labelSets ?? hit.cell.labels,
            v != null && info ? cellRangeFor(hit.cell, info).processor(v) : undefined
          );
          if (links.length === 1) {
            followLink(links[0], e);
            return;
          }
          // Measure now for immediate first placement; subsequent commits and ResizeObserver callbacks keep these shared bounds current.
          updateVisibleBounds(e.currentTarget);
          if (links.length > 1) {
            // Show a selection menu for multiple links (clamped to the same visible range as the popover)
            setLinkMenu({ links, x: cx, y: cy });
            setPopover(null);
            return;
          }
          // If there are no links, show a popover with a sparkline from the range data on hand
          setLinkMenu(null);
          setPopover({ cell: hit.cell, x: cx, y: cy });
        }}
      >
        <canvas ref={canvasRef} />
        {/* Bottom to top: the cells with the selection rings (one canvas), the arcs, the rubber band of a
            Shift+drag, then the tooltip, the popover and the link menu. */}
        <FlowLayers active={flow.active} restRef={flowRestRef} focusRef={flowFocusRef} focused={flow.focused} />
        <SelectionBand ref={selectionBandRef} />
        {hover && (
          <CellTooltip
            cell={hover.cell}
            metricInfos={model.metricInfos}
            missingColor={options.missingColor}
            tooltipLabels={options.tooltipLabels}
            x={hover.x}
            y={hover.y}
            minX={visibleBounds.minX}
            minY={visibleBounds.minY}
            maxX={visibleBounds.maxX}
            maxY={visibleBounds.maxY}
            selectsCellAt={(clientX, clientY) =>
              scrollElement !== null && selectionGestures.togglesCell(scrollElement, clientX, clientY, hover.cell)
            }
            extraRows={flowTooltipRows(flow.summary)}
          >
            <FlowTooltipSection model={flowModel} summary={flow.summary} missingColor={options.missingColor} />
          </CellTooltip>
        )}
        {popover && (
          <DrilldownPopover
            cell={popover.cell}
            metricInfos={model.metricInfos}
            // First compose using the range data on hand; if unavailable, compose using the requeried frame (for instant queries)
            seriesFor={(refId) => {
              const cellLabels = popover.cell.labelSets ?? popover.cell.labels;
              const local = drilldownSeries(data.series, refId, cellLabels, options.spatialAggregation);
              if (local.frame) {
                return local;
              }
              return drillFrames
                ? drilldownSeries(drillFrames, refId, cellLabels, options.spatialAggregation)
                : { frame: null, seriesCount: 0, aggregated: false };
            }}
            loading={drillLoading}
            error={drillError}
            x={popover.x}
            y={popover.y}
            minX={visibleBounds.minX}
            minY={visibleBounds.minY}
            maxX={visibleBounds.maxX}
            maxY={visibleBounds.maxY}
            onClose={() => setPopover(null)}
          />
        )}
        {linkMenu &&
          (() => {
            // Deterministically compute the menu height assuming border-box (fixing row height, padding, and border).
            const contentH = linkMenu.links.length * LINK_MENU_ROW_H + LINK_MENU_PAD * 2 + LINK_MENU_BORDER * 2;
            // Clamp a menu taller than the visible range to the visible height, and make all links reachable via internal scroll.
            const availH = Math.max(0, visibleBounds.maxY - visibleBounds.minY);
            const menuH = Math.min(contentH, availH);
            const availableWidth = Math.max(0, visibleBounds.maxX - visibleBounds.minX);
            const menuW = Math.min(LINK_MENU_W, availableWidth);
            const fitsHorizontalChrome = menuW >= (LINK_MENU_PAD + LINK_MENU_BORDER) * 2;
            const horizontalBorder = fitsHorizontalChrome ? LINK_MENU_BORDER : 0;
            const horizontalPadding = fitsHorizontalChrome ? LINK_MENU_PAD : 0;
            // Prevent right/bottom overflow with the same flip + visible-range clamp as the popover
            const { left, top } = placeOverlay(linkMenu.x, linkMenu.y, menuW, menuH, visibleBounds);
            return (
              <div
                role="menu"
                onPointerDown={(e) => e.stopPropagation()}
                // Prevent a click inside the menu from propagating to the container's onClick and triggering hitTest → reopening
                onClick={(e) => e.stopPropagation()}
                style={{
                  position: 'absolute',
                  left,
                  top,
                  width: menuW,
                  maxHeight: menuH,
                  overflowY: contentH > menuH ? 'auto' : 'hidden',
                  boxSizing: 'border-box',
                  zIndex: 30,
                  // Use theme-derived colors instead of a fixed dark color, so it's readable in both light and dark
                  background: theme.colors.background.elevated ?? theme.colors.background.secondary,
                  color: theme.colors.text.primary,
                  border: `${LINK_MENU_BORDER}px solid ${theme.colors.border.medium}`,
                  borderLeftWidth: horizontalBorder,
                  borderRightWidth: horizontalBorder,
                  borderRadius: 4,
                  padding: `${LINK_MENU_PAD}px ${horizontalPadding}px`,
                  boxShadow: theme.shadows.z3,
                }}
              >
                {linkMenu.links.map((l, i) => (
                  <a
                    // May hold semantically different links with the same href, so include the index to make the key unique
                    key={`${i}-${l.href}`}
                    href={l.href}
                    target={l.target}
                    // Links carrying onClick (e.g. SPA navigation) are also executed via followLink, same as a single link
                    onClick={(e) => {
                      e.preventDefault();
                      followLink(l, e);
                      setLinkMenu(null);
                    }}
                    style={{
                      // Fix the row height to match the menu height calculation (single line, truncated display)
                      display: 'block',
                      height: LINK_MENU_ROW_H,
                      lineHeight: `${LINK_MENU_ROW_H}px`,
                      boxSizing: 'border-box',
                      padding: '0 8px',
                      color: theme.colors.text.primary,
                      textDecoration: 'none',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {l.title || l.href}
                  </a>
                ))}
              </div>
            );
          })()}
      </div>
      <SelectionFooter
        barRef={selectionBarRef}
        selection={cellSelection}
        exported={selectionExport}
        refIds={model.refIds}
        metricInfos={model.metricInfos}
        onClear={clearSelection}
      />
    </div>
  );
};
