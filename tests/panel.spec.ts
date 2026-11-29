import { test, expect, type DashboardPage } from '@grafana/plugin-e2e';
import type { Locator } from '@playwright/test';

// The subject under test is provisioning/dashboards/fleetgrid.json (uid: fleetgrid-e2e).
// Since the panel renders into a single <canvas>, items that can't be asserted via the DOM
// are verified automatically using the canvas's getImageData and the tooltip/legend/popover (all React DOM).
const FILE = 'fleetgrid.json';

/** Whether even a single opaque pixel is drawn on the canvas (= whether something was actually rendered) */
async function isPainted(canvas: Locator): Promise<boolean> {
  return canvas.evaluate((el) => {
    const c = el as HTMLCanvasElement;
    const ctx = c.getContext('2d');
    if (!ctx) {
      return false;
    }
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 0) {
        return true;
      }
    }
    return false;
  });
}

/**
 * The number of distinct cell-fill colors on the canvas (each seen at >= minCount sampled points).
 * Only counts points sitting inside a locally uniform region: a point is kept solely when its 8 neighbors
 * (radius r) share its 5-bit-quantized color. That structurally excludes chrome that isn't a cell fill —
 * thin borders, glyph text, and anti-aliased cell edges are never locally flat — so the count reflects fill
 * colors alone. Counting the whole canvas instead is version-fragile: theme border/label colors differ per
 * Grafana version and leak into a naive dominant-color tally (observed on grafana-enterprise 13.1).
 */
async function cellFillColorCount(canvas: Locator, minCount: number): Promise<number> {
  return canvas.evaluate((el, min) => {
    const c = el as HTMLCanvasElement;
    const ctx = c.getContext('2d');
    if (!ctx) {
      return 0;
    }
    const w = c.width;
    const h = c.height;
    const img = ctx.getImageData(0, 0, w, h).data;
    const quant = (x: number, y: number): string | null => {
      const p = (y * w + x) * 4;
      if (img[p + 3] < 200) {
        return null; // transparent background (canvas is cleared, not filled)
      }
      return `${img[p] >> 3},${img[p + 1] >> 3},${img[p + 2] >> 3}`;
    };
    const counts: Record<string, number> = {};
    const step = 4;
    const r = 2; // Small E2E cells still contain a 2r-wide flat fill; borders/glyphs do not.
    for (let y = r; y < h - r; y += step) {
      for (let x = r; x < w - r; x += step) {
        const center = quant(x, y);
        if (center === null) {
          continue;
        }
        if (
          quant(x - r, y) === center &&
          quant(x + r, y) === center &&
          quant(x, y - r) === center &&
          quant(x, y + r) === center &&
          quant(x - r, y - r) === center &&
          quant(x + r, y + r) === center &&
          quant(x + r, y - r) === center &&
          quant(x - r, y + r) === center
        ) {
          counts[center] = (counts[center] ?? 0) + 1;
        }
      }
    }
    return Object.values(counts).filter((n) => n >= min).length;
  }, minCount);
}

/** A simple hash of the rendered content (for detecting re-renders such as selector switches) */
async function frameHash(canvas: Locator): Promise<number> {
  return canvas.evaluate((el) => {
    const c = el as HTMLCanvasElement;
    const ctx = c.getContext('2d');
    if (!ctx) {
      return 0;
    }
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let h = 0;
    for (let i = 0; i < data.length; i += 4 * 11) {
      h = (h * 31 + data[i] + data[i + 1] * 3 + data[i + 2] * 7) >>> 0;
    }
    return h;
  });
}

/**
 * Waits for the canvas to settle and returns its frameHash, to use as a baseline. The picture and the
 * size of the backing store must stay the same over six samples in a row, 100 ms apart. Two samples are
 * not enough: in the panel view Grafana gives the panel its final height a few hundred milliseconds
 * after the first paint (the panel then paints again, 30 px higher), and a hash taken between the two
 * is the baseline of a picture that is gone before the test acts.
 */
async function stableHash(canvas: Locator): Promise<number> {
  await expect.poll(() => isPainted(canvas)).toBe(true);
  let previous = '';
  let unchanged = 0;
  let hash = 0;
  await expect
    .poll(
      async () => {
        await canvas.page().waitForTimeout(100);
        const size = await canvas.evaluate((el) => {
          const c = el as HTMLCanvasElement;
          return `${c.width}x${c.height}`;
        });
        hash = await frameHash(canvas);
        const sample = `${size}:${hash}`;
        unchanged = sample === previous ? unchanged + 1 : 0;
        previous = sample;
        return unchanged >= 5;
      },
      { intervals: [1], timeout: 15_000 }
    )
    .toBe(true);
  return hash;
}

interface CellPath {
  zone: string;
  host: string;
  gpu: string;
  text: string;
}

const PATH_RE = /zone:\s*(zone-[a-z0-9]+)\s+host:\s*([^\s]+)\s+gpu:\s*(gpu\d+)/i;

/**
 * Dispatches a canvas-local mousemove without relying on DOM hit-testing.
 *
 * The tooltip is rendered above the canvas in newer Grafana versions. A real
 * Playwright hover can therefore be intercepted by the tooltip's pointer
 * events, while the panel still receives the same bubbling mouse event.
 */
async function hoverCanvas(canvas: Locator, position: { x: number; y: number }): Promise<void> {
  await canvas.evaluate((el, point) => {
    const rect = el.getBoundingClientRect();
    el.dispatchEvent(
      new MouseEvent('mousemove', {
        bubbles: true,
        clientX: rect.left + point.x,
        clientY: rect.top + point.y,
      })
    );
  }, position);
}

/**
 * Hovers over (x,y) on the canvas and returns the raw hierarchy labels from the displayed tooltip. null if outside a cell.
 * Polls briefly for the tooltip content to appear rather than using a fixed sleep (a safeguard against missed detection on slow environments).
 */
async function readPath(
  canvas: Locator,
  panel: Locator,
  x: number,
  y: number,
  timeout = 300
): Promise<CellPath | null> {
  await hoverCanvas(canvas, { x, y });
  return readCurrentPath(canvas, panel, timeout);
}

/** Reads a path for structural layout probing using the same browser event as an end-user hover. */
async function probePath(canvas: Locator, panel: Locator, x: number, y: number): Promise<CellPath | null> {
  return readPath(canvas, panel, x, y, 120);
}

async function readCurrentPath(canvas: Locator, panel: Locator, timeout = 300): Promise<CellPath | null> {
  // Right after a pointer event, the previous cell's tooltip may still linger. Wait one frame before reading the content (prevents misreading the old tooltip).
  await canvas.page().evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
  const deadline = Date.now() + timeout;
  do {
    const text = await panel.innerText();
    const m = text.match(PATH_RE);
    if (m) {
      return { zone: m[1], host: m[2], gpu: m[3], text };
    }
    await canvas.page().waitForTimeout(30);
  } while (Date.now() < deadline);
  return null;
}

/** Scans a given column (x) from the top and returns the y where a cell is hit */
async function findCellY(canvas: Locator, panel: Locator, x: number): Promise<number> {
  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error('canvas has no bounding box');
  }
  for (let y = 0; y <= box.height; y += 5) {
    if (await readPath(canvas, panel, x, y, 120)) {
      return y;
    }
  }
  throw new Error('no cell found while probing the column');
}

/** Finds a cell without assuming a particular panel padding or canvas offset. */
async function findCellPoint(canvas: Locator, panel: Locator): Promise<{ x: number; y: number }> {
  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error('canvas has no bounding box');
  }
  const xCandidates = [12, 25, box.width / 4, box.width / 2, (box.width * 3) / 4].map(Math.floor);
  for (const x of xCandidates) {
    for (let y = 0; y <= box.height; y += 5) {
      if (await readPath(canvas, panel, x, y, 120)) {
        return { x, y };
      }
    }
  }
  throw new Error('no cell found while probing the canvas');
}

/** Scans the same candidate points as findCellPoint and returns the first point whose tooltip matches the predicate. */
async function findCellPointMatching(
  canvas: Locator,
  panel: Locator,
  predicate: (path: CellPath) => boolean
): Promise<{ x: number; y: number }> {
  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error('canvas has no bounding box');
  }
  for (let y = 4; y <= 40; y += 5) {
    for (let x = 4; x <= 40; x += 3) {
      const path = await readPath(canvas, panel, x, y, 120);
      if (path && predicate(path)) {
        return { x, y };
      }
    }
  }
  throw new Error('no matching cell found while probing the canvas');
}

async function findCategoryTopPoint(
  canvas: Locator,
  panel: Locator,
  xStart: number,
  xEnd: number,
  predicate: (path: CellPath) => boolean
): Promise<{ x: number; y: number }> {
  for (let y = 0; y <= 40; y += 5) {
    for (let x = xStart; x <= xEnd; x += 3) {
      const path = await readPath(canvas, panel, x, y, 120);
      if (!path || !predicate(path)) {
        continue;
      }
      let top = y;
      while (top > 0) {
        const above = await readPath(canvas, panel, x, top - 1, 120);
        if (!above || !predicate(above)) {
          break;
        }
        top -= 1;
      }
      return { x, y: top };
    }
  }
  throw new Error('no category cell found while probing the canvas');
}

async function canvasPixelAt(canvas: Locator, point: { x: number; y: number }): Promise<string> {
  return canvas.evaluate((el, cssPoint) => {
    const c = el as HTMLCanvasElement;
    const ctx = c.getContext('2d');
    const rect = c.getBoundingClientRect();
    if (!ctx || rect.width === 0 || rect.height === 0) {
      throw new Error('canvas is not measurable');
    }
    const x = Math.min(c.width - 1, Math.max(0, Math.round(cssPoint.x * (c.width / rect.width))));
    const y = Math.min(c.height - 1, Math.max(0, Math.round(cssPoint.y * (c.height / rect.height))));
    const data = ctx.getImageData(x, y, 1, 1).data;
    return `${data[0]},${data[1]},${data[2]}`;
  }, point);
}

/** Finds the vertical center of each requested zone without assuming panel padding or cell height. */
async function findZoneCellPoints(
  canvas: Locator,
  panel: Locator,
  zones: string[]
): Promise<Record<string, { x: number; y: number }>> {
  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error('canvas has no bounding box');
  }
  const x = Math.floor(box.width / 2);
  const hits = new Map<string, number[]>();
  for (let y = 0; y <= box.height; y += 5) {
    const path = await probePath(canvas, panel, x, y);
    if (path && zones.includes(path.zone)) {
      const ys = hits.get(path.zone) ?? [];
      ys.push(y);
      hits.set(path.zone, ys);
    }
  }
  return Object.fromEntries(
    zones.map((zone) => {
      const ys = hits.get(zone);
      if (!ys?.length) {
        throw new Error(`no cell found for ${zone}`);
      }
      return [zone, { x, y: Math.round((ys[0] + ys[ys.length - 1]) / 2) }];
    })
  );
}

/**
 * Reads the dominant locally-uniform fill near a CSS-coordinate point. The conversion through
 * getBoundingClientRect handles devicePixelRatio and any browser scaling of the backing canvas.
 */
async function cellFillColorAt(canvas: Locator, point: { x: number; y: number }): Promise<string> {
  return canvas.evaluate((el, cssPoint) => {
    const c = el as HTMLCanvasElement;
    const ctx = c.getContext('2d');
    const rect = c.getBoundingClientRect();
    if (!ctx || rect.width === 0 || rect.height === 0) {
      throw new Error('canvas is not measurable');
    }
    const image = ctx.getImageData(0, 0, c.width, c.height).data;
    const scaleX = c.width / rect.width;
    const scaleY = c.height / rect.height;
    const centerX = Math.round(cssPoint.x * scaleX);
    const centerY = Math.round(cssPoint.y * scaleY);
    const radiusX = Math.max(4, Math.round(20 * scaleX));
    const radiusY = Math.max(4, Math.round(20 * scaleY));
    const neighborX = Math.max(1, Math.round(2 * scaleX));
    const neighborY = Math.max(1, Math.round(2 * scaleY));
    const colorAt = (x: number, y: number): string | null => {
      if (x < 0 || y < 0 || x >= c.width || y >= c.height) {
        return null;
      }
      const offset = (y * c.width + x) * 4;
      return image[offset + 3] >= 240 ? `${image[offset]},${image[offset + 1]},${image[offset + 2]}` : null;
    };
    const counts = new Map<string, number>();
    for (let y = centerY - radiusY; y <= centerY + radiusY; y += Math.max(1, neighborY)) {
      for (let x = centerX - radiusX; x <= centerX + radiusX; x += Math.max(1, neighborX)) {
        const color = colorAt(x, y);
        if (
          color &&
          colorAt(x - neighborX, y) === color &&
          colorAt(x + neighborX, y) === color &&
          colorAt(x, y - neighborY) === color &&
          colorAt(x, y + neighborY) === color
        ) {
          counts.set(color, (counts.get(color) ?? 0) + 1);
        }
      }
    }
    const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!dominant) {
      throw new Error('no locally-uniform cell fill found');
    }
    return dominant;
  }, point);
}

test('main panel renders the canvas with painted pixels', async ({ gotoDashboardPage, readProvisionedDashboard }) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('FleetGrid');
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();
  await expect.poll(() => isPainted(canvas)).toBe(true);
});

test('metric selector exposes two options and switching re-renders', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('FleetGrid');
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();

  const radios = panel.locator.getByRole('radio');
  await expect(radios).toHaveCount(2);
  await expect(radios.first()).toBeChecked();

  // Take the baseline hash only after the initial render stabilizes (avoids mistaking an unrendered frame for a "re-render from switching")
  const before = await stableHash(canvas);
  // Click directly on the radio input itself (the topmost element) via role+name. Clicking the label
  // would have the pointer captured by the invisible input layered on top, so target the input without force.
  const optionB = panel.locator.getByRole('radio', { name: 'B' });
  await optionB.click();
  await expect(optionB).toBeChecked();
  // Switching to a different metric (power -> temp) changes the rendering
  await expect.poll(() => frameHash(canvas)).not.toBe(before);
});

test('hover tooltip lists every metric with its configured unit', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  test.setTimeout(60_000);
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('FleetGrid');
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();

  const point = await findCellPoint(canvas, panel.locator);
  const hit = await readPath(canvas, panel.locator, point.x, point.y);
  expect(hit).not.toBeNull();
  expect(hit!.text).toMatch(/zone:\s*zone-a\s+host:\s*node-a\d+\s+gpu:\s*gpu\d/i);
  expect(hit!.text).toContain('partition: a');
  expect(hit!.text).not.toMatch(/zone-a\s*\/\s*\d+\s*\/\s*gpu\d/i);
  const multiPoint = await findCellPointMatching(
    canvas,
    panel.locator,
    (path) => path.host === 'node-a1' && path.gpu === 'gpu0'
  );
  const multiHit = await readPath(canvas, panel.locator, multiPoint.x, multiPoint.y);
  expect(multiHit).not.toBeNull();
  expect(multiHit!.text).toContain('partition: a, b');
  // Query A = watt, query B = celsius (override). Both appear in the tooltip with units.
  expect(hit!.text).toMatch(/\d+(\.\d+)?\s*W\b/);
  expect(hit!.text).toContain('°C');
});

test('shows categorical legend and paints distinct category top bars', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  test.setTimeout(60_000);
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('Category Mode');
  // Open the dedicated panel directly because Grafana does not mount dashboard rows below the viewport.
  const page = panel.locator.page();
  const panelUrl = new URL(page.url());
  panelUrl.searchParams.set('viewPanel', '6');
  await page.goto(panelUrl.toString());
  await expect(panel.locator).toBeVisible();
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();
  await expect(panel.locator.getByTestId('category-legend-a')).toBeVisible();
  await expect(panel.locator.getByTestId('category-legend-b')).toBeVisible();
  await expect.poll(() => isPainted(canvas)).toBe(true);

  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error('canvas has no bounding box');
  }
  const zoneA = await findCategoryTopPoint(
    canvas,
    panel.locator,
    4,
    40,
    (path) => path.zone === 'zone-a' && path.host === 'node-a1' && path.gpu === 'gpu0'
  );
  const zoneBStart = Math.floor(box.width / 2);
  const zoneB = await findCategoryTopPoint(
    canvas,
    panel.locator,
    zoneBStart,
    zoneBStart + 50,
    (path) => path.zone === 'zone-b' && path.host === 'node-b1' && path.gpu === 'gpu0'
  );
  expect(await canvasPixelAt(canvas, { x: zoneA.x, y: zoneA.y })).not.toBe(
    await canvasPixelAt(canvas, { x: zoneB.x, y: zoneB.y })
  );

  const before = await stableHash(canvas);
  const partitionB = panel.locator.getByTestId('category-legend-b');
  await partitionB.click();
  await expect(partitionB).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => frameHash(canvas)).not.toBe(before);
  await panel.locator.getByTestId('category-legend-clear').click();
  await expect.poll(() => frameHash(canvas)).toBe(before);
});

test('renders the provisioned 2 / 10 / 2 grid in row-major order', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('FleetGrid');
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error('canvas has no bounding box');
  }

  // Identify the y of zone-a's first cell row without assuming Grafana's panel padding.
  const firstPoint = await findCellPoint(canvas, panel.locator);
  const firstCell = await probePath(canvas, panel.locator, firstPoint.x, firstPoint.y);
  expect(firstCell?.zone).toBe('zone-a');
  const rowY = firstPoint.y;

  // Scan the first row left to right and collect each cell path once.
  const order: string[] = [];
  for (let x = 2; x <= box.width; x += 5) {
    const p = await probePath(canvas, panel.locator, x, rowY);
    const key = p && `${p.zone}/${p.host}/${p.gpu}`;
    if (key && order[order.length - 1] !== key) {
      order.push(key);
    }
  }

  const zoneAFirstRow = Array.from({ length: 10 }, (_, host) =>
    ['gpu0', 'gpu1'].map((gpu) => `zone-a/node-a${host + 1}/${gpu}`)
  ).flat();
  expect(order.slice(0, zoneAFirstRow.length)).toEqual(zoneAFirstRow);
  expect(order).toContain('zone-b/node-b1/gpu0');
  expect(order).not.toContain('zone-a/node-a11/gpu0');

  // Ten host columns force node-a11 onto the next host row.
  let secondRow: CellPath | null = null;
  for (let y = rowY + 5; y <= box.height && secondRow === null; y += 5) {
    const p = await probePath(canvas, panel.locator, firstPoint.x, y);
    if (p?.host === 'node-a11') {
      secondRow = p;
    }
  }
  expect(secondRow).toMatchObject({ zone: 'zone-a', host: 'node-a11' });
});

test('clicking a cell opens the drilldown popover', async ({ gotoDashboardPage, readProvisionedDashboard }) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('FleetGrid');
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();

  const point = await findCellPoint(canvas, panel.locator);
  await canvas.click({ position: point });
  // The popover opens (close button). Since it's instant TestData, there's no time series and no sparkline appears.
  await expect(panel.locator.getByRole('button', { name: 'Close' })).toBeVisible();
  await expect(panel.locator.getByText('No time series').first()).toBeVisible();
});

test('Escape closes the drilldown popover, and in panel view it stays in the panel view', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
  page,
}) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  for (const queryParams of [undefined, new URLSearchParams({ viewPanel: 'panel-1' })]) {
    const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid, queryParams });
    const panel = await dashboardPage.getPanelByTitle('FleetGrid');
    const canvas = panel.locator.locator('canvas');
    await expect(canvas).toBeVisible();
    await canvas.click({ position: await findCellPoint(canvas, panel.locator) });
    const close = panel.locator.getByRole('button', { name: 'Close' });
    await expect(close).toBeVisible();
    const url = page.url();
    // Grafana's own Escape shortcut (leave the panel view, ...) must not take the key press first, or as well.
    await page.keyboard.press('Escape');
    await expect(close).toHaveCount(0);
    await expect(canvas).toBeVisible();
    expect(page.url()).toBe(url);
  }
});

test('split mode shows the position legend instead of the selector', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('Split Mode');
  await panel.scrollIntoView();
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();
  await expect.poll(() => isPainted(canvas)).toBe(true);
  // SplitLegend displays "1: A" / "2: B" and doesn't show the single-mode selector (radio)
  await expect(panel.locator.getByText('1: A')).toBeVisible();
  await expect(panel.locator.getByText('2: B')).toBeVisible();
  await expect(panel.locator.getByRole('radio')).toHaveCount(0);
});

test('threshold color mode renders discrete colors', async ({ gotoDashboardPage, readProvisionedDashboard }) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });

  // Continuous coloring (main) produces many colors per value; threshold coloring produces few colors per band
  const main = await dashboardPage.getPanelByTitle('FleetGrid');
  await main.scrollIntoView();
  const mainCanvas = main.locator.locator('canvas');
  await expect(mainCanvas).toBeVisible();
  // To avoid capturing 0 colors on a slow environment, wait for rendering to complete (continuous coloring = many colors) before taking the final value
  // Continuous colors are mostly unique per cell, so count each locally uniform color once; threshold bands repeat across many cells below.
  await expect.poll(() => cellFillColorCount(mainCanvas, 1)).toBeGreaterThan(4);
  const continuousColors = await cellFillColorCount(mainCanvas, 1);

  const threshold = await dashboardPage.getPanelByTitle('Threshold Mode');
  await threshold.scrollIntoView();
  const canvas = threshold.locator.locator('canvas');
  await expect(canvas).toBeVisible();
  await expect.poll(() => isPainted(canvas)).toBe(true);
  // 12 distinct values collapse into 3 threshold bands (discrete). Wait for rendering to complete before taking the final value.
  await expect.poll(() => cellFillColorCount(canvas, 15)).toBeGreaterThanOrEqual(2);
  const thresholdColors = await cellFillColorCount(canvas, 15);

  // Discrete coloring is always fewer than continuous coloring, converging to around the band count (3).
  expect(thresholdColors).toBeLessThanOrEqual(4);
  expect(thresholdColors).toBeLessThan(continuousColors);
});

test('label-based ranges color equal values differently and expose each applied range', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('Label-based ranges');
  // Open the dedicated panel directly because Grafana does not mount dashboard rows below the viewport.
  const page = panel.locator.page();
  const panelUrl = new URL(page.url());
  panelUrl.searchParams.set('viewPanel', '5');
  await page.goto(panelUrl.toString());
  await expect(panel.locator).toBeVisible();
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();
  await expect.poll(() => isPainted(canvas)).toBe(true);

  await expect(panel.locator.getByTestId('range-legend')).toContainText('Label-based ranges');
  const points = await findZoneCellPoints(canvas, panel.locator, ['zone-a', 'zone-b']);

  await hoverCanvas(canvas, points['zone-a']);
  const zoneATooltip = panel.locator.getByRole('tooltip');
  await expect(zoneATooltip).toContainText('Fixed');
  await expect(zoneATooltip).toContainText(/0\s*W.*200\s*W/);
  await expect(zoneATooltip).toContainText('zone: zone-a');

  await hoverCanvas(canvas, points['zone-b']);
  const zoneBTooltip = panel.locator.getByRole('tooltip');
  await expect(zoneBTooltip).toContainText('Fixed');
  await expect(zoneBTooltip).toContainText(/0\s*W.*400\s*W/);
  await expect(zoneBTooltip).toContainText('zone: zone-b');

  const zoneAColor = await cellFillColorAt(canvas, points['zone-a']);
  const zoneBColor = await cellFillColorAt(canvas, points['zone-b']);
  expect(zoneAColor).not.toBe(zoneBColor);
});

test('panel keeps rendering after the viewport shrinks', async ({ gotoDashboardPage, readProvisionedDashboard }) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('FleetGrid');
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();

  await canvas.page().setViewportSize({ width: 700, height: 500 });
  await expect(canvas).toBeVisible();
  await expect.poll(() => isPainted(canvas)).toBe(true);
});

test('query-A cell navigates via its per-query data-link override', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('Data Links');
  await panel.scrollIntoView();
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();
  // The default selects refId A. A has a byFrameRefID=A links override and navigates on click.
  await expect(panel.locator.getByRole('radio', { name: 'A' })).toBeChecked();

  const cellY = await findCellY(canvas, panel.locator, 22);
  const page = canvas.page();
  await Promise.all([
    page.waitForURL(/drilldown=celllink/, { timeout: 15000 }),
    canvas.click({ position: { x: 22, y: cellY } }),
  ]);
  // Assert the marker persists (not just briefly present): `drilldown` is a non-reserved query param, so
  // Grafana's dashboard URL reconcile leaves it intact. A reserved time param like `from` would be
  // overwritten by the time-range sync (invalid value -> default) on some versions (e.g. 12.0.x).
  expect(page.url()).toContain('drilldown=celllink');
});

test('query-B cell has no link and opens the popover instead of navigating', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('Data Links');
  await panel.scrollIntoView();
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();

  // Switch to refId B. Since the override is A-only, B's cells have no link, and click opens a popover instead.
  const optionB = panel.locator.getByRole('radio', { name: 'B' });
  await optionB.click();
  await expect(optionB).toBeChecked();

  const cellY = await findCellY(canvas, panel.locator, 22);
  const page = canvas.page();
  const urlBefore = page.url();
  await canvas.click({ position: { x: 22, y: cellY } });
  await expect(panel.locator.getByRole('button', { name: 'Close' })).toBeVisible();
  // No navigation occurred (URL unchanged, no link query)
  expect(page.url()).toBe(urlBefore);
  expect(page.url()).not.toContain('drilldown=celllink');
});

// ---------------------------------------------------------------------------------------------
// Cell selection. The "Selection" panel (id 7) has two zones stacked: zone-a with node-a001..004
// in one row and zone-b with node-b001..002, two GPU cells per host, and it syncs its selection to
// the dashboard variable `selected_hosts`. node-a004 has no temperature (query B).

interface SelectionPanel {
  panel: Locator;
  canvas: Locator;
  /** A point inside each cell of zone-a's row of hosts, by `host/gpu`. */
  cells: Record<string, { x: number; y: number }>;
}

async function openSelectionPanel(dashboardPage: DashboardPage): Promise<SelectionPanel> {
  const panel = await dashboardPage.getPanelByTitle('Selection');
  // Open the dedicated panel directly because Grafana does not mount dashboard rows below the viewport.
  const page = panel.locator.page();
  const panelUrl = new URL(page.url());
  panelUrl.searchParams.set('viewPanel', '7');
  await page.goto(panelUrl.toString());
  await expect(panel.locator).toBeVisible();
  const canvas = panel.locator.locator('canvas');
  await expect(canvas).toBeVisible();
  await expect.poll(() => isPainted(canvas)).toBe(true);

  // The first cell from the top-left is node-a001/gpu0; the other cells of zone-a are on its row.
  const first = await findCellPoint(canvas, panel.locator);
  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error('canvas has no bounding box');
  }
  const y = first.y + 6;
  const cells: SelectionPanel['cells'] = {};
  for (let x = 2; x <= box.width; x += 6) {
    const path = await probePath(canvas, panel.locator, x, y);
    const key = path && `${path.host}/${path.gpu}`;
    if (path && key && path.zone === 'zone-a' && !cells[key]) {
      // A few pixels inside the cell, away from its edge.
      cells[key] = { x: x + 4, y };
    }
  }
  expect(Object.keys(cells)).toEqual(
    ['node-a001', 'node-a002', 'node-a003', 'node-a004'].flatMap((host) => [`${host}/gpu0`, `${host}/gpu1`])
  );
  return { panel: panel.locator, canvas, cells };
}

/** The y of the top edge of the cell at a point, found with the hover tooltip. */
async function cellTop(canvas: Locator, panel: Locator, point: { x: number; y: number }): Promise<number> {
  let top = point.y;
  while (top > 0 && (await probePath(canvas, panel, point.x, top - 1))) {
    top -= 1;
  }
  return top;
}

/** Presses Shift and the mouse button at one point of the canvas and releases both at another. */
async function shiftDrag(canvas: Locator, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error('canvas has no bounding box');
  }
  const page = canvas.page();
  await page.keyboard.down('Shift');
  await page.mouse.move(box.x + from.x, box.y + from.y);
  await page.mouse.down();
  await page.mouse.move(box.x + to.x, box.y + to.y, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
}

test('Shift+click and Shift+drag select cells and leave the plain click alone', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  test.setTimeout(90_000);
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const { panel, canvas, cells } = await openSelectionPanel(await gotoDashboardPage({ uid: dashboard.uid }));
  const count = panel.getByTestId('selection-count');
  await expect(panel.getByTestId('selection-bar')).toHaveCount(0);
  const unselected = await stableHash(canvas);

  // Shift+click a cell: it is selected and ringed, and no drilldown popover opens.
  await canvas.click({ position: cells['node-a001/gpu0'], modifiers: ['Shift'] });
  await expect(count).toHaveText('1 cell selected');
  await expect(panel.getByRole('button', { name: 'Close', exact: true })).toHaveCount(0);
  await expect.poll(() => frameHash(canvas)).not.toBe(unselected);

  // Shift+click the host label above it: the group of the host is completed, then removed as a whole.
  const top = await cellTop(canvas, panel, cells['node-a001/gpu0']);
  const hostLabel = { x: cells['node-a001/gpu0'].x, y: top - 8 };
  await canvas.click({ position: hostLabel, modifiers: ['Shift'] });
  await expect(count).toHaveText('2 cells selected');
  await canvas.click({ position: hostLabel, modifiers: ['Shift'] });
  await expect(panel.getByTestId('selection-bar')).toHaveCount(0);
  await expect.poll(() => frameHash(canvas)).toBe(unselected);

  // Shift+drag from the first cell of node-a001 into the second cell of node-a003: six cells, three hosts.
  await shiftDrag(canvas, cells['node-a001/gpu0'], cells['node-a003/gpu1']);
  await expect(count).toHaveText('6 cells selected');
  await expect(panel.getByTestId('selection-label')).toHaveText('3 host values:');
  // The rubber band is gone, and the page selected no text.
  await expect(panel.getByTestId('selection-band')).toBeHidden();
  expect(await canvas.page().evaluate(() => window.getSelection()?.toString())).toBe('');

  // Shift+click a selected cell takes it out again.
  await canvas.click({ position: cells['node-a002/gpu0'], modifiers: ['Shift'] });
  await expect(count).toHaveText('5 cells selected');

  // A plain click still opens the drilldown popover and does not change the selection.
  await canvas.click({ position: cells['node-a004/gpu1'] });
  await expect(panel.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
  await expect(count).toHaveText('5 cells selected');
  await panel.getByRole('button', { name: 'Close', exact: true }).click();

  // After a gesture the selection bar has the focus: Escape clears the selection and Grafana stays
  // in the panel view, which the same key would otherwise leave.
  await canvas.click({ position: cells['node-a002/gpu0'], modifiers: ['Shift'] });
  await expect(count).toHaveText('6 cells selected');
  await expect(panel.getByTestId('selection-bar')).toBeFocused();
  await canvas.page().keyboard.press('Escape');
  await expect(panel.getByTestId('selection-bar')).toHaveCount(0);
  expect(canvas.page().url()).toContain('viewPanel');
  await expect(canvas).toBeVisible();
});

test('copies the selected hosts as a regular expression, a list and a hostlist', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
  page,
}) => {
  test.setTimeout(90_000);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const { panel, canvas, cells } = await openSelectionPanel(await gotoDashboardPage({ uid: dashboard.uid }));
  await shiftDrag(canvas, cells['node-a001/gpu0'], cells['node-a003/gpu1']);
  await expect(panel.getByTestId('selection-count')).toHaveText('6 cells selected');

  // The copy is asynchronous: poll the clipboard until it holds the text.
  const clipboardAfter = (format: string) => {
    return expect.poll(async () => {
      await panel.getByTestId(`selection-copy-${format}`).click();
      return canvas.page().evaluate(() => navigator.clipboard.readText());
    });
  };
  await clipboardAfter('regex').toBe('^(node-a001|node-a002|node-a003)$');
  await clipboardAfter('list').toBe('node-a001,node-a002,node-a003');
  // The zero-padded width is kept: node-a[1-3] would be other hosts.
  await clipboardAfter('hostlist').toBe('node-a[001-003]');
});

test('compares the selected cells with the others in the cohort drawer', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  test.setTimeout(90_000);
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const { panel, canvas, cells } = await openSelectionPanel(await gotoDashboardPage({ uid: dashboard.uid }));
  await shiftDrag(canvas, cells['node-a001/gpu0'], cells['node-a003/gpu1']);
  await panel.getByTestId('selection-compare').click();

  // The drawer is rendered by Grafana outside the panel.
  const page = canvas.page();
  const comparison = page.getByTestId('cohort-comparison');
  await expect(comparison).toBeVisible();
  await expect(page.getByText('6 selected cells against 6 other cells')).toBeVisible();
  const row = async (testId: string) => comparison.getByTestId(testId).getByRole('cell').allInnerTexts();
  // Power: 100..150 W selected, 160..330 W in the other cells. Every selected cell is lower: δ = −1.
  const selectedPower = await row('cohort-selected-A');
  expect(selectedPower.slice(0, 3)).toEqual(['6', '0', '100 W']);
  expect(selectedPower[3]).toBe('125 W');
  expect(selectedPower[5]).toBe('150 W');
  await expect(comparison.getByTestId('cohort-delta-A')).toHaveText('−1.00');
  const otherPower = await row('cohort-rest-A');
  expect([otherPower[0], otherPower[1], otherPower[2], otherPower[5]]).toEqual(['6', '0', '160 W', '330 W']);
  // Temperature: node-a004 has none. Its two cells are counted as "no value", not as 0 °C.
  const otherTemp = await row('cohort-rest-B');
  expect([otherTemp[0], otherTemp[1], otherTemp[2], otherTemp[5]]).toEqual(['4', '2', '80 °C', '86 °C']);
  await expect(comparison.getByTestId('cohort-delta-B')).toHaveText('−1.00');

  // Escape closes the drawer and keeps the selection.
  await page.keyboard.press('Escape');
  await expect(comparison).toHaveCount(0);
  await expect(panel.getByTestId('selection-count')).toHaveText('6 cells selected');
});

test('writes the selected hosts to the dashboard variable and restores it when the selection is cleared', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  test.setTimeout(90_000);
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const { panel, canvas, cells } = await openSelectionPanel(await gotoDashboardPage({ uid: dashboard.uid }));
  const page = canvas.page();
  const variable = () => new URL(page.url()).searchParams.getAll('var-selected_hosts');
  await expect.poll(variable).toEqual(['$__all']);

  await shiftDrag(canvas, cells['node-a001/gpu0'], cells['node-a003/gpu1']);
  await expect(panel.getByTestId('selection-sync')).toHaveText('→ $selected_hosts');
  await expect.poll(variable).toEqual(['node-a001', 'node-a002', 'node-a003']);

  // Removing a host from the selection updates the variable.
  await canvas.click({ position: cells['node-a002/gpu0'], modifiers: ['Shift'] });
  await canvas.click({ position: cells['node-a002/gpu1'], modifiers: ['Shift'] });
  await expect.poll(variable).toEqual(['node-a001', 'node-a003']);

  // Clearing the selection puts back what the variable held before: All. Grafana 13 floats its
  // "View panel" pane over the right side of the panel, so the click is dispatched to the button
  // instead of aimed at its position.
  await panel.getByTestId('selection-clear').dispatchEvent('click');
  await expect(panel.getByTestId('selection-bar')).toHaveCount(0);
  await expect.poll(variable).toEqual(['$__all']);
});

// The Flow Overlay panel (id 9): query A fills the zone → host → gpu grid, query E is the edge query.
// Its rows name hosts, so the arcs run between host groups: a six-hop ring over two zones, a pair in both
// directions, an edge without a value, one row to a host that is no cell, and one self-edge.
// The arcs are drawn on two canvases stacked on the cell canvas: the arcs at rest and the arcs in focus.
async function openFlowPanel(
  gotoDashboardPage: (args: { uid: string }) => Promise<{ getPanelByTitle(title: string): { locator: Locator } }>,
  uid: string
): Promise<{ panel: Locator; cells: Locator; rest: Locator; focus: Locator }> {
  const dashboardPage = await gotoDashboardPage({ uid });
  const found = dashboardPage.getPanelByTitle('Flow Overlay');
  // Open the dedicated panel directly because Grafana does not mount dashboard rows below the viewport.
  const page = found.locator.page();
  const panelUrl = new URL(page.url());
  panelUrl.searchParams.set('viewPanel', '9');
  await page.goto(panelUrl.toString());
  const panel = found.locator;
  await expect(panel).toBeVisible();
  // The cell canvas comes first in the DOM.
  const cells = panel.locator('canvas').first();
  await expect(cells).toBeVisible();
  await expect.poll(() => isPainted(cells)).toBe(true);
  return { panel, cells, rest: panel.getByTestId('flow-overlay'), focus: panel.getByTestId('flow-focus') };
}

/** Whether a flow layer shows arcs. A layer without arcs holds no backing store (0 x 0). */
async function hasArcs(layer: Locator): Promise<boolean> {
  const empty = await layer.evaluate((el) => (el as HTMLCanvasElement).width === 0);
  return empty ? false : isPainted(layer);
}

/** Scans the cell rows from the first one down and returns a point whose tooltip names the host. */
async function findHostPoint(cells: Locator, panel: Locator, host: string): Promise<{ x: number; y: number }> {
  const box = await cells.boundingBox();
  if (!box) {
    throw new Error('canvas has no bounding box');
  }
  const first = await findCellPoint(cells, panel);
  for (let y = first.y; y <= box.height; y += 20) {
    for (let x = 4; x <= box.width; x += 10) {
      const path = await probePath(cells, panel, x, y);
      if (path?.host === host) {
        return { x, y };
      }
    }
  }
  throw new Error(`no cell found for ${host}`);
}

test('flow overlay draws the edge query as arcs on its own canvas', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const { panel, cells, rest, focus } = await openFlowPanel(gotoDashboardPage, dashboard.uid);

  await expect(rest).toBeVisible();
  await expect.poll(() => hasArcs(rest)).toBe(true);
  expect(await hasArcs(focus)).toBe(false);
  // The arc canvas starts at the cell canvas's origin, so both share one coordinate system. It has a
  // bounded margin beside a grid that is narrower than the panel: arcs bulge into it.
  const box = (canvas: Locator) =>
    canvas.evaluate((el) => {
      const c = el as HTMLCanvasElement;
      const r = c.getBoundingClientRect();
      const container = c.parentElement!;
      return { left: r.left, top: r.top, width: r.width, height: r.height, visible: container.clientWidth };
    });
  const restBox = await box(rest);
  const cellBox = await box(cells);
  expect([restBox.left, restBox.top]).toEqual([cellBox.left, cellBox.top]);
  expect(restBox.height).toBe(cellBox.height);
  // The margin is bounded: at most 160 px, at most the grid's own width, and never beyond the panel.
  const margin = Math.max(0, Math.min(restBox.visible - cellBox.width, cellBox.width, 160));
  expect(restBox.width).toBeCloseTo(cellBox.width + margin, 0);
  // It never makes the panel scroll sideways.
  expect(await rest.evaluate((el) => el.parentElement!.scrollWidth <= el.parentElement!.clientWidth)).toBe(true);

  // 13 rows: 10 edges (two rows of one pair are aggregated), 1 row to a host that is no cell, 1 self-edge.
  await expect(panel.getByTestId('flow-legend-count')).toHaveText('10 edges');
  await expect(panel.getByRole('alert')).toContainText('1/13 edge rows were left out');
  await expect(panel.getByRole('alert')).toContainText('dst_host=node-x9');
  // What has no arc is also in the legend's visible text, with the worst value among it: the banner is
  // one line and is cut in a narrow panel.
  await expect(panel.getByTestId('flow-legend-note')).toHaveText([
    /^1 row left out, worst 0\.30*\s*%$/,
    /^1 row within one host not drawn, worst 0\s*%$/,
  ]);
  // The scale says in words which of its ends is the bad one.
  await expect(panel.getByTestId('flow-legend-worse')).toHaveText('higher is worse');
  // The edge query is drawn as arcs, not as a cell metric: there is one cell metric and so no selector.
  await expect(panel.getByRole('radio')).toHaveCount(0);
});

test('hovering a cell emphasises the flows of its host and lists its peers', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  test.setTimeout(90_000);
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const { panel, cells, rest, focus } = await openFlowPanel(gotoDashboardPage, dashboard.uid);
  await expect.poll(() => hasArcs(rest)).toBe(true);
  const restAtRest = await stableHash(rest);
  const cellsAtRest = await stableHash(cells);
  await expect(rest).toHaveCSS('opacity', '1');

  // node-b1 is hop 5's destination and hop 6's source on the ring; the cells are its GPUs.
  const onRing = await findHostPoint(cells, panel, 'node-b1');
  await hoverCanvas(cells, onRing);
  const tooltip = panel.getByRole('tooltip');
  await expect(tooltip).toContainText('Flows of host node-b1: 1 out, 1 in, 2 peers');
  await expect(tooltip).toContainText('Worst: from node-b3');
  await expect(tooltip).toContainText(/2\.50?\s*%/);
  await expect(tooltip).toContainText('ring-a hop 5 in');
  await expect(tooltip).toContainText('ring-a hop 6 out');
  // The hover draws the focused arcs on their own layer and dims the arcs at rest with CSS: neither the
  // cells nor the arcs at rest are painted again.
  await expect.poll(() => hasArcs(focus)).toBe(true);
  await expect(rest).toHaveCSS('opacity', '0.22');
  expect(await frameHash(rest)).toBe(restAtRest);
  expect(await frameHash(cells)).toBe(cellsAtRest);

  // A host without edges emphasises nothing: the overlay returns to its resting picture.
  const noEdges = await findHostPoint(cells, panel, 'node-b4');
  await hoverCanvas(cells, noEdges);
  await expect(panel.getByRole('tooltip')).toContainText('host: node-b4');
  await expect(panel.getByRole('tooltip')).not.toContainText('Flows');
  await expect.poll(() => hasArcs(focus)).toBe(false);
  await expect(rest).toHaveCSS('opacity', '1');

  // While the drilldown popover of node-b1 is open, its edges stay emphasised when the pointer is on a
  // cell that has no edges of its own. The tooltip is that cell's and says nothing about flows.
  const farCell = await findHostPoint(cells, panel, 'node-a4');
  await cells.click({ position: onRing });
  await expect(panel.getByRole('button', { name: 'Close' })).toBeVisible();
  await expect.poll(() => hasArcs(focus)).toBe(true);
  const focusOfPopover = await stableHash(focus);
  await hoverCanvas(cells, farCell);
  await expect(panel.getByRole('tooltip')).toContainText('host: node-a4');
  await expect(panel.getByRole('tooltip')).not.toContainText('Flows');
  await expect(panel.getByRole('button', { name: 'Close' })).toBeVisible();
  await expect(rest).toHaveCSS('opacity', '0.22');
  expect(await frameHash(focus)).toBe(focusOfPopover);
});

test('flow overlay options switch to drawing on hover and filter the edges', async ({
  gotoPanelEditPage,
  readProvisionedDashboard,
  page,
}) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const panelEditPage = await gotoPanelEditPage({ dashboard: { uid: dashboard.uid }, id: '9' });
  const count = page.getByTestId('flow-legend-count');
  const rest = page.getByTestId('flow-overlay');
  await expect(count).toHaveText('10 edges');
  await expect.poll(() => hasArcs(rest)).toBe(true);
  const options = panelEditPage.getCustomOptions('Flow overlay');

  // On hover: nothing is drawn until a cell is hovered.
  await options.getRadioGroup('Show arcs').check('On hover');
  await expect(count).toHaveText('10 edges, shown on hover');
  await expect.poll(() => hasArcs(rest)).toBe(false);
  await options.getRadioGroup('Show arcs').check('Always');
  await expect(count).toHaveText('10 edges');
  await expect.poll(() => hasArcs(rest)).toBe(true);

  // Lower is worse, so "worse than 0.3" keeps the six edges with a loss below 0.3 % and leaves out the
  // edge without a value. The number input is changed last: Grafana commits it again after a delay,
  // which would undo an option that is changed right after it.
  await options.getRadioGroup('Worse values are').check('Lower');
  const threshold = options.getNumberInput('Only draw edges worse than');
  await threshold.fill('0.3');
  await threshold.blur();
  await expect(count).toHaveText(/^6 of 10 edges < 0\.30*\s*%$/);
});

test('flow overlay draws as many arcs at rest as its option says', async ({
  gotoPanelEditPage,
  readProvisionedDashboard,
  page,
}) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const panelEditPage = await gotoPanelEditPage({ dashboard: { uid: dashboard.uid }, id: '9' });
  const count = page.getByTestId('flow-legend-count');
  await expect(count).toHaveText('10 edges');
  const arcs = panelEditPage.getCustomOptions('Flow overlay').getNumberInput('Arcs at rest');
  // A stored panel without the option draws up to 100 arcs at rest.
  await expect(arcs).toHaveValue('100');
  await arcs.fill('3');
  await arcs.blur();
  await expect(count).toHaveText('3 of 10 edges drawn, worst first');
  // A number over the limit is stored as the limit: the field shows what is stored.
  await arcs.fill('1000');
  await arcs.blur();
  await expect(arcs).toHaveValue('500');
  await expect(count).toHaveText('10 edges');
});

test('a panel without an edge query has no overlay canvas', async ({ gotoDashboardPage, readProvisionedDashboard }) => {
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const dashboardPage = await gotoDashboardPage({ uid: dashboard.uid });
  const panel = await dashboardPage.getPanelByTitle('FleetGrid');
  await expect(panel.locator.locator('canvas').first()).toBeVisible();
  await expect(panel.locator.locator('canvas')).toHaveCount(1);
  await expect(panel.locator.getByTestId('flow-legend')).toHaveCount(0);
});

// Cell selection on the Flow Overlay panel: both features read the pointer. A Shift press selects and
// hovers nothing while it lasts; a selection leaves the arcs as they are; the selection bar takes its
// height from the grid's box, and the cell canvas and the two arc layers stay one size.
test('Shift selects cells on a panel with a flow overlay and leaves the arcs as they are', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  test.setTimeout(120_000);
  const dashboard = await readProvisionedDashboard({ fileName: FILE });
  const { panel, cells, rest, focus } = await openFlowPanel(gotoDashboardPage, dashboard.uid);
  await expect.poll(() => hasArcs(rest)).toBe(true);
  const page = cells.page();
  const box = await cells.boundingBox();
  if (!box) {
    throw new Error('canvas has no bounding box');
  }
  const heights = () =>
    Promise.all([cells, rest, focus].map((canvas) => canvas.evaluate((el) => el.getBoundingClientRect().height)));
  const [cellsBefore, restBefore, focusBefore] = await heights();
  expect([restBefore, focusBefore]).toEqual([cellsBefore, cellsBefore]);

  // node-b1 is on the ring and node-b2 is its neighbour in the row; the points are in their first GPU cells.
  const onRing = await findHostPoint(cells, panel, 'node-b1');
  const neighbour = await findHostPoint(cells, panel, 'node-b2');
  await hoverCanvas(cells, onRing);
  await expect.poll(() => hasArcs(focus)).toBe(true);
  await expect(rest).toHaveCSS('opacity', '0.22');

  // The Shift press takes the pointer from the overlay: the tooltip and the focus end with the hover,
  // and the arcs at rest are back at full opacity, for as long as the button is down.
  await page.keyboard.down('Shift');
  await page.mouse.move(box.x + onRing.x, box.y + onRing.y);
  await page.mouse.down();
  await expect(panel.getByRole('tooltip')).toHaveCount(0);
  await expect.poll(() => hasArcs(focus)).toBe(false);
  await expect(rest).toHaveCSS('opacity', '1');
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect(panel.getByTestId('selection-count')).toHaveText('1 cell selected');
  await expect(panel.getByRole('button', { name: 'Close', exact: true })).toHaveCount(0);

  // The bar took height from the grid's box. The three canvases lost it together, and the arcs are there.
  const [cellsSelected, restSelected, focusSelected] = await heights();
  expect(cellsSelected).toBeLessThan(cellsBefore);
  expect([restSelected, focusSelected]).toEqual([cellsSelected, cellsSelected]);
  await expect.poll(() => hasArcs(rest)).toBe(true);
  await expect(panel.getByTestId('flow-legend-count')).toHaveText('10 edges');

  // The selected cell is hovered like any other: its host's edges are in focus again.
  await hoverCanvas(cells, onRing);
  await expect(panel.getByRole('tooltip')).toContainText('Flows of host node-b1: 1 out, 1 in, 2 peers');
  await expect.poll(() => hasArcs(focus)).toBe(true);
  await hoverCanvas(cells, { x: 1, y: 1 });
  await expect.poll(() => hasArcs(focus)).toBe(false);

  // A Shift+drag over the arcs adds the cells under its rectangle. No arc is painted for it: the
  // selection is drawn on the cell canvas.
  const restPicture = await stableHash(rest);
  await shiftDrag(cells, onRing, neighbour);
  await expect(panel.getByTestId('selection-count')).toHaveText('3 cells selected');
  await expect(panel.getByTestId('selection-label')).toHaveText('2 host values:');
  await expect(panel.getByTestId('selection-band')).toBeHidden();
  expect(await frameHash(rest)).toBe(restPicture);
  await expect(rest).toHaveCSS('opacity', '1');

  // The cohort comparison has a row for the cell query and none for the edge query.
  await panel.getByTestId('selection-compare').click();
  const comparison = page.getByTestId('cohort-comparison');
  await expect(comparison).toBeVisible();
  await expect(comparison.getByTestId('cohort-selected-A')).toHaveCount(1);
  await expect(comparison.getByTestId('cohort-selected-E')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(comparison).toHaveCount(0);

  // Clearing the selection gives the height back to all three canvases and leaves the arcs.
  await panel.getByTestId('selection-clear').dispatchEvent('click');
  await expect(panel.getByTestId('selection-bar')).toHaveCount(0);
  await expect.poll(heights).toEqual([cellsBefore, cellsBefore, cellsBefore]);
  await expect.poll(() => hasArcs(rest)).toBe(true);
});
