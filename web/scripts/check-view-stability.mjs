#!/usr/bin/env node
// Regression check for fix/keep-view-on-select: MapCanvas's ResizeObserver
// used to be recreated on every [doc, geo, layer, sel, selSym, selD,
// route] change, and ResizeObserver.observe() always delivers
// one synchronous "initial size" callback on subscribe -- size unchanged or
// not. That callback called MapRenderer.resize(), which always called
// fit(), so tapping a file dot, tapping it away, or switching the layer all
// snapped the view back to the opening fit. See MapCanvas.tsx's
// ResizeObserver effect and MapRenderer.resize()'s doc comment for the fix.
//
// This drives a real Vite dev server (own port, never 5173 -- that belongs
// to another worktree's live session) with Playwright, on both a map small
// enough to eyeball (django/django) and one with a denser, more irregular
// mainland silhouette still below the local browser ceiling
// (langgenius/dify), at a desktop size and a touch phone
// size, and asserts the view is byte-for-byte the same SVG geometry after
// each of: tapping a file dot, tapping empty map, and switching the layer.
// It also resizes the browser viewport and checks the view shifts by
// EXACTLY half the viewport delta (the "keep the world point under the
// centre at the centre" contract resize() now has), which is a strong
// positive check that a resize does NOT quietly re-fit: a re-fit would
// reframe from mainlandBounds() and essentially never produce that exact
// half-delta by coincidence. It checks the fit button and repo switching
// still do fit -- the two places fitting is supposed to remain -- and,
// since fixing the ResizeObserver bug surfaced a second, previously-papered-
// over bug in the repoKey effect (fit() ran before MapRenderer.state pointed
// at the new document, so it framed the PREVIOUS repo's bounds, or nothing
// at all on first mount), that the mainland's on-screen extent actually
// sits inside fit()'s own pad -- not overflowing the viewport -- on first
// load and after a repo switch, plus (readable-overview PR review finding)
// that NEITHER profile auto-selects anything or opens with a dimmed dot on
// a fresh load -- desktop used to auto-select the top landmark, which,
// once selection started dimming non-neighbour files, made a fresh
// django/django load open with most of the map already dimmed; removed.
//
// Usage:
//   pnpm exec vite --port 5176 --strictPort &
//   node scripts/check-view-stability.mjs [--base http://127.0.0.1:5176]

import { chromium } from "playwright";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { runJobPageChecks } from "./check-view-jobs.mjs";
import { cameraBoxes, settleCamera, zoomInSettled } from "./camera-settle.mjs";

// Required generated files, relative to web/. The dify fixture is the #79
// rebuilt main map (not the older terrain-off map). public/maps is gitignored;
// a fresh checkout must supply this artifact before running check:view.
// B4 (nested footprints, issue #82): both fixtures rebuilt WITH footprints
// (P, footprint_centroids, file_neighbourhoods, neighbourhoods) -- finding 29
// records the paired builds as identical to the pre-footprint maps on every
// OTHER key (F/N/E/L/S/U/districts/q/coverage), so this is an additive
// fixture swap, not a re-record of membership or geometry.
const MAP_FIXTURES = {
  "django/django": "24849f34f13f6c69b1587ed39fca65de05c868d3c0d2402d1fd7b5bb3b811621",
  "langgenius/dify": "2b7c2dcbda9f4b19a55862b32a58b5e4f167a696078e20af72f5468beed594f2",
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function preflight(base) {
  console.log("Required map files in web/public/maps/: " + Object.keys(MAP_FIXTURES).map((slug) => `${slug}.json`).join(", "));
  for (const [slug, expectedHash] of Object.entries(MAP_FIXTURES)) {
    const relative = `public/maps/${slug}.json`;
    const file = new URL(`../${relative}`, import.meta.url);
    let local;
    try {
      local = await readFile(file);
    } catch (error) {
      if (error.code === "ENOENT") throw new Error(`Required map missing: web/${relative}. Generate/copy the map before running check:view.`);
      throw error;
    }
    const actualHash = sha256(local);
    if (actualHash !== expectedHash) {
      throw new Error(`Wrong map fixture: web/${relative} has SHA-256 ${actualHash}; check:view requires ${expectedHash} (#79 rebuilt main artifact).`);
    }
    let response;
    try {
      response = await fetch(`${base}/maps/${slug}.json`);
    } catch (error) {
      throw new Error(`Cannot reach Vite at ${base}: ${error.message}`);
    }
    if (!response.ok) throw new Error(`Vite did not serve required map /maps/${slug}.json (HTTP ${response.status}).`);
    const servedHash = sha256(Buffer.from(await response.arrayBuffer()));
    if (servedHash !== actualHash) {
      throw new Error(`Vite at ${base} serves a different /maps/${slug}.json (SHA-256 ${servedHash}); start Vite from this worktree's web/ directory.`);
    }
  }
  const source = await fetch(`${base}/src/map/MapRenderer.ts`);
  if (!source.ok || !(await source.text()).includes("data-folder-label")) {
    throw new Error(`Vite at ${base} does not serve this branch's folder-label viewer; start Vite from this worktree's web/ directory.`);
  }
}

function parseArgs(argv) {
  const args = { base: "http://127.0.0.1:5176", beforeBase: null, featureOnly: false, profile: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base") args.base = argv[++i];
    else if (argv[i] === "--before-base") args.beforeBase = argv[++i];
    else if (argv[i] === "--feature-only") args.featureOnly = true;
    else if (argv[i] === "--profile") args.profile = argv[++i];
    else throw new Error(`unknown arg: ${argv[i]}`);
  }
  if (args.profile != null && !["desktop", "phone"].includes(args.profile)) throw new Error("--profile must be desktop or phone");
  return args;
}

const MAPS = ["django/django", "langgenius/dify"];
const ALL_PROFILES = [
  { name: "desktop", viewport: { width: 1200, height: 800 }, isMobile: false, hasTouch: false },
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
];
let PROFILES = ALL_PROFILES;

let failures = 0;
let checks = 0;

function report(ok, label, detail) {
  checks++;
  if (ok) {
    console.log(`  ok    ${label}`);
  } else {
    failures++;
    console.log(`  FAIL  ${label}${detail ? " -- " + detail : ""}`);
  }
}

/** The first district polygon (`path.hit`, data-k="d:...") is a stable
 * on-screen reference: its geometry only depends on the current (k, tx, ty),
 * never on selection/layer highlighting (those only touch fill/stroke
 * attributes, not the path's `d`). Same element the repro script that found
 * this bug used. */
async function stableBox(page) {
  return page.evaluate(() => {
    const el = document.querySelector("svg.map-svg path.hit");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
}

function boxesClose(a, b, eps = 1) {
  if (!a || !b) return false;
  return Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps && Math.abs(a.w - b.w) <= eps && Math.abs(a.h - b.h) <= eps;
}

/** The union of every district polygon's on-screen box -- the mainland
 * extent fit() actually frames (mainlandBounds(), see MapRenderer.ts), not
 * the full SVG viewport. Used to catch the repoKey-effect bug (fit() run
 * before MapRenderer.state pointed at the new document fit the PREVIOUS
 * repo's bounds, or the [0,0,1,1] sentinel on first mount, so the new
 * document's geometry painted far outside the pad, or even outside the
 * viewport entirely) on first load and on repo switch. */
async function districtUnionBox(page) {
  return page.evaluate(() => {
    const svg = document.querySelector("svg.map-svg");
    const origin = svg.getBoundingClientRect();
    const els = [...document.querySelectorAll('svg.map-svg path.hit[data-k^="d:"]')];
    if (els.length === 0) return null;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const el of els) {
      const r = el.getBoundingClientRect();
      x0 = Math.min(x0, r.x);
      y0 = Math.min(y0, r.y);
      x1 = Math.max(x1, r.x + r.width);
      y1 = Math.max(y1, r.y + r.height);
    }
    return { x: x0 - origin.x, y: y0 - origin.y, w: x1 - x0, h: y1 - y0 };
  });
}

/** docs/UX.md §3.3: the rect a fit frames into -- the map box minus the
 * insets the app measured from its real chrome and framed with (MapCanvas
 * writes them on its wrapper as `data-fit-insets`; `data-safe-insets` is the
 * sheet's current detent). In the map box's own CSS px, the space
 * districtUnionBox() and readDot() report in. The phone checks below also
 * measure the chrome itself (pill, control column, sheet) independently,
 * so a wrong inset cannot pass by agreeing with itself. */
async function mapFrameRect(page, which = "fit") {
  return page.evaluate((which) => {
    const wrap = document.querySelector("[data-fit-insets]");
    const [l, t, r, b] = wrap.getAttribute(which === "fit" ? "data-fit-insets" : "data-safe-insets").split(",").map(Number);
    const box = wrap.getBoundingClientRect();
    return [l, t, box.width - r, box.height - b];
  }, which);
}

function fitsWithinRect(box, rect, eps = 2) {
  const [left, top, right, bottom] = rect;
  if (!box) return false;
  return box.x >= left - eps && box.y >= top - eps && box.x + box.w <= right + eps && box.y + box.h <= bottom + eps;
}

/** A file dot or symbol in the map's measured fit rectangle. This follows
 * the current panel and control insets instead of hard-coding a chrome side. */
async function pickTarget(page) {
  return page.evaluate(() => {
    const wrapper = document.querySelector("[data-fit-insets]");
    const [il, it, ir, ib] = wrapper.getAttribute("data-fit-insets").split(",").map(Number);
    const box = wrapper.getBoundingClientRect();
    const safe = { left: box.left + il, top: box.top + it, right: box.right - ir, bottom: box.bottom - ib };
    const x0 = safe.left + (safe.right - safe.left) * 0.25;
    const x1 = safe.left + (safe.right - safe.left) * 0.75;
    const y0 = safe.top + (safe.bottom - safe.top) * 0.3;
    const y1 = safe.top + (safe.bottom - safe.top) * 0.65;
    const els = [...document.querySelectorAll('svg.map-svg [data-k^="f:"], svg.map-svg [data-k^="s:"]')];
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      if (cx >= safe.left && cx <= safe.right && cy >= safe.top && cy <= safe.bottom && cx > x0 && cx < x1 && cy > y0 && cy < y1) {
        return { x: cx, y: cy, dataK: el.getAttribute("data-k") };
      }
    }
    return null;
  });
}

async function pointInsideSafeRect(page, x, y) {
  return page.evaluate(({ x, y }) => {
    const wrapper = document.querySelector("[data-fit-insets]");
    const [il, it, ir, ib] = wrapper.getAttribute("data-fit-insets").split(",").map(Number);
    const box = wrapper.getBoundingClientRect();
    return x >= box.left + il && x <= box.right - ir && y >= box.top + it && y <= box.bottom - ib;
  }, { x, y });
}

/** docs/UX.md §5/§9: the page's layout profile, as the app chose it. */
async function layoutProfileOf(page) {
  return page.evaluate(() => document.querySelector("[data-profile]")?.getAttribute("data-profile") ?? null);
}
/** A point that resolves (via elementFromPoint) to something inside the map
 * SVG but with no data-k ancestor -- i.e. actually empty map, not a
 * district/file/symbol hit target, and not chrome (the sidebar, the
 * selection panel, search, footer, zoom controls) sitting on top of the SVG,
 * since none of those are descendants of svg.map-svg. Tries a spread of
 * candidate points because how much blank margin is on screen depends on
 * the map's silhouette and the current zoom. */
async function findEmptyPoint(page, vw, vh) {
  return page.evaluate(
    ({ vw, vh }) => {
      const fracs = [0.02, 0.06, 0.12, 0.5, 0.88, 0.94, 0.98];
      const yfracs = [0.03, 0.1, 0.5, 0.88, 0.96];
      for (const fy of yfracs) {
        for (const fx of fracs) {
          const x = Math.round(vw * fx);
          const y = Math.round(vh * fy);
          const el = document.elementFromPoint(x, y);
          if (!el) continue;
          if (!el.closest("svg.map-svg")) continue;
          if (el.closest("[data-k]")) continue;
          return [x, y];
        }
      }
      return null;
    },
    { vw, vh },
  );
}

async function readViewBox(page) {
  return page.evaluate(() => {
    const svg = document.querySelector("svg.map-svg");
    const [, , w, h] = (svg?.getAttribute("viewBox") || "0 0 0 0").split(" ").map(Number);
    return { w, h };
  });
}

async function readDot(page, dataK) {
  return page.evaluate((k) => {
    const el = document.querySelector(`[data-k="${CSS.escape(k)}"]`);
    if (!el) return null;
    // `r` is included so a caller can tell k apart from a pure pan: this
    // circle's radius is a monotonic function of k alone for a fixed file
    // (MapRenderer.paint()'s `r = ... * Math.sqrt(this.k / fitScale())`,
    // and fitScale() is constant for a fixed document/viewport) -- a pan
    // moves cx/cy but never touches r, so an unchanged r is direct evidence
    // k didn't move, independent of the cx/cy comparison already used for
    // "did the view move at all."
    // B4: a footprint-mode file (or a district/neighbourhood outline) is a
    // `<path>` with neither `cx`/`cy` nor `x`/`y` -- its screen position
    // lives in `data-cx`/`data-cy` where the renderer set one (a footprint's
    // own anchor point; see MapRenderer's `footprint()`). Falls through to
    // `null` (not found on that element either) exactly like the pre-B4
    // `x`/`y` fallback already did for a treemap rect.
    let cx = parseFloat(el.getAttribute("cx") ?? el.getAttribute("x") ?? el.getAttribute("data-cx"));
    let cy = parseFloat(el.getAttribute("cy") ?? el.getAttribute("y") ?? el.getAttribute("data-cy"));
    // Perf follow-up: a district/neighbourhood outline (or a batched
    // footprint fill, though that one carries no data-k to look up by) has
    // none of the above -- fall back to its own first vertex, parsed off the
    // `d` attribute the same way fitFraming() already does a few functions
    // down. A district polygon's first point is a perfectly good fixed world
    // point for a k/pan measurement; it just isn't a "centre" of anything.
    if (Number.isNaN(cx) || Number.isNaN(cy)) {
      if (el instanceof SVGPathElement) {
        const point = el.getPointAtLength(0).matrixTransform(el.getCTM());
        cx = point.x;
        cy = point.y;
      }
    }
    return { cx, cy, r: el.hasAttribute("r") ? parseFloat(el.getAttribute("r")) : null };
  }, dataK);
}

/** A wheel zoom, on every profile including the touch one -- not the
 * gesture a phone user would actually perform (that's a pinch or a
 * double-tap), but this script isn't testing gesture input, it's testing
 * that selection/layer changes and resizes leave an already-established
 * zoomed-in view alone, which doesn't care how the zoom got there. Two
 * touch-native alternatives were tried and dropped:
 *   - Double-tap zoom (gestures.ts, 300 ms between taps):
 *     in this headless/CDP setup, the gap Chromium actually delivers the
 *     second tap's pointerdown at measured over 1s after the first tap's
 *     pointerup even with only an 80ms wait requested in between -- CDP
 *     touch-event dispatch latency here, not anything about the app -- so
 *     it blew the 300ms window every time and never zoomed at all.
 *   - A scripted two-finger pinch: MapRenderer's pinch math reads
 *     `this.tx`/`this.ty` (already updated by the previous frame) rather
 *     than the pinch's own anchor, and a single CDP touchmove event with
 *     both touch points moved together is delivered to the page as two
 *     separate PointerEvent dispatches (one per pointer id) -- so
 *     mid()/dist() briefly see one point already moved and one still stale,
 *     compounding into a large, unrealistic pan a real two-finger gesture
 *     never produces. Plausibly a real (if minor) bug in the pinch handler,
 *     but out of scope here -- a real finger's touchmove events aren't
 *     synthesized that way. */
async function zoomIn(page, cx, cy) {
  await page.mouse.move(cx, cy);
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(50);
  }
  await page.waitForTimeout(650); // glide()/settle
}

/** Finds a point that's actually empty map to tap, zooming out one notch at
 * a time (via the real zoom-out button, not by resetting state) if the
 * current zoom leaves none. n8n's mainland is dense enough (thousands of
 * file dots -- see constants.ts's DOT_DENSITY_FLOOR comment) that the
 * zoomed-in view zoomIn() establishes can leave no blank pixel anywhere on a
 * 390px phone viewport; a real person in that situation zooms out a little
 * before they find water to tap, so this does the same rather than special-
 * casing the assertion away for dense maps. */
async function findEmptyPointWithZoomOut(page, vw, vh, maxAttempts = 3) {
  for (let i = 0; i <= maxAttempts; i++) {
    const pt = await findEmptyPoint(page, vw, vh);
    if (pt) return pt;
    if (i === maxAttempts) return null;
    await page.locator('button[aria-label="Zoom out"]').click();
    await page.waitForTimeout(300);
  }
  return null;
}

/** A point that resolves (via elementFromPoint) to a district itself --
 * large by construction, unlike a file dot (see checkDragThresholdNoSelect's
 * own comment for why that distinction matters there). Same unobstructed-
 * point algorithm checkViewerCards uses for its own district tap, factored
 * out since a second check needs it.
 *
 * Perf follow-up (issue #82): always the district's NAME LABEL now, on both
 * profiles -- a footprint-mode district's own polygon fill is tiled edge to
 * edge by its files (batched or not), so a point that resolves to the BARE
 * polygon (not a label) is, semantically, either a rounding-gap artefact
 * between two adjacent file fills or a gutter stroke's paint-over -- both
 * genuinely belong to some file underneath, and MapRenderer's own
 * resolveKey() now deliberately refines exactly that case to the file (see
 * its own doc comment for the CI failure that fix addresses). A label tap is
 * the one gesture resolveKey() never second-guesses, and it's what this
 * function now finds on either profile -- desktop used to search the
 * polygon specifically; touch already searched the label, so only the
 * desktop path's target selector changes here. */
async function pickDistrictPoint(page, _hasTouch) {
  return page.evaluate(() => {
    const paths = [...document.querySelectorAll('svg.map-svg text.hit[data-k^="d:"]')];
    for (const path of paths) {
      const rect = path.getBoundingClientRect();
      for (let yi = 1; yi < 6; yi++) {
        for (let xi = 1; xi < 6; xi++) {
          const x = rect.left + (rect.width * xi) / 6;
          const y = rect.top + (rect.height * yi) / 6;
          const hit = document.elementFromPoint(x, y)?.closest?.('[data-k^="d:"]');
          if (hit?.getAttribute("data-k") === path.getAttribute("data-k")) {
            return { x, y, key: path.getAttribute("data-k") };
          }
        }
      }
    }
    return null;
  });
}

/** Two on-screen file dots, at least `minDist` CSS px apart, for measuring k
 * directly (CI review finding on the fullscreen check, see
 * checkFullscreenPreservesView's own comment): the on-screen distance
 * between two fixed world points is exactly `worldDistance * k`, independent
 * of tx/ty (pan) AND of fitScale() -- unlike a single dot's own radius
 * (`Math.sqrt(this.k / this.fitScale())` in MapRenderer.paint()), which
 * moves whenever fitScale() does, and fitScale() DOES change across a
 * fullscreen transition (removing/adding chrome changes the available
 * fitting box) even when k itself does not. `minDist` keeps the distance
 * comparison meaningful against the renderer's own `toFixed(1)` rounding on
 * cx/cy -- too close together and that rounding alone could swing the
 * measured distance by a percent or more. */
async function pickTwoOnScreenDots(page, vw, vh, minDist = 80) {
  return page.evaluate(
    ({ vw, vh, minDist }) => {
      const collect = (selector) => {
        const els = [...document.querySelectorAll(selector)];
        const out = [];
        for (const el of els) {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const cx = r.x + r.width / 2;
          const cy = r.y + r.height / 2;
          if (cx > vw * 0.15 && cx < vw * 0.85 && cy > vh * 0.15 && cy < vh * 0.85) {
            out.push({ dataK: el.getAttribute("data-k"), cx, cy });
          }
          if (out.length >= 40) break;
        }
        return out;
      };
      const findPair = (candidates) => {
        for (let a = 0; a < candidates.length; a++) {
          for (let b = a + 1; b < candidates.length; b++) {
            const d = Math.hypot(candidates[a].cx - candidates[b].cx, candidates[a].cy - candidates[b].cy);
            if (d >= minDist) return [candidates[a].dataK, candidates[b].dataK];
          }
        }
        return null;
      };
      // B4: `.hit` (not `circle.hit`) so this also matches a footprint-mode
      // file's own path element, not just a dot-mode circle -- see
      // visibleDots()'s own comment for why the same generalisation applies
      // there. Perf follow-up: most files in a footprint-mode district with
      // small on-screen footprints no longer have an individual element at
      // all (they're batched -- MapRenderer's own districtFootprintsLarge),
      // so file candidates alone can run out; fall back to district
      // polygons ("d:"), which stay one real element per district
      // regardless of footprint mode and serve exactly the same "two fixed
      // world points" purpose this function exists for.
      const filePair = findPair(collect('svg.map-svg .hit[data-k^="f:"]'));
      if (filePair) return filePair;
      return findPair(collect('svg.map-svg path.hit[data-k^="d:"]'));
    },
    { vw, vh, minDist },
  );
}

async function tap(page, profile, x, y) {
  if (profile.hasTouch) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
  await page.waitForTimeout(400);
}

// ---- the phone shell (docs/UX.md §3, phase 2) ----
// On a phone the map has one bottom sheet (Peek / Half / Full), a search
// pill, a control column and a Layers sheet. These helpers drive them
// through their real controls, the way a person would.

async function sheetDetent(page) {
  return page.locator("[data-phone-sheet]").getAttribute("data-detent");
}
/** Taps the sheet's grabber -- a real button that cycles peek -> half ->
 * full (§3.1) -- until the sheet is at `detent`. */
async function setSheetDetent(page, detent) {
  for (let i = 0; i < 3 && (await sheetDetent(page)) !== detent; i++) {
    await page.locator("[data-sheet-grabber]").click();
    await page.waitForTimeout(380);
  }
  return (await sheetDetent(page)) === detent;
}
/** The sheet's visible height, CSS px (its top edge to the viewport bottom). */
async function sheetVisibleHeight(page) {
  return page.locator("[data-phone-sheet]").evaluate((el) => innerHeight - el.getBoundingClientRect().top);
}
async function openLayersSheet(page) {
  if (await page.locator("[data-layers-sheet]").count()) return;
  await page.locator('button[aria-label="Map layers"]').click();
  await page.waitForSelector("[data-layers-sheet]");
}
async function closeLayersSheet(page) {
  if (!(await page.locator("[data-layers-sheet]").count())) return;
  await page.locator('button[aria-label="Close layers"]').click();
  await page.waitForTimeout(150);
}
const LAYER_TEXT = { d: "district", c: "churn", x: "complexity", p: "package" };
/** Switches the map layer through the real control: the desktop/tablet top
 * bar's segmented group, or the phone's Layers sheet (§4.6). */
async function setLayer(page, profile, layer) {
  if (profile.isMobile) {
    await openLayersSheet(page);
    await page.locator(`[data-layer-option="${layer}"]`).click();
    await closeLayersSheet(page);
  } else {
    // docs/UX.md §5: the top bar's layer segmented control.
    await page.locator('[aria-label="Map layer"] button', { hasText: LAYER_TEXT[layer] }).click();
  }
  await page.waitForTimeout(200);
}
/** Types into search: the desktop box, or the phone's search layer opened
 * from the pill (§3). */
async function searchFor(page, profile, text) {
  if (profile.isMobile) {
    await page.locator("[data-open-search]").click();
    await page.waitForSelector('[data-search-layer] input[data-search-input]');
  } else if (!(await page.locator('input[data-search-input]').count())) {
    // The phase 7a desktop action opens the existing SearchBox popover; the
    // old inline top-bar combobox is no longer mounted on the map route.
    await page.locator("[data-open-desktop-search]").click();
    await page.waitForSelector('[data-desktop-search] input[data-search-input]');
  }
  await page.locator('input[data-search-input]').fill(text);
  await page.waitForTimeout(150);
}

async function runOne({ browser, base, slug, profile }) {
  const label = `${slug} / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const { width: vw, height: vh } = profile.viewport;

  await page.goto(`${base}/${slug}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(800); // initial fit()/auto-select glide

  // First load must fit the mainland inside the pad, not overflow the
  // viewport -- the repoKey-effect bug (fit() run against whatever document
  // MapRenderer.state still held, which on first mount is nothing at all).
  report(fitsWithinRect(await districtUnionBox(page), await mapFrameRect(page)), `${label}: first load fits within the pad`);

  // Desktop used to auto-select the top landmark on load (MapView.tsx).
  // Removed as a readable-overview PR review finding: once selection
  // started dimming non-neighbour files (that PR's own change), the
  // auto-select made a FRESH desktop load of django/django open with 685 of
  // 851 dots already dimmed -- the overview auto-obstructing itself before
  // a reader had asked for anything. This is the opposite of what this
  // check used to assert (desktop DID auto-select): now BOTH profiles must
  // open with no file selected and nothing dimmed -- phone always did,
  // desktop now matches it, and there is no longer a selection to "clear"
  // before establishing the zoomed-in baseline below (the old clear-it tap
  // that used to sit here is gone with it).
  // "Dimmed" here means the SELECTION dim/undim path specifically
  // (MapRenderer.paint()'s `baseOpacity = dim && !dim.has(i) ? 0.2 : 0.85`),
  // not #49's UNRELATED density-fade opacity -- a large, not-yet-fully-
  // revealed district (dify at fit zoom is exactly this: it never clears
  // DOT_DENSITY_FLOOR's fast path the way every acceptance fixture does)
  // legitimately draws dots at all kinds of partial opacity with no
  // selection active at all, via `factor` in that same expression.
  //
  // Two things were tried and failed here before landing on the check
  // below, kept as the record of why it looks like this:
  //   1. `fill-opacity < some threshold` -- 28 false positives on dify
  //      desktop, 570 on phone (the fade band is wide at fit zoom).
  //   2. `fill-opacity === "0.2"` exactly, over every file dot -- narrower,
  //      but the fade path computes `Math.round(0.85 * factor * 1000) /
  //      1000`, and SOME `factor` in a large district's continuous fade
  //      band rounds to exactly 0.2 too (0.85 * 0.235294... = 0.2 before
  //      rounding) -- 1 false positive on dify phone, not zero.
  // A landmark file's dot is exempt from the fade multiplier entirely:
  // `alwaysDrawn.has(i) ? 1 : this.dotFactor(i)` forces `factor = 1` for
  // every landmark unconditionally, so its fill-opacity is ALWAYS exactly
  // `baseOpacity` with no multiplication -- 0.2 there can only mean `dim`
  // was real. Scoping the exact-match check to landmark dots (fetched from
  // the map's own JSON, the same pattern checkSelectionDim below uses)
  // keeps the check meaningful while removing the collision entirely.
  const landmarkFiles = await page.evaluate(async (s) => {
    const res = await fetch(`/maps/${s}.json`);
    const doc = await res.json();
    return doc.L.map((l) => l[0]);
  }, slug);
  const openState = await page.evaluate((landmarks) => {
    const file = new URL(location.href).searchParams.get("file");
    // B4: `.hit` matches a footprint-mode file's own path too (see
    // visibleDots()'s comment) -- footprint()'s fill-opacity reuses the
    // exact same 0.2/0.85 convention the dot loop's own baseOpacity does,
    // for exactly this: the "0.2 means dimmed" signal stays meaningful
    // whichever geometry drew the file.
    const dimmed = landmarks.filter((i) => {
      const c = document.querySelector(`svg.map-svg .hit[data-k="f:${i}"]`);
      return c && c.getAttribute("fill-opacity") === "0.2";
    }).length;
    return { file, dimmed, landmarksOnScreen: landmarks.filter((i) => document.querySelector(`svg.map-svg .hit[data-k="f:${i}"]`)).length };
  }, landmarkFiles);
  report(!openState.file, `${label}: no auto-selected file on a fresh load`, JSON.stringify(openState));
  report(openState.dimmed === 0, `${label}: no landmark dot is selection-dimmed on a fresh load`, JSON.stringify(openState));

  const centre = [vw / 2, vh / 2];
  await zoomIn(page, centre[0], centre[1]);
  const baseline = await stableBox(page);
  report(!!baseline, `${label}: map rendered after zoom-in`);
  if (!baseline) {
    await context.close();
    return;
  }
  // The view this run currently expects to see unchanged. Starts as the
  // zoomed-in baseline; findEmptyPointWithZoomOut below may deliberately
  // zoom out to find blank map on a dense repo, which is itself a real view
  // change this script isn't testing -- so every check after that compares
  // against the view as of the last deliberate change, not the original
  // baseline.
  let current = baseline;

  // Step 1: tap a file dot.
  const target = await pickTarget(page);
  if (!target) {
    report(false, `${label}: tap a file dot`, "no dot found in the safe central region");
  } else {
    await tap(page, profile, target.x, target.y);
    report(boxesClose(current, await stableBox(page)), `${label}: view unchanged after tapping a file dot`);
  }

  // Step 2: tap empty map (deselect). May zoom out first to find blank map
  // (see findEmptyPointWithZoomOut).
  const empty2 = await findEmptyPointWithZoomOut(page, vw, vh);
  if (!empty2) {
    report(false, `${label}: tap empty map`, "no empty point found even after zooming out");
  } else {
    current = await stableBox(page);
    await tap(page, profile, empty2[0], empty2[1]);
    report(boxesClose(current, await stableBox(page)), `${label}: view unchanged after tapping empty map`);
  }

  // Step 3: change the layer via the UI (not the URL, the real control; on
  // a phone, the Layers sheet -- docs/UX.md §4.6).
  await setLayer(page, profile, "c");
  report(boxesClose(current, await stableBox(page)), `${label}: view unchanged after changing layer`);

  // Step 4: resize the viewport. Assert the view shifts by EXACTLY half the
  // viewport delta -- the signature of "kept the centre point centred,
  // didn't re-fit" -- not just "assert nothing crashed."
  if (target?.dataK) {
    const before = await readDot(page, target.dataK);
    const vbBefore = await readViewBox(page);
    const newVw = vw - 160;
    const newVh = vh - 90;
    await page.setViewportSize({ width: newVw, height: newVh });
    await page.waitForTimeout(300);
    const vbAfter = await readViewBox(page);
    const after = await readDot(page, target.dataK);
    if (!before || !after) {
      report(false, `${label}: resize preserves centre`, "target dot missing after resize");
    } else {
      const expectDx = (vbAfter.w - vbBefore.w) / 2;
      const expectDy = (vbAfter.h - vbBefore.h) / 2;
      const actualDx = after.cx - before.cx;
      const actualDy = after.cy - before.cy;
      const ok = Math.abs(actualDx - expectDx) <= 1.5 && Math.abs(actualDy - expectDy) <= 1.5;
      report(
        ok,
        `${label}: resize preserves the centre point and does not re-fit`,
        ok ? undefined : `expected shift (${expectDx.toFixed(1)}, ${expectDy.toFixed(1)}), got (${actualDx.toFixed(1)}, ${actualDy.toFixed(1)})`,
      );
    }
    // restore the viewport for the remaining steps
    await page.setViewportSize({ width: vw, height: vh });
    await page.waitForTimeout(300);
  } else {
    report(false, `${label}: resize preserves centre`, "no target dot to track");
  }

  // Step 5: the fit button still fits (view actually changes back).
  const beforeFit = await stableBox(page);
  await page.locator('button[aria-label="Fit map"]').click();
  await page.waitForTimeout(650);
  const afterFit = await stableBox(page);
  report(!boxesClose(beforeFit, afterFit, 3), `${label}: fit button still re-fits the view`);

  await context.close();
}

async function checkRepoSwitch(browser, base, profile) {
  const label = `repo switching still fits / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(800);
  const before = await stableBox(page);

  // The desktop menu's rows carry the repository slug as a data value; use
  // that stable DOM hook rather than the map SVG's broad accessible label.
  // Issue #177: on a phone the pill's repository button opens the
  // repository sheet, whose rows are links to the other mapped maps.
  if (profile.isMobile) {
    await page.locator("[data-switch-repo]").click();
    await page.waitForSelector("[data-repo-sheet]");
    const rows = await page.locator("[data-repo-row]").evaluateAll((els) => els.map((el) => el.getAttribute("data-repo-row")));
    const target = rows.includes("langgenius/dify") ? "langgenius/dify" : rows.includes("prometheus/prometheus") ? "prometheus/prometheus" : rows[0];
    await page.locator(`[data-repo-row="${target}"]`).click();
  } else {
    await page.locator("[data-repo-switcher]").click();
    const menu = page.locator("[data-repository-menu]");
    await menu.waitFor();
    const available = await menu.locator("[data-repository-row]").evaluateAll((rows) =>
      rows.map((row) => row.getAttribute("data-repository-row")),
    );
    const target = available.includes("langgenius/dify") ? "langgenius/dify" : available.find((slug) => slug !== "django/django");
    if (target) {
      await menu.locator(`[data-repository-row="${target}"]`).click();
      await page.waitForURL((url) => url.pathname === `/${target}`, { timeout: 10_000 }).catch(() => null);
      report(new URL(page.url()).pathname === `/${target}`, `${label}: the repository menu navigates to ${target}`, page.url());
    } else {
      report(false, `${label}: the repository menu has another mapped repository`, JSON.stringify(available));
    }
  }
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(1000);
  const after = await stableBox(page);
  report(!!after, `${label}: new repo rendered`);
  report(!boxesClose(before, after, 3), `${label}: new repo's view differs from the old repo's (it fit its own bounds, not a stale one)`);
  // The bug this reviews: fit() ran against whatever document
  // MapRenderer.state still held (the OLD repo, one commit behind), so n8n's
  // geometry painted at django's transform -- massively overflowing the
  // viewport rather than sitting inside the pad.
  report(fitsWithinRect(await districtUnionBox(page), await mapFrameRect(page)), `${label}: new repo fits within the pad after switching`);
  await context.close();
}

// readable-overview PR: "when hovering an isolated area of a district, only
// that area is highlighted, not the whole district" -- a district whose
// `blob` has several polygons draws one <path> per polygon (plus its label)
// all sharing data-k="d:N"; the fix highlights every element for that key,
// not just the one the pointer resolved to. Wants dify per the user's
// report, but dify's OWN build has ZERO multi-polygon districts -- every one
// of its districts is a single contiguous blob, so there is nothing there to
// exercise this on. B4 (nested footprints, issue #82) rebuilt django too
// (finding 29) and its own multi-polygon district went away along with it
// (0 of 12, measured against the current pinned fixture) -- so this now runs
// against encode/httpx instead, one of the committed data/ fixtures the
// catalogue already serves (also used by checkLegacyMapWithoutFootprints,
// scope item 9(f)), which reliably has four. The fix itself is generic
// (keyElements is built from every element carrying a data-k, not district-
// specific), so this is still a real exercise of the code path any repo's
// multi-polygon district would use.
async function checkMultiPolygonHover(browser, base) {
  const label = "multi-polygon district hover (encode/httpx, desktop)";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  await page.goto(`${base}/encode/httpx`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);

  const districtId = await page.evaluate(async () => {
    const res = await fetch("/maps/encode/httpx.json");
    const doc = await res.json();
    for (const k in doc.districts) {
      if (doc.districts[k].blob.length > 1) return k;
    }
    return null;
  });
  if (districtId == null) {
    report(false, `${label}: no multi-polygon district found`, "fixture data may have changed");
    await context.close();
    return;
  }

  const before = await page.evaluate((d) => {
    const els = [...document.querySelectorAll(`svg.map-svg [data-k="d:${d}"]`)];
    return els.length;
  }, districtId);
  report(before > 1, `${label}: district d:${districtId} has multiple elements sharing its key`, `found ${before}`);

  const polyCentre = await page.evaluate((d) => {
    for (const el of document.querySelectorAll(`svg.map-svg path.hit[data-k="d:${d}"]`)) {
      const r = el.getBoundingClientRect();
      for (let yi = 1; yi < 8; yi++) for (let xi = 1; xi < 8; xi++) {
        const x = r.x + r.width * xi / 8, y = r.y + r.height * yi / 8;
        if (document.elementFromPoint(x, y)?.getAttribute("data-k") === `d:${d}`) return { x, y };
      }
    }
    return null;
  }, districtId);
  if (!polyCentre) {
    report(false, `${label}: no polygon path found for d:${districtId}`);
    await context.close();
    return;
  }
  await page.mouse.move(polyCentre.x, polyCentre.y, { steps: 4 });
  await page.waitForTimeout(150);
  const after = await page.evaluate((d) => {
    const els = [...document.querySelectorAll(`svg.map-svg [data-k="d:${d}"]`)];
    const shapes = els.filter((e) => e instanceof SVGPathElement);
    const outlined = shapes.filter((e) => {
      const style = getComputedStyle(e);
      return style.filter === "none" && style.vectorEffect === "non-scaling-stroke" && style.strokeWidth === "2.6px";
    }).length;
    return { total: els.length, hovered: els.filter((e) => e.classList.contains("hovered")).length, shapes: shapes.length, outlined };
  }, districtId);
  report(after.total === before && after.hovered === after.total, `${label}: hovering one polygon highlights every polygon (and the label)`, JSON.stringify(after));
  report(after.shapes > 0 && after.outlined === after.shapes, `${label}: highlighted paths use a non-scaling stroke without an SVG filter`, JSON.stringify(after));
  await context.close();
}

// readable-overview PR: selecting a file (no symbol, no route) dims files
// it has no direct import edge to and keeps its neighbours at full opacity
// -- the same dim/highlight treatment hovering already had, extended to a
// persistent selection (tap-select included, so this runs on phone too).
async function checkSelectionDim(browser, base, profile) {
  const label = `selection dim/highlight (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);

  // A file with both in- and out-edges, so the dim/highlight split is
  // actually exercised in both directions, picked from the map's own data
  // rather than hardcoded (this build's file indices aren't guaranteed
  // stable across a corpus refresh).
  const target = await page.evaluate(async () => {
    const res = await fetch("/maps/langgenius/dify.json");
    const doc = await res.json();
    const outDeg = new Map();
    const inDeg = new Map();
    for (const [a, b] of doc.E) {
      outDeg.set(a, (outDeg.get(a) || 0) + 1);
      inDeg.set(b, (inDeg.get(b) || 0) + 1);
    }
    for (const [i, od] of outDeg) {
      if (od > 2 && (inDeg.get(i) || 0) > 2) return { i, file: doc.F[i], neighbour: [...outDeg.keys()][0] === i ? null : i };
    }
    return null;
  });
  if (!target) {
    report(false, `${label}: no file with in+out edges found`);
    await context.close();
    return;
  }

  await page.goto(`${base}/langgenius/dify?geo=r&layer=d&file=${encodeURIComponent(target.file)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(900);

  const measureSelectionDim = () => page.evaluate((i) => {
    // B4: `.hit` (not `circle.hit`) so a footprint-mode file's own path
    // element is included -- see visibleDots()'s comment.
    const circles = [...document.querySelectorAll('svg.map-svg .hit[data-k^="f:"]')];
    const nonSelected = circles.filter((c) => c.getAttribute("data-k") !== `f:${i}`);
    // Exact "0.2" only (see the fresh-load check's own comment above for
    // why a threshold isn't safe on dify specifically: #49's UNRELATED
    // density-fade opacity can coincidentally sit under any threshold too).
    // Perf follow-up: a non-neighbour, non-landmark file in a small-on-
    // screen district has no individual element any more (batched --
    // MapRenderer's flushFootprintBatches) -- every batch is uniformly
    // faded or full for this whole paint (that method's own doc comment),
    // so a batched fill's OWN fill-opacity is exactly as valid a "some non-
    // neighbour file is dimmed" signal as an individual dimmed dot's used
    // to be, and is very likely the ONLY one on dify at fit zoom now.
    const dimmed = nonSelected.filter((c) => c.getAttribute("fill-opacity") === "0.2");
    const dimmedBatches = [...document.querySelectorAll("svg.map-svg path[data-footprint-batch]")]
      .filter((p) => p.getAttribute("fill-opacity") === "0.2");
    // A neighbour ring (MapRenderer.ring(), var(--link-out) or var(--link-in) stroke)
    // marks a file that's connected -- find one and check ITS OWN file's
    // opacity, which should read as full strength (alwaysDrawn), not dimmed.
    // B4: matched by `data-ring-for` (which file the ring belongs to,
    // MapRenderer.ring()'s own doc comment), not by cx/cy proximity -- a
    // position match stopped being reliable once footprint mode puts every
    // file's anchor on screen at once (thousands of them, some within 1px of
    // each other at a small fit-zoom k), where dot mode's #48 thinning only
    // ever left a sparse handful actually drawn at a time.
    const rings = [...document.querySelectorAll("svg.map-svg circle[data-ring-for]")];
    let neighbourFull = null;
    for (const ring of rings) {
      const key = ring.getAttribute("data-ring-for");
      if (key === `f:${i}`) continue;
      const dot = circles.find((c) => c.getAttribute("data-k") === key);
      if (dot) {
        neighbourFull = parseFloat(dot.getAttribute("fill-opacity"));
        break;
      }
    }
    return { totalCircles: circles.length, dimmedCount: dimmed.length, dimmedBatchCount: dimmedBatches.length, neighbourFull };
  }, target.i);
  let result = await measureSelectionDim();
  // Desktop now hides non-neighbour files until their district has room on
  // screen. Keep this check's original dimming assertion meaningful by
  // zooming into the selected file's district until an unlinked file can be
  // drawn; the phone check above remains at its original fit-zoom state.
  if (profile.name === "desktop" && result.dimmedCount === 0 && result.dimmedBatchCount === 0) {
    const selectedBox = await page.locator(`svg.map-svg [data-k="f:${target.i}"]`).first().boundingBox();
    if (selectedBox) {
      const cx = selectedBox.x + selectedBox.width / 2;
      const cy = selectedBox.y + selectedBox.height / 2;
      for (let step = 0; step < 12 && result.dimmedCount === 0 && result.dimmedBatchCount === 0; step++) {
        await zoomIn(page, cx, cy);
        result = await measureSelectionDim();
      }
    }
  }
  report(result.dimmedCount > 0 || result.dimmedBatchCount > 0, `${label}: at least one non-neighbour file (or batch) is dimmed`, JSON.stringify(result));
  report(result.neighbourFull != null && result.neighbourFull >= 0.8, `${label}: a ringed neighbour's dot stays at full opacity`, JSON.stringify(result));
  await context.close();
}

// Issue #74: all path-derived UI and the folder dim route, exercised through
// the real URL and controls at both supported interaction profiles. Django is
// deliberately used here: every dot is above #49's density floor at fit, so
// exact 0.2 opacity means the directory dim set and cannot collide with a
// density-fade value the way it can on the medium fixture.
async function checkPackageLayout(browser, base, profile) {
  const label = `package layout overlays (django) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/django/django?geo=r&layer=p`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  if (profile.isMobile) {
    // docs/UX.md §4.6: on a phone the package legend is Layers-sheet
    // content; nothing floats over the map (§3).
    await page.waitForTimeout(700);
    report((await page.locator("[data-package-legend]").count()) === 0, `${label}: no package legend floats over the phone map`);
    await openLayersSheet(page);
  }
  await page.waitForSelector("[data-package-legend]");
  await page.waitForTimeout(700);

  const initialLegend = await page.locator("[data-package-legend]").evaluate((element) => {
    const box = element.getBoundingClientRect();
    const zoomBox = document.querySelector('button[aria-label="Zoom in"]')?.parentElement?.getBoundingClientRect();
    const root = document.documentElement;
    const previousTheme = root.getAttribute("data-theme");
    const readPalette = (theme) => {
      root.setAttribute("data-theme", theme);
      const css = getComputedStyle(root);
      return Array.from({ length: 10 }, (_, i) => css.getPropertyValue(`--p${i}`).trim());
    };
    const light = readPalette("light");
    const dark = readPalette("dark");
    const rgb = (hex) => [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
    const distance = (a, b) => Math.hypot(...rgb(a).map((channel, i) => channel - rgb(b)[i]));
    const firstPairStrongest = (palette) => {
      const adjacent = palette.slice(0, -1).map((color, i) => distance(color, palette[i + 1]));
      return adjacent[0] === Math.max(...adjacent);
    };
    if (previousTheme == null) root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", previousTheme);
    const overlapsZoom =
      !!zoomBox && box.left < zoomBox.right && box.right > zoomBox.left && box.top < zoomBox.bottom && box.bottom > zoomBox.top;
    return {
      expanded: element.getAttribute("data-package-expanded") === "true",
      rows: element.querySelectorAll("[data-package-groups] [style*='background']").length,
      text: element.textContent ?? "",
      height: box.height,
      visible: box.width > 0,
      overlapsZoom,
      light,
      dark,
      firstPairStrongest: firstPairStrongest(light) && firstPairStrongest(dark),
    };
  });
  report(initialLegend.visible && !initialLegend.overlapsZoom, `${label}: package legend does not overlap zoom controls`, JSON.stringify(initialLegend));
  report(
    new Set(initialLegend.light).size === 10 &&
      new Set(initialLegend.dark).size === 10 &&
      initialLegend.light.every((color, i) => color !== initialLegend.dark[i]) &&
      initialLegend.firstPairStrongest,
    `${label}: package palette has ten distinct light and dark colours`,
    JSON.stringify({ light: initialLegend.light, dark: initialLegend.dark }),
  );
  if (profile.isMobile) {
    const inSheet = await page.locator("[data-layers-sheet] [data-package-legend]").count();
    report(inSheet === 1 && initialLegend.expanded && initialLegend.rows >= 3, `${label}: phone package legend is the Layers sheet's, expanded with its swatches`, JSON.stringify(initialLegend));
  } else {
    report(initialLegend.expanded, `${label}: desktop package legend starts expanded`, JSON.stringify(initialLegend));
  }

  const legend = await page.locator("[data-package-legend]").evaluate((element) => ({
    rows: element.querySelectorAll("[data-package-groups] [style*='background']").length,
    depth: element.querySelector("[data-package-depth]")?.textContent ?? "",
    visible: element.getBoundingClientRect().width > 0,
  }));
  report(legend.visible && legend.rows >= 3, `${label}: layer p renders a package legend`, JSON.stringify(legend));
  report(new URL(page.url()).searchParams.get("depth") == null, `${label}: automatic depth is omitted from the URL`);

  const plus = page.locator('button[aria-label="Increase package depth"]');
  if (await plus.isEnabled()) {
    const beforeDepth = await stableBox(page);
    await plus.click();
    await page.waitForTimeout(250);
    report(new URL(page.url()).searchParams.has("depth"), `${label}: an overridden package depth is in the URL`);
    report(boxesClose(beforeDepth, await stableBox(page)), `${label}: changing package depth does not re-fit the view`);
  } else {
    report(false, `${label}: package depth has an available override`);
  }
  if (profile.isMobile) {
    await closeLayersSheet(page);
    report((await page.locator("[data-package-legend]").count()) === 0, `${label}: closing the Layers sheet takes the legend off the map again`);
  }

  const target = await page.evaluate(async () => {
    const response = await fetch("/maps/django/django.json");
    const doc = await response.json();
    const counts = new Map();
    for (let i = 0; i < doc.F.length; i++) {
      const parts = doc.F[i].split("/").slice(0, -1);
      for (let depth = 1; depth <= parts.length; depth++) {
        const path = parts.slice(0, depth).join("/");
        const row = counts.get(path) || { path, files: [] };
        row.files.push(i);
        counts.set(path, row);
      }
    }
    const folder = [...counts.values()]
      .filter((row) => row.files.length >= 3 && row.files.length <= doc.F.length / 2)
      .sort((a, b) => b.files.length - a.files.length || a.path.localeCompare(b.path))[0];
    const district = Object.keys(doc.districts)
      .map(Number)
      .sort((a, b) => doc.districts[String(b)].size - doc.districts[String(a)].size)[0];
    return { dir: folder?.path ?? null, district };
  });
  if (!target.dir) {
    report(false, `${label}: fixture has a usable directory`);
    await context.close();
    return;
  }

  // docs/UX.md §4.3 and §5: the folder tree is the district index's second
  // tab -- in the phone's sheet, and in the desktop rail.
  report((await page.locator('[data-index-tab="folders"]').count()) === 0, `${label}: Districts / Folders is hidden outside the District layer`);
  await setLayer(page, profile, "d");
  report((await page.locator('[data-index-tab="folders"]').count()) === 1, `${label}: Districts / Folders is available on the District layer`);
  if (profile.isMobile) await setSheetDetent(page, "full");
  await page.locator('[data-index-tab="folders"]').click();
  await page.waitForSelector("[data-folder-browser]");
  const treeRow = page.locator('[data-folder-browser] button[data-folder-path]').first();
  const rootPath = await treeRow.getAttribute("data-folder-path");
  const rootCount = await page.evaluate(async (path) => {
    const doc = await (await fetch("/maps/django/django.json")).json();
    return { total: doc.F.length, count: doc.F.filter((file) => file.startsWith(`${path}/`)).length };
  }, rootPath);
  const shareLabel = (count, total) => {
    const percent = (count / total) * 100;
    return `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;
  };
  report(
    (await treeRow.locator("xpath=..").innerText()).includes(shareLabel(rootCount.count, rootCount.total)),
    `${label}: folder tree row shows its share of repository files`,
  );
  const rootExpand = page.getByRole("button", { name: `Expand ${rootPath}` });
  if (await rootExpand.count()) {
    await rootExpand.click();
    const child = page.locator('[data-folder-browser] button[data-folder-path]').nth(1);
    const childPath = await child.getAttribute("data-folder-path");
    const childCount = await page.evaluate(async (path) => {
      const doc = await (await fetch("/maps/django/django.json")).json();
      return doc.F.filter((file) => file.startsWith(`${path}/`)).length;
    }, childPath);
    report(
      (await child.locator("xpath=..").innerText()).includes(shareLabel(childCount, rootCount.total)),
      `${label}: child folder share uses repository total`,
    );
  }
  const beforeFolder = await stableBox(page);
  const input = page.locator('input[aria-label="Filter folder paths"]');
  await input.fill(target.dir);
  const filteredRow = page.locator(`[data-folder-browser] button[data-folder-path="${target.dir}"]`);
  const filteredCount = await page.evaluate(async (path) => {
    const doc = await (await fetch("/maps/django/django.json")).json();
    return doc.F.filter((file) => file.startsWith(`${path}/`)).length;
  }, target.dir);
  report(
    (await filteredRow.innerText()).includes(shareLabel(filteredCount, rootCount.total)),
    `${label}: folder filter result shows repository share`,
  );
  await input.press("Enter");
  await page.waitForFunction((dir) => new URL(location.href).searchParams.get("dir") === dir, target.dir);
  await page.waitForTimeout(250);
  report(boxesClose(beforeFolder, await stableBox(page)), `${label}: picking a folder does not re-fit the view`);

  const dim = await page.evaluate((dir) => {
    // B4: `.hit` so a footprint-mode file's own path element counts too.
    const circles = [...document.querySelectorAll('svg.map-svg .hit[data-k^="f:"]')];
    let insideFull = 0;
    let outsideDim = 0;
    for (const circle of circles) {
      const index = Number(circle.getAttribute("data-k").slice(2));
      const title = circle.querySelector("title")?.textContent?.split("\n")[0] ?? "";
      const inside = title.startsWith(`${dir}/`);
      const opacity = circle.getAttribute("fill-opacity");
      if (inside && opacity !== "0.2") insideFull++;
      if (!inside && opacity === "0.2") outsideDim++;
      if (!Number.isInteger(index)) return { insideFull: 0, outsideDim: 0 };
    }
    const outlined = [...document.querySelectorAll("svg.map-svg [data-folder-highlight]")];
    const outlinesInside = outlined.every((ring) => {
      const index = Number(ring.getAttribute("data-folder-highlight"));
      return Number.isInteger(index) && circles.some((circle) => circle.getAttribute("data-k") === `f:${index}` && (circle.querySelector("title")?.textContent ?? "").startsWith(`${dir}/`));
    });
    return { insideFull, outsideDim, outlined: outlined.length, outlinesInside };
  }, target.dir);
  report(dim.insideFull > 0 && dim.outsideDim > 0, `${label}: ?dir= keeps folder files bright and dims files outside`, JSON.stringify(dim));
  report(dim.outlined > 0 && dim.outlinesInside, `${label}: highlighted folder files have a contrasting outline`, JSON.stringify(dim));

  const empty = await findEmptyPoint(page, profile.viewport.width, profile.viewport.height);
  if (empty) {
    await tap(page, profile, empty[0], empty[1]);
    report(!new URL(page.url()).searchParams.has("dir"), `${label}: an empty-map tap clears the folder highlight`);
  } else {
    report(false, `${label}: an empty-map tap clears the folder highlight`, "no empty map point found");
  }

  await page.goto(`${base}/django/django?geo=r&layer=d&d=${target.district}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(600);
  const panel = page.locator("[data-selection-panel]");
  if (profile.isMobile) {
    // docs/UX.md §3.2: a selection opens the sheet at Peek -- a summary, not
    // a card over the map (was: a collapsed card within 22% of the screen).
    const shown = await sheetVisibleHeight(page);
    report((await sheetDetent(page)) === "peek" && shown <= 844 * 0.22, `${label}: a selected district opens the phone sheet at Peek, within 22% of the viewport`, `detent=${await sheetDetent(page)} shown=${shown}`);
    await page.locator("[data-sheet-details]").click();
    await page.waitForTimeout(380);
    report((await sheetDetent(page)) === "half", `${label}: Details raises the sheet to Half`);
  }
  const folderToggle = panel.locator("[data-district-folders-toggle]");
  const fileToggle = panel.locator("[data-district-files-toggle]");
  report(
    (await folderToggle.getAttribute("aria-expanded")) === "false" &&
      (await fileToggle.getAttribute("aria-expanded")) === "false" &&
      (await panel.locator("[data-district-path]").count()) === 0,
    `${label}: district folders and key files start collapsed`,
  );
  const beforeZoom = await stableBox(page);
  await panel.getByRole("button", { name: "Zoom to district" }).click();
  await page.waitForTimeout(650);
  report(!boxesClose(beforeZoom, await stableBox(page)), `${label}: district zoom icon changes map view`);
  await fileToggle.click();
  const fileRows = panel.locator("[data-district-key-file]");
  report(
    (await fileRows.count()) > 0 && (await fileRows.first().innerText()).includes("lines"),
    `${label}: expanded key files label line counts`,
  );
  await fileToggle.click();
  await folderToggle.click();
  const pathRows = page.locator("[data-district-path]");
  const rowCount = await pathRows.count();
  report(rowCount > 0 && (await folderToggle.getAttribute("aria-expanded")) === "true", `${label}: expanded folders show path breakdown`, `rows=${rowCount}`);
  const neighbours = panel.locator("[data-neighbour-district]");
  if (await neighbours.count()) {
    const neighbourId = await neighbours.first().getAttribute("data-neighbour-district");
    await neighbours.first().click();
    report(
      new URL(page.url()).searchParams.get("d") === neighbourId && (await folderToggle.getAttribute("aria-expanded")) === "true",
      `${label}: neighbour tap selects district and preserves folder expansion`,
    );
  } else {
    report(false, `${label}: selected district has a tappable neighbour`);
  }
  // The neighbour is a new selection, so the phone sheet is back at Peek
  // (§3.2); raise it to reach the folder rows, as a person would.
  if (profile.isMobile) await setSheetDetent(page, "full");
  const selectedPathRows = page.locator("[data-district-path]");
  if (await selectedPathRows.count()) {
    const first = selectedPathRows.first();
    const path = await first.getAttribute("data-district-path");
    const box = await first.boundingBox();
    if (box) await tap(page, profile, box.x + box.width / 2, box.y + box.height / 2);
    report(
      !!path && new URL(page.url()).searchParams.get("dir") === path,
      `${label}: tapping a district path applies the folder highlight`,
      `expected=${path} url=${page.url()}`,
    );
  }
  await context.close();
}

// Review regression for district refinement. A single docker file makes the
// district-wide common prefix empty; the 886-file workflow branch still has
// to refine past web/ and its single-child chain before reaching five rows.
// A wide workflow fan-out must instead keep its parent: showing only nodes/
// would hide about half of the district in `other`.
// Intercepting one small synthetic map keeps this an end-to-end check of the
// actual memoised TypeScript derivation and district-card rendering without
// adding a second implementation of the algorithm to this script.
async function checkDistrictRefinement(browser, base) {
  const label = "district path iterative refinement / synthetic";
  console.log(`\n${label}`);
  const seed = await (await fetch(`${base}/maps/django/django.json`)).json();
  const balancedPaths = Array.from(
    { length: 886 },
    (_, i) => `web/app/components/workflow/${["a", "b", "c"][i % 3]}/file-${i}.ts`,
  ).concat("web/types/index.ts", "docker/compose.yml");
  const widePaths = Array.from({ length: 434 }, (_, i) => `web/app/components/workflow/nodes/file-${i}.ts`);
  for (let child = 0; child < 20; child++) {
    for (let i = 0; i < (child < 10 ? 23 : 22); i++) {
      widePaths.push(`web/app/components/workflow/sub${String(child).padStart(2, "0")}/file-${i}.ts`);
    }
  }
  widePaths.push("web/app/(commonLayout)/index.ts", "web/app/(humanInputLayout)/form/[token]/index.ts", "docker/compose.yml");
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  const page = await context.newPage();
  let paths = balancedPaths;
  await page.route("**/maps/synthetic/refinement.json", (route) => route.fulfill({
    json: {
      ...seed,
      repo: "synthetic/refinement",
      names: { 0: "workflow" },
      districts: { 0: { ...seed.districts["0"], size: paths.length } },
      F: paths,
      N: paths.map((_, i) => {
        const row = [...seed.N[i % seed.N.length]];
        row[0] = 0;
        return row;
      }),
      E: [], L: [], S: {}, U: {}, roads: [],
    },
  }));
  const open = () => page.goto(`${base}/synthetic/refinement?geo=r&layer=d&d=0`, { waitUntil: "domcontentloaded" });
  await open();
  await page.waitForSelector("[data-district-path-breakdown]");
  report((await page.locator("[data-district-path]").count()) === 0, `${label}: breakdown is collapsed by default`);
  report(!(await page.locator("[data-district-summary]").innerText()).includes("mostly"), `${label}: no mostly line below 40%`);
  await page.locator("[data-district-folders-toggle]").click();
  const rows = await page.locator("[data-district-path]").evaluateAll((elements) =>
    elements.map((element) => ({ path: element.getAttribute("data-district-path"), text: element.textContent ?? "" })),
  );
  const rowPaths = rows.map((row) => row.path);
  report(
    rows.length === 5 &&
      ["a", "b", "c"].every((branch) => rowPaths.includes(`web/app/components/workflow/${branch}`)) &&
      rowPaths.includes("web/types") &&
      rowPaths.includes("docker"),
    `${label}: dominant web branch refines to workflow children`,
    JSON.stringify(rows),
  );
  report(
    rows.filter((row) => /\(1 file\)/.test(row.text)).length === 2 && rows.every((row) => !/\(1 files\)/.test(row.text)),
    `${label}: singular file counts use “file”`,
    JSON.stringify(rows),
  );

  paths = widePaths;
  await open();
  await page.waitForSelector("[data-district-path-breakdown]");
  report(
    (await page.locator("[data-district-summary]").innerText()).includes("mostly web/app/components/workflow/"),
    `${label}: wide workflow fan-out keeps the parent as mostly`,
  );
  await page.locator("[data-district-folders-toggle]").click();
  const wideRows = await page.locator("[data-district-path-breakdown] > :not([data-district-folders-toggle])").evaluateAll((elements) =>
    elements.map((element) => ({
      path: element.getAttribute("data-district-path"),
      count: Number(element.textContent?.match(/\((\d+) files?\)/)?.[1]),
      text: element.textContent ?? "",
    })),
  );
  const largestNamed = Math.max(...wideRows.filter((row) => row.path != null).map((row) => row.count));
  const other = wideRows.find((row) => row.path == null);
  report(
    wideRows[0]?.path === "web/app/components/workflow" && wideRows[0].count === 884 &&
      wideRows.every((row, i) => i === 0 || wideRows[i - 1].count >= row.count) &&
      (!other || other.count <= largestNamed),
    `${label}: wide split preserves the 884-file parent and ranks all rows`,
    JSON.stringify(wideRows),
  );
  await context.close();
}

async function checkDifyDistrictSummary(browser, base, profile) {
  const label = `workflow district summary (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const doc = await (await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json());
  const d = doc.N[doc.F.indexOf("web/app/components/workflow/types.ts")][0];
  const workflowCount = doc.F.filter((path, i) => doc.N[i][0] === d && path.startsWith("web/app/components/workflow/")).length;
  await page.goto(`${base}/langgenius/dify?geo=r&layer=d&d=${d}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-selection-panel] h3");
  if (profile.isMobile) await setSheetDetent(page, "half");
  await page.waitForSelector("[data-district-summary]");
  const panel = page.locator("[data-selection-panel]");
  const text = await panel.innerText();
  report(
    text.includes(`${doc.districts[String(d)].size} files`) &&
      text.includes("mostly web/app/components/workflow/") &&
      /folders \(\d+\)/.test(text) &&
      text.includes("key files (6)"),
    `${label}: compact summary and folder count match the fixture`,
    text,
  );
  report(
    (await panel.locator("[data-neighbour-district]").count()) === 2 &&
      !text.includes("landmarks") &&
      (await panel.getByRole("button", { name: "Zoom to district" }).count()) === 1,
    `${label}: two tappable neighbours and header zoom replace the old rows`,
  );
  await panel.locator("[data-district-folders-toggle]").click();
  const rows = await panel.locator("[data-district-path-breakdown] > :not([data-district-folders-toggle])").evaluateAll((elements) =>
    elements.map((element) => ({
      path: element.getAttribute("data-district-path"),
      count: Number(element.textContent?.match(/\((\d+) files?\)/)?.[1]),
    })),
  );
  const named = rows.filter((row) => row.path != null);
  const largestNamed = Math.max(...named.map((row) => row.count));
  report(
    rows[0]?.path === "web/app/components/workflow" && rows[0].count === workflowCount &&
      named.every((row, i) => i === 0 || named[i - 1].count >= row.count) &&
      rows.at(-1)?.path == null && rows.at(-1).count <= largestNamed,
    `${label}: folder rows are ranked, other is last and below the largest folder`,
    JSON.stringify(rows),
  );
  await context.close();
}

// A mixed mainland/island folder must not become an island-fade exception.
// Compare visible island outlines before and after applying api/. An
// all-island folder is intentionally exempted in MapRenderer so
// a legitimate highlight can be visible.
async function checkFolderIslandFade(browser, base, profile) {
  const label = `folder highlight preserves island fade (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/langgenius/dify?geo=r&layer=p`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(2200);
  if (profile.isMobile) await openLayersSheet(page);
  const legendText = await page.locator("[data-package-legend]").innerText();
  if (profile.isMobile) await closeLayersSheet(page);
  report(
    legendText.includes("(repo root)") && !legendText.includes("(root)/"),
    `${label}: repository-root package uses the explicit legend label`,
    legendText,
  );
  const { folderClasses, islandIds } = await page.evaluate(async () => {
    const doc = await (await fetch("/maps/langgenius/dify.json")).json();
    const classes = doc.F.flatMap((path, i) => path.startsWith("api/") ? [doc.districts[doc.N[i][0]].class] : []);
    const islands = Object.entries(doc.districts).filter(([, district]) => district.class === "island");
    return { folderClasses: [...new Set(classes)], islandIds: islands.map(([id]) => `d:${id}`) };
  });
  const visibleIslands = () => page.locator('svg.map-svg path.hit[data-k^="d:"]')
    .evaluateAll((outlines, ids) => [...new Set(outlines.map((outline) => outline.getAttribute("data-k"))
      .filter((key) => ids.includes(key)))], islandIds);
  const before = await visibleIslands();
  await page.goto(`${base}/langgenius/dify?geo=r&layer=p&dir=api`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg [data-folder-highlight]");
  await page.waitForTimeout(2200);
  const after = await visibleIslands();
  const extra = after.filter((id) => !before.includes(id));
  report(
    folderClasses.includes("mainland") && folderClasses.includes("island"),
    `${label}: api/ exercises a mixed mainland/island folder`,
    JSON.stringify(folderClasses),
  );
  report(extra.length === 0, `${label}: folder highlight reveals no extra island outlines at opening zoom`, JSON.stringify({ before, after, extra }));
  await context.close();
}

// CLAUDE.md's standing viewer contract: the navigation lists remain
// populated, and the three tap paths that open detail (district polygon,
// file dot, symbol row) work on both a mouse viewport and a coarse-pointer
// phone. Kept here beside #74's additions because the always-present empty
// Folders panel changes the chrome around those same taps.
async function checkViewerCards(browser, base, profile) {
  const label = `viewer cards and directory lists (django) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);

  const fixture = await page.evaluate(async () => {
    const response = await fetch("/maps/django/django.json");
    const doc = await response.json();
    return {
      doc,
      firstDistrictName: doc.names[Object.keys(doc.districts)[0]],
      firstLandmark: doc.L[0],
    };
  });
  // docs/UX.md §4.3: on a phone the district index is the bottom sheet's
  // Districts tab, read once the sheet is raised the way a person raises it.
  if (profile.isMobile) await setSheetDetent(page, "half");
  const sidebarText = await page.locator("[data-district-index]").first().textContent();
  if (profile.isMobile) await setSheetDetent(page, "peek");
  // The phone retains its detail-rich row. Desktop's 7a overview uses the
  // compact single-name summary from §5, leaving the larger landmark detail
  // to the district card.
  const [firstFile, firstWhy] = fixture.firstLandmark;
  let firstLandmarkReachable;
  let firstLandmarkLabel;
  if (profile.isMobile) {
    firstLandmarkReachable = firstWhy === "bridge"
      ? /links .+ ↔ .+/.test(sidebarText ?? "")
      : !!sidebarText?.includes(fixture.doc.F[firstFile].split("/").pop());
    firstLandmarkLabel = `district index surfaces the first phone landmark (${firstWhy})`;
  } else {
    const marker = page.locator("[data-district-index-key-file]").first();
    const fileIndex = Number(await marker.getAttribute("data-district-index-key-file"));
    firstLandmarkReachable = (await marker.textContent())?.trim() === fixture.doc.F[fileIndex]?.split("/").pop();
    firstLandmarkLabel = "desktop index uses a compact key-file basename";
  }
  report(
    (profile.isMobile ? sidebarText?.includes(fixture.firstDistrictName) : true) && firstLandmarkReachable,
    `${label}: ${firstLandmarkLabel}`,
  );

  // Perf follow-up: always the district's NAME LABEL now -- see
  // pickDistrictPoint's own comment for why a bare-polygon point is no
  // longer a reliable "selects the district" target in footprint mode.
  const districtTarget = await page.evaluate(() => {
    const paths = [...document.querySelectorAll('svg.map-svg text.hit[data-k^="d:"]')];
    for (const path of paths) {
      const rect = path.getBoundingClientRect();
      for (let yi = 1; yi < 6; yi++) {
        for (let xi = 1; xi < 6; xi++) {
          const x = rect.left + (rect.width * xi) / 6;
          const y = rect.top + (rect.height * yi) / 6;
          const hit = document.elementFromPoint(x, y)?.closest?.('[data-k^="d:"]');
          if (hit?.getAttribute("data-k") === path.getAttribute("data-k")) {
            return { x, y, key: path.getAttribute("data-k") };
          }
        }
      }
    }
    return null;
  }, profile.hasTouch);
  if (districtTarget) {
    await tap(page, profile, districtTarget.x, districtTarget.y);
    const districtId = districtTarget.key.split(":")[1];
    report(
      new URL(page.url()).searchParams.get("d") === districtId && (await page.locator("[data-selection-panel] h3").count()) > 0,
      `${label}: tapping a district produces its card`,
    );
  } else {
    report(false, `${label}: tapping a district produces its card`, "no unobstructed district point found");
  }

  // Phone: the district's card is at Peek (§3.2), so the file below is
  // tapped on the map straight away -- no card to collapse first.
  const fileTarget = await page.evaluate((doc) => {
    // B4: `.hit` so a footprint-mode file's own path element counts too.
    const circles = [...document.querySelectorAll('svg.map-svg .hit[data-k^="f:"]')];
    for (const circle of circles) {
      const index = Number(circle.getAttribute("data-k").slice(2));
      if (!doc.S?.[String(index)]?.length) continue;
      const rect = circle.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hitKey = document.elementFromPoint(x, y)?.closest?.("[data-k]")?.getAttribute("data-k");
      if (hitKey !== `f:${index}`) continue;
      if (x > innerWidth * 0.22 && x < innerWidth * 0.78 && y > innerHeight * 0.18 && y < innerHeight * 0.72) {
        return { x, y, index, file: doc.F[index] };
      }
    }
    return null;
  }, fixture.doc);
  if (fileTarget) {
    // Issue #82 C2 scope item 3 (two-step tap): CHANGED -- `fileTarget` isn't
    // guaranteed to sit in whichever district the earlier tap above already
    // selected, so the first tap here can land on its district instead of
    // the file itself. Tap up to twice and accept either a one-tap (already
    // the selected district) or two-tap (district then file) outcome --
    // exactly the interaction spec item 3 describes, without hardcoding
    // which case this particular fixture point happens to be.
    await tap(page, profile, fileTarget.x, fileTarget.y);
    await page.waitForTimeout(150);
    if (new URL(page.url()).searchParams.get("file") !== fileTarget.file) {
      await tap(page, profile, fileTarget.x, fileTarget.y);
    }
    report(
      new URL(page.url()).searchParams.get("file") === fileTarget.file && (await page.locator("[data-selection-panel]").count()) === 1,
      `${label}: tapping a file produces its card (one or two taps, two-step tap #82 C2)`,
      `expected=${fileTarget.file} url=${page.url()}`,
    );
    // docs/UX.md phase 2: on a phone the acceptance bar's symbol tap is a
    // MAP tap too -- zoom toward the selected file until its symbol cards
    // clear the 40 px gate (unchanged, finding 27) and tap one.
    if (profile.isMobile) {
      let card = null;
      for (let i = 0; i < 6 && !card; i++) {
        card = await page.evaluate((index) => {
          for (const el of document.querySelectorAll('svg.map-svg [data-k^="hs:"]')) {
            const r = el.getBoundingClientRect();
            if (r.width < 14 || r.height < 14) continue;
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            if (y > innerHeight - 200 || y < 80 || x > innerWidth - 70 || x < 14) continue;
            const hit = document.elementFromPoint(x, y)?.closest?.("[data-k]");
            if (hit === el || hit?.getAttribute("data-k") === el.getAttribute("data-k")) {
              return { x, y, global: el.getAttribute("data-k").slice(3), file: index };
            }
          }
          return null;
        }, fileTarget.index);
        if (!card) {
          const dot = await page.locator(`svg.map-svg [data-k="f:${fileTarget.index}"]`).first().boundingBox().catch(() => null);
          await zoomIn(page, dot ? dot.x + dot.width / 2 : fileTarget.x, dot ? dot.y + dot.height / 2 : fileTarget.y);
        }
      }
      if (card) {
        await tap(page, profile, card.x, card.y);
        report(
          new URL(page.url()).searchParams.get("hsym") === card.global && (await page.locator('[data-sheet-card="symbol"]').count()) === 1,
          `${label}: tapping a symbol card on the map produces its card`,
          page.url(),
        );
      } else {
        report(false, `${label}: tapping a symbol card on the map produces its card`, "no tappable symbol card after zooming in");
      }
      // The sheet's own outline row next (below), from the file card again.
      await page.goto(`${base}/django/django?file=${encodeURIComponent(fileTarget.file)}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("svg.map-svg path.hit");
      await page.waitForTimeout(700);
      await setSheetDetent(page, "full");
    }
    // CHANGED (issue #82 C2 follow-up): django's bundled symbols fixture
    // covers every district (check-fixtures/README.md), so selecting a file
    // here always has hierarchical data on the way -- the outline tree
    // replaces the old flat SymbolDirectory/`data-symbol-row` list entirely
    // once it loads, rather than the two coexisting. Wait for the district's
    // symbols fetch (there may be a beat of "loading symbols…" first) and
    // tap the outline row instead.
    await page.waitForSelector("[data-outline-row]", { timeout: 15_000 }).catch(() => null);
    const outlineRow = page.locator("button[data-outline-row]").first();
    if ((await outlineRow.count()) > 0) {
      const global = await outlineRow.getAttribute("data-outline-row");
      if (profile.hasTouch) await outlineRow.tap();
      else await outlineRow.click();
      await page.waitForTimeout(400);
      report(
        !!global && new URL(page.url()).searchParams.get("hsym") === global,
        `${label}: tapping an outline row produces its card`,
      );
    } else {
      report(false, `${label}: tapping an outline row produces its card`, "selected file has no visible outline row");
    }
  } else {
    report(false, `${label}: tapping a file produces its card`, "no on-screen file with symbols found");
    report(false, `${label}: tapping a symbol produces its card`, "no file card to tap from");
  }
  await context.close();
}

// Issue #82 "district index" (owner decision, AskUserQuestion 2026-09-24):
// the left rail's Landmarks list, separate Hubs list and colour-chipped
// district rows collapse into one "Districts" list (Sidebar.tsx,
// map/districtIndex.ts). This is the thorough landmark-reachability check
// CLAUDE.md's "landmarks listed" now means: every landmark KIND the old
// rail could show (entry, bridge, hub, hazard -- capital was dropped from
// the map entirely in A4/A5 and needs no row here) must be reachable from
// SOME district row's key files, checked against the fixture's own doc.L
// rather than a second reimplementation of districtIndex.ts's ranking --
// only the DOM's own [data-district-index-key-file] file indices are
// compared against doc.L, so this fails for real if the rendering ever
// stops surfacing a kind, and never for a reason internal to this script's
// own copy of the algorithm.
async function checkDistrictIndex(browser, base, profile) {
  const label = `district index (django) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  if (profile.isMobile) {
    // docs/UX.md §4.3: the district index is the sheet's Districts tab.
    await setSheetDetent(page, "full");

    // Owner review (the old drawer): nothing may render on top of the
    // index's rows. Hit-tests a few row centres with elementFromPoint --
    // each must resolve to the sheet itself, never the pill or the control
    // column floating over the map.
    const rowHits = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-district-index-row]")].slice(0, 3);
      return rows.map((row) => {
        const r = row.getBoundingClientRect();
        const x = r.x + r.width / 2;
        const y = r.y + Math.min(10, r.height / 2);
        const hit = document.elementFromPoint(x, y);
        return {
          insideDrawer: !!hit?.closest("[data-phone-sheet]"),
          overlapped: !!hit?.closest("[data-search-pill]") || !!hit?.closest("[data-control-column]"),
        };
      });
    });
    report(
      rowHits.length > 0 && rowHits.every((h) => h.insideDrawer && !h.overlapped),
      `${label}: nothing overlaps the district index's rows in the sheet`,
      JSON.stringify(rowHits),
    );
    const rowHeights = await page.locator("[data-district-index-row] > button:first-child").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    report(rowHeights.length > 0 && rowHeights.every((h) => h >= 64), `${label}: every district row is at least 64 px tall (§4.3)`, JSON.stringify(rowHeights.slice(0, 5)));
    const keyHeights = await page.locator("[data-district-index-key-file]").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    report(keyHeights.length > 0 && keyHeights.every((h) => h >= 44), `${label}: every key-file line is a 44 px target (§8.2)`, JSON.stringify(keyHeights.slice(0, 5)));
  }

  const doc = await (await context.request.get(`${base}/maps/django/django.json`)).json();
  // Desktop/tablet: the District overview in the floating panel. Phone: the
  // sheet's overview card.
  const overviewSelector = profile.isMobile ? '[data-sheet-card="overview"]' : "[data-desktop-overview]";
  const asideText = await page.locator(overviewSelector).first().innerText();

  report(!/capital/i.test(asideText), `${label}: no "capital" jargon in the district index`);
  report(!/betweenness/i.test(asideText), `${label}: no "betweenness" jargon in the district index`);
  const swatches = await page.locator("[data-district-index] [style*='background']").count();
  report(profile.isMobile ? swatches === 0 : swatches > 0,
    `${label}: ${profile.isMobile ? "phone keeps its text-only index" : "desktop rows show layer-colour swatches"}`, String(swatches));
  report(asideText.includes("files"), `${label}: header is titled with the repository's file count`, asideText.slice(0, 80));

  const keyFileEls = page.locator("[data-district-index-key-file]");
  const keyFileIndices = await keyFileEls.evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-district-index-key-file"))));
  report(keyFileIndices.length > 0, `${label}: district rows render at least one key file`, `count=${keyFileIndices.length}`);
  if (profile.isMobile) {
    report(/most imported: /.test(asideText), `${label}: the phone retains detailed "most imported" copy`);
  } else {
    const rowHeights = await page.locator("[data-district-index-row]").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    report(rowHeights.length > 0 && rowHeights.every((height) => height === 50),
      `${label}: desktop district index rows stay 50 px`, JSON.stringify(rowHeights.slice(0, 5)));
    const keyRows = await keyFileEls.evaluateAll((els) => els.map((el) => ({
      index: Number(el.getAttribute("data-district-index-key-file")),
      text: el.textContent?.trim() ?? "",
      mono: el.classList.contains("font-mono"),
    })));
    report(keyRows.length > 0 && keyRows.every((row) => row.text === doc.F[row.index]?.split("/").pop() && row.mono),
      `${label}: desktop secondary lines show only a mono key-file name`, JSON.stringify(keyRows.slice(0, 4)));
    report(!/most imported:|links .+ ↔ .+/.test(asideText), `${label}: desktop index omits detailed import and link phrases`);
  }

  // The phone keeps its detail-rich index rows, including the selected
  // landmark kinds. Desktop now shows one compact key name per row and
  // checks detailed file rows on the selected district card below.
  if (profile.isMobile) {
    const keyFileSet = new Set(keyFileIndices);
    for (const kind of ["entry", "bridge", "hub", "hazard"]) {
      const files = doc.L.filter((row) => row[1] === kind).map((row) => row[0]);
      if (files.length === 0) continue;
      const reachable = files.some((f) => keyFileSet.has(f));
      report(reachable, `${label}: phone "${kind}" landmark kind is reachable from a district row`, JSON.stringify(files));
    }
  }

  if (profile.isMobile) {
    // The phone's full sheet retains its tappable key-file rows.
    const first = keyFileEls.first();
    const firstFileIndex = Number(await first.getAttribute("data-district-index-key-file"));
    const expectedFile = doc.F[firstFileIndex];
    if (profile.hasTouch) await first.tap();
    else await first.click();
    await page.waitForTimeout(300);
    report(new URL(page.url()).searchParams.get("file") === expectedFile,
      `${label}: tapping a phone key-file line selects that file`, `expected=${expectedFile} url=${page.url()}`);
  } else {
    // Desktop/tablet index rows themselves select the district card.
    const first = page.locator("[data-district-index-row]").first();
    const district = await first.getAttribute("data-district-index-row");
    if (profile.hasTouch) await first.tap();
    else await first.click();
    await page.waitForTimeout(300);
    report(new URL(page.url()).searchParams.get("d") === district &&
      (await page.locator('[data-selection-panel] [data-sheet-card="district"]').count()) === 1,
    `${label}: tapping a desktop district row produces its panel card`, page.url());
  }

  await context.close();
}

// Issue #82 "link colour legend" (owner feedback: "what's the colored
// circles?"). The file card's "imported by N"/"imports M" line now doubles
// as the legend for the map's own selection rings/lines -- colour-coded to
// match (var(--link-in) dashed for imported-by, var(--link-out) solid for imports)
// with a tiny line glyph per half. docs/UX.md §4.5 made the two counts the
// legend (a ring per count, the map's own strokes); checked on the file
// card, which the phone sheet and the desktop/tablet inspector share (§5,
// principle 10).
async function checkLinkColourLegend(browser, base, profile) {
  const label = `link colour legend (django) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const doc = await (await context.request.get(`${base}/maps/django/django.json`)).json();
  // Any file with at least one edge each way makes the legend's two counts
  // both nonzero, which is a slightly stronger rendering exercise than a
  // file with zero imports/importers (the legend still renders then, just
  // with "0"s) -- prefer one, fall back to file 0 if the fixture has none.
  const outDeg = new Map();
  const inDeg = new Map();
  for (const [a, b] of doc.E) {
    outDeg.set(a, (outDeg.get(a) || 0) + 1);
    inDeg.set(b, (inDeg.get(b) || 0) + 1);
  }
  const withBoth = [...outDeg.keys()].find((i) => (inDeg.get(i) || 0) > 0);
  const file = doc.F[withBoth ?? 0];

  await page.goto(`${base}/django/django?file=${encodeURIComponent(file)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-selection-panel]");
  {
    // docs/UX.md §4.5: "the two counts are the legend" -- a solid ring in
    // --link-out for Imports, a dashed ring in --link-in for Imported by,
    // the same strokes the map draws for those directions. The desktop
    // inspector hosts the same card (§5, principle 10).
    if (profile.isMobile) await setSheetDetent(page, "half");
    const counts = page.locator("[data-selection-panel] [data-link-counts]");
    await counts.waitFor();
    const info = await counts.evaluate((el) => {
      const cell = (dir) => {
        const button = el.querySelector(`[data-link-count="${dir}"]`);
        const ring = button?.querySelector("circle");
        return {
          text: (button?.textContent ?? "").replace(/\s+/g, " ").trim(),
          dashed: !!ring?.getAttribute("stroke-dasharray"),
          stroke: ring ? getComputedStyle(ring).stroke : null,
          height: button?.getBoundingClientRect().height ?? 0,
        };
      };
      const root = getComputedStyle(document.documentElement);
      return { out: cell("out"), in: cell("in"), linkOut: root.getPropertyValue("--link-out").trim(), linkIn: root.getPropertyValue("--link-in").trim() };
    });
    const outDeg = doc.E.filter(([a]) => a === (withBoth ?? 0)).length;
    const inDeg = doc.E.filter(([, b]) => b === (withBoth ?? 0)).length;
    report(
      info.out.text === `Imports${outDeg}` || info.out.text === `Imports ${outDeg}`,
      `${label}: the Imports count states the file's out-degree in plain words`,
      JSON.stringify(info.out),
    );
    report(
      info.in.text === `Imported by${inDeg}` || info.in.text === `Imported by ${inDeg}`,
      `${label}: the Imported-by count states the file's in-degree in plain words`,
      JSON.stringify(info.in),
    );
    report(!info.out.dashed && info.in.dashed, `${label}: Imports carries a solid ring, Imported by a dashed one (direction is never colour alone)`, JSON.stringify(info));
    report(!!info.out.stroke && !!info.in.stroke && info.out.stroke !== info.in.stroke, `${label}: the two rings use two different colours`, JSON.stringify(info));
    report(info.out.height >= 44 && info.in.height >= 44, `${label}: each count is a 44 px target that lists its files`, JSON.stringify(info));
    await page.locator('[data-link-count="in"]').click();
    report((await page.locator('[data-sheet-file][data-list="in"]').count()) === Math.min(50, inDeg), `${label}: tapping Imported by lists those files`);
    await context.close();
    return;
  }
}

// Issue #82 "fit icon": the ZoomControls "fit" button is now an inline SVG
// glyph, not the text "fit" -- checked/kept distinguishable from a
// regression that silently reintroduces the text node (or drops the
// aria-label the other checks in this file already click through).
async function checkFitButtonIcon(browser, base, profile) {
  const label = `fit button is an icon (django) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(500);

  const fit = page.locator('button[aria-label="Fit map"]');
  const text = (await fit.innerText()).trim();
  report(text === "", `${label}: fit button has no text content`, JSON.stringify(text));
  report((await fit.locator("svg").count()) > 0, `${label}: fit button renders an icon`);
  report((await fit.getAttribute("title")) === null, `${label}: fit button has no title attribute (no duplicate tooltip)`);
  report(
    (await fit.getAttribute("aria-label")) === "Fit map",
    `${label}: fit button keeps its aria-label`,
  );
  await context.close();
}

// docs/UX.md §5/§4.1 (phase 7c): changing the active layer changes the
// overview headline on both the desktop panel and phone sheet.
async function checkLayerAwareOverview(browser, base, profile) {
  const label = `layer-aware overview headline / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext(profile);
  const page = await context.newPage();
  await page.goto(`${base}/langgenius/dify?layer=d`, { waitUntil: "domcontentloaded" });
  const headline = page.locator("[data-overview-headline]");
  await headline.waitFor();
  let previous = (await headline.innerText()).trim();
  report((await headline.getAttribute("data-overview-layer")) === "d", `${label}: District headline is shown initially`, previous);
  const seen = new Set([previous]);
  for (const layer of ["c", "x", "p"]) {
    await setLayer(page, profile, layer);
    await page.waitForFunction((expected) => document.querySelector("[data-overview-headline]")?.getAttribute("data-overview-layer") === expected, layer);
    const current = (await headline.innerText()).trim();
    report(current.length > 0 && current !== previous && !seen.has(current), `${label}: switching to ${LAYER_TEXT[layer]} changes the overview headline`, current);
    const overview = profile.isMobile
      ? page.locator('[data-sheet-card="overview"]')
      : page.locator(`[data-desktop-overview][data-overview-layer="${layer}"]`);
    const expectedFirstHeading = { c: "Districts by commits", x: "Districts by median complexity", p: "Packages" }[layer];
    const headings = (await overview.locator("[data-layer-overview-index] h3").allTextContents()).map((text) => text.trim());
    report(headings[0] === expectedFirstHeading, `${label}: ${LAYER_TEXT[layer]} uses its own list title where Index used to appear`, headings);
    report(!headings.includes("Index") && (await overview.locator("[data-index-tab]").count()) === 0, `${label}: non-District overview has no generic Index heading or District tabs`, headings);
    if (layer === "p") {
      const swatches = await page.locator("[data-package-overview-row]").evaluateAll((rows) =>
        rows.map((row) => row.querySelector("[data-package-overview-swatch]")?.getAttribute("style") ?? ""),
      );
      report(swatches.length > 0 && swatches.every(Boolean), `${label}: every package row carries its map swatch`, JSON.stringify(swatches.slice(0, 5)));
    }
    previous = current;
    seen.add(current);
  }
  if (profile.isMobile) {
    await setSheetDetent(page, "half");
    const rows = page.locator("[data-overview-district-row], [data-layer-overview-file-row], [data-package-overview-row]");
    const heights = await rows.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
    report(heights.length > 0 && heights.every((height) => height >= 64), `${label}: Half-sheet overview rows are at least 64 px`, JSON.stringify(heights.slice(0, 8)));
  }
  await context.close();
}

// Owner feedback (issue #82, "layer brightness"): "package layer seems to
// have larger brightness against others" -- the package layer's `--p0..--p9`
// swatches and this file's own churn/complexity ramps used to reach a
// file's fill at full strength, while the district layer's hues were
// already mixed toward `--canvas` (geometry.ts's LAYER_SURFACE_MIX, née
// DISTRICT_HUE_MIX). This checks the fix precisely rather than by averaging
// every rendered file fill on screen: a district's small-footprint files are
// drawn in one BATCHED path per (district, shade) that always uses the
// district colour regardless of layer (MapRenderer's flushFootprintBatches,
// pre-existing and out of this PR's scope), and the "other" package bucket
// is deliberately left unmixed (PACKAGE_OTHER_COLOR = var(--dim), already a
// muted grey) -- either one dominating an aggregate average would produce a
// false pass or a false fail that has nothing to do with packageColor()
// itself. The package legend's own swatch (PackageLegend.tsx: `style={{
// background: group.color }}`) IS packageColor()'s output verbatim, so
// reproducing the exact mixTowardCanvas() formula against the SAME
// `--canvas`/`--p0` the page itself resolves is a direct, deterministic
// check of the one function this PR changed.
async function checkLayerBrightnessParity(browser, base) {
  const label = "layer colour brightness parity (dify) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();

  await page.goto(`${base}/langgenius/dify?geo=r&layer=p`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForSelector("[data-package-legend]");
  await page.waitForTimeout(1000);

  const info = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const canvas = root.getPropertyValue("--canvas").trim();
    const p0 = root.getPropertyValue("--p0").trim();
    const swatch = document.querySelector("[data-package-groups] [style*='background']");
    return { canvas, p0, swatchColor: swatch ? getComputedStyle(swatch).backgroundColor : null };
  });
  report(!!info.swatchColor, `${label}: package legend renders a swatch to check`, JSON.stringify(info));
  if (info.swatchColor) {
    const hx = (h) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16));
    const [cr, cg, cb] = hx(info.canvas);
    const [pr, pg, pb] = hx(info.p0);
    const ratio = 0.4; // geometry.ts's LAYER_SURFACE_MIX
    const expected = [
      Math.round(cr + (pr - cr) * ratio),
      Math.round(cg + (pg - cg) * ratio),
      Math.round(cb + (pb - cb) * ratio),
    ];
    const actual = info.swatchColor.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [];
    const rawMatches = actual.length === 3 && actual.every((v, i) => v === [pr, pg, pb][i]);
    const closeToExpected = actual.length === 3 && actual.every((v, i) => Math.abs(v - expected[i]) <= 3);
    report(
      !rawMatches,
      `${label}: package swatch is not the raw, unmixed --p0 colour`,
      JSON.stringify({ actual, raw: [pr, pg, pb] }),
    );
    report(
      closeToExpected,
      `${label}: package swatch matches the district layer's own canvas-mix formula (ratio 0.4)`,
      JSON.stringify({ actual, expected, canvas: info.canvas, p0: info.p0 }),
    );
  }

  await context.close();
}

// B4 (nested footprints, issue #82): a document with `P` draws a footprint
// PATH per file instead of a dot circle (MapRenderer's `footprint()`), which
// has no cx/cy of its own. That path carries `data-cx`/`data-cy` -- the same
// screen-space anchor point panTo/rings/labels use, rounded, for exactly
// this: a geometry-stability check can read it like a circle's cx/cy without
// reparsing the polygon's `d`. Matching BOTH shapes (circle OR path) under
// the same `[data-k^="f:"]` selector is what keeps this one helper usable
// for a footprint-mode fixture (django/dify, both now built with `P`) and a
// dot-mode one (any committed data/ fixture the catalogue still serves) --
// scope item 9(f).
async function visibleDots(page) {
  return page.locator('svg.map-svg .hit[data-k^="f:"]').evaluateAll((elements) =>
    Object.fromEntries(
      elements
        .filter((el) => el.hasAttribute("cx") || el.hasAttribute("data-cx"))
        .map((el) => [
          el.getAttribute("data-k"),
          [el.getAttribute("cx") ?? el.getAttribute("data-cx"), el.getAttribute("cy") ?? el.getAttribute("data-cy")],
        ]),
    ));
}

async function fitFraming(page, doc) {
  return page.evaluate((map) => {
    const svg = document.querySelector("svg.map-svg");
    const { width: vw, height: vh } = svg.getBoundingClientRect();
    // docs/UX.md §3.3: the insets the app measured from its chrome (see
    // mapFrameRect()); this function then re-derives the fit from them
    // independently and compares against what was drawn.
    const [il, it, ir, ib] = document.querySelector("[data-fit-insets]").getAttribute("data-fit-insets").split(",").map(Number);
    const rect = [il, it, vw - ir, vh - ib];
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    const add = ([x, y]) => { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); };
    const mainland = (d) => !["island", "unconnected"].includes(map.districts[String(d)].class);
    map.N.forEach((row) => { if (mainland(row[0])) add([row[1], row[2]]); });
    for (const [d, district] of Object.entries(map.districts)) {
      if (mainland(d)) district.blob.forEach((poly) => poly.forEach(add));
    }
    const scale = Math.min((rect[2] - rect[0]) / (b[2] - b[0]), (rect[3] - rect[1]) / (b[3] - b[1]));
    const tx = rect[0] + (rect[2] - rect[0] - (b[2] - b[0]) * scale) / 2 - b[0] * scale;
    // Centred in the rect on every profile (the phone's old 315 px clamp
    // stood in for a sheet height the rect did not know; it does now).
    const centreY = (rect[1] + rect[3]) / 2;
    const ty = centreY - (b[1] + b[3]) * scale / 2;
    const d = Object.keys(map.districts).find(mainland);
    const outline = document.querySelector(`svg.map-svg path.hit[data-k="d:${d}"]`);
    const actual = outline.getPointAtLength(0).matrixTransform(outline.getCTM());
    const first = map.districts[d].blob[0][0];
    const sx = first[0] * scale + tx, sy = first[1] * scale + ty;
    const islandsAtFit = [...document.querySelectorAll('svg.map-svg path.hit[data-k^="d:"]')]
      .filter((el) => map.districts[el.getAttribute("data-k").slice(2)].class === "island").length;
    return { expectedWidth: (b[2] - b[0]) * scale, scale, pointError: Math.hypot(actual.x - sx, actual.y - sy), islandsAtFit,
      viewport: [vw, vh], rect };
  }, doc);
}

async function checkFitFraming(browser, base, slug, profile) {
  const label = `mainland fit / ${slug} / ${profile.name}`;
  const context = await browser.newContext({ viewport: profile.viewport, isMobile: profile.isMobile,
    hasTouch: profile.hasTouch, deviceScaleFactor: profile.deviceScaleFactor ?? 1 });
  const page = await context.newPage();
  await page.goto(`${base}/${slug}`);
  await page.waitForSelector("svg.map-svg path.hit");
  const doc = await page.evaluate(async (name) => (await fetch(`/maps/${name}.json`)).json(), slug);
  const frame = await fitFraming(page, doc);
  report(frame.pointError < 2, `${label}: fit projects mainland bounds into the content rectangle`, JSON.stringify(frame));
  report(frame.islandsAtFit === 0, `${label}: invisible islands cannot set the opening frame`);
  const box = await districtUnionBox(page);
  report(fitsWithinRect(box, frame.rect), `${label}: mainland clears fit inset`, JSON.stringify(box));
  if (profile.isMobile) {
    // Measured off the chrome itself, not the insets: the opening map sits
    // below the search pill, left of the control column and above the
    // sheet at Peek (docs/UX.md §3.3, §4.1). No floating chips (§4.2).
    const pill = await page.locator("[data-search-pill]").boundingBox();
    const column = await page.locator("[data-control-column]").boundingBox();
    const sheet = await page.locator("[data-phone-sheet]").boundingBox();
    const svg = await page.locator("svg.map-svg").boundingBox();
    const top = box.y + svg.y;
    const bottom = box.y + box.h + svg.y;
    const right = box.x + box.w + svg.x;
    report(!!pill && !!column && !!sheet && top >= pill.y + pill.height && bottom <= sheet.y && right <= column.x + 1,
      `${label}: mainland clears the pill, the control column and the sheet at Peek`,
      JSON.stringify({ box, pill, column, sheetTop: sheet?.y }));
    report((await sheetDetent(page)) === "peek" && (await page.locator("[data-unconnected-chip], [data-reference-coverage], [data-fullscreen-summary]").count()) === 0,
      `${label}: the phone opens at Peek with no floating chips`);
  }
  if (slug === "langgenius/dify" && Object.values(doc.districts).some((d) => d.class === "island")) {
    const islandStroke = () => page.locator('svg.map-svg path.hit[data-k^="d:"]').evaluateAll((els, map) =>
      els.filter((el) => map[el.getAttribute("data-k").slice(2)].class === "island")
        .map((el) => Number(el.getAttribute("stroke-opacity"))), doc.districts);
    await page.locator('button[aria-label="Zoom in"]').click();
    await page.waitForTimeout(600);
    const inward = await islandStroke();
    report(inward.length > 0 && inward.some((opacity) => opacity > 0 && opacity < 0.4),
      `${label}: islands fade in when zooming inward`);
    await page.locator('button[aria-label="Fit map"]').click();
    await page.waitForTimeout(650);
    await page.locator('button[aria-label="Zoom out"]').click();
    await page.waitForTimeout(600);
    const outward = await islandStroke();
    report(outward.length > 0 && outward.every((opacity) => opacity > 0 && opacity <= 0.4),
      `${label}: islands reappear when zooming outward`);
  }
  console.log(`  fit width ${slug} ${profile.name}: ${frame.expectedWidth.toFixed(1)} CSS px`);
  await context.close();
}

async function checkFolderWinsFileCollision(browser, base) {
  const label = "folder wins file collision (dify) / desktop";
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  const probe = doc.F.indexOf("web/app/components/workflow/hooks/use-nodes-interactions.ts");
  const district = doc.N[probe][0];
  const members = doc.F.flatMap((path, i) => path.startsWith("web/app/components/workflow/") && doc.N[i][0] === district ? [i] : []);
  const median = (column) => {
    const values = members.map((i) => doc.N[i][column]).sort((a, b) => a - b);
    return (values[(values.length - 1) >> 1] + values[values.length >> 1]) / 2;
  };
  // Move one uniquely named, ranked file to the folder's measured median.
  // This changes only the test response. The control below hides that folder
  // label without moving the view, proving the file has label budget.
  //
  // B4: N's x,y is a LAYOUT input only once a document carries
  // footprint_centroids (map/geometry.ts's fileXY) -- moving only N[probe]
  // no longer moves what actually renders in footprint mode (dify has `P`).
  // Move the footprint's own anchor and polygon by the same delta so the
  // file's rendered position changes here too, whichever geometry drew it.
  const targetX = median(1);
  const targetY = median(2);
  doc.N[probe][1] = targetX;
  doc.N[probe][2] = targetY;
  if (doc.footprint_centroids) {
    const [ox, oy] = doc.footprint_centroids[probe];
    const dx = targetX - ox;
    const dy = targetY - oy;
    doc.footprint_centroids[probe] = [targetX, targetY];
    if (doc.P?.[String(probe)]) {
      doc.P[String(probe)] = doc.P[String(probe)].map(([x, y]) => [x + dx, y + dy]);
    }
  }
  // Perf follow-up: `probe` is an ordinary file, so in a small-on-screen
  // (batched) district it would have no individual element to assert
  // `[data-k="f:${probe}"]` against at all (MapRenderer's own
  // districtFootprintsLarge). Adding it to `doc.L` as a synthetic landmark
  // forces it into `alwaysDrawn` regardless of district size -- this test's
  // whole point is the folder-label/file collision at this exact spot, not
  // the batching threshold, so guaranteeing an individual element here is
  // the fixture tweak, not a workaround for a real bug.
  doc.L = [...doc.L, [probe, "capital", "test fixture", 99999]];
  await page.route("**/maps/langgenius/dify.json", (route) => route.fulfill({ json: doc }));
  await page.goto(`${base}/langgenius/dify?d=${district}`);
  await page.waitForSelector('button[aria-label="Zoom to district"]');
  await page.locator('button[aria-label="Zoom to district"]').click();
  await page.waitForTimeout(750);
  await page.locator('button[aria-label="Zoom in"]').click();
  await page.waitForTimeout(750);
  const folder = page.locator('[data-folder-label="web/app/components/workflow"]');
  const file = page.locator(`[data-file-label="${probe}"]`);
  report(await folder.count() === 1 && await page.locator(`[data-k="f:${probe}"]`).count() > 0 && await file.count() === 0,
    `${label}: folder occupies the file's median while its dot remains visible`);
  await page.locator("[data-district-folders-toggle]").click();
  await page.locator('[data-district-path="web/app/components/rag-pipeline"]').click();
  report(await folder.count() === 0 && await file.count() === 1,
    `${label}: file label returns at the same zoom when the folder label yields`);
  await context.close();
}

async function checkFolderLabelsAndUnconnected(browser, base, beforeBase, profile) {
  const label = `folder labels and unconnected files / ${profile.name}`;
  console.log(`\n${label}`);
  const options = { viewport: profile.viewport, isMobile: profile.isMobile, hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1 };
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const slug = "langgenius/dify";
  await page.goto(`${base}/${slug}`);
  await page.waitForSelector("svg.map-svg path.hit");
  const doc = await page.evaluate(async () => (await fetch("/maps/langgenius/dify.json")).json());
  const workflowFile = doc.F.findIndex((path) => path === "web/app/components/workflow/types.ts");
  const workflowDistrict = doc.N[workflowFile][0];
  const unconnected = doc.N.flatMap((row, i) => doc.districts[String(row[0])].class === "unconnected" ? [i] : []);
  const keptEdgeCount = doc.coverage?.zero_edge_files;
  const coverageLabel = keptEdgeCount == null ? "Link coverage unavailable"
    : `${keptEdgeCount.toLocaleString("en-US")} ${keptEdgeCount === 1 ? "file" : "files"} without links`;
  const referenceRows = Object.entries(doc.coverage?.references ?? {});
  const scipLanguages = referenceRows.filter(([, row]) => row.path === "scip");
  const qualityTitle = scipLanguages.length === 0
    ? "Some links may be missing"
    : scipLanguages.length === referenceRows.length
      ? "SCIP references"
      : "SCIP and hand-written references";
  report((await page.locator("[data-folder-label]").count()) === 0, `${label}: no folder labels at fit`);
  // docs/UX.md §4.2 and §5: the same "files without links" entry opens the
  // phone's Full sheet or the desktop panel's Map quality view.
  const trigger = page.locator(profile.isMobile
    ? "[data-map-quality] [data-unconnected-count]"
    : "[data-open-map-quality] [data-unconnected-count]");
  report((await trigger.textContent())?.trim() === coverageLabel, `${label}: quality entry uses saved kept-edge coverage`);
  if (!profile.isMobile) report((await page.locator("[data-desktop-quality], [data-quality-strip]").count()) === 0,
    `${label}: desktop overview has no quality strip or open quality card`);
  const noRing = async () => page.locator('svg.map-svg [data-k^="f:"]').evaluateAll((els, indices) =>
    els.every((el) => !indices.includes(Number(el.getAttribute("data-k").slice(2)))), unconnected);
  report(await noRing(), `${label}: no unconnected file dots at fit`);
  for (let i = 0; i < 3; i++) await page.locator('button[aria-label="Zoom out"]').click();
  await page.waitForTimeout(500);
  report(await noRing(), `${label}: no ring dots at full extent`);
  await page.locator('button[aria-label="Fit map"]').click();
  await page.waitForTimeout(500);
  await trigger.click();
  if (profile.isMobile) {
    await page.waitForTimeout(380);
    report((await sheetDetent(page)) === "full" && (await page.locator('[data-sheet-card="quality"]').count()) === 1,
      `${label}: the map-quality row opens a Full sheet (§4.2)`);
  } else {
    await page.waitForTimeout(200);
    report((await page.locator('[data-desktop-quality] h3').textContent())?.trim() === qualityTitle,
      `${label}: the overview entry opens the Map quality card in the desktop panel (§5)`);
  }
  const qualityCard = page.locator(profile.isMobile ? '[data-sheet-card="quality"]' : "[data-desktop-quality]");
  const qualityText = await qualityCard.innerText();
  report(qualityText.includes(qualityTitle) && qualityText.includes("Files without links by language") &&
    qualityText.includes(coverageLabel) && qualityText.includes("Files in groups outside the map"),
  `${label}: quality card shows coverage and labels off-map groups separately`);
  if (scipLanguages.length > 0) {
    report(qualityText.includes("SCIP"), `${label}: quality copy describes the map's SCIP references`);
  } else {
    report(qualityText.includes("tolmap finds links by reading import statements with its own rules, not by compiling the code.") &&
      qualityText.includes("every count on the map is a minimum"),
    `${label}: hand-written resolver explanation matches the spec`);
  }
  report(!qualityText.includes("Heuristic references") && !qualityText.includes("unconnected files"),
    `${label}: retired Map quality labels are absent`);
  report((await page.locator("[data-unconnected-list] details").count()) > 0, `${label}: quality card groups files by folder`);
  if (doc.coverage) {
    const expectedLanguages = Object.entries(doc.coverage.by_language ?? {});
    const actualLanguages = await page.locator("[data-quality-language]").evaluateAll((els) => els.map((el) => el.getAttribute("data-quality-language")));
    report(expectedLanguages.every(([language]) => actualLanguages.includes(language)),
      `${label}: language rows come from the map document`, JSON.stringify(actualLanguages));
    for (const [language, row] of expectedLanguages) {
      const rowText = await page.locator(`[data-quality-language="${language}"]`).innerText();
      report(rowText.includes(row.zero_edge_files.toLocaleString("en-US")) && rowText.includes(row.total_files.toLocaleString("en-US")),
        `${label}: ${language} shows the document's zero-edge and total-file counts`, rowText);
    }
  }
  const first = page.locator("[data-unconnected-list] details").first();
  await first.locator("summary").click();
  const file = first.locator("[data-unconnected-file]").first();
  const index = Number(await file.getAttribute("data-unconnected-file"));
  const beforePick = await stableBox(page);
  await file.click();
  report(new URL(page.url()).searchParams.get("file") === doc.F[index] &&
    (await page.locator("[data-selection-panel]").innerText()).includes("not connected to anything, so it isn't placed on the map"),
  `${label}: listed file opens its card with the off-map note`);
  report(boxesClose(beforePick, await stableBox(page)), `${label}: listed file leaves the map view in place`);
  await page.goto(`${base}/${slug}?sel=${encodeURIComponent(doc.F[index])}`);
  await page.waitForSelector("svg.map-svg path.hit");
  report((await page.locator("[data-selection-panel]").innerText()).includes("not connected to anything, so it isn't placed on the map"),
    `${label}: ?sel= unconnected file deep link opens its card`);
  await page.goto(`${base}/${slug}`);
  await page.waitForSelector("svg.map-svg path.hit");
  await searchFor(page, profile, doc.F[index]);
  await page.locator('input[data-search-input]').press("Enter");
  report(new URL(page.url()).searchParams.get("file") === doc.F[index],
    `${label}: search result opens the unconnected file card`);

  // #79's rebuilt map moves workflow from d:0 to d:1; target the actual
  // district containing its top-ranked types.ts landmark in either map.
  await page.goto(`${base}/${slug}?d=${workflowDistrict}`);
  await page.waitForSelector('button[aria-label="Zoom to district"]');
  await page.locator('button[aria-label="Zoom to district"]').click({ force: true });
  await page.waitForTimeout(850);
  // Several hub rings occupy the workflow median at the district jump. If no
  // nearby phone placement fits there, one zoom step gives the label more room.
  if (!(await page.locator('[data-folder-label="web/app/components/workflow"]').count())) {
    await page.locator('button[aria-label="Zoom in"]').click();
    await page.waitForTimeout(850);
  }
  const labels = await page.locator("[data-folder-label]").evaluateAll((els) =>
    els.map((el) => [el.getAttribute("data-folder-district"), el.getAttribute("data-folder-label")]));
  report(labels.some(([district, path]) => district === String(workflowDistrict) && path === "web/app/components/workflow"),
    `${label}: workflow folder label appears after zooming in`, JSON.stringify(labels));
  const counts = new Map();
  for (const [district] of labels) counts.set(district, (counts.get(district) ?? 0) + 1);
  report([...counts.values()].every((count) => count <= 4), `${label}: at most four labels per district`);
  const zoomDots = await visibleDots(page);
  const fileLabels = await page.locator("svg.map-svg [data-file-label]").evaluateAll((els) =>
    els.map((el) => Number(el.getAttribute("data-file-label"))));
  const repeated = new Map();
  for (let i = 0; i < doc.F.length; i++) {
    const key = `${doc.N[i][0]}:${doc.F[i].split("/").pop()}`;
    repeated.set(key, (repeated.get(key) ?? 0) + 1);
  }
  const shown = new Map();
  for (const i of fileLabels) {
    const key = `${doc.N[i][0]}:${doc.F[i].split("/").pop()}`;
    shown.set(key, (shown.get(key) ?? 0) + 1);
  }
  report(repeated.get(`${workflowDistrict}:types.ts`) >= 3 &&
    [...shown].every(([key, count]) => (repeated.get(key) ?? 0) < 3 || count <= 1),
  `${label}: repeated basenames show at most one label per district`, JSON.stringify([...shown].filter(([key]) => key.endsWith(":types.ts"))));

  for (const layer of ["c", "x", "p"]) {
    await setLayer(page, profile, layer);
    report((await page.locator('[data-folder-label="web/app/components/workflow"]').count()) > 0,
      `${label}: workflow folder label remains on ${layer} layer`);
    if (layer === "p" && !profile.isMobile) {
      const legend = await page.locator("[data-package-legend]").boundingBox();
      report(!!legend && Math.abs(legend.x - 392) <= 1 && Math.abs(legend.y + legend.height - (profile.viewport.height - 64)) <= 1,
        `${label}: package legend sits beside the panel at the prototype's bottom inset`, JSON.stringify(legend));
    }
  }
  await setLayer(page, profile, "d");
  const workflowLabel = page.locator('[data-folder-label="web/app/components/workflow"]');
  if (await workflowLabel.count()) {
    for (const theme of ["light", "dark"]) {
      const ratio = await page.evaluate(({ theme, district }) => {
        document.documentElement.dataset.theme = theme;
        const label = document.querySelector('[data-folder-label="web/app/components/workflow"]');
        const shape = document.querySelector(`svg.map-svg path.hit[data-k="d:${district}"]`);
        const root = getComputedStyle(document.documentElement);
        const rgb = (value) => { const match = value.match(/#[0-9a-f]{6}|\d+/gi); const hex = match[0].startsWith("#") ? match[0].slice(1) : null;
          return hex ? [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) : match.slice(0, 3).map(Number); };
        const blend = (a, b, opacity) => a.map((v, i) => v * (1 - opacity) + b[i] * opacity);
        const districtFill = blend(rgb(root.getPropertyValue("--canvas").trim()), rgb(getComputedStyle(shape).fill), Number(shape.getAttribute("fill-opacity")));
        const textFill = blend(districtFill, rgb(root.getPropertyValue("--ink").trim()), Number(label.getAttribute("fill-opacity")));
        const lum = (color) => color.map((x) => x / 255).map((x) => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)
          .reduce((sum, x, i) => sum + x * [0.2126, 0.7152, 0.0722][i], 0);
        const a = lum(districtFill), b = lum(textFill);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      }, { theme, district: workflowDistrict });
      report(ratio >= 3, `${label}: folder contrast >= 3:1 in ${theme}`, ratio.toFixed(2));
    }
  }
  if (!profile.hasTouch && (await workflowLabel.count())) {
    await workflowLabel.hover({ force: true });
    report((await page.locator("[data-folder-highlight]").count()) > 0 && !new URL(page.url()).searchParams.has("dir"),
      `${label}: hovering previews folder highlight without selecting it`);
  }
  if (await workflowLabel.count()) {
    await workflowLabel.click({ force: true });
    report(new URL(page.url()).searchParams.get("dir") === "web/app/components/workflow" &&
      (await page.locator("[data-folder-label]").evaluateAll((els) =>
        els.every((el) => el.getAttribute("data-folder-label") === "web/app/components/workflow"))),
      `${label}: tapping applies folder highlight and shows only its label`);
  }

  if (beforeBase) {
    const prior = await browser.newContext(options);
    const oldPage = await prior.newPage();
    await oldPage.goto(`${beforeBase}/${slug}?d=${workflowDistrict}`);
    await oldPage.waitForSelector('button[aria-label="Zoom to district"]');
    await oldPage.locator('button[aria-label="Zoom to district"]').click({ force: true });
    await oldPage.waitForTimeout(850);
    const oldDots = await visibleDots(oldPage);
    const common = Object.keys(zoomDots).filter((key) => oldDots[key]);
    report(common.length > 100 && common.every((key) => JSON.stringify(zoomDots[key]) === JSON.stringify(oldDots[key])),
      `${label}: existing dot cx/cy match origin/main at the same map and zoom`, `${common.length} shared dots`);
    await prior.close();
  }
  await context.close();
}

// ---------------------------------------------------------------------------
// Issue #82 A1 ("selecting never moves the map"; step-back; breadcrumb;
// fullscreen; drag-vs-click threshold; hit-area data-k fixes). No existing
// check above asserted the OLD fly-on-select behaviour (a sidebar pick or a
// search result changing k) -- runOne()'s own "tap a file dot" step only
// ever exercised a MAP-originated selection, which never flew before this
// PR either, and nothing else in this file drove Sidebar or SearchBox and
// then compared the view. So there was nothing here to correct for the new
// pan-only behaviour; these are all new checks instead.
// ---------------------------------------------------------------------------

/** docs/UX.md §3.5 and §7.1 rule 5, now on desktop too (phase 5): a tap on
 * empty map clears the selection in ONE step -- symbol, file and district
 * together -- and the view stays. (Issue #82 A1 scope item 2 had made it
 * step back one level at a time; phase 2 kept that on desktop only, its
 * departure 6, until this phase aligned desktop with the spec. Stepping up
 * a level is the breadcrumb's job, checkBreadcrumbNoMove.) Drives it from a
 * `?file=&sym=` deep link on a file/symbol in a normal district, where the
 * old rule would have taken three taps. */
async function checkEmptyTapStepBack(browser, base) {
  const label = "empty tap clears the selection in one step (django, desktop)";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const doc = await (await fetch(`${base}/maps/django/django.json`)).json();
  let fileIndex = null;
  for (let i = 0; i < doc.F.length; i++) {
    const syms = doc.S?.[String(i)];
    if (!syms || syms.length === 0) continue;
    if (doc.districts[String(doc.N[i][0])].class === "unconnected") continue;
    fileIndex = i;
    break;
  }
  if (fileIndex == null) {
    report(false, `${label}: setup`, "no file with a symbol in a normal district found");
    await context.close();
    return;
  }
  await page.goto(`${base}/django/django?geo=r&layer=d&file=${encodeURIComponent(doc.F[fileIndex])}&sym=0`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);

  const step = async (assertFn, stepLabel) => {
    const pt = await findEmptyPointWithZoomOut(page, 1200, 800);
    if (!pt) {
      report(false, `${label}: ${stepLabel}`, "no empty point found even after zooming out");
      return;
    }
    const before = await stableBox(page);
    await tap(page, ALL_PROFILES[0], pt[0], pt[1]);
    await page.waitForTimeout(300);
    const url = new URL(page.url());
    assertFn(url, stepLabel);
    report(boxesClose(before, await stableBox(page)), `${label}: ${stepLabel} (view unchanged)`);
  };

  await step((url, stepLabel) => report(
    !url.searchParams.has("file") && !url.searchParams.has("sym") && !url.searchParams.has("d"),
    `${label}: ${stepLabel}`,
    url.toString(),
  ), "symbol selected -> nothing, in one tap (no district or file left behind)");
  report((await page.locator("[data-desktop-overview]").count()) === 1 && (await page.locator("[data-selection-panel]").count()) === 0,
    `${label}: the panel returns to the District overview with the selection`);

  // One more empty tap once nothing is selected: no-op, not an error --
  // matches the prototype's own `else return;` (arch20.body.html).
  const finalPt = await findEmptyPointWithZoomOut(page, 1200, 800);
  if (finalPt) {
    const beforeUrl = page.url();
    await tap(page, ALL_PROFILES[0], finalPt[0], finalPt[1]);
    await page.waitForTimeout(300);
    report(page.url() === beforeUrl, `${label}: an empty tap with nothing selected is a no-op`);
  }
  await context.close();
}

/** Issue #82 A1 scope item 3: breadcrumb segments select their level
 * without moving the view. Same deep link setup as the step-back check
 * above (a file+symbol in a normal district), clicking from the deepest
 * segment (file, since the symbol itself renders as plain text, not a
 * button -- see Breadcrumb.tsx) back up through district to repo. */
async function checkBreadcrumbNoMove(browser, base, profile) {
  const label = `breadcrumb selects without moving the view (django) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const doc = await (await fetch(`${base}/maps/django/django.json`)).json();
  let fileIndex = null;
  let districtId = null;
  for (let i = 0; i < doc.F.length; i++) {
    const syms = doc.S?.[String(i)];
    if (!syms || syms.length === 0) continue;
    const d = doc.N[i][0];
    if (doc.districts[String(d)].class === "unconnected") continue;
    fileIndex = i;
    districtId = d;
    break;
  }
  if (fileIndex == null) {
    report(false, `${label}: setup`, "no file with a symbol in a normal district found");
    await context.close();
    return;
  }
  await page.goto(`${base}/django/django?geo=r&layer=d&file=${encodeURIComponent(doc.F[fileIndex])}&sym=0`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(profile.isMobile ? "[data-breadcrumb]" : "[data-panel-breadcrumbs]");
  await page.waitForTimeout(600);
  const buttons = page.locator(profile.isMobile ? "[data-breadcrumb] button" : "[data-panel-crumb]");
  const expectedCrumbs = profile.isMobile ? 3 : 4;
  report((await buttons.count()) === expectedCrumbs, `${label}: repo/district/file/symbol crumbs are clickable`, `count=${await buttons.count()}`);

  let before = await stableBox(page);
  await buttons.nth(2).click(); // file segment: drops the symbol
  await page.waitForTimeout(300);
  let url = new URL(page.url());
  report(url.searchParams.get("file") === doc.F[fileIndex] && !url.searchParams.has("sym"),
    `${label}: file segment drops the symbol, keeps the file`, url.toString());
  report(boxesClose(before, await stableBox(page)), `${label}: view unchanged after the file segment`);

  before = await stableBox(page);
  await buttons.nth(1).click(); // district segment
  await page.waitForTimeout(300);
  url = new URL(page.url());
  report(!url.searchParams.has("file") && url.searchParams.get("d") === String(districtId),
    `${label}: district segment selects the district`, url.toString());
  report(boxesClose(before, await stableBox(page)), `${label}: view unchanged after the district segment`);

  before = await stableBox(page);
  // Phone cards keep their close button. On desktop, the panel's overview
  // crumb is the equivalent way back to the District index.
  if (profile.isMobile) await page.locator('[data-selection-panel] button[aria-label="Clear selection"]').click();
  else await page.locator("[data-panel-crumb='0']").click();
  await page.waitForTimeout(300);
  url = new URL(page.url());
  report(!url.searchParams.has("file") && !url.searchParams.has("d"),
    `${label}: returning to the overview clears the selection`, url.toString());
  report(boxesClose(before, await stableBox(page)), `${label}: view unchanged after returning to overview`);
  await context.close();
}

/** Issue #82 A1 scope item 5: entering and leaving fullscreen keeps k and
 * the centre world point, changing only the aspect -- the same contract
 * MapRenderer.resize() already gives a plain viewport resize (see runOne's
 * own "resize preserves centre" step, whose centre-point formula this
 * reuses almost verbatim). Whether the browser actually grants the native
 * Fullscreen API or MapView falls back to its CSS-only mode is not asserted
 * either way -- both paths go through the exact same resize(), never fit()
 * (see MapView.tsx's isFullscreen wiring), so the invariant holds
 * regardless of which one engaged.
 *
 * CI review finding: this used to compare a single dot's own radius before
 * and after, on the theory that radius is a pure function of k for a fixed
 * file. It isn't -- MapRenderer.paint() computes it as
 * `... * Math.sqrt(this.k / this.fitScale())`, and fitScale() itself
 * changes across this exact transition (removing/adding chrome changes the
 * available fitting box), so the radius moves even when k does not. Fixed
 * by comparing the on-screen DISTANCE between two fixed dots instead
 * (pickTwoOnScreenDots) -- distance = worldDistance * k is independent of
 * both tx/ty and fitScale(), so it isolates k cleanly. */
async function checkFullscreenPreservesView(browser, base, profile) {
  const label = `fullscreen keeps k and the centre point (django) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  if (profile.isMobile) {
    // docs/UX.md §3: no fullscreen button on phones -- the Fullscreen API
    // does not exist on iPhone Safari, and the shell already fills the
    // screen. The CSS fallback stays reachable only where it is on desktop.
    report((await page.locator('button[aria-label="Enter fullscreen"], button[aria-label="Exit fullscreen"]').count()) === 0,
      `${label}: there is no fullscreen button on a phone`);
    await context.close();
    return;
  }
  // Zoom in one notch first, off the exact fit-scale view: clampK's floor
  // is fitScale()*0.5, and fitScale() itself moves across this transition
  // (see above) -- starting EXACTLY at fit, where k already sits right at
  // that floor, risks resize()'s existing, correct, and unrelated re-clamp
  // bumping k by a hair as the floor moves under it, a false failure of
  // THIS check rather than a bug in the fullscreen feature. One notch of
  // headroom above fit is enough that the floor can't reach k in a normal
  // chrome size change.
  await zoomIn(page, profile.viewport.width / 2, profile.viewport.height / 2);

  const keys = await pickTwoOnScreenDots(page, profile.viewport.width, profile.viewport.height);
  if (!keys) {
    report(false, `${label}: setup`, "could not find two on-screen dots far enough apart");
    await context.close();
    return;
  }
  const [keyA, keyB] = keys;
  const vbBefore = await readViewBox(page);
  const beforeA = await readDot(page, keyA);
  const beforeB = await readDot(page, keyB);
  const distBefore = beforeA && beforeB ? Math.hypot(beforeA.cx - beforeB.cx, beforeA.cy - beforeB.cy) : null;

  await page.locator('button[aria-label="Enter fullscreen"]').click();
  await page.waitForTimeout(500);
  const vbAfter = await readViewBox(page);
  const afterA = await readDot(page, keyA);
  const afterB = await readDot(page, keyB);
  const distAfter = afterA && afterB ? Math.hypot(afterA.cx - afterB.cx, afterA.cy - afterB.cy) : null;

  if (!beforeA || !afterA) {
    report(false, `${label}: entering fullscreen`, "reference dot A missing after entering fullscreen");
  } else {
    // Same formula as runOne's "resize preserves centre" step: resize()
    // keeps the world point under the OLD viewport centre under the NEW
    // one, which is exactly a shift of half the viewBox delta. Dot A is an
    // arbitrary fixed world point for this purpose; either would do.
    const expectDx = (vbAfter.w - vbBefore.w) / 2;
    const expectDy = (vbAfter.h - vbBefore.h) / 2;
    const actualDx = afterA.cx - beforeA.cx;
    const actualDy = afterA.cy - beforeA.cy;
    const centreOk = Math.abs(actualDx - expectDx) <= 1.5 && Math.abs(actualDy - expectDy) <= 1.5;
    report(centreOk, `${label}: entering fullscreen keeps the centre world point`,
      centreOk ? undefined : `expected shift (${expectDx.toFixed(1)}, ${expectDy.toFixed(1)}), got (${actualDx.toFixed(1)}, ${actualDy.toFixed(1)})`);
  }
  if (distBefore == null || distAfter == null) {
    report(false, `${label}: entering fullscreen keeps k`, "one of the two reference dots went missing");
  } else {
    const kOk = Math.abs(distBefore - distAfter) <= 1.5;
    report(kOk, `${label}: entering fullscreen keeps k (screen distance between two fixed dots unchanged)`,
      kOk ? undefined : `distance before=${distBefore.toFixed(2)}px after=${distAfter.toFixed(2)}px`);
  }
  report(await page.locator('button[aria-label="Exit fullscreen"]').count() === 1,
    `${label}: the zoom controls now show an exit-fullscreen button`);

  await page.locator('button[aria-label="Exit fullscreen"]').click();
  await page.waitForTimeout(500);
  const vbFinal = await readViewBox(page);
  const finalA = await readDot(page, keyA);
  const finalB = await readDot(page, keyB);
  const distFinal = finalA && finalB ? Math.hypot(finalA.cx - finalB.cx, finalA.cy - finalB.cy) : null;
  if (finalA && distFinal != null) {
    const backOk = Math.abs(finalA.cx - beforeA.cx) <= 1.5 && Math.abs(finalA.cy - beforeA.cy) <= 1.5 &&
      Math.abs(vbFinal.w - vbBefore.w) <= 1.5 && Math.abs(vbFinal.h - vbBefore.h) <= 1.5;
    report(backOk, `${label}: exiting fullscreen returns to the original view`,
      backOk ? undefined : JSON.stringify({ vbBefore, vbFinal, beforeA, finalA }));
    const kBackOk = distBefore != null && Math.abs(distBefore - distFinal) <= 1.5;
    report(kBackOk, `${label}: exiting fullscreen restores k`,
      kBackOk ? undefined : `distance before=${distBefore?.toFixed(2)}px final=${distFinal.toFixed(2)}px`);
  } else {
    report(false, `${label}: exiting fullscreen`, "a reference dot went missing after exiting fullscreen");
  }
  await context.close();
}

/** Issue #82 A1 scope item 6: a file basename label carries `data-k`, so a
 * tap on the LABEL ITSELF (not the dot it names) selects that file instead
 * of falling through to nothing. */
// Issue #82 C2 scope item 3 (two-step tap, footprints now tiling whole
// districts): a fresh page has no "currently selected district", so the
// FIRST tap on a file selects its district, not the file -- CHANGED from
// the old single-tap assertion this check used to make (see the git history
// for the pre-two-step version). Verified explicitly (the district tap),
// then tapped again to reach the file, exactly the interaction spec item 3
// describes.
async function checkFileLabelTapSelects(browser, base) {
  const label = "tapping a file label selects that file (django)";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  // Keep late-arriving symbol cards from covering the file label under test.
  await context.route("**/maps/django/django.symbols/*.json", route => route.fulfill({ status: 404 }));
  const page = await context.newPage();
  await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  await zoomIn(page, 600, 400); // file labels only appear once zf > 1.5 (drawLabels)

  // The label must be inside the map's measured panel-open fit rectangle so
  // the panel cannot intercept either tap.
  const pickLabel = (files) => page.evaluate((files) => {
    const wrap = document.querySelector("[data-fit-insets]");
    const [il, it, ir, ib] = wrap.getAttribute("data-fit-insets").split(",").map(Number);
    const box = wrap.getBoundingClientRect();
    const safe = { left: box.left + il, top: box.top + it, right: box.right - ir, bottom: box.bottom - ib };
    const els = [...document.querySelectorAll("svg.map-svg text[data-file-label]")];
    for (const el of els) {
      const index = Number(el.getAttribute("data-file-label"));
      if (files && !files.includes(index)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (x < safe.left || x > safe.right || y < safe.top || y > safe.bottom) continue;
      if (document.elementFromPoint(x, y) !== el) continue;
      return { x, y, index };
    }
    return null;
  }, files);
  const target = await pickLabel(null);
  if (!target) {
    report(false, `${label}: setup`, "no file label found after zooming in");
    await context.close();
    return;
  }
  const doc = await (await fetch(`${base}/maps/django/django.json`)).json();
  const expectedDistrict = String(doc.N[target.index][0]);
  await page.mouse.click(target.x, target.y);
  await settleCamera(page);
  report(new URL(page.url()).searchParams.get("d") === expectedDistrict && !new URL(page.url()).searchParams.has("file"),
    `${label}: the first tap selects the file's district (two-step tap, #82 C2)`,
    `expected d=${expectedDistrict} url=${page.url()}`);
  // The district selection can reframe the map and change which labels fit.
  const districtFiles = doc.N.flatMap(([d], i) => String(d) === expectedDistrict ? [i] : []);
  const second = await pickLabel(districtFiles);
  if (!second) {
    report(false, `${label}: no tappable file label after selecting district ${expectedDistrict}`);
    await context.close();
    return;
  }
  await page.mouse.click(second.x, second.y);
  await page.waitForTimeout(300);
  report(new URL(page.url()).searchParams.get("file") === doc.F[second.index],
    `${label}: a second tap, now inside its own district, selects the file`,
    `expected=${doc.F[second.index]} url=${page.url()}`);
  await context.close();
}

/** Issue #82 A1 scope item 4: a single named 4px (Euclidean) threshold for
 * both "still a tap" and "swallow the click" -- a drag that crosses it never
 * selects whatever was under the pointer when it lifted, and a sub-threshold
 * jitter (real touch/mouse input always has some) still counts as a tap. */
async function checkDragThresholdNoSelect(browser, base) {
  const label = "drag vs. click threshold (django) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);

  // A district polygon, not a file dot: on desktop a dot's hit area is only
  // its own painted (LOC-scaled, sometimes just a couple of screen pixels)
  // radius -- no touch padding, unlike the circle's stroke-width:TOUCH?16:0
  // -- so a several-pixel drag can exit a SMALL dot's geometry by simple
  // accident, passing this check even if the THRESHOLD logic under test
  // were wrong. A district polygon spans hundreds of pixels, so a 2px or
  // 6px move is guaranteed to land inside it either way; what differs is
  // purely whether pointerMove/click's shared threshold swallows the click,
  // which is the one thing actually being tested here.
  const dragPoint = await pickDistrictPoint(page, false);
  if (!dragPoint) {
    report(false, `${label}: setup`, "no unobstructed district point found for the drag case");
  } else {
    await page.mouse.move(dragPoint.x, dragPoint.y);
    await page.mouse.down();
    await page.mouse.move(dragPoint.x + 6, dragPoint.y + 6, { steps: 4 }); // 8.5 px straight-line > TAP_SLOP_MOUSE_PX (gestures.ts)
    await page.mouse.up();
    await page.waitForTimeout(300);
    report(!new URL(page.url()).searchParams.has("d"),
      `${label}: a 6px drag starting on a district does not select it`, page.url());
  }

  const tapPoint = await pickDistrictPoint(page, false);
  if (!tapPoint) {
    report(false, `${label}: setup`, "no unobstructed district point found for the jitter case");
  } else {
    await page.mouse.move(tapPoint.x, tapPoint.y);
    await page.mouse.down();
    await page.mouse.move(tapPoint.x + 2, tapPoint.y + 1, { steps: 2 }); // 2.2 px straight-line <= TAP_SLOP_MOUSE_PX
    await page.mouse.up();
    await page.waitForTimeout(300);
    report(new URL(page.url()).searchParams.get("d") === tapPoint.key.split(":")[1],
      `${label}: a 2px jitter still counts as a tap`, `expected d=${tapPoint.key.split(":")[1]} url=${page.url()}`);
  }
  await context.close();
}

/** Issue #82 A1 scope item 1: a search pick for a file that's currently off
 * screen pans it into view without changing k. Zooms in on the viewport's
 * own centre first so plenty of the mainland ends up off screen, then picks
 * an off-screen file by data-k geometry (not by ID -- has to be genuinely
 * outside the safe content rect right now) AND a "companion" dot near it in
 * LOCAL (SVG) space, and checks the companion's own cx/cy shift (proves a
 * pan happened) and radius (proves k didn't, see readDot's own comment)
 * rather than trying to read the target's own geometry (which is exactly
 * what the pan is establishing, not a fixed reference to measure against).
 *
 * CI review finding #1: searching by bare basename picked
 * "django/conf/locale/<lang>/formats.py" as the off-screen target on one
 * run, then landed on "django/utils/formats.py" instead -- not an app bug.
 * django ships 86 files literally named `formats.py` (one per locale
 * directory), and map/search.ts's own ranking (an intentional, unrelated
 * design: "exact match wins over a substring match") ties ALL of them at
 * its best bucket for an exact-basename query, breaking the tie by import
 * fan-in -- so searching a NON-unique basename is inherently ambiguous
 * about which file Enter selects, independent of anything this PR touches.
 * Fixed by only ever choosing an off-screen TARGET whose basename is unique
 * across the whole document, so the search has exactly one right answer.
 *
 * CI review finding #2: the first fix still used an arbitrary CENTRAL dot
 * (pickTarget(), picked from the OLD view before the pan) as the fixed
 * reference point, and it went missing after the pan -- not because
 * nothing moved, but because it moved OFF screen. panTo() recentres the
 * target exactly (MapRenderer.panToPoint), which can be a large jump when
 * the target starts far from the viewport centre, and a dot that was
 * comfortably central in the OLD view is not guaranteed to survive an
 * arbitrarily large recentring translation even given paint()'s generous
 * cull margin. Fixed by picking the reference NEAR THE TARGET instead (a
 * "companion" dot within a small LOCAL-space radius of it): a pure
 * translation preserves relative positions, so anything close to the target
 * before the pan is equally close to it after -- and after, the target is
 * centred by definition, so its companion is guaranteed to still be on (or
 * very near) screen too. */
async function checkSearchPanOffscreen(browser, base) {
  const label = "search pick for an off-screen file pans without changing k (django)";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  // Zoom in centred on the viewport's own centre (not a corner): shrinks the
  // visible extent enough that plenty of files near the EDGES of the old
  // view end up genuinely off screen, which is what makes finding an
  // off-screen target below possible at all.
  await zoomIn(page, 600, 400);

  const doc = await (await fetch(`${base}/maps/django/django.json`)).json();
  const basenameCounts = new Map();
  for (const f of doc.F) {
    const base = f.split("/").pop();
    basenameCounts.set(base, (basenameCounts.get(base) ?? 0) + 1);
  }
  const uniqueBasenames = [...basenameCounts.entries()].filter(([, count]) => count === 1).map(([b]) => b);

  // cx/cy are read from the `cx`/`cy` attributes the renderer wrote
  // (`this.X(p[0]).toFixed(1)` et al), never getBoundingClientRect() -- the
  // attributes use MapCanvas-local coordinates, matching fitViewport()'s
  // rect and panTo()'s bounds check. A DOM box is page-relative and can have
  // shell offsets; the frame rect below is local to the map box.
  const picked = await page.evaluate(
    ({ files, uniqueBasenames, companionRadius }) => {
      const svg = document.querySelector("svg.map-svg");
      const vw = svg.clientWidth;
      const vh = svg.clientHeight;
      // The rect panTo() frames into: the map box minus its safe insets
      // (docs/UX.md §3.3; MapCanvas writes them on its wrapper).
      const ins = document.querySelector("[data-safe-insets]").getAttribute("data-safe-insets").split(",").map(Number);
      const rect = [ins[0], ins[1], vw - ins[2], vh - ins[3]];
      const dots = [...document.querySelectorAll('svg.map-svg .hit[data-k^="f:"]')]
        .map((el) => ({
          el,
          key: el.getAttribute("data-k"),
          cx: parseFloat(el.getAttribute("cx") ?? el.getAttribute("data-cx")),
          cy: parseFloat(el.getAttribute("cy") ?? el.getAttribute("data-cy")),
        }))
        .filter((d) => !Number.isNaN(d.cx) && !Number.isNaN(d.cy));
      for (let i = 0; i < files.length; i++) {
        if (!uniqueBasenames.includes(files[i].split("/").pop())) continue;
        const key = `f:${i}`;
        const target = dots.find((d) => d.key === key);
        if (!target) continue; // not drawn near the viewport at all -- also off screen, but nothing to measure against the rect
        const offScreen = target.cx < rect[0] || target.cx > rect[2] || target.cy < rect[1] || target.cy > rect[3];
        if (!offScreen) continue;
        const companion = dots.find((d) => d.key !== key && Math.hypot(d.cx - target.cx, d.cy - target.cy) <= companionRadius);
        if (!companion) continue;
        return { index: i, file: files[i], companionKey: companion.key };
      }
      return null;
    },
    { files: doc.F, uniqueBasenames, companionRadius: 60 },
  );
  if (!picked) {
    report(false, `${label}: setup`, "no off-screen file with a unique basename and a nearby companion dot found");
    await context.close();
    return;
  }

  const before = await readDot(page, picked.companionKey);
  const beforeTarget = await readDot(page, `f:${picked.index}`);
  // Phase 7a moved the desktop combobox into the Search action popover.
  await page.locator("[data-open-desktop-search]").click();
  await page.waitForSelector("[data-desktop-search] input[data-search-input]");
  await page.locator('input[data-search-input]').fill(picked.file.split("/").pop());
  await page.waitForTimeout(150);
  await page.locator('input[data-search-input]').press("Enter");
  await page.waitForTimeout(650); // glide()/settle
  const after = await readDot(page, picked.companionKey);
  const afterTarget = await readDot(page, `f:${picked.index}`);

  report(new URL(page.url()).searchParams.get("file") === picked.file,
    `${label}: search selected the off-screen target`, page.url());

  // The positive complement to "the companion survived and didn't scale":
  // the TARGET itself -- off screen before -- is now actually inside the
  // safe content rect. Same rect formula, same attribute-based cx/cy as the
  // candidate search above (never getBoundingClientRect(), see this
  // function's own doc comment for why that matters).
  const targetInView = await page.evaluate((index) => {
    const svg = document.querySelector("svg.map-svg");
    const vw = svg.clientWidth;
    const vh = svg.clientHeight;
    const ins = document.querySelector("[data-safe-insets]").getAttribute("data-safe-insets").split(",").map(Number);
    const rect = [ins[0], ins[1], vw - ins[2], vh - ins[3]];
    const el = document.querySelector(`[data-k="f:${index}"]`);
    if (!el) return false;
    // B4: a footprint-mode file's own element is a `<path>` -- data-cx/
    // data-cy fallback, same as readDot()'s.
    const cx = parseFloat(el.getAttribute("cx") ?? el.getAttribute("data-cx"));
    const cy = parseFloat(el.getAttribute("cy") ?? el.getAttribute("data-cy"));
    if (Number.isNaN(cx) || Number.isNaN(cy)) return false;
    return cx >= rect[0] && cx <= rect[2] && cy >= rect[1] && cy <= rect[3];
  }, picked.index);
  report(targetInView, `${label}: the off-screen target is now inside the viewport`);

  if (!before || !after || !beforeTarget || !afterTarget) {
    report(false, `${label}: companion dot present before and after`, JSON.stringify({ before, after }));
  } else {
    const moved = Math.hypot(after.cx - before.cx, after.cy - before.cy) > 5;
    // B4: `r` is a dot-mode-only signal (a footprint `<path>` has no radius
    // to compare -- both before.r and after.r read null there, which used to
    // read as "not proven unchanged" rather than "unchanged"). The distance
    // between the TARGET and its COMPANION is a k-only invariant regardless
    // of which geometry drew either of them: pan doesn't change the distance
    // between two world points, zoom does, so an unchanged distance is
    // exactly the same positive evidence `r` used to provide.
    const distBefore = Math.hypot(beforeTarget.cx - before.cx, beforeTarget.cy - before.cy);
    const distAfter = Math.hypot(afterTarget.cx - after.cx, afterTarget.cy - after.cy);
    const sameScale = Math.abs(distBefore - distAfter) <= Math.max(1, distBefore * 0.02);
    report(moved, `${label}: the view actually panned`, JSON.stringify({ before, after }));
    report(sameScale, `${label}: k unchanged (target-companion distance identical)`, JSON.stringify({ distBefore, distAfter }));
  }
  await context.close();
}

// A2 (district colour, issue #82): screen-space proxy for "no two adjacent
// districts share a hue" -- the authoritative check is
// scripts/check-district-colours.ts (pure, world-space adjacency, run
// against the exact function -- map/colour.ts's assignDistrictHues -- the
// app itself calls); this is a real-DOM sanity check on top of it.
//
// FIRST VERSION of this check compared each district's whole-shape
// AXIS-ALIGNED BOUNDING BOX, which is a bad proxy for an elongated or
// diagonal blob: two real districts on dify (d:6 "dify-agent & dify_agent"
// and d:12 "agent-v2 & features") have bounding boxes that touch corner-to-
// corner (bboxA's [x0,y1] === bboxB's [x1,y0] exactly) while their actual
// polygons sit about 64px apart on screen at desktop fit zoom -- confirmed
// by measuring the true world-space point/segment distance (0.249 world
// units against colour.ts's own 0.186-unit threshold for this map) and
// multiplying by fitScale's k (~258). That is not a neighbour pair, and
// check-district-colours.ts agrees (0 collisions on every fixture); the bbox
// heuristic was simply wrong for shapes whose bounding box is much bigger
// than the shape itself. Fixed by comparing the districts' own RENDERED
// OUTLINE POINTS (parsed straight from each path's `d` attribute -- the
// exact geometry paint() drew, not a rectangle around it), grid-bucketed the
// same way map/colour.ts's own near() is (a district can have hundreds of
// points; all-pairs would be too slow), at a tight on-screen threshold
// (3px) that means what "touching" should mean here -- not a coincidental
// bounding-box overlap.
async function checkDistrictHueAdjacency(browser, base) {
  const label = "no two adjacent districts share a hue (dify, desktop)";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  const result = await page.evaluate(() => {
    const paths = [...document.querySelectorAll('svg.map-svg path.hit[data-k^="d:"]')];
    const byDistrict = new Map();
    for (const p of paths) {
      const key = p.getAttribute("data-k");
      const fill = p.getAttribute("fill");
      // Read the cached world vertices and apply the SVG camera transform.
      const raw = (p.getAttribute("d") || "").replace(/[MLZ]/g, " ");
      const nums = raw.trim().split(/\s+/).filter(Boolean).map(Number);
      const points = [];
      const matrix = p.getCTM();
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const point = new DOMPoint(nums[i], nums[i + 1]).matrixTransform(matrix);
        points.push([point.x, point.y]);
      }
      if (!byDistrict.has(key)) byDistrict.set(key, { fill, points: [] });
      byDistrict.get(key).points.push(...points);
    }
    const entries = [...byDistrict.entries()];
    const THRESHOLD_PX = 3;
    const near = (ptsA, ptsB, threshold) => {
      const grid = new Map();
      for (const p of ptsA) {
        const cell = `${Math.floor(p[0] / threshold)},${Math.floor(p[1] / threshold)}`;
        if (!grid.has(cell)) grid.set(cell, []);
        grid.get(cell).push(p);
      }
      const t2 = threshold * threshold;
      for (const p of ptsB) {
        const cx = Math.floor(p[0] / threshold);
        const cy = Math.floor(p[1] / threshold);
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const bucket = grid.get(`${cx + dx},${cy + dy}`);
            if (!bucket) continue;
            for (const q of bucket) {
              const ddx = p[0] - q[0];
              const ddy = p[1] - q[1];
              if (ddx * ddx + ddy * ddy < t2) return true;
            }
          }
        }
      }
      return false;
    };
    const collisions = [];
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const [keyA, infoA] = entries[i];
        const [keyB, infoB] = entries[j];
        if (infoA.fill !== infoB.fill) continue;
        if (near(infoA.points, infoB.points, THRESHOLD_PX)) collisions.push([keyA, keyB]);
      }
    }
    return { districts: entries.length, collisions };
  });
  report(result.collisions.length === 0, `${label}: no two screen-adjacent districts render the same fill`, JSON.stringify(result));
  await context.close();
}

// A road's hit path is a quadratic bezier, often bowed and diagonal -- its
// AXIS-ALIGNED BOUNDING BOX centre is frequently not anywhere near the curve
// itself (the same class of bug the district-hue check above had). Find a
// point that is actually ON the path with the SVG platform API built for
// exactly this (getPointAtLength), then map it from the path's own local
// user space to viewport CSS pixels with getScreenCTM -- the same
// coordinate space page.mouse.click/page.touchscreen.tap expect.
// B4 (nested footprints, issue #82): footprints now tile most of a
// district's own area, so a road/street's exact MIDPOINT is more likely than
// before to sit visually under one of them (footprints paint AFTER
// drawRoads/drawStreets -- MapRenderer.paint()'s own z-order) -- a plain dot
// rarely covered a road's path pixel-for-pixel, but a district-wide footprint
// tiling regularly does. Several points along the path's length, not just
// the midpoint, so a caller can fall back toward the ribbon's own ends
// (nearer a district's edge, where fewer footprints extend) when the middle
// is covered.
async function pointOnPathAt(locator, fraction) {
  return locator.evaluate((el, fraction) => {
    const len = el.getTotalLength();
    const pt = el.getPointAtLength(len * fraction);
    const screenPt = pt.matrixTransform(el.getScreenCTM());
    return { x: screenPt.x, y: screenPt.y };
  }, fraction);
}
const PATH_SAMPLE_FRACTIONS = [0.5, 0.3, 0.7, 0.15, 0.85, 0.4, 0.6, 0.2, 0.8, 0.05, 0.95];

// B4: on the phone profile, dify's districts pack edge to edge at fit zoom
// (confirmed by looking at the CI screenshots -- the gap a road threads
// through is a couple of screen px at most there), and footprint mode's own
// tiling closes even more of what little gap dot mode left open. The same
// "zoom in and try again" fallback findEmptyPointWithZoomOut already uses
// for the inverse problem (finding empty space): re-reads the path list
// after each zoom (some roads leave the viewport, in-district streets don't
// exist at this scope but the same helper serves both callers below).
async function findTappablePathPoint(page, selector, vw, vh, maxZoomIns = 2) {
  for (let attempt = 0; attempt <= maxZoomIns; attempt++) {
    const paths = await page.locator(selector).all();
    for (const path of paths) {
      const dataK = await path.getAttribute("data-k");
      for (const fraction of PATH_SAMPLE_FRACTIONS) {
        const p = await pointOnPathAt(path, fraction);
        if (p.x < 0 || p.x > vw || p.y < 0 || p.y > vh) continue;
        if (await isPointClickable(page, p.x, p.y, dataK)) {
          return { point: p, dataK, checked: paths.length };
        }
      }
    }
    if (attempt < maxZoomIns) {
      await page.locator('button[aria-label="Zoom in"]').click();
      await page.waitForTimeout(500);
    }
  }
  const finalCount = await page.locator(selector).count();
  return { point: null, dataK: null, checked: finalCount };
}

// On-screen coordinates aren't enough on the PHONE profile specifically: the
// bottom drawer's peek strip, the zoom controls, the search box and the
// unconnected-files chip are all real DOM elements stacked on TOP of the
// map SVG, and a road/hub near the phone's edges can sit right under one of
// them. The desktop profile (fixed left rail, no floating bottom chrome)
// rarely has this problem, which is exactly the split CI saw: both new taps
// passed on desktop and failed on phone. `document.elementFromPoint` is the
// browser's own answer to "what would actually receive a tap here" --
// verifying with it (the same technique checkMultiPolygonHover's
// `polyCentre` already uses in this file for the same reason) catches this
// class of bug that a pure coordinate/geometry check cannot.
async function isPointClickable(page, x, y, expectedDataK) {
  return page.evaluate(
    ({ x, y, expectedDataK }) => {
      const el = document.elementFromPoint(x, y);
      if (!el) return false;
      const withKey = el.closest("[data-k]");
      return !!withKey && withKey.getAttribute("data-k") === expectedDataK;
    },
    { x, y, expectedDataK },
  );
}

// A3 (road tap, issue #82): a touch tap on a road shows its import-count
// explanation but must NOT change or clear the current selection, and must
// NOT fall through to the district underneath (the road's hit path is drawn
// after every district polygon -- MapRenderer.drawRoads -- so the browser's
// own hit-test already resolves the tap to the road, never the district;
// this asserts the OBSERVABLE consequence of that ordering, not the ordering
// itself). langgenius/dify's corpus has enough cross-district import edges
// that at least one road always draws (the top-12-by-flow selection alone
// guarantees it once there are >=12 cross-district pairs, which dify's
// 6347-file / dozens-of-districts graph clears easily). Roads only connect
// MAINLAND districts (see roads.ts's aggregateDistrictFlows), so at fit zoom
// -- which frames exactly the mainland extent -- a road's own midpoint
// should normally be on screen; this still tries every road in DOM order
// rather than assuming the first one is, since a bowed bezier's midpoint can
// stray slightly outside the frame even when both its endpoints are inside.
async function checkRoadTap(browser, base, profile) {
  const label = `road tap keeps selection (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  const baseline = doc.F[doc.L[0][0]]; // a landmark file: guaranteed connected/on-map
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(baseline)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  const roads = await page.locator('svg.map-svg path.hit[data-k^="r:"]').all();
  if (roads.length === 0) {
    report(false, `${label}: at least one road is drawn`, "no road hit path found");
    await context.close();
    return;
  }
  const { width: vw, height: vh } = profile.viewport;
  const { point, checked } = await findTappablePathPoint(page, 'svg.map-svg path.hit[data-k^="r:"]', vw, vh);
  if (!point) {
    report(false, `${label}: at least one point along a road is on screen and not covered by chrome`, `checked ${checked} roads`);
    await context.close();
    return;
  }
  await tap(page, profile, point.x, point.y);
  report(
    new URL(page.url()).searchParams.get("file") === baseline,
    `${label}: tapping a road does not change or clear the current selection`,
  );
  if (profile.isMobile) {
    // docs/UX.md §3.2: on a phone the road's card is the sheet's, not a
    // card floating over the map; §7.1 rule 7: it closes when the map pans.
    const card = page.locator('[data-structure-card="road"]');
    const cardText = (await card.count()) ? await card.innerText() : "";
    report((await card.count()) === 1 && /import/i.test(cardText) && (await page.locator(".tolmap-hover-card:visible").count()) === 0,
      `${label}: tapping a road shows its import-count explanation in the sheet`, cardText);
    report((await page.locator('[data-structure-card="road"] [data-sheet-close]').count()) === 1, `${label}: the road card has a close button`);
    // Start well inside the map, away from the pill, the control column
    // and the sheet: an uncaptured pointer that slides onto chrome delivers
    // its moves there, and the drag never becomes a pan. (Any map element
    // under the finger is fine -- a drag pans whatever it starts on.)
    const from = [Math.round(profile.viewport.width * 0.4), Math.round(profile.viewport.height * 0.35)];
    const dx = 60;
    const dy = 20;
    const beforePan = await stableBox(page);
    await page.mouse.move(from[0], from[1]);
    await page.mouse.down();
    await page.mouse.move(from[0] + dx, from[1] + dy, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const panned = !boxesClose(beforePan, await stableBox(page));
    report(panned && (await page.locator("[data-structure-card]").count()) === 0 && new URL(page.url()).searchParams.get("file") === baseline,
      `${label}: panning the map closes the road card and keeps the selection (§7.1 rule 7)`,
      JSON.stringify({ from, panned, cards: await page.locator("[data-structure-card]").count(), url: page.url() }));
  } else {
    const cardVisible = await page
      .locator(".tolmap-hover-card")
      .isVisible()
      .catch(() => false);
    const cardText = cardVisible ? await page.locator(".tolmap-hover-card").innerText() : "";
    report(cardVisible && /import/i.test(cardText), `${label}: tapping a road shows its import-count explanation`, cardText);
  }
  await context.close();
}

// A4 (hub ring tap, issue #82): a hub's hit circle is `fill="transparent"`
// (its visible ring/dot are separate, non-interactive elements --
// MapRenderer.drawHubRings) with `data-k="f:i"`, which is what distinguishes
// it from the SAME file's own dot (always a real tint fill, never
// "transparent") when both carry the same data-k. Tapping it must select
// that file, same as tapping the dot would.
async function checkHubRingTap(browser, base, profile) {
  const label = `hub ring tap selects its file (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  // Every hub hit circle on screen, not just the first: on the phone
  // profile the first one found can sit under the bottom drawer's peek
  // strip, the zoom controls or the search box -- real chrome stacked on
  // top of the map SVG (see isPointClickable's own comment). The same
  // data-k also matches the file's own dot (circle.hit[data-k=...], a real
  // tint fill, never "transparent") -- disambiguate by fill, or Playwright's
  // strict mode throws on the 2-element match ("locator(...) resolved to 2
  // elements", found in CI) if a single-match locator is used instead.
  //
  // B4 (nested footprints, issue #82): a footprint-mode file's own dot is a
  // PATH, not a circle, so `circle.hit[data-k^="f:"]` no longer picks it up
  // at all -- but scope item 6's own small-footprint hit circles are ALSO
  // `fill="transparent"` `circle.hit[data-k^="f:"]` elements now, so
  // "transparent fill" alone no longer disambiguates a hub ring from a small
  // file's extra hit circle the way it used to. Filter to file indices whose
  // fan-in actually clears HUB_FANIN_THRESHOLD (map/hubs.ts) using the same
  // map JSON already fetched above, so this stays a check of hub rings
  // specifically, not of "some transparent circle."
  const HUB_FANIN_THRESHOLD = 30;
  const hubFileIndices = new Set(doc.N.flatMap((row, i) => (row[6] >= HUB_FANIN_THRESHOLD ? [i] : [])));
  const hubKeys = await page.evaluate((hubIndices) => {
    const els = [...document.querySelectorAll('svg.map-svg circle.hit[data-k^="f:"]')];
    return els
      .filter((el) => el.getAttribute("fill") === "transparent")
      .map((el) => el.getAttribute("data-k"))
      .filter((key) => hubIndices.includes(Number(key.slice(2))));
  }, [...hubFileIndices]);
  if (hubKeys.length === 0) {
    report(false, `${label}: at least one hub ring is on screen at fit zoom`, "no hub hit circle found");
    await context.close();
    return;
  }
  let chosenKey = null;
  let point = null;
  for (const key of hubKeys) {
    // B4: a hub file small enough ALSO to qualify for scope item 6's own
    // extra small-footprint hit circle now has TWO transparent circle.hit
    // elements sharing this data-k (the hub ring's own hit circle, and the
    // small-footprint one) -- `.first()` since either is a valid tap target
    // for the same file, and a strict-mode locator throws on the 2-element
    // match otherwise.
    const box = await page.locator(`svg.map-svg circle.hit[data-k="${key}"][fill="transparent"]`).first().boundingBox();
    if (!box) continue;
    const candidate = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    // On desktop keep both taps inside the measured fit rectangle.
    if (!profile.isMobile && !(await pointInsideSafeRect(page, candidate.x, candidate.y))) continue;
    if (await isPointClickable(page, candidate.x, candidate.y, key)) {
      chosenKey = key;
      point = candidate;
      break;
    }
  }
  if (!point) {
    report(false, `${label}: at least one hub ring is tappable (not covered by chrome)`, `checked ${hubKeys.length} rings`);
    await context.close();
    return;
  }
  const fileIndex = Number(chosenKey.slice(2));
  const expected = doc.F[fileIndex];
  const expectedDistrict = String(doc.N[fileIndex][0]);
  // Issue #82 C2 scope item 3 (two-step tap): CHANGED from a single-tap
  // assertion -- a fresh page has no currently selected district, so the
  // first tap on the hub's ring selects ITS district first.
  await tap(page, profile, point.x, point.y);
  report(
    new URL(page.url()).searchParams.get("d") === expectedDistrict && !new URL(page.url()).searchParams.has("file"),
    `${label}: the first tap selects the hub's district (two-step tap, #82 C2)`,
    `expected d=${expectedDistrict} url=${page.url()}`,
  );
  // Focusing the district draws its neighbourhood and folder labels, and a
  // label can now sit over the first tap point (a label tap is deliberately
  // not a selection -- phase 1's departure 8 met the same thing). Re-pick a
  // point on the same hub ring that still hit-tests to it.
  const second = await page.evaluate((key) => {
    for (const el of document.querySelectorAll(`svg.map-svg circle.hit[data-k="${key}"][fill="transparent"]`)) {
      const r = el.getBoundingClientRect();
      for (const [fx, fy] of [[0.5, 0.5], [0.3, 0.5], [0.7, 0.5], [0.5, 0.3], [0.5, 0.7], [0.35, 0.35], [0.65, 0.65], [0.35, 0.65], [0.65, 0.35]]) {
        const x = r.left + r.width * fx;
        const y = r.top + r.height * fy;
        if (document.elementFromPoint(x, y)?.closest?.("[data-k]")?.getAttribute("data-k") === key) return { x, y };
      }
    }
    return null;
  }, chosenKey);
  const at = second ?? point;
  await tap(page, profile, at.x, at.y);
  report(
    new URL(page.url()).searchParams.get("file") === expected,
    `${label}: a second tap, now inside its own district, selects the hub's file`,
    `expected=${expected} repicked=${JSON.stringify(second)} url=${page.url()}`,
  );
  await context.close();
}

// ---------------------------------------------------------------------------
// B4 (nested footprints, issue #82): file footprints by default, neighbourhood
// gutters/shades, streets. Scope item 9(a)-(f).
// ---------------------------------------------------------------------------

// 9(a): footprint mode draws a polygon (not a dot) per visible file, each
// carrying data-k="f:i" -- and, since a `<path>` has no cx/cy of its own, the
// data-cx/data-cy anchor every geometry-stability read in this file relies on
// (visibleDots(), readDot(), etc.).
async function checkFootprintModeDrawsPolygons(browser, base, profile) {
  const label = `footprint mode draws per-file polygons (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  const inspect = () => page.evaluate(() => {
    const paths = [...document.querySelectorAll('svg.map-svg path.hit[data-k^="f:"]')];
    const dots = document.querySelectorAll('svg.map-svg circle.hit[data-k^="f:"][fill]:not([fill="transparent"])').length;
    return {
      count: paths.length,
      allHaveAnchor: paths.length > 0 && paths.every((p) => p.hasAttribute("data-cx") && p.hasAttribute("data-cy")),
      dotsInstead: dots,
      batches: document.querySelectorAll("svg.map-svg path[data-footprint-batch]").length,
      fileLabels: document.querySelectorAll("svg.map-svg text[data-file-label]").length,
    };
  });
  const fit = await inspect();
  if (profile.isMobile) {
    report(fit.count > 0, `${label}: at least one footprint polygon on screen`, JSON.stringify(fit));
    report(fit.allHaveAnchor, `${label}: every footprint polygon carries a data-cx/data-cy anchor`, JSON.stringify(fit));
    report(fit.dotsInstead === 0, `${label}: no dot-mode circles draw a file when P is present`, JSON.stringify(fit));
  } else {
    // §5 gates dots and file labels at desktop fit, while district-colored
    // cell fills remain visible as individual landmark cells and batches.
    // Phone retains the exact fit-zoom checks above.
    report(fit.count > 0 && fit.batches > 0 && fit.dotsInstead === 0,
      `${label}: low-room fit keeps file-cell fills while file dots stay hidden`, JSON.stringify(fit));
    report(fit.fileLabels === 0,
      `${label}: low-room fit hides unselected file labels`, JSON.stringify(fit));
    for (let i = 0; i < 4; i++) await page.locator('button[aria-label="Zoom in"]').click();
    await page.waitForTimeout(350);
    const zoomed = await inspect();
    report(zoomed.count > 0, `${label}: eligible footprints appear after zooming in`, JSON.stringify(zoomed));
    report(zoomed.allHaveAnchor, `${label}: every visible footprint carries a data-cx/data-cy anchor`, JSON.stringify(zoomed));
    report(zoomed.dotsInstead === 0, `${label}: no dot-mode circles draw a file when P is present`, JSON.stringify(zoomed));
  }
  await context.close();
}

// 9(b), rewritten twice for the perf follow-up (see git history for the
// transform-based approaches that turned out to be flaky): scope item 6's
// dedicated small-footprint hit CIRCLES are retired (MapRenderer's own
// resolveKey() / footprints.ts's hitTestFootprint test the file's REAL
// polygon instead, off a world-space index, for every batched file at once
// -- see paint()'s own comment on why the circles became redundant). This
// proves that JS hit-test path directly, using only REAL rendered
// getBoundingClientRect() coordinates throughout (the same pattern
// pickDistrictPoint/checkMultiPolygonHover already use) rather than an
// independently recomputed fit-view transform: two independently-computed
// transforms (this script's own vs the live app's) can disagree by more
// than a small polygon's own size (checkFitFraming's own pointError
// assertion elsewhere in this file accepts up to 2px of exactly that), which
// is a precision hazard this rewrite sidesteps entirely rather than trying
// to out-tolerance.
//
// The point picked is exactly the "bare district polygon, nothing more
// specific drawn on top" case pickDistrictPoint already knows how to find --
// a batched fill (or a gutter) is pointer-events:none, so a point that
// resolves no more specifically than the district itself is precisely where
// MapRenderer's resolveKey() reaches for the JS hit-test instead of settling
// for the district (see its own doc comment). The hit-test allows only the
// subpixel allowance needed for the batched path's rounded vertices. If that
// point selects a FILE, nothing but the hit-test could have produced that
// outcome.
async function checkFootprintCoordinateHitTest(browser, base, profile) {
  const label = `tapping a footprint by coordinate selects it (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);

  const batchCount = await page.locator("svg.map-svg path[data-footprint-batch]").count();
  const footprintCount = await page.locator('svg.map-svg path.hit[data-k^="f:"]').count();
  if (profile.isMobile) {
    report(batchCount > 0, `${label}: at least one batched footprint fill exists at fit zoom`, `${batchCount} batches`);
  } else {
    const fileLabels = await page.locator("svg.map-svg text[data-file-label]").count();
    const dots = await page.locator('svg.map-svg circle.hit[data-k^="f:"][fill]:not([fill="transparent"])').count();
    report(batchCount > 0 && footprintCount > 0 && dots === 0,
      `${label}: low-room fit keeps filled file cells but no file dots`,
      `${batchCount} batches, ${footprintCount} individual footprints`);
    report(fileLabels === 0,
      `${label}: low-room fit keeps unselected file labels hidden`, `${fileLabels} file labels`);
  }

  const point = await page.evaluate(() => {
    const paths = [...document.querySelectorAll('svg.map-svg path.hit[data-k^="d:"]')];
    for (const path of paths) {
      const rect = path.getBoundingClientRect();
      for (let yi = 1; yi < 10; yi++) {
        for (let xi = 1; xi < 10; xi++) {
          const x = rect.left + (rect.width * xi) / 10;
          const y = rect.top + (rect.height * yi) / 10;
          const key = document.elementFromPoint(x, y)?.closest?.("[data-k]")?.getAttribute("data-k");
          if (key === path.getAttribute("data-k")) return { x, y, district: path.getAttribute("data-k").slice(2) };
        }
      }
    }
    return null;
  });
  if (!point) {
    report(false, `${label}: setup`, "no bare-district-polygon point found (fixture data may have changed)");
    await context.close();
    return;
  }
  // Issue #82 C2 scope item 3 (two-step tap): CHANGED from a single-tap
  // "selects A file" assertion -- a fresh page has no currently selected
  // district, so the first tap resolves (via the JS hit-test) to a file, but
  // the two-step rule then routes THAT to a district selection instead. The
  // hit-test itself is still exercised (proven by the correct district
  // resolving, which the JS point-in-polygon lookup alone could produce --
  // the bare polygon underneath has no other way to name a MORE specific
  // district than itself); the second tap, now inside that district, is what
  // proves the file resolution the hit-test is actually for.
  await tap(page, profile, point.x, point.y);
  report(
    new URL(page.url()).searchParams.get("d") === point.district && !new URL(page.url()).searchParams.has("file"),
    `${label}: the first tap resolves via JS hit-testing and selects that district (two-step tap, #82 C2)`,
    `expected d=${point.district} url=${page.url()}`,
  );
  // Focusing the district draws things over its own footprints that the fit
  // view didn't have -- its neighbourhood labels and streets (both tappable,
  // both deliberately NOT selections). If one now covers the original point,
  // the second tap would be a label/street tap, not the bare-footprint tap
  // this check is about; re-pick a point that still resolves to the bare
  // district polygon, and say what covered the first one.
  const second = await page.evaluate(({ x, y, district }) => {
    const key = `d:${district}`;
    const at = (px, py) => {
      const hit = document.elementFromPoint(px, py)?.closest?.("[data-k]");
      return { key: hit?.getAttribute("data-k") ?? null, tag: hit?.tagName?.toLowerCase() ?? null };
    };
    const here = at(x, y);
    if (here.key === key && here.tag === "path") return { x, y, coveredBy: null };
    for (const path of document.querySelectorAll(`svg.map-svg path.hit[data-k="${key}"]`)) {
      const rect = path.getBoundingClientRect();
      for (let yi = 1; yi < 10; yi++) {
        for (let xi = 1; xi < 10; xi++) {
          const px = rect.left + (rect.width * xi) / 10;
          const py = rect.top + (rect.height * yi) / 10;
          const hit = at(px, py);
          if (hit.key === key && hit.tag === "path") return { x: px, y: py, coveredBy: here.key };
        }
      }
    }
    return { x, y, coveredBy: here.key, noBarePoint: true };
  }, point);
  if (second.coveredBy) console.log(`  info  ${label}: after focusing, the first point is covered by ${second.coveredBy}; second tap at (${second.x.toFixed(1)}, ${second.y.toFixed(1)})`);
  await tap(page, profile, second.x, second.y);
  const selectedFile = new URL(page.url()).searchParams.get("file");
  report(
    !!selectedFile,
    `${label}: a second tap, now inside its own district, selects a file via JS hit-testing`,
    `selected=${selectedFile} url=${page.url()}`,
  );
  await context.close();
}

// 9(c): a selected file's persistent import lines (MapRenderer.paint()'s
// selNeighbours block) start at the SAME anchor its own footprint polygon
// reports via data-cx/data-cy -- not at N's layout site (map/geometry.ts's
// `fileXY`, scope item 3).
async function checkImportLinesAnchorOnFootprintCentroids(browser, base) {
  const label = "selection import lines anchor on footprint centroids (dify) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  const outCount = new Map();
  for (const [a] of doc.E) outCount.set(a, (outCount.get(a) ?? 0) + 1);
  const target = [...outCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (target == null) {
    report(false, `${label}: setup`, "no file with out edges found");
    await context.close();
    return;
  }
  await page.goto(`${base}/langgenius/dify?geo=r&layer=d&file=${encodeURIComponent(doc.F[target])}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  const result = await page.evaluate((key) => {
    const own = document.querySelector(`svg.map-svg [data-k="${key}"]`);
    if (!own) return null;
    const ocx = own.getAttribute("data-cx") ?? own.getAttribute("cx");
    const ocy = own.getAttribute("data-cy") ?? own.getAttribute("cy");
    const lines = [...document.querySelectorAll("svg.map-svg g line")].filter((l) => {
      const stroke = l.getAttribute("stroke");
      return stroke === "var(--link-out)" || stroke === "var(--link-in)";
    });
    const matching = lines.filter((l) => l.getAttribute("x1") === ocx && l.getAttribute("y1") === ocy);
    return { total: lines.length, matching: matching.length, ocx, ocy };
  }, `f:${target}`);
  report(
    !!result && result.total > 0 && result.matching === result.total,
    `${label}: every persistent import line starts at the selected file's footprint anchor`,
    JSON.stringify(result),
  );
  await context.close();
}

// 9(d): focusing a district draws streets (scope item 4), and tapping one
// shows its explanation WITHOUT clearing the district focus -- the exact
// "keeps the selection" contract checkRoadTap already proves for a road one
// level up.
async function checkStreetsAndTap(browser, base, profile) {
  const label = `district focus draws streets and a street tap keeps it (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  const workflowFile = doc.F.findIndex((path) => path === "web/app/components/workflow/types.ts");
  const workflowDistrict = doc.N[workflowFile][0];
  await page.goto(`${base}/langgenius/dify?d=${workflowDistrict}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('button[aria-label="Zoom to district"]');
  await page.locator('button[aria-label="Zoom to district"]').click({ force: true });
  await page.waitForTimeout(850);
  const streets = await page.locator('svg.map-svg path.hit[data-k^="st:"]').all();
  report(streets.length > 0, `${label}: at least one street is drawn once the district is focused`, `${streets.length} streets`);
  if (streets.length === 0) {
    await context.close();
    return;
  }
  const { width: vw, height: vh } = profile.viewport;
  const { point, dataK, checked } = await findTappablePathPoint(page, 'svg.map-svg path.hit[data-k^="st:"]', vw, vh);
  if (!point) {
    report(false, `${label}: at least one point along a street is on screen and not covered by chrome`, `checked ${checked}`);
    await context.close();
    return;
  }
  await tap(page, profile, point.x, point.y);
  report(
    new URL(page.url()).searchParams.get("d") === String(workflowDistrict) && !new URL(page.url()).searchParams.has("file"),
    `${label}: tapping a street does not change or clear the district focus`,
    `data-k=${dataK} url=${page.url()}`,
  );
  if (profile.isMobile) {
    // docs/UX.md §3.2: the sheet shows the street's card.
    const card = page.locator('[data-structure-card="street"]');
    const cardText = (await card.count()) ? await card.innerText() : "";
    report((await card.count()) === 1 && /import/i.test(cardText), `${label}: tapping a street shows its import-count explanation in the sheet`, cardText);
  } else {
    const cardVisible = await page
      .locator(".tolmap-hover-card")
      .isVisible()
      .catch(() => false);
    const cardText = cardVisible ? await page.locator(".tolmap-hover-card").innerText() : "";
    report(cardVisible && /import/i.test(cardText), `${label}: tapping a street shows its import-count explanation`, cardText);
  }
  await context.close();
}

// 9(e): neighbourhood labels (scope item 5) need MORE screen real estate per
// neighbourhood than the opening fit view gives dify's 512 of them -- they
// should appear once a district is focused (deeper zoom), essentially absent
// at the opening overview.
async function checkNeighbourhoodLabelsAtDeeperZoom(browser, base, profile) {
  const label = `neighbourhood labels appear at a deeper zoom (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  const workflowFile = doc.F.findIndex((path) => path === "web/app/components/workflow/types.ts");
  const workflowDistrict = doc.N[workflowFile][0];

  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  const atFit = await page.locator("[data-neighbourhood-label]").count();

  await page.goto(`${base}/langgenius/dify?d=${workflowDistrict}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('button[aria-label="Zoom to district"]');
  await page.locator('button[aria-label="Zoom to district"]').click({ force: true });
  await page.waitForTimeout(850);
  const focused = await page.locator("[data-neighbourhood-label]").count();

  report(focused > atFit, `${label}: focusing a district reveals more neighbourhood labels than the opening fit`, `fit=${atFit} focused=${focused}`);
  await context.close();
}

// docs/UX.md §8.1 phase 1: the map's labels now render in the real web
// fonts (Archivo, IBM Plex Mono) instead of the runner's fallback. Every label
// placer reserves a collision box before drawing and records its width in
// `data-label-box`; a label drawn wider than that box can overlap a
// neighbour without hits() ever knowing. This compares the recorded width
// with what Chromium actually drew (getComputedTextLength), once the fonts
// have loaded, on the focused-district view where district, neighbourhood,
// hub, folder and file labels crowd together. The first run of it found the
// 10.5 px and 11 px mono labels drawing 7 px per character on this
// (hinted) rasteriser, against a 0.62 em estimate -- see MONO_LABEL_PX.
async function checkLabelsFitTheirBoxes(browser, base, profile) {
  const label = `map labels render within their collision boxes (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  // The fonts are self-hosted (web/public/fonts): nothing the page loads
  // may come from another origin.
  const origin = new URL(base).origin;
  const foreign = [];
  page.on("request", (req) => {
    if (!req.url().startsWith("data:") && new URL(req.url()).origin !== origin) foreign.push(req.url());
  });
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  const workflowFile = doc.F.findIndex((path) => path === "web/app/components/workflow/types.ts");
  const workflowDistrict = doc.N[workflowFile][0];
  await page.goto(`${base}/langgenius/dify?d=${workflowDistrict}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('button[aria-label="Zoom to district"]');
  await page.locator('button[aria-label="Zoom to district"]').click({ force: true });
  await page.waitForTimeout(850);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  const result = await page.evaluate(() => {
    const faces = [...document.fonts].filter((f) => /Plex|Archivo/.test(f.family) && f.status === "loaded")
      .map((f) => `${f.family.replace(/"/g, "")} ${f.weight}`);
    const over = [];
    const families = {};
    let measured = 0;
    for (const t of document.querySelectorAll("svg.map-svg text[data-label-box]")) {
      const box = Number(t.getAttribute("data-label-box"));
      const drawn = t.getComputedTextLength();
      measured++;
      const family = /Archivo/.test(t.getAttribute("font-family") ?? "") ? "Archivo" : "mono";
      families[family] = (families[family] ?? 0) + 1;
      if (drawn > box + 0.5) {
        over.push({ text: t.textContent, family, size: t.getAttribute("font-size"), weight: t.getAttribute("font-weight"), drawn: +drawn.toFixed(1), box });
      }
    }
    return { faces: [...new Set(faces)].sort(), measured, families, over: over.slice(0, 6), overCount: over.length };
  });
  console.log(`  info  ${label}: loaded faces ${JSON.stringify(result.faces)}; measured ${JSON.stringify(result.families)}`);
  const needed = ["Archivo 400", "Archivo 600", "IBM Plex Mono 400", "IBM Plex Mono 700"];
  report(needed.every((f) => result.faces.includes(f)), `${label}: the self-hosted Archivo and IBM Plex Mono faces load`, JSON.stringify(result.faces));
  report(foreign.length === 0, `${label}: no request leaves the app's own origin (fonts are self-hosted)`, JSON.stringify(foreign.slice(0, 5)));
  report(result.measured > 0 && result.overCount === 0, `${label}: no label is drawn wider than the box it reserved`, JSON.stringify(result));
  await context.close();
}

/** docs/UX.md §5 / phase 7d: desktop labels reserve screen-space boxes in
 * the shared `placed` list. Check those same boxes at fit and two zoom
 * levels on both acceptance fixtures, then check the selected district's
 * own label survives the same camera states. */
async function checkDesktopLabelPlacement(browser, base) {
  const profile = { viewport: { width: 1440, height: 900 }, hasTouch: false, colorScheme: "light" };
  for (const slug of MAPS) {
    const label = `desktop label placement (${slug}) / 1440x900`;
    console.log(`\n${label}`);
    const context = await browser.newContext(profile);
    const page = await context.newPage();
    const doc = await (await context.request.get(`${base}/maps/${slug}.json`)).json();
    const largest = Object.entries(doc.districts)
      .filter(([, district]) => district.blob?.length)
      .sort((a, b) => b[1].size - a[1].size || Number(a[0]) - Number(b[0]))[0];
    report(!!largest, `${label}: fixture has a drawable district to select`);
    if (!largest) {
      await context.close();
      continue;
    }
    const districtId = largest[0];
    const colorDistrictIds = Object.entries(doc.districts)
      .filter(([, district]) => district.blob?.length)
      .sort((a, b) => b[1].size - a[1].size || Number(a[0]) - Number(b[0]))
      .map(([id]) => id);
    const colorState = async () => page.evaluate((districtIds) => {
      const svg = document.querySelector("svg.map-svg");
      if (!svg) return null;
      for (const id of districtIds) {
        const polygon = svg.querySelector('path.hit[data-k="d:' + id + '"]');
        const cell = svg.querySelector('[data-footprint-district="' + id + '"][data-footprint-shade="1"]');
        if (!polygon || !cell) continue;
        return {
          district: id,
          polygonFill: getComputedStyle(polygon).fill,
          cellFill: getComputedStyle(cell).fill,
          cellFillOpacity: Number(getComputedStyle(cell).fillOpacity),
          cellKind: cell.hasAttribute("data-footprint-cell") ? "individual" : "batch",
        };
      }
      return null;
    }, colorDistrictIds);
    const labelsState = async () => page.evaluate(() => {
      const svg = document.querySelector("svg.map-svg");
      if (!svg) return { boxes: [], overlaps: [], markerOverlapCount: 0, chromeOverlapCount: 0 };
      const boxes = [...svg.querySelectorAll("text[data-label-box]:not([data-symbol-card-label])")].map((text) => {
        const width = Number(text.getAttribute("data-label-box"));
        const height = Number(text.getAttribute("font-size")) * 1.25;
        const anchor = text.getAttribute("text-anchor") ?? "start";
        const textX = Number(text.getAttribute("x"));
        const x = anchor === "middle" ? textX - width / 2 : anchor === "end" ? textX - width : textX;
        const y = Number(text.getAttribute("y")) - height;
        const matrix = text.getScreenCTM();
        if (!matrix || !Number.isFinite(width) || !Number.isFinite(height)) return null;
        const point = svg.createSVGPoint();
        point.x = x; point.y = y;
        const topLeft = point.matrixTransform(matrix);
        point.x = x + width; point.y = y + height;
        const bottomRight = point.matrixTransform(matrix);
        return {
          text: text.textContent,
          x: topLeft.x,
          y: topLeft.y,
          right: bottomRight.x,
          bottom: bottomRight.y,
        };
      }).filter(Boolean);
      const overlaps = [];
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j];
        if (a.x < b.right && a.right > b.x && a.y < b.bottom && a.bottom > b.y) {
          overlaps.push({ a: a.text, b: b.text });
        }
      }
      const map = svg.getBoundingClientRect();
      const screenBox = (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, right: r.right, bottom: r.bottom };
      };
      const markers = [...svg.querySelectorAll("circle[data-hub-ring]")].map((el) => ({
        box: screenBox(el),
        name: "hub " + el.getAttribute("data-hub-ring"),
      })).filter(({ box }) => box.x < map.right && box.right > map.left && box.y < map.bottom && box.bottom > map.top);
      const markerOverlaps = [];
      for (const label of boxes) for (const marker of markers) {
        if (label.x < marker.box.right && label.right > marker.box.x && label.y < marker.box.bottom && label.bottom > marker.box.y) {
          markerOverlaps.push({ label: label.text, marker: marker.name });
        }
      }
      const chrome = [...document.querySelectorAll("[data-command-bar], [data-desktop-actions], [data-desktop-panel], [data-panel-tab], [data-desktop-legend], [data-map-controls]")]
        .filter((el) => {
          const style = getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden" && el.getAttribute("aria-hidden") !== "true";
        })
        .map((el) => ({
          box: screenBox(el),
          name: el.hasAttribute("data-desktop-panel") ? "panel" :
            el.hasAttribute("data-command-bar") ? "command bar" :
            el.hasAttribute("data-desktop-actions") ? "actions" :
            el.hasAttribute("data-desktop-legend") ? "legend" :
            el.hasAttribute("data-map-controls") ? "controls" : "panel tab",
        }));
      const chromeOverlaps = [];
      for (const label of boxes) for (const obstacle of chrome) {
        if (label.x < obstacle.box.right && label.right > obstacle.box.x && label.y < obstacle.box.bottom && label.bottom > obstacle.box.y) {
          chromeOverlaps.push({ label: label.text, chrome: obstacle.name });
        }
      }
      return {
        boxes,
        overlaps: overlaps.slice(0, 6),
        overlapCount: overlaps.length,
        markerOverlaps: markerOverlaps.slice(0, 6),
        markerOverlapCount: markerOverlaps.length,
        chromeOverlaps: chromeOverlaps.slice(0, 6),
        chromeOverlapCount: chromeOverlaps.length,
      };
    });
    const levels = [
      { name: "fit", clicks: 0 },
      { name: "zoom-in-2", clicks: 2 },
      { name: "zoom-in-4", clicks: 4 },
    ];
    await page.goto(`${base}/${slug}`, { waitUntil: "domcontentloaded" });
    await page.locator("svg.map-svg text[data-label-box]").first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(700);
    const colors = await colorState();
    report(!!colors && colors.polygonFill === colors.cellFill && colors.cellFillOpacity >= 0.8,
      label + ": desktop fit polygons and file cells share the district palette colour",
      JSON.stringify(colors));
    let zoomClicks = 0;
    for (const level of levels) {
      // Settled per click (#205): a click mid-glide compounds from an
      // intermediate camera, so back-to-back clicks frame the map differently
      // from run to run.
      await zoomInSettled(page, level.clicks - zoomClicks);
      zoomClicks = level.clicks;
      const result = await labelsState();
      report(result.markerOverlapCount === 0 && result.chromeOverlapCount === 0,
        label + ": labels avoid hub rings and desktop chrome at " + level.name,
        JSON.stringify({
          markerOverlaps: result.markerOverlaps,
          markerOverlapCount: result.markerOverlapCount,
          chromeOverlaps: result.chromeOverlaps,
          chromeOverlapCount: result.chromeOverlapCount,
        }));
      report(result.boxes.length > 0 && result.overlapCount === 0,
        `${label}: no visible label boxes intersect at ${level.name}`,
        JSON.stringify({ count: result.boxes.length, overlaps: result.overlaps, overlapCount: result.overlapCount }));
    }

    const selectedLabelPresent = () => page.evaluate(({ districtId, name }) => {
      const svg = document.querySelector("svg.map-svg");
      if (!svg) return false;
      const map = svg.getBoundingClientRect();
      return [...svg.querySelectorAll(`text.hit[data-k="d:${districtId}"]`)].some((text) => {
        const box = text.getBoundingClientRect();
        return text.textContent === name && getComputedStyle(text).display !== "none" &&
          box.width > 0 && box.height > 0 && box.left < map.right && box.right > map.left &&
          box.top < map.bottom && box.bottom > map.top;
      });
    },
    { districtId, name: doc.names[districtId] });
    await page.goto(`${base}/${slug}?d=${districtId}`, { waitUntil: "domcontentloaded" });
    await page.locator("svg.map-svg text[data-label-box]").first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(700);
    report(await selectedLabelPresent(), `${label}: selected district label is present on its deep link`, districtId);
    await page.locator('button[aria-label="Fit map"]').click();
    await page.waitForTimeout(350);
    report(await selectedLabelPresent(), `${label}: selected district label is present at fit`, districtId);
    const selectedPoint = await page.locator(`svg.map-svg text.hit[data-k="d:${districtId}"]`).first().evaluate((text) => {
      const box = text.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    });
    for (let i = 1; i <= 4; i++) {
      // Keep the selected district under the zoom anchor so this verifies
      // that its priority label survives zoom while the district stays in
      // view. Center-button zoom can legitimately move a distant selection
      // off screen, where no label can be visible.
      await zoomIn(page, selectedPoint.x, selectedPoint.y);
      if (i === 2 || i === 4) report(await selectedLabelPresent(),
        `${label}: selected district label is present after ${i} zoom-in steps`, districtId);
    }
    await context.close();
  }
}

/** docs/UX.md §5 / phase 7d, review follow-up 2: the rules the overlap
 * checks above cannot see, because each is about a label that is MISSING or
 * half-present rather than two boxes that collide.
 * - A district's name and its "N files" subtitle are one unit: a subtitle is
 *   never drawn without its name (fit and both zoom levels).
 * - File-count priority holds at fit: a district is never unlabelled while a
 *   smaller district it touches keeps its name, unless its own polygon is too
 *   narrow to hold that name at all.
 * - No map label overlaps a symbol-card tab or symbol label, no map label or
 *   card tab is clipped by the map's edge, and no card tab sits under the
 *   floating chrome (fit and both zoom levels).
 * - Issue #201: the same two rules hold for the symbol names drawn inside
 *   cards (clipped by the map's edge, or under the chrome), and the rule
 *   drops a name rather than all of them: django at zoom-in-4 still shows
 *   some. */
async function checkDesktopLabelRules(browser, base) {
  const profile = { viewport: { width: 1440, height: 900 }, hasTouch: false, colorScheme: "light" };
  const chromeSelector = "[data-command-bar], [data-desktop-actions], [data-desktop-panel], [data-panel-tab], [data-desktop-legend], [data-map-controls]";
  for (const slug of MAPS) {
    const label = `desktop label rules (${slug}) / 1440x900`;
    console.log(`\n${label}`);
    const context = await browser.newContext(profile);
    const page = await context.newPage();
    const doc = await (await context.request.get(`${base}/maps/${slug}.json`)).json();
    const names = doc.names;
    const sizes = Object.fromEntries(Object.entries(doc.districts).map(([id, district]) => [id, district.size]));
    const orphanSubtitles = () => page.evaluate((names) => {
      const svg = document.querySelector("svg.map-svg");
      if (!svg) return null;
      const texts = [...svg.querySelectorAll('text[data-k^="d:"]')];
      const named = new Set(texts
        .filter((text) => text.textContent === names[text.getAttribute("data-k").slice(2)])
        .map((text) => text.getAttribute("data-k")));
      const subtitles = texts.filter((text) => /^\+?\d+ files$/.test(text.textContent ?? ""));
      return {
        subtitles: subtitles.length,
        orphans: subtitles
          .filter((text) => !named.has(text.getAttribute("data-k")))
          .map((text) => ({ district: text.getAttribute("data-k"), text: text.textContent })),
      };
    }, names);

    const priorityViolations = () => page.evaluate(({ names, sizes }) => {
      const svg = document.querySelector("svg.map-svg");
      if (!svg) return null;
      // Project each cached blob polygon into the labels' viewport space.
      const polys = new Map();
      for (const path of svg.querySelectorAll('path.hit[data-k^="d:"]')) {
        const id = path.getAttribute("data-k").slice(2);
        const matrix = path.getCTM();
        const points = (path.getAttribute("d") ?? "").replace(/[MZ]/g, "").split("L")
          .map((pair) => pair.trim().split(/[ ,]+/).map(Number))
          .filter((point) => point.length === 2 && point.every(Number.isFinite))
          .map(([x, y]) => new DOMPoint(x, y).matrixTransform(matrix))
          .map(({ x, y }) => [x, y]);
        if (points.length < 3) continue;
        if (!polys.has(id)) polys.set(id, []);
        polys.get(id).push(points);
      }
      const nameTexts = [...svg.querySelectorAll('text[data-k^="d:"]')]
        .filter((text) => text.textContent === names[text.getAttribute("data-k").slice(2)]);
      const labelled = new Set(nameTexts.map((text) => text.getAttribute("data-k").slice(2)));
      const fontSize = Math.max(...nameTexts.map((text) => Number(text.getAttribute("font-size")) || 0), 12);
      const bounds = new Map();
      for (const [id, rings] of polys) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const ring of rings) for (const [x, y] of ring) {
          x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
        }
        bounds.set(id, [x0, y0, x1, y1]);
      }
      const TOUCH = 4;
      const segmentDistance = ([px, py], [ax, ay], [bx, by]) => {
        const dx = bx - ax, dy = by - ay;
        const len = dx * dx + dy * dy;
        const t = len > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
        return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      };
      const reaches = (from, to, [tx0, ty0, tx1, ty1]) => {
        for (const ring of from) for (const point of ring) for (const other of to) {
          if (point[0] < tx0 - TOUCH || point[0] > tx1 + TOUCH || point[1] < ty0 - TOUCH || point[1] > ty1 + TOUCH) continue;
          for (let i = 0; i < other.length; i++) {
            if (segmentDistance(point, other[i], other[(i + 1) % other.length]) < TOUCH) return true;
          }
        }
        return false;
      };
      const touching = (a, b) => {
        const [ax0, ay0, ax1, ay1] = bounds.get(a);
        const [bx0, by0, bx1, by1] = bounds.get(b);
        if (ax1 + TOUCH < bx0 || bx1 + TOUCH < ax0 || ay1 + TOUCH < by0 || by1 + TOUCH < ay0) return false;
        return reaches(polys.get(a), polys.get(b), bounds.get(b)) || reaches(polys.get(b), polys.get(a), bounds.get(a));
      };
      const violations = [];
      for (const id of [...polys.keys()].sort((a, b) => Number(a) - Number(b))) {
        if (labelled.has(id)) continue;
        const [x0, y0, x1, y1] = bounds.get(id);
        // "Cannot hold its name at all": narrower than half the name's
        // estimated width, or shorter than one label line.
        const nameWidth = (names[id] ?? "").length * fontSize * 0.6;
        if (x1 - x0 < nameWidth / 2 || y1 - y0 < fontSize * 1.25) continue;
        for (const other of labelled) {
          if (!polys.has(other) || !(sizes[other] < sizes[id])) continue;
          if (!touching(id, other)) continue;
          violations.push({ unlabelled: names[id], files: sizes[id], smallerLabelledNeighbour: names[other], neighbourFiles: sizes[other] });
        }
      }
      return { districts: polys.size, labelled: labelled.size, violations };
    }, { names, sizes });

    const edgeState = () => page.evaluate((chromeSelector) => {
      const svg = document.querySelector("svg.map-svg");
      if (!svg) return null;
      const map = svg.getBoundingClientRect();
      const EPS = 0.5;
      const matrix = svg.getScreenCTM();
      const toScreen = (x, y, width, height) => {
        const point = svg.createSVGPoint();
        point.x = x; point.y = y;
        const a = point.matrixTransform(matrix);
        point.x = x + width; point.y = y + height;
        const b = point.matrixTransform(matrix);
        return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
      };
      // The same box the existing overlap check reads: data-label-box is
      // the width the renderer reserved; the height is 1.25 x font-size.
      const reservedBox = (text) => {
        const width = Number(text.getAttribute("data-label-box"));
        const height = Number(text.getAttribute("font-size")) * 1.25;
        const anchor = text.getAttribute("text-anchor") ?? "start";
        const textX = Number(text.getAttribute("x"));
        const x = anchor === "middle" ? textX - width / 2 : anchor === "end" ? textX - width : textX;
        return toScreen(x, Number(text.getAttribute("y")) - height, width, height);
      };
      const mapLabels = [...svg.querySelectorAll("text[data-label-box]:not([data-symbol-card-label])")]
        .map((text) => ({ text: text.textContent, ...reservedBox(text) }));
      // A card tab's reserved box is its backing rect; a symbol label's is
      // the renderer's own [x - w/2 - 2, y - 0.85 fs, w + 4, 1.3 fs] with
      // w = length x fs x 0.62 (drawSymbolCardsPass).
      const tabs = [...svg.querySelectorAll("text[data-symbol-card-label]")].map((text) => {
        const rect = text.previousElementSibling;
        const r = (rect && rect.tagName.toLowerCase() === "rect" ? rect : text).getBoundingClientRect();
        return { text: text.textContent, x: r.left, y: r.top, right: r.right, bottom: r.bottom, label: reservedBox(text) };
      });
      const symbolLabels = [...svg.querySelectorAll("text[data-label-for]")].map((text) => {
        const fs = Number(text.getAttribute("font-size"));
        const w = (text.textContent ?? "").length * fs * 0.62;
        return { text: text.textContent, ...toScreen(Number(text.getAttribute("x")) - w / 2 - 2, Number(text.getAttribute("y")) - fs * 0.85, w + 4, fs * 1.3) };
      });
      const overlap = (a, b) => a.x < b.right - EPS && a.right > b.x + EPS && a.y < b.bottom - EPS && a.bottom > b.y + EPS;
      const cardOverlaps = [];
      for (const labelBox of mapLabels) for (const card of [...tabs, ...symbolLabels]) {
        if (overlap(labelBox, card)) cardOverlaps.push({ label: labelBox.text, card: card.text });
      }
      const clipped = [...mapLabels, ...tabs.map((tab) => ({ text: tab.text, ...tab.label }))]
        .filter((box) => box.x < map.left - EPS || box.right > map.right + EPS || box.y < map.top - EPS || box.bottom > map.bottom + EPS)
        .map((box) => box.text);
      const chrome = [...document.querySelectorAll(chromeSelector)]
        .filter((el) => {
          const style = getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden" && el.getAttribute("aria-hidden") !== "true";
        })
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.left, y: r.top, right: r.right, bottom: r.bottom };
        });
      const tabsUnderChrome = tabs.filter((tab) => chrome.some((c) => overlap(tab, c))).map((tab) => tab.text);
      // Issue #201: an in-card symbol name gets the same two rules as a tab.
      const symbolClipped = symbolLabels
        .filter((box) => box.x < map.left - EPS || box.right > map.right + EPS || box.y < map.top - EPS || box.bottom > map.bottom + EPS)
        .map((box) => box.text);
      const symbolUnderChrome = symbolLabels.filter((box) => chrome.some((c) => overlap(box, c))).map((box) => box.text);
      // Issue #203: use the drawn hub rings so the check catches a mismatch
      // between the renderer's placement bounds and the visible geometry.
      const markers = [...svg.querySelectorAll("circle[data-hub-ring]")].map((el) => {
        const r = el.getBoundingClientRect();
        return { id: el.getAttribute("data-hub-ring"), x: r.left, y: r.top, right: r.right, bottom: r.bottom };
      });
      const onHub = (box) => markers.find((marker) => overlap(box, marker));
      const tabsOnHub = tabs.filter((tab) => onHub(tab)).map((tab) => `${tab.text}@hub:${onHub(tab).id}`);
      const symbolOnHub = symbolLabels.filter((box) => onHub(box)).map((box) => `${box.text}@hub:${onHub(box).id}`);
      return {
        markerCount: markers.length,
        tabsOnHub: tabsOnHub.slice(0, 6),
        tabsOnHubCount: tabsOnHub.length,
        symbolOnHub: symbolOnHub.slice(0, 6),
        symbolOnHubCount: symbolOnHub.length,
        symbolLabelCount: symbolLabels.length,
        symbolClipped: symbolClipped.slice(0, 6),
        symbolClippedCount: symbolClipped.length,
        symbolUnderChrome: symbolUnderChrome.slice(0, 6),
        symbolUnderChromeCount: symbolUnderChrome.length,
        cards: tabs.length + symbolLabels.length,
        cardOverlaps: cardOverlaps.slice(0, 6),
        cardOverlapCount: cardOverlaps.length,
        clipped: clipped.slice(0, 6),
        clippedCount: clipped.length,
        tabsUnderChrome: tabsUnderChrome.slice(0, 6),
        tabsUnderChromeCount: tabsUnderChrome.length,
      };
    }, chromeSelector);

    await page.goto(`${base}/${slug}`, { waitUntil: "domcontentloaded" });
    await page.locator("svg.map-svg text[data-label-box]").first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(700);

    const priority = await priorityViolations();
    report(!!priority && priority.labelled > 0 && priority.violations.length === 0,
      `${label}: at fit, no district is unlabelled while a smaller district it touches is labelled`,
      JSON.stringify(priority && { ...priority, violations: priority.violations.slice(0, 8) }));
    let zoomClicks = 0;
    for (const level of [{ name: "fit", clicks: 0 }, { name: "zoom-in-2", clicks: 2 }, { name: "zoom-in-4", clicks: 4 }]) {
      // Settled per click (#205): a click mid-glide compounds from an
      // intermediate camera, so back-to-back clicks frame the map differently
      // from run to run.
      await zoomInSettled(page, level.clicks - zoomClicks);
      zoomClicks = level.clicks;
      const subtitles = await orphanSubtitles();
      report(!!subtitles && subtitles.orphans.length === 0,
        `${label}: no "N files" subtitle is drawn without its district name at ${level.name}`,
        JSON.stringify(subtitles));
      const edges = await edgeState();
      report(!!edges && edges.cardOverlapCount === 0,
        `${label}: no map label overlaps a symbol-card tab or symbol label at ${level.name}`,
        JSON.stringify(edges && { cards: edges.cards, cardOverlaps: edges.cardOverlaps, cardOverlapCount: edges.cardOverlapCount }));
      report(!!edges && edges.clippedCount === 0,
        `${label}: no map label or card tab is clipped by the map's edge at ${level.name}`,
        JSON.stringify(edges && { clipped: edges.clipped, clippedCount: edges.clippedCount }));
      report(!!edges && edges.tabsUnderChromeCount === 0,
        `${label}: no symbol-card tab sits under the floating chrome at ${level.name}`,
        JSON.stringify(edges && { tabsUnderChrome: edges.tabsUnderChrome, tabsUnderChromeCount: edges.tabsUnderChromeCount }));
      report(!!edges && edges.symbolClippedCount === 0,
        `${label}: no symbol name inside a card is clipped by the map's edge at ${level.name}`,
        JSON.stringify(edges && { symbolClipped: edges.symbolClipped, symbolClippedCount: edges.symbolClippedCount }));
      report(!!edges && edges.symbolUnderChromeCount === 0,
        `${label}: no symbol name inside a card sits under the floating chrome at ${level.name}`,
        JSON.stringify(edges && { symbolUnderChrome: edges.symbolUnderChrome, symbolUnderChromeCount: edges.symbolUnderChromeCount }));
      report(!!edges && edges.tabsOnHubCount === 0,
        `${label}: no symbol-card tab overlaps a hub ring at ${level.name}`,
        JSON.stringify(edges && { markerCount: edges.markerCount, tabsOnHub: edges.tabsOnHub, tabsOnHubCount: edges.tabsOnHubCount }));
      report(!!edges && edges.symbolOnHubCount === 0,
        `${label}: no symbol name inside a card overlaps a hub ring at ${level.name}`,
        JSON.stringify(edges && { markerCount: edges.markerCount, symbolOnHub: edges.symbolOnHub, symbolOnHubCount: edges.symbolOnHubCount }));
      // The rule drops a name that does not fit; it must not drop every name.
      if (slug === "django/django" && level.name === "zoom-in-4") {
        report(!!edges && edges.symbolLabelCount > 0,
          `${label}: symbol names that fit are still drawn at ${level.name}`,
          JSON.stringify(edges && { symbolLabelCount: edges.symbolLabelCount }));
      }
    }
    await context.close();
  }
}

// Named mainland districts at fit, per map and profile: the counts CI measured
// on this fixture set once phone names could take a nearby anchor (run
// 36559780329; main named 8 and 11 of dify's 19, several drawn over hub rings
// and each other). Renders are deterministic, so a drop is a regression,
// not noise. Widening a district-name search raises these; lowering one needs
// a reason.
const PHONE_NAMED_MAINLAND_FLOOR = {
  "django/django": { phone: 6, landscape: 10 },
  "langgenius/dify": { phone: 6, landscape: 10 },
};

// Issue #214 (owner, 2026-09-29): on compact map boxes at fit, hub rings are
// capped per district by on-screen size, so the ring count at fit has a
// ceiling. Before #214 the top 12 hubs were exempt from every cap and fit drew
// 40 rings on dify and 16 on django; CI measured 17 and 8 after (run
// 36575519400).
const PHONE_HUB_RING_CEILING_AT_FIT = {
  "django/django": { phone: 8, landscape: 8 },
  "langgenius/dify": { phone: 17, landscape: 17 },
};

/** Issue #212: the phone shells use the same chrome and hub priority and
 * clipped-label rule as desktop, while keeping their compact label styling. */
async function checkPhoneLabelRules(browser, base) {
  const profiles = [
    { name: "phone", viewport: { width: 390, height: 844 } },
    { name: "landscape", viewport: { width: 844, height: 390 } },
  ];
  const chromeSelector = "[data-search-pill], [data-control-column], [data-phone-sheet], [data-side-sheet]";
  for (const profile of profiles) {
    for (const slug of MAPS) {
      const label = `phone label rules (${slug}) / ${profile.name} ${profile.viewport.width}x${profile.viewport.height}`;
      console.log(`\n${label}`);
      const context = await browser.newContext({
        viewport: profile.viewport,
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 2,
        colorScheme: "light",
      });
      const page = await context.newPage();
      const doc = await (await context.request.get(`${base}/maps/${slug}.json`)).json();

      const isMainland = (id) => doc.districts[id].class !== "island" && doc.districts[id].class !== "unconnected";
      const mainlandIds = Object.keys(doc.districts).filter(isMainland);
      const labelsState = () => page.evaluate(({ names, chromeSelector, mainlandIds }) => {
        const svg = document.querySelector("svg.map-svg");
        if (!svg) return null;
        const map = svg.getBoundingClientRect();
        const EPS = 0.5;
        const toScreen = (x, y, width, height) => {
          const matrix = svg.getScreenCTM();
          if (!matrix) return null;
          const point = svg.createSVGPoint();
          point.x = x; point.y = y;
          const a = point.matrixTransform(matrix);
          point.x = x + width; point.y = y + height;
          const b = point.matrixTransform(matrix);
          return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
        };
        const reservedBox = (text) => {
          const width = Number(text.getAttribute("data-label-box"));
          const height = Number(text.getAttribute("font-size")) * 1.25;
          const anchor = text.getAttribute("text-anchor") ?? "start";
          const textX = Number(text.getAttribute("x"));
          if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
          const x = anchor === "middle" ? textX - width / 2 : anchor === "end" ? textX - width : textX;
          return toScreen(x, Number(text.getAttribute("y")) - height, width, height);
        };
        const mapLabels = [...svg.querySelectorAll("text[data-label-box]:not([data-symbol-card-label])")]
          .map((text) => ({ text: text.textContent ?? "", box: reservedBox(text) }))
          .filter(({ box }) => !!box);
        const tabs = [...svg.querySelectorAll("text[data-symbol-card-label]")].map((text) => {
          const rect = text.previousElementSibling;
          const r = (rect && rect.tagName.toLowerCase() === "rect" ? rect : text).getBoundingClientRect();
          return { text: text.textContent ?? "", box: { x: r.left, y: r.top, right: r.right, bottom: r.bottom } };
        });
        const symbolLabels = [...svg.querySelectorAll("text[data-label-for]")].map((text) => {
          const fs = Number(text.getAttribute("font-size"));
          const width = (text.textContent ?? "").length * fs * 0.62;
          return { text: text.textContent ?? "", box: toScreen(Number(text.getAttribute("x")) - width / 2 - 2, Number(text.getAttribute("y")) - fs * 0.85, width + 4, fs * 1.3) };
        }).filter(({ box }) => !!box);
        const allLabels = [...mapLabels, ...tabs, ...symbolLabels];
        const overlaps = (a, b) => a.x < b.right - EPS && a.right > b.x + EPS && a.y < b.bottom - EPS && a.bottom > b.y + EPS;
        const markers = [...svg.querySelectorAll("circle[data-hub-ring]")].map((el) => {
          const r = el.getBoundingClientRect();
          return { id: el.getAttribute("data-hub-ring"), x: r.left, y: r.top, right: r.right, bottom: r.bottom };
        });
        const markerOverlaps = [];
        for (const labelBox of allLabels) for (const marker of markers) {
          if (overlaps(labelBox.box, marker)) markerOverlaps.push(`${labelBox.text}@hub:${marker.id}`);
        }
        const chrome = [...document.querySelectorAll(chromeSelector)]
          .filter((el) => {
            const style = getComputedStyle(el);
            return style.display !== "none" && style.visibility !== "hidden" && el.getAttribute("aria-hidden") !== "true";
          })
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { x: r.left, y: r.top, right: r.right, bottom: r.bottom };
          });
        const chromeOverlaps = [];
        for (const labelBox of allLabels) for (const chromeBox of chrome) {
          if (overlaps(labelBox.box, chromeBox)) chromeOverlaps.push(labelBox.text);
        }
        const clipped = allLabels.filter(({ box }) =>
          box.x < map.left - EPS || box.right > map.right + EPS || box.y < map.top - EPS || box.bottom > map.bottom + EPS)
          .map(({ text }) => text);
        const districtNames = [...svg.querySelectorAll('text[data-k^="d:"]')].filter((text) => {
          const id = text.getAttribute("data-k").slice(2);
          return text.textContent === names[id];
        });
        const namedIds = new Set(districtNames.map((text) => text.getAttribute("data-k").slice(2)));
        return {
          namedMainland: mainlandIds.filter((id) => namedIds.has(id)).length,
          namedIds: [...namedIds],
          markerCount: markers.length,
          hubRingCount: svg.querySelectorAll("circle[data-hub-ring]").length,
          markerOverlaps: markerOverlaps.slice(0, 8),
          markerOverlapCount: markerOverlaps.length,
          chromeCount: chrome.length,
          chromeOverlaps: chromeOverlaps.slice(0, 8),
          chromeOverlapCount: chromeOverlaps.length,
          clipped: clipped.slice(0, 8),
          clippedCount: clipped.length,
          districtLabelCount: districtNames.length,
          mapLabelCount: mapLabels.length,
        };
      }, { names: doc.names, chromeSelector, mainlandIds });

      await page.goto(`${base}/${slug}`, { waitUntil: "domcontentloaded" });
      await page.locator("svg.map-svg text[data-label-box]").first().waitFor({ timeout: 30_000 });
      await page.waitForTimeout(300);
      const detent = await page.locator("[data-phone-sheet]").getAttribute("data-detent");
      report(detent === "peek", `${label}: phone sheet starts at its default Peek detent`, String(detent));

      await page.locator('button[aria-label="Fit map"]').click();
      await settleCamera(page);
      const fit = await labelsState();
      // Round 3: "at least one" let the phone overview name 2 of 12 mainland
      // districts and still pass.
      const floor = PHONE_NAMED_MAINLAND_FLOOR[slug][profile.name];
      report(!!fit && fit.namedMainland >= floor,
        `${label}: ${fit?.namedMainland} of ${mainlandIds.length} mainland districts named at fit (floor ${floor})`,
        JSON.stringify(fit && { namedMainland: fit.namedMainland, mainland: mainlandIds.length, floor, hubRings: fit.hubRingCount }));
      const ringCeiling = PHONE_HUB_RING_CEILING_AT_FIT[slug][profile.name];
      report(!!fit && fit.hubRingCount >= 1 && fit.hubRingCount <= ringCeiling,
        `${label}: hub rings at fit are capped per district (at most ${ringCeiling}, at least 1)`,
        JSON.stringify(fit && { hubRings: fit.hubRingCount, ceiling: ringCeiling }));

      for (const level of [{ name: "fit", clicks: 0 }, { name: "zoom-in-2", clicks: 2 }]) {
        if (level.clicks) await zoomInSettled(page, level.clicks);
        const result = await labelsState();
        console.log(`  (info) ${level.name}: ${result?.hubRingCount} hub rings, ${result?.namedMainland} of ${mainlandIds.length} mainland districts named`);
        report(!!result && result.markerOverlapCount === 0,
          `${label}: district, hub and neighbourhood labels avoid hub rings at ${level.name}`,
          JSON.stringify(result && { markerCount: result.markerCount, overlaps: result.markerOverlaps, overlapCount: result.markerOverlapCount }));
        report(!!result && result.chromeOverlapCount === 0,
          `${label}: labels avoid phone chrome at ${level.name}`,
          JSON.stringify(result && { chromeCount: result.chromeCount, overlaps: result.chromeOverlaps, overlapCount: result.chromeOverlapCount }));
        report(!!result && result.clippedCount === 0,
          `${label}: no map or symbol-card label is clipped by the map edge at ${level.name}`,
          JSON.stringify(result && { clipped: result.clipped, clippedCount: result.clippedCount }));
      }
      // Round 3: the selected district's own name is placed first, so it is on
      // the map whatever else competes for the room (docs/UX.md 7d).
      const biggest = mainlandIds.reduce((best, id) => (doc.districts[id].size > doc.districts[best].size ? id : best), mainlandIds[0]);
      // dify's workflow district is the hard case: a 900-file district whose
      // name is far wider than its outline at fit, beside hub rings.
      const workflowFile = doc.F.findIndex((path) => path === "web/app/components/workflow/types.ts");
      const targets = [{ id: biggest, why: "largest" }];
      if (workflowFile >= 0 && String(doc.N[workflowFile][0]) !== biggest) targets.push({ id: String(doc.N[workflowFile][0]), why: "workflow" });
      for (const { id, why } of targets) {
        await page.goto(`${base}/${slug}?d=${id}`, { waitUntil: "domcontentloaded" });
        await page.locator('button[aria-label="Zoom to district"]').waitFor({ timeout: 30_000 });
        await settleCamera(page);
        await page.waitForTimeout(700);
        const selected = await labelsState();
        report(!!selected && selected.namedIds.includes(id),
          `${label}: the selected district's own name is drawn (${why}, d=${id}, ${doc.names[id]})`,
          JSON.stringify(selected && { named: selected.namedIds.length, selected: id }));
        report(!!selected && selected.markerOverlapCount === 0 && selected.chromeOverlapCount === 0 && selected.clippedCount === 0,
          `${label}: with the ${why} district selected, labels avoid hub rings and the settled sheet, and none is clipped`,
          JSON.stringify(selected && { marker: selected.markerOverlaps, chrome: selected.chromeOverlaps, clipped: selected.clipped }));
      }
      await context.close();
    }
  }
}

/** Issue #205: the same map, driven by the same steps, must end in the same
 * camera whatever the colour scheme -- the light and dark label-placement
 * frames in screenshots.mjs are only comparable if it does. The camera is not
 * in the DOM once glide() has painted (paint() bakes it into the geometry and
 * drops the <g> transform), so the signature is what the camera puts on
 * screen: every district polygon's box (camera-settle.mjs's cameraBoxes).
 * Several fresh contexts per scheme, so an intermittent difference has more
 * than one chance to show. Each zoom step settles first (zoomInSettled): the
 * unsettled version of this check failed on CI, see #205. */
async function checkDesktopZoomCameraAgreement(browser, base) {
  const REPEATS = 3;
  for (const slug of MAPS) {
    const label = `desktop zoom camera agrees across colour schemes (${slug}) / 1440x900`;
    console.log(`\n${label}`);
    const runs = [];
    for (const colorScheme of ["light", "dark"]) {
      for (let attempt = 0; attempt < REPEATS; attempt++) {
        const context = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          isMobile: false,
          hasTouch: false,
          deviceScaleFactor: 1,
          colorScheme,
        });
        const page = await context.newPage();
        await page.goto(`${base}/${slug}`, { waitUntil: "domcontentloaded" });
        await page.locator("svg.map-svg text[data-label-box]").first().waitFor({ timeout: 30_000 });
        await page.locator("[data-desktop-overview]").waitFor({ timeout: 15_000 });
        await page.waitForTimeout(500);
        let zoomClicks = 0;
        for (const step of [2, 4]) {
          await zoomInSettled(page, step - zoomClicks);
          zoomClicks = step;
          const boxes = await cameraBoxes(page);
          runs.push({ colorScheme, attempt, step, boxes, signature: JSON.stringify(boxes) });
        }
        await context.close();
      }
    }
    for (const step of [2, 4]) {
      const at = runs.filter((run) => run.step === step);
      const ref = at[0];
      report(ref.boxes.length > 0, `${label}: district polygons are on screen at zoom-in-${step} (setup)`, String(ref.boxes.length));
      const off = at.filter((run) => run.signature !== ref.signature).map((run) => {
        const i = run.boxes.findIndex((b, j) => JSON.stringify(b) !== JSON.stringify(ref.boxes[j]));
        const b = run.boxes[i];
        const r = ref.boxes[i];
        return `${run.colorScheme}#${run.attempt}: ${run.boxes.length} polygons vs ${ref.boxes.length}` +
          (b && r ? `, first differs ${b[0]} dx=${(b[1] - r[1]).toFixed(1)} dy=${(b[2] - r[2]).toFixed(1)} dw=${(b[3] - r[3]).toFixed(1)}` : "");
      });
      report(off.length === 0,
        `${label}: every light and dark run ends at the same camera at zoom-in-${step}`,
        `${ref.colorScheme}#${ref.attempt} is the reference; ${off.join("; ")}`);
    }
  }
}

// 9(f): derive an old map without footprints from the current pinned fixture.
// Legacy support must stay covered when every committed map has modern fields.
async function checkLegacyMapWithoutFootprints(browser, base) {
  const label = "map without P still renders dots (encode/httpx) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const doc = await (await context.request.get(`${base}/maps/encode/httpx.json`)).json();
  for (const key of ["P", "C", "coverage", "footprint_centroids", "file_neighbourhoods", "neighbourhoods", "D"]) {
    delete doc[key];
  }
  await page.route("**/maps/encode/httpx.json", (route) => route.fulfill({ json: doc }));
  report(!doc.P, `${label}: derived legacy fixture has no P (setup)`, JSON.stringify(Object.keys(doc)));
  await page.goto(`${base}/encode/httpx`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  const info = await page.evaluate(() => ({
    dots: document.querySelectorAll('svg.map-svg circle.hit[data-k^="f:"]').length,
    footprintPaths: document.querySelectorAll('svg.map-svg path.hit[data-k^="f:"]').length,
  }));
  report(info.dots > 0 && info.footprintPaths === 0, `${label}: files render as dot circles, not footprint polygons`, JSON.stringify(info));
  await context.close();
}

// ---------------------------------------------------------------------------
// Issue #82 C2: symbol cards inside file footprints, rolled-up references,
// outline tree. Every target below is picked DYNAMICALLY at runtime from the
// district-0 symbols fixture the CI workflow unpacks
// (web/check-fixtures/langgenius__dify.symbols.tar.gz -> public/maps/
// langgenius/dify.symbols/0.json) -- never hardcoded indices, and never
// computed by a local script outside this Playwright run (CLAUDE.md's
// no-heavy-local-analysis rule: the corpus-scale computation happens on the
// CI runner, inside the browser context that already fetched the file for
// its own purposes, the same way every other dynamic pick in this script
// already works, e.g. checkNeighbourhoodLabelsAtDeeperZoom's workflowFile).
// ---------------------------------------------------------------------------

async function loadDifySymbolsFixture(context, base) {
  const mapDoc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  const symbols = await (await context.request.get(`${base}/maps/langgenius/dify.symbols/0.json`)).json();
  return { mapDoc, symbols };
}

// CI review finding (issue #82 C2): docs/API.md says a district's symbols
// response includes "both endpoint rows" of every crossing edge, so
// `symbols.symbols` carries a handful of FOREIGN symbols too -- the far end
// of an edge whose own file sits in some OTHER, unbundled district. Picking
// one of those as a test target (a real risk when ranking by a single
// symbol's own code_lines/member count, which a lone foreign stub can win
// outright) sends the check to a file whose district was never fetched, so
// nothing about it ever decodes or renders -- indistinguishable from "the
// card never rendered" until you check `symbols.files` (this district's
// actual member files) specifically. Every picker below filters to it.
function memberFileSet(symbols) {
  return new Set(symbols.files);
}

// The file whose SINGLE LARGEST symbol has the most code_lines in the
// bundled district -- large enough that its footprint reads on screen and
// its cards are worth painting.
//
// CARD_MIN_PX follow-up (issue #82): this used to rank by raw symbol COUNT
// ("the file with the most symbols"), which was a safe proxy for "some card
// renders" back when every card rendered regardless of size. Under the
// min-size gate a file can have many symbols and still have every one of
// them individually too small to draw -- symbol_cards.rs's mass-based
// allocation splits the file's footprint area across all of them, so more
// symbols means a SMALLER average share, not a bigger one. Ranking by the
// single biggest member's code_lines instead targets what every check
// using this picker actually needs: a card guaranteed a big enough share of
// the file's mass to clear CARD_MIN_PX at the file's own fit zoom. `count`
// (total member symbols) is kept for the (info) log lines that already
// print it.
function pickBigFileTarget(symbols) {
  const members = memberFileSet(symbols);
  const counts = new Map();
  const maxCodeLines = new Map();
  for (const row of symbols.symbols) {
    if (!members.has(row[0])) continue;
    counts.set(row[0], (counts.get(row[0]) ?? 0) + 1);
    maxCodeLines.set(row[0], Math.max(maxCodeLines.get(row[0]) ?? -1, row[6]));
  }
  let file = null;
  let best = -1;
  for (const [f, n] of maxCodeLines) {
    if (n > best) {
      file = f;
      best = n;
    }
  }
  return { file, count: file == null ? -1 : counts.get(file), maxCodeLines: best };
}

// Every class (kind 0) with at least one member, sampled STRATIFIED across
// the full CODE-LINES (row[6]) distribution -- the pair
// checkClassExpandsAtShortSide and checkCardTapSelectsSymbolAndBreadcrumb
// need one whose card actually has room to grow past 110px within the zoom
// range Playwright's clampK caps at (fitScale()*40), AND whose card
// actually rendered at all.
//
// CI review finding (issue #82 C2): the top 6 candidates by code_lines --
// six DIFFERENT classes, six different files, all confirmed genuine
// district-0 members with a drawn footprint and no console/page error --
// ALL showed "class card never rendered at all", while OTHER cards for
// those same files rendered fine (checked directly: "any hs: card for this
// file"). Every top candidate was large: 900-1700+ code lines, 21-61
// members. That pattern -- consistently the biggest classes, never a
// smaller one -- is the signature of a SIZE-dependent gap somewhere between
// the full symbols document (where src/symbols.rs's own attach() has a
// hard build-time invariant, `ensure!(cards.rings[i].is_some())`, for every
// eligible symbol) and this per-district slice, not a general "classes
// never get cards" bug (plenty of smaller top-level items already render
// fine in other C2 checks) and not a test-target-selection bug (already
// ruled out foreign symbols and unbundled districts). Diagnosing that gap
// further needs the Rust build this machine cannot run (CLAUDE.md: no
// cargo) -- out of scope for this viewer PR. Sampling stratified across
// the WHOLE size distribution (not just the top) is the fix on this side:
// it still prefers big classes first (more likely to clear 110px) but
// keeps trying smaller ones instead of exhausting a run of six all drawn
// from the exact size bracket the gap seems to live in.
//
// Ranking by code_lines rather than member count: an earlier version of
// this picker ranked by MEMBER COUNT, which found a class with 61 members
// that never reached 110px even at max zoom -- many members can still be a
// small class by AREA if most of them are one-line stubs (property
// overrides, trivial getters), common in data-model-style classes. A
// card's allocated area follows "mass" (own code lines + descendants' code
// lines -- see src/symbol_cards.rs's own `mass()`), which code_lines (a
// span-inclusive count, so it already sums a class's own lines and every
// descendant's) tracks far more directly than a raw member count does.
function pickExpandableClasses(symbols, limit = 10) {
  const members = memberFileSet(symbols);
  const si = symbols.symbol_indices;
  const childCount = new Map();
  symbols.symbols.forEach((row) => {
    if (row[5] >= 0) childCount.set(row[5], (childCount.get(row[5]) ?? 0) + 1);
  });
  const candidates = [];
  symbols.symbols.forEach((row, local) => {
    if (row[2] !== 0) return;
    if (!members.has(row[0])) return; // CI review finding: exclude foreign (crossing-edge) symbols -- see memberFileSet
    const global = si[local];
    const memberCount = childCount.get(global) ?? 0;
    if (memberCount === 0) return;
    candidates.push({ classGlobal: global, classLocal: local, memberCount, codeLines: row[6] });
  });
  candidates.sort((a, b) => b.codeLines - a.codeLines);
  // Stratified sample: the top 3 by size, then spread the rest across
  // percentiles of what's left (90th down to 5th) so a size-dependent gap
  // shows up as a pattern across the (info) lines instead of exhausting the
  // whole budget inside one size bracket.
  const picked = candidates.slice(0, Math.min(3, limit));
  const rest = candidates.slice(picked.length);
  const fractions = [0.9, 0.75, 0.6, 0.45, 0.3, 0.15, 0.05];
  for (const f of fractions) {
    if (picked.length >= limit || rest.length === 0) break;
    const idx = Math.min(rest.length - 1, Math.floor(f * rest.length));
    picked.push(rest[idx]);
  }
  return picked.slice(0, limit).map((c) => {
    // The biggest member by code_lines, not just the first found -- the same
    // "give the test the best shot at a visible result" reasoning as the
    // class ranking itself.
    let childGlobal = null;
    let childName = null;
    let childCodeLines = -1;
    symbols.symbols.forEach((row, local) => {
      if (row[5] !== c.classGlobal) return;
      if (row[6] > childCodeLines) {
        childCodeLines = row[6];
        childGlobal = si[local];
        childName = row[1];
      }
    });
    return {
      classGlobal: c.classGlobal,
      file: symbols.symbols[c.classLocal][0],
      className: symbols.symbols[c.classLocal][1],
      memberCount: c.memberCount,
      codeLines: c.codeLines,
      childGlobal,
      childName,
    };
  });
}

// The symbol with the largest combined in+out edge weight in the bundled
// district -- guaranteed to have SOME reference lines to check endpoints on.
// Restricted to real member files (memberFileSet) for the same reason
// pickBigFileTarget/pickExpandableClasses are: the symbol being SELECTED
// here has to be one whose own file's district is the one actually bundled,
// or nothing about it ever decodes.
function pickReferenceTarget(symbols) {
  const members = memberFileSet(symbols);
  const si = symbols.symbol_indices;
  const localByGlobal = new Map(si.map((g, local) => [g, local]));
  const weight = new Map();
  for (const [s, t, n] of symbols.edges) {
    weight.set(s, (weight.get(s) ?? 0) + n);
    weight.set(t, (weight.get(t) ?? 0) + n);
  }
  let best = null;
  let bestN = -1;
  for (const [g, n] of weight) {
    const local = localByGlobal.get(g);
    if (local == null) continue;
    if (!members.has(symbols.symbols[local][0])) continue;
    if (n > bestN) {
      best = g;
      bestN = n;
    }
  }
  if (best == null) return null;
  const local = localByGlobal.get(best);
  return { global: best, file: symbols.symbols[local][0], weight: bestN };
}

// #103 build item "Checks": a class with an IN-REPO base, found at runtime
// from the loaded district data -- the `kinds` legend's own "extends" index
// (never hardcoded: src/schema.rs's symbol_edge_kinds() order is a
// convention, not a contract this script should assume), restricted to a
// real member class (memberFileSet, same reasoning as pickReferenceTarget)
// so the class itself is guaranteed to decode and render. An edge only
// exists once the base resolved to a span in this same build (src/
// symbols.rs's resolve()), so the base end is necessarily in-repo too --
// there is no separate "found an unresolved base" case to filter out.
function pickInheritanceTarget(symbols) {
  const extendsIdx = symbols.kinds ? symbols.kinds.indexOf("extends") : -1;
  if (extendsIdx < 0) return null;
  const members = memberFileSet(symbols);
  const si = symbols.symbol_indices;
  const localByGlobal = new Map(si.map((g, local) => [g, local]));
  for (const [source, target, , kind] of symbols.edges) {
    if (kind !== extendsIdx) continue;
    const sourceLocal = localByGlobal.get(source);
    const targetLocal = localByGlobal.get(target);
    if (sourceLocal == null || targetLocal == null) continue;
    if (!members.has(symbols.symbols[sourceLocal][0])) continue;
    return {
      classGlobal: source,
      file: symbols.symbols[sourceLocal][0],
      className: symbols.symbols[sourceLocal][1],
      baseGlobal: target,
      baseName: symbols.symbols[targetLocal][1],
    };
  }
  return null;
}

// 9(a): the overview silhouette (D1's whole reason for existing, finding 27)
// must survive -- no card anywhere with nothing selected at fit zoom.
async function checkNoCardsAtFitZoom(browser, base, profile) {
  const label = `no symbol cards at fit zoom (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(900);
  const cardCount = await page.locator('svg.map-svg [data-k^="hs:"]').count();
  report(cardCount === 0, `${label}: no cards drawn with nothing selected at the opening fit`, `count=${cardCount}`);
  await context.close();
}

// 9(b): selecting a symbol-bearing file (always gate-eligible regardless of
// on-screen size -- symbolCards.ts's fileCrossesSymbolGate) fetches its
// district's symbols and draws its cards.
//
// CARD_MIN_PX follow-up (issue #82 round 2/3): a card is no longer drawn
// just because its FILE cleared the 40px gate -- it also needs its own
// label to win a spot, or a drawn child, or an exception. A file with many
// symbols (107, for the real fixture's biggest-single-member pick) can
// still have every one of them individually too small to letter at the
// file's own plain fit zoom, even for the single biggest one -- CI caught
// exactly this (cardCount=0) once cards stopped drawing unconditionally.
// A modest zoom-in after selecting (same ~1.6^6 wheel-in the deep-zoom
// checks already use) gives every symbol in the file more room without
// changing what this check is actually testing (that selecting the file
// fetches its district's symbols and decodes them at all -- the file-level
// 40px override was never about any INDIVIDUAL symbol's own size).
async function checkCardsAppearAtSymbolGate(browser, base) {
  const label = "cards appear once a file is selected (dify) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const { mapDoc, symbols } = await loadDifySymbolsFixture(context, base);
  const target = pickBigFileTarget(symbols);
  if (target.file == null) {
    report(false, `${label}: setup`, "no file with symbols found in the bundled district");
    await context.close();
    return;
  }
  const path = mapDoc.F[target.file];
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(900);
  const fileBox = await page.locator(`svg.map-svg .hit[data-k="f:${target.file}"]`).first().boundingBox({ timeout: 2000 }).catch(() => null);
  const cx = fileBox ? fileBox.x + fileBox.width / 2 : 1200 * 0.5;
  const cy = fileBox ? fileBox.y + fileBox.height / 2 : 800 * 0.5;
  await page.mouse.move(cx, cy);
  for (let i = 0; i < 9; i++) {
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(650); // glide()/settle
  const cardCount = await page.locator('svg.map-svg [data-k^="hs:"]').count();
  report(cardCount > 0, `${label}: selecting a symbol-bearing file draws its cards`, `file=${path} symbols=${target.count} cards=${cardCount}`);
  await context.close();
}

// CI review finding (issue #82 C2), and why these two checks build their OWN
// synthetic symbols response instead of picking a class from the real
// fixture: every real top-level class WITH AT LEAST ONE MEMBER in the
// bundled district -- 10 of them tried, stratified across the entire
// code_lines distribution from 6 lines/1 member to 1705 lines/61 members --
// showed "class card never rendered at all", confirmed NOT a size effect,
// NOT a foreign/unbundled-district symbol (memberFileSet already excludes
// those), NOT a thrown exception (page.on("console"/"pageerror") caught
// nothing but the routine no-service-running 502 on /api/healthz every
// check gets), and NOT a whole-file failure (other cards for the same file
// render fine). src/symbols.rs's own attach() has a build-time invariant
// (`ensure!(cards.rings[i].is_some())`) for every eligible symbol in the
// FULL symbols document, so if a class's own ring is genuinely missing
// here, the gap is specific to how the per-district slice
// (`SymbolsDocument::district()`) was produced for this fixture, at a
// layer this machine cannot rebuild without cargo (CLAUDE.md: no cargo, no
// local Rust builds) -- filed as a data/pipeline question, out of scope for
// this viewer-only PR to chase further.
//
// What CAN still be verified from here, deterministically, is the VIEWER'S
// OWN expand logic -- MapRenderer.drawSymbolCardsPass's isClassExpanded gate
// and the resulting card-tap/breadcrumb behaviour -- by intercepting the
// district's own JSON with hand-built rows and rings that are GUARANTEED
// present and valid, the same page.route() technique
// checkFolderWinsFileCollision already uses elsewhere in this file. This
// tests exactly the code this PR owns, independent of the real corpus
// data's completeness.
function encodeRectRing([x0, y0, x1, y1]) {
  const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const out = [];
  let px = 0, py = 0;
  for (const [x, y] of pts) {
    const cx = Math.round(x * 1e11);
    const cy = Math.round(y * 1e11);
    out.push(cx - px, cy - py);
    px = cx;
    py = cy;
  }
  return out;
}

// Synthetic class (global 9_000_000) + method (9_000_001) CENTRED on a REAL
// district-0 file's own footprint centroid, but sized several times that
// footprint's own extent (not clipped to it) -- guarantees the class card
// clears the 110px expand gate within the zoom loop's budget regardless of
// how small this particular file happens to be on screen, since a card
// confined to the file's real (possibly tiny) footprint would otherwise
// make this test depend on picking a big-enough file, exactly the kind of
// data-dependent flakiness the synthetic approach exists to avoid. The
// method occupies the bottom 35% of the class's box.
function buildSyntheticClassResponse(mapDoc, fileIndex, multiplier) {
  const poly = mapDoc.P[String(fileIndex)];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of poly) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  const centreX = (x0 + x1) / 2, centreY = (y0 + y1) / 2;
  const halfW = Math.max((x1 - x0), 1e-9) * (multiplier / 2), halfH = Math.max((y1 - y0), 1e-9) * (multiplier / 2);
  const cx0 = centreX - halfW, cx1 = centreX + halfW;
  const cy0 = centreY - halfH, cy1 = centreY + halfH;
  const mx0 = cx0, mx1 = cx1, my0 = cy0 + (cy1 - cy0) * 0.65, my1 = cy1;
  const classGlobal = 9_000_000;
  const childGlobal = 9_000_001;
  // CARD_MIN_PX round 2 (issue #82 follow-up): a card's own draw
  // eligibility now depends on whether its LABEL fits its box
  // (labelFitsBox), not just a fixed pixel floor -- and this class is
  // deliberately sized to START small (comfortably under the 110px expand
  // gate, ~80px on its own LONG side, so its short side can be
  // considerably less for anything but a near-square file footprint). A
  // long name ("SyntheticClass"/"synthetic_method", the original names
  // here) risked failing labelFitsBox at that size well before the test
  // ever got to exercise the 110px expand behaviour it's actually testing
  // -- short names keep this test about THAT gate, not this one.
  const className = "Cx";
  const childName = "mx";
  const json = {
    district: 0,
    files: [fileIndex],
    symbol_indices: [classGlobal, childGlobal],
    symbols: [
      [fileIndex, className, 0, 1, 200, -1, 150],
      [fileIndex, childName, 2, 50, 60, classGlobal, 8],
    ],
    edges: [],
    module_code_lines: {},
    symbol_rings: [[encodeRectRing([cx0, cy0, cx1, cy1])], [encodeRectRing([mx0, my0, mx1, my1])]],
    module_rings: {},
    header_rings: {},
  };
  return { json, classGlobal, childGlobal, className, childName };
}

// Measures the file's OWN on-screen size at the opening fit (before any
// symbols route is active -- a plain, unmocked navigation), then picks a
// synthetic-class multiplier so the class's LONG side starts comfortably
// under 110px (~80px -- CARD_MIN_PX round 2, issue #82 follow-up: bumped up
// from an original 50px for headroom under labelFitsBox, since the class's
// SHORT side -- what the 110px expand gate and labelFitsBox's area both
// actually key off -- can be considerably less than the long side for a
// non-square file footprint) and clears 110px comfortably (~2000px) at
// clampK's 40x zoom ceiling. Decouples
// checkClassExpandsAtShortSide/checkCardTapSelectsSymbolAndBreadcrumb from
// how big this PARTICULAR file happens to be on screen -- a fixed
// multiplier would either start already-expanded (a big file) or never
// reach 110px even at max zoom (a tiny one).
async function pickSyntheticMultiplier(page, base, path, fileIndex) {
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(900);
  const fileBox = await page.locator(`svg.map-svg .hit[data-k="f:${fileIndex}"]`).first().boundingBox({ timeout: 2000 }).catch(() => null);
  const fileWidthPx = Math.max(fileBox ? Math.max(fileBox.width, fileBox.height) : 0, 0.1);
  return Math.max(2, 80 / fileWidthPx);
}

// 9(c): a class expands (shows a member's own card) once its short side
// clears 110px -- checked behaviourally (a known child's data-k appears),
// not by reading back the 110px number itself.
async function checkClassExpandsAtShortSide(browser, base) {
  const label = "a class expands past 110px (dify) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
  page.on("pageerror", (err) => consoleErrors.push(`pageerror: ${err.message}`));
  const { mapDoc, symbols } = await loadDifySymbolsFixture(context, base);
  const bigFile = pickBigFileTarget(symbols);
  if (bigFile.file == null) {
    report(false, `${label}: setup`, "no member file found in the bundled district");
    await context.close();
    return;
  }
  const path = mapDoc.F[bigFile.file];
  const multiplier = await pickSyntheticMultiplier(page, base, path, bigFile.file);
  const { json, classGlobal, childGlobal, className, childName } = buildSyntheticClassResponse(mapDoc, bigFile.file, multiplier);
  let routeHit = 0;
  const cards = Promise.withResolvers();
  await page.route("**/maps/langgenius/dify.symbols/0.json", async (route) => {
    routeHit++;
    await cards.promise;
    await route.fulfill({ json });
  });
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}`, { waitUntil: "domcontentloaded" });
  const outline = await page.waitForSelector("svg.map-svg [data-district-outlines] path.hit");
  const footprint = await page.waitForSelector(`svg.map-svg path.hit[data-k="f:${bigFile.file}"]`);
  cards.resolve();
  const classKey = `hs:${classGlobal}`;
  const childKey = `hs:${childGlobal}`;
  const classBoxAtFit = await page.locator(`svg.map-svg [data-k="${classKey}"]`).first().boundingBox({ timeout: 2000 }).catch(() => null);
  const retainedGeometry = await outline.evaluate(node => node.isConnected) && await footprint.evaluate(node => node.isConnected);
  report(classBoxAtFit != null && retainedGeometry, `${label}: symbol arrival keeps the district outline and file footprint nodes`, `routeHit=${routeHit}`);
  const initiallyCollapsed = (await page.locator(`svg.map-svg [data-k="${childKey}"]`).count()) === 0;
  console.log(`  (info) multiplier=${multiplier.toFixed(2)} routeHit=${routeHit} classBoxAtFit=${classBoxAtFit ? `${Math.round(classBoxAtFit.width)}x${Math.round(classBoxAtFit.height)}` : "MISSING"} consoleErrors=${consoleErrors.length ? JSON.stringify(consoleErrors.slice(0, 5)) : "none"}`);
  report(initiallyCollapsed, `${label}: the class starts collapsed (no member card) before zooming in`, `class=${className} member=${childName}`);
  // CI review finding: zoom toward the class's OWN current on-screen centre,
  // not a fixed viewport point -- panTo() is a no-op when its target is
  // already inside the fit-framed view (issue #82 A1: "selecting never
  // moves the map"), which it always is on a fresh load, so the selected
  // file is NOT guaranteed to sit at the viewport centre. Zooming toward an
  // unrelated fixed point drifts the target away from it as k grows
  // (wheel() keeps the world point under THAT screen coordinate fixed, not
  // the file), eventually pushing it off-screen and out of
  // filesNeedingCards' viewport cull -- exactly what "renders at fit,
  // vanishes after zooming in" looks like, and was the actual explanation
  // for every earlier "class card never rendered" result in this
  // investigation, not a data or rendering bug.
  let expanded = false;
  let classBox = classBoxAtFit;
  for (let i = 0; i < 8 && !expanded && classBox; i++) {
    await zoomIn(page, classBox.x + classBox.width / 2, classBox.y + classBox.height / 2);
    expanded = (await page.locator(`svg.map-svg [data-k="${childKey}"]`).count()) > 0;
    classBox = await page.locator(`svg.map-svg [data-k="${classKey}"]`).first().boundingBox({ timeout: 2000 }).catch(() => null);
  }
  console.log(`  (info) final classBox=${classBox ? `${Math.round(classBox.width)}x${Math.round(classBox.height)} (short side ${Math.round(Math.min(classBox.width, classBox.height))})` : "MISSING"} consoleErrors=${consoleErrors.length ? JSON.stringify(consoleErrors.slice(0, 5)) : "none"}`);
  report(expanded, `${label}: zooming in reveals the member's own card`, `class=${className} member=${childName} childKey=${childKey}`);
  await context.close();
}

// 9(d): tapping a card selects the symbol and sets every level at once
// (scope item 3); the desktop panel breadcrumb follows its view stack.
async function checkCardTapSelectsSymbolAndBreadcrumb(browser, base) {
  const label = "tapping a card selects the symbol and updates the breadcrumb (dify) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const { mapDoc, symbols } = await loadDifySymbolsFixture(context, base);
  const bigFile = pickBigFileTarget(symbols);
  if (bigFile.file == null) {
    report(false, `${label}: setup`, "no member file found in the bundled district");
    await context.close();
    return;
  }
  const path = mapDoc.F[bigFile.file];
  const multiplier = await pickSyntheticMultiplier(page, base, path, bigFile.file);
  const { json, classGlobal, childGlobal, childName } = buildSyntheticClassResponse(mapDoc, bigFile.file, multiplier);
  await page.route("**/maps/langgenius/dify.symbols/0.json", (route) => route.fulfill({ json }));
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(900);
  const classKey = `hs:${classGlobal}`;
  const childKey = `hs:${childGlobal}`;
  // CI review finding: zoom toward the class's OWN current on-screen centre
  // (not a fixed viewport point) -- see checkClassExpandsAtShortSide's own
  // comment for why a fixed zoom centre drifts the target off-screen.
  let classBox = await page.locator(`svg.map-svg [data-k="${classKey}"]`).first().boundingBox({ timeout: 2000 }).catch(() => null);
  let box = null;
  for (let i = 0; i < 8 && !box && classBox; i++) {
    await zoomIn(page, classBox.x + classBox.width / 2, classBox.y + classBox.height / 2);
    box = await page.locator(`svg.map-svg [data-k="${childKey}"]`).first().boundingBox({ timeout: 2000 }).catch(() => null);
    classBox = await page.locator(`svg.map-svg [data-k="${classKey}"]`).first().boundingBox({ timeout: 2000 }).catch(() => null);
  }
  if (!box) {
    report(false, `${label}: setup`, "member card never appeared after zooming in");
    await context.close();
    return;
  }
  const clickX = box.x + box.width / 2;
  const clickY = box.y + box.height / 2;
  // Diagnostic: exactly what the browser's own hit-test resolves at the
  // click point, and how many elements actually carry this child's data-k
  // right now -- definitive, rather than inferring it from the URL after
  // the fact.
  const hitInfo = await page.evaluate(({ x, y, want }) => {
    const el = document.elementFromPoint(x, y);
    const chain = [];
    let n = el;
    for (let depth = 0; n && depth < 6; depth++, n = n.parentElement) {
      chain.push(`${n.tagName}${n.getAttribute?.("data-k") ? `[data-k=${n.getAttribute("data-k")}]` : ""}`);
    }
    return {
      elementChain: chain.join(" < "),
      matchingCount: document.querySelectorAll(`[data-k="${want}"]`).length,
      breadcrumbCount: document.querySelectorAll("[data-panel-crumb]").length,
    };
  }, { x: clickX, y: clickY, want: childKey });
  console.log(`  (info) click at (${Math.round(clickX)},${Math.round(clickY)}) hitChain=${hitInfo.elementChain} matchingChildEls=${hitInfo.matchingCount} breadcrumbEls=${hitInfo.breadcrumbCount}`);
  await page.mouse.click(clickX, clickY);
  await page.waitForTimeout(300);
  const url = new URL(page.url());
  report(
    url.searchParams.get("file") === path && Number(url.searchParams.get("hsym")) === childGlobal,
    `${label}: tapping the card selects the symbol directly (file + hsym set in one step)`,
    url.toString(),
  );
  const breadcrumbCrumbs = await page.locator("[data-panel-crumb]").evaluateAll((els) => els.map((el) => el.getAttribute("title") ?? el.textContent?.trim() ?? ""));
  report(
    breadcrumbCrumbs.length === 4 && breadcrumbCrumbs[2] === path.split("/").pop() && breadcrumbCrumbs[3] === childName,
    `${label}: the panel breadcrumb follows overview → district → file → symbol`,
    JSON.stringify(breadcrumbCrumbs),
  );
  await context.close();
}

// 9(e): reference-line endpoints land on a drawn card ("hs:<global>") or a
// file ("f:<global>") -- read straight off the data-symref-target marker
// (MapRenderer.renderSymbolRefs) rather than reconstructed from geometry.
async function checkReferenceLineEndpoints(browser, base) {
  const label = "reference-line endpoints land on drawn cards or files (dify) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const { mapDoc, symbols } = await loadDifySymbolsFixture(context, base);
  const target = pickReferenceTarget(symbols);
  if (!target) {
    report(false, `${label}: setup`, "no symbol with edges found in the bundled district");
    await context.close();
    return;
  }
  const path = mapDoc.F[target.file];
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}&hsym=${target.global}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(900);
  const info = await page.evaluate(() => {
    const targets = [...document.querySelectorAll("svg.map-svg path[data-symref-target]")].map((el) => el.getAttribute("data-symref-target"));
    // "s:<global>" (a rolled-up-to-drawn SYMBOL) maps to the card's own
    // "hs:<global>" data-k; "f:<global>" (rolled up to a FILE) maps to that
    // file's own footprint/dot, same prefix.
    const landed = targets.filter((t) => {
      const key = t.startsWith("s:") ? "hs:" + t.slice(2) : t;
      return !!document.querySelector(`[data-k="${key}"]`);
    });
    return { total: targets.length, landed: landed.length };
  });
  report(info.total > 0, `${label}: at least one reference line is drawn`, `total=${info.total} weight=${target.weight}`);
  report(info.total === 0 || info.landed === info.total, `${label}: every endpoint lands on a drawn card or file`, JSON.stringify(info));
  await context.close();
}

// #103 build item "Checks": a selected class with an in-repo base draws a
// kind-aware extends line and lists it in its card. Target picked at
// runtime (pickInheritanceTarget) -- never hardcoded -- and set directly via
// `hsym` the same way checkStepBackThroughSymbolLevels/
// checkReferenceLineEndpoints already do, since reaching this state through
// a card tap/zoom is exercised by those other checks already.
async function checkInheritanceLineAndCard(browser, base) {
  const label = "extends line and card (dify) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const { mapDoc, symbols } = await loadDifySymbolsFixture(context, base);
  const target = pickInheritanceTarget(symbols);
  if (!target) {
    report(false, `${label}: setup`, "no in-repo extends relation found in the bundled district");
    await context.close();
    return;
  }
  const path = mapDoc.F[target.file];
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}&hsym=${target.classGlobal}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(900);

  const hasExtendsRow = (await page.locator('[data-symbol-relation="extends"]').count()) > 0;
  report(hasExtendsRow, `${label}: the card lists "extends"`, `class=${target.className} base=${target.baseName}`);

  const info = await page.evaluate(() => ({
    edgeKinds: [...document.querySelectorAll("svg.map-svg path[data-edge-kind]")].map((el) => el.getAttribute("data-edge-kind")),
  }));
  report(info.edgeKinds.includes("extends"), `${label}: at least one drawn reference line carries the inheritance marker`, JSON.stringify(info.edgeKinds));
  // possible_implementation never gets a data-edge-kind at all -- neither
  // symbolCards.ts's classifyEdgeKind (only extends/implements/overrides
  // read as anything but "call") nor exactEdges (the call lines' own edge
  // source) ever lets it through, so this is a structural invariant, true
  // by construction, checked the same way checkPhoneHubRingDeclutter checks
  // its own structural invariant -- not merely "this fixture happens to
  // have none" (dify has no Go in this district, so it may well have none).
  report(!info.edgeKinds.includes("possible_implementation"), `${label}: no possible_implementation edge is ever drawn`, JSON.stringify(info.edgeKinds));

  await context.close();
}

// 9(f): hovering an outline row highlights its card (MapRenderer.hoverSymbol,
// the SAME .hovered class toggle every other hoverable shape gets).
//
// CARD_MIN_PX follow-up (issue #82): the outline tree lists every symbol in
// the file regardless of on-screen size, but a card below CARD_MIN_PX is now
// skipped by drawSymbolCardsPass -- and hoverSymbol()/setHover() only redraw
// the reference-line layer, not the cards themselves (see
// drawSymbolCardsPass's own hoverGlobal comment for why: a pointer can never
// land on a card that isn't drawn, so the one path that CAN name a hidden
// symbol -- this outline row -- takes effect on the next repaint, not on
// the hover itself). `.first()` used to be a safe pick because every symbol
// always had a card; it no longer is, so read back which "hs:" cards are
// ACTUALLY drawn first and hover the outline row that matches one of them.
// Round 2/3 follow-up: also zoom in a bit after selecting, same reasoning
// as checkCardsAppearAtSymbolGate's own comment -- otherwise a file with
// many symbols can have NONE of them big enough to letter yet.
async function checkOutlineHoverHighlightsCard(browser, base) {
  const label = "hovering an outline row highlights its card (dify) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const { mapDoc, symbols } = await loadDifySymbolsFixture(context, base);
  const target = pickBigFileTarget(symbols);
  if (target.file == null) {
    report(false, `${label}: setup`, "no file with symbols found in the bundled district");
    await context.close();
    return;
  }
  const path = mapDoc.F[target.file];
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(900);
  const fileBox = await page.locator(`svg.map-svg .hit[data-k="f:${target.file}"]`).first().boundingBox({ timeout: 2000 }).catch(() => null);
  const cx = fileBox ? fileBox.x + fileBox.width / 2 : 1200 * 0.5;
  const cy = fileBox ? fileBox.y + fileBox.height / 2 : 800 * 0.5;
  await page.mouse.move(cx, cy);
  for (let i = 0; i < 9; i++) {
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(650); // glide()/settle
  // docs/UX.md §5: the inspector shows the file card's Half content (key
  // symbols); the whole outline tree is behind "All N", as on the phone.
  await page.waitForSelector("[data-all-symbols], [data-outline-tree]", { timeout: 15_000 }).catch(() => null);
  if (!(await page.locator("[data-outline-tree]").count()) && (await page.locator("[data-all-symbols]").count())) {
    await page.locator("[data-all-symbols]").first().click();
  }
  await page.waitForSelector("[data-outline-tree]", { timeout: 15_000 }).catch(() => null);
  const drawnGlobals = await page.evaluate(() =>
    [...document.querySelectorAll('svg.map-svg [data-k^="hs:"]')].map((el) => el.getAttribute("data-k").slice(3)),
  );
  if (drawnGlobals.length === 0) {
    report(false, `${label}: setup`, "no symbol card rendered for this file to test hover against");
    await context.close();
    return;
  }
  let row = null;
  for (const g of drawnGlobals) {
    const candidate = page.locator(`[data-outline-row="${g}"]`);
    if ((await candidate.count()) > 0) {
      row = candidate.first();
      break;
    }
  }
  if (!row) {
    report(false, `${label}: setup`, `no outline row matched a drawn card (drawn=${JSON.stringify(drawnGlobals.slice(0, 10))})`);
    await context.close();
    return;
  }
  const global = await row.getAttribute("data-outline-row");
  await row.hover();
  await page.waitForTimeout(150);
  const highlighted = await page.locator(`svg.map-svg [data-k="hs:${global}"].hovered`).count();
  report(highlighted > 0, `${label}: the outline row's card gains the hover highlight`, `global=${global} highlighted=${highlighted}`);
  await context.close();
}

// 9(f2) (issue #82 follow-up, round 2): a symbol card too small to carry a
// label reads as a bare, meaningless square/circle/cross -- a fixed pixel
// floor alone doesn't answer that (a 30-40px container with a long name
// clears any reasonable floor and is still unlabelled). MapRenderer's
// drawSymbolCardsPass now draws a card only when its OWN label fits
// (labelFitsBox) or it has a drawn descendant worth containing, with a hard
// CARD_HARD_FLOOR_PX underneath and the selection/hover/ancestor exceptions
// on top. This check makes neither exception apply (nothing here is
// selected or hovered), so every drawn "hs:" card has to satisfy the
// label-or-descendant rule on its own: it must either carry a visible
// label (tagged "data-label-for" on the rendered <text>) or have at least
// one drawn child (read back from the symbols fixture's own parent field,
// row[5] -- a drawn grandchild implies its immediate parent was ALSO drawn,
// by construction of the escape valve itself, so checking one level of
// child is enough to validate the whole chain). Same view
// screenshots.mjs's own "symbol-cards-deep-zoom" frame uses (a large,
// symbol-dense file, several wheel notches in) -- that's where
// symbol_cards.rs's mass-based layout spreads cards across the widest range
// of on-screen sizes and label lengths, the view most likely to have shown
// this bug.
async function checkSymbolCardsCarryLabelOrChild(browser, base) {
  const label = "symbol cards carry a label or a drawn child (dify) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const { mapDoc, symbols } = await loadDifySymbolsFixture(context, base);
  const target = pickBigFileTarget(symbols);
  if (target.file == null) {
    report(false, `${label}: setup`, "no file with symbols found in the bundled district");
    await context.close();
    return;
  }
  const path = mapDoc.F[target.file];
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  // Same ~1.6^6 (9 wheel notches) zoom-in screenshots.mjs's own deep-zoom
  // frame uses (see its wheelZoomIn call) -- deep enough that the file's
  // cards have spread across a wide range of on-screen sizes.
  await page.mouse.move(1200 * 0.35, 800 * 0.4);
  for (let i = 0; i < 9; i++) {
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(650); // glide()/settle
  const drawnGlobals = await page.evaluate(() =>
    [...document.querySelectorAll('svg.map-svg [data-k^="hs:"]')].map((el) => Number(el.getAttribute("data-sym"))),
  );
  const labeledGlobals = await page.evaluate(() =>
    [...document.querySelectorAll("svg.map-svg [data-label-for]")].map((el) => Number(el.getAttribute("data-label-for"))),
  );
  const drawnSet = new Set(drawnGlobals);
  const labeledSet = new Set(labeledGlobals);
  // Parent (GLOBAL, or null) of every global this district's symbols
  // document carries -- docs/API.md: row[5] is already a global index (or
  // -1). Mirrors symbolCards.ts's own decode, minus the local-index
  // bookkeeping this check doesn't need.
  const parentOfGlobal = new Map();
  symbols.symbols.forEach((row, local) => {
    const global = symbols.symbol_indices[local];
    parentOfGlobal.set(global, row[5] >= 0 ? row[5] : null);
  });
  const hasDrawnChild = new Set();
  for (const g of drawnSet) {
    const p = parentOfGlobal.get(g);
    if (p != null && drawnSet.has(p)) hasDrawnChild.add(p);
  }
  const bad = [...drawnSet].filter((g) => !labeledSet.has(g) && !hasDrawnChild.has(g));
  report(drawnSet.size > 0, `${label}: at least one card is on screen to check`, `total=${drawnSet.size}`);
  report(
    bad.length === 0,
    `${label}: every drawn card (nothing selected or hovered, so no exception applies) has a label or a drawn child`,
    JSON.stringify(bad.slice(0, 10)),
  );
  await context.close();
}

// 9(f3) (issue #82 follow-up, round 4): a card's rings are `[exterior,
// hole, hole...]` (src/symbol_cards.rs, since #90/#95) -- one hole per
// sibling card nested inside its footprint, meant to be even-odd-filled
// around. MapRenderer used to paint the FULL ring set, so a hole for a
// sibling that itself failed the label-fit gate (never got its own fill
// painted over it) showed through as a bare outlined cross or square --
// the shapes the owner kept flagging in the round-2/3 screenshots, for a
// reason that had nothing to do with size or label length. paintOne now
// draws `node.rings[0]` (the exterior) only, so a drawn card's path should
// never carry more than the one "M" (SVG path moveto) its single ring
// produces. Same deep-zoom dify view the other C2 checks use.
async function checkSymbolCardsSingleSubpath(browser, base) {
  const label = "drawn symbol cards have a single subpath (dify) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const { mapDoc, symbols } = await loadDifySymbolsFixture(context, base);
  const target = pickBigFileTarget(symbols);
  if (target.file == null) {
    report(false, `${label}: setup`, "no file with symbols found in the bundled district");
    await context.close();
    return;
  }
  const path = mapDoc.F[target.file];
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  await page.mouse.move(1200 * 0.35, 800 * 0.4);
  for (let i = 0; i < 9; i++) {
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(650); // glide()/settle
  const info = await page.evaluate(() =>
    [...document.querySelectorAll('svg.map-svg [data-k^="hs:"]')].map((el) => ({
      key: el.getAttribute("data-k"),
      subpaths: (el.getAttribute("d").match(/M/g) ?? []).length,
    })),
  );
  const multi = info.filter((c) => c.subpaths !== 1);
  report(info.length > 0, `${label}: at least one card is on screen to check`, `total=${info.length}`);
  report(multi.length === 0, `${label}: every drawn card path has exactly one subpath`, JSON.stringify(multi.slice(0, 10)));
  await context.close();
}

// 9(g): step-back goes symbol -> parent symbol -> file -> district -> none.
async function checkStepBackThroughSymbolLevels(browser, base) {
  const label = "an empty tap clears a nested symbol selection in one step (dify, desktop)";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const { mapDoc, symbols } = await loadDifySymbolsFixture(context, base);
  // This check sets `hsym` directly via the URL and reads the decoded
  // parent/ancestor chain back -- it never needs the card to have visually
  // EXPANDED on screen (unlike checkClassExpandsAtShortSide), so any
  // structurally valid class/member pair works; no need to try multiple
  // candidates here.
  const [target] = pickExpandableClasses(symbols, 1);
  if (!target || target.childGlobal == null) {
    report(false, `${label}: setup`, "no class with members found in the bundled district");
    await context.close();
    return;
  }
  const path = mapDoc.F[target.file];
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}&hsym=${target.childGlobal}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);

  const step = async (assertFn, stepLabel) => {
    const pt = await findEmptyPointWithZoomOut(page, 1200, 800);
    if (!pt) {
      report(false, `${label}: ${stepLabel}`, "no empty point found even after zooming out");
      return;
    }
    await tap(page, ALL_PROFILES[0], pt[0], pt[1]);
    await page.waitForTimeout(300);
    assertFn(new URL(page.url()), stepLabel);
  };

  // docs/UX.md §3.5 / §7.1 rule 5 (phase 5 applies it on desktop): the
  // method, its class, its file and its district all go in one tap.
  await step((url, stepLabel) => report(
    !url.searchParams.has("hsym") && !url.searchParams.has("file") && !url.searchParams.has("d"),
    `${label}: ${stepLabel}`,
    url.toString(),
  ), "method -> nothing, in one tap");
  // The desktop panel stack uses one crumb per view, so the file crumb steps
  // back from the nested symbol view to the selected file without moving the map.
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}&hsym=${target.childGlobal}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-panel-breadcrumbs]");
  await page.waitForTimeout(700);
  const fileCrumb = page.locator("[data-panel-crumb='2']");
  report(await fileCrumb.getAttribute("title") === path.split("/").pop(), `${label}: the symbol trail includes its file crumb`, await fileCrumb.getAttribute("title"));
  await fileCrumb.click({ timeout: 5000 }).catch(() => null);
  await page.waitForTimeout(300);
  report(!new URL(page.url()).searchParams.has("hsym") && new URL(page.url()).searchParams.get("file") === path,
    `${label}: the file crumb steps from symbol to file`, page.url());
  await context.close();
}

// 9(h): the phone hub-ring declutter (MapRenderer.declutterHubCandidates).
// Two checks, not one, because a single guessed count threshold is a weak
// regression test on a machine that can't run the browser to calibrate it:
//
//   1. A STRUCTURAL invariant, true by construction of the algorithm
//      regardless of the exact final count: rank every drawn ring by fan-in
//      (the map's own FI, `N[i][6]` -- the same order computeHubs already
//      ranks by) and assert no two drawn rings overlap UNLESS both are in
//      the top 12 (which are always eligible and may legitimately overlap
//      each other). This is exactly declutterHubCandidates' own contract,
//      checked from the rendered output rather than re-deriving it.
//   2. A numeric ceiling, deliberately conservative since this machine
//      cannot run the browser to measure the real number: the spec's own
//      "about 100" undecluttered figure for dify/phone/fit means ANY
//      reduction demonstrates the declutter is doing real work, so the
//      bound is 100 (strictly fewer than the cited undecluttered count),
//      not a tighter guess. The actual count is logged unconditionally
//      (pass or fail) so this can be tightened from a real CI run.
async function checkPhoneHubRingDeclutter(browser, base) {
  const label = "phone hub-ring declutter (dify)";
  console.log(`\n${label}`);
  const phone = ALL_PROFILES.find((p) => p.name === "phone");
  const context = await browser.newContext({
    viewport: phone.viewport,
    isMobile: phone.isMobile,
    hasTouch: phone.hasTouch,
    deviceScaleFactor: phone.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const mapDoc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(900);
  const rings = await page.evaluate(() =>
    [...document.querySelectorAll("svg.map-svg circle[data-hub-ring]")].map((el) => {
      const r = el.getBoundingClientRect();
      return { file: Number(el.getAttribute("data-hub-ring")), cx: r.x + r.width / 2, cy: r.y + r.height / 2, r: r.width / 2 };
    }),
  );
  console.log(`  (info) phone hub rings at fit zoom: ${rings.length}`);
  const HUB_RING_BOUND = 100;
  report(rings.length > 0 && rings.length < HUB_RING_BOUND, `${label}: ring count (${rings.length}) is under the undecluttered baseline (${HUB_RING_BOUND})`, `count=${rings.length}`);

  const ranked = [...rings].sort((a, b) => mapDoc.N[b.file][6] - mapDoc.N[a.file][6] || a.file - b.file);
  const TOP_ALWAYS_ELIGIBLE = 12;
  let violation = null;
  for (let i = 0; i < ranked.length && !violation; i++) {
    for (let j = i + 1; j < ranked.length; j++) {
      if (i < TOP_ALWAYS_ELIGIBLE && j < TOP_ALWAYS_ELIGIBLE) continue; // both always-eligible: overlap is allowed
      const dist = Math.hypot(ranked[i].cx - ranked[j].cx, ranked[i].cy - ranked[j].cy);
      if (dist < ranked[i].r + ranked[j].r - 0.5) { // 0.5px slack for sub-pixel rounding
        violation = { a: ranked[i].file, b: ranked[j].file, dist, sumR: ranked[i].r + ranked[j].r };
        break;
      }
    }
  }
  report(!violation, `${label}: no two drawn rings overlap outside the always-eligible top ${TOP_ALWAYS_ELIGIBLE}`, violation ? JSON.stringify(violation) : "");
  await context.close();
}

// 9(i): a map with no symbols sibling at all degrades silently -- no thrown
// error, selection still works exactly as before this feature.
async function checkMapWithoutSymbolsStillWorks(browser, base) {
  const label = "map without a symbols sibling still works (pallets/flask) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  const doc = await (await context.request.get(`${base}/maps/pallets/flask.json`)).json();
  await page.goto(`${base}/pallets/flask`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg [data-k^='f:']");
  await page.waitForTimeout(700);
  const target = await page.evaluate(() => {
    const el = document.querySelector("svg.map-svg [data-k^='f:']");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, key: el.getAttribute("data-k") };
  });
  if (!target) {
    report(false, `${label}: setup`, "no file element found");
    await context.close();
    return;
  }
  await page.mouse.click(target.x, target.y);
  await page.waitForTimeout(400);
  const url = new URL(page.url());
  const expectedFile = doc.F[Number(target.key.slice(2))];
  const ok = url.searchParams.get("file") === expectedFile || url.searchParams.get("d") != null;
  report(ok, `${label}: selecting still works (file or, in footprint mode, its district first)`, url.toString());
  report(errors.length === 0, `${label}: no uncaught page errors`, errors.join(" | "));
  await context.close();
}

// Issue #82 "chrome follows the theme" (owner decision, AskUserQuestion
// 2026-09-24, "Follow system + toggle"). Four checks:
//   - checkThemeToggleCycles: the button cycles System -> Light -> Dark ->
//     System, matching `data-theme` on <html> to the choice (absent for
//     "system"), with no native `title`, and the choice survives a reload --
//     applied by index.html's own inline bootstrap script before the app
//     mounts, not just re-read by React after the fact.
//   - checkThemeRepaintsMapColours: geometry.ts's districtColor/ramp and
//     packageLayout.ts's packageColor each resolve `--canvas`/`--H0../--p0..`
//     into a plain JS value ONCE and cache it (see those files' own
//     invalidateColourCache/invalidatePackageColourCache doc comments) --
//     correct for a page load, stale after a runtime toggle unless something
//     forces a real repaint. Clicking the real button (not poking
//     `data-theme` directly, the way the folder-contrast check elsewhere in
//     this file does for a narrower purpose) is what actually exercises that
//     whole chain, for both the district layer (geometry.ts's cache) and the
//     package layer (packageLayout.ts's cache, invalidated the same way but
//     only actually rebuilt because MapView keys its `packageLayout` useMemo
//     on the effective theme too).
//   - checkLinkLegendWrapsAtHighDegree: the owner's PR-review follow-up --
//     LinkLegend.tsx's LinkCountsLabel used to ellipsise "imports N" off the
//     end entirely once "imported by N files" alone pushed the joined line
//     past the desktop file card's 230px width (three-digit counts,
//     `langgenius__dify-desktop-file-selected.png`). `stacked` now puts each
//     half on its own line instead.
//   - checkChromeContrast: the light chrome palette (index.css's own
//     --chrome/--chrome2/--on/--dim, added by this same PR) meets WCAG AA
//     (>=4.5:1) for body text, the same as the pre-existing dark palette --
//     a token check, not a rendering one (the repaint check above already
//     covers "does a real toggle actually repaint").
async function checkThemeToggleCycles(browser, base, profile) {
  const label = `theme toggle cycles system/light/dark / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");

  if (profile.isMobile) {
    report((await page.locator("[data-app-shell] [data-theme-toggle]").count()) === 1, `${label}: the shared header owns the top-bar theme toggle`);
    await openLayersSheet(page);
    const seg = page.locator("[data-theme-segmented]");
    report((await seg.count()) === 1, `${label}: the Layers sheet carries the Appearance control`);
    const state = () =>
      page.evaluate(() => ({
        attr: document.documentElement.getAttribute("data-theme"),
        choice: document.querySelector("[data-theme-segmented]")?.getAttribute("data-theme-choice") ?? null,
        pressed: [...document.querySelectorAll("[data-theme-option]")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.getAttribute("data-theme-option")),
      }));
    const start = await state();
    report(start.choice === "system" && start.attr === null && start.pressed.join() === "system", `${label}: starts on System with no data-theme attribute`, JSON.stringify(start));
    await page.locator('[data-theme-option="light"]').click();
    const light = await state();
    report(light.attr === "light" && light.pressed.join() === "light", `${label}: Light sets data-theme="light"`, JSON.stringify(light));
    await page.locator('[data-theme-option="dark"]').click();
    const dark = await state();
    report(dark.attr === "dark" && dark.pressed.join() === "dark", `${label}: Dark sets data-theme="dark"`, JSON.stringify(dark));
    await page.reload({ waitUntil: "domcontentloaded" });
    const immediately = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    report(immediately === "dark", `${label}: the Dark choice survives a reload, applied before the app mounts`, String(immediately));
    await page.waitForSelector("svg.map-svg path.hit");
    report((await page.locator("[data-layers-sheet]").count()) === 0, `${label}: a reload never lands in the Layers sheet (§3.4)`);
    await openLayersSheet(page);
    const reloaded = await state();
    report(reloaded.choice === "dark" && reloaded.pressed.join() === "dark", `${label}: the control reflects the persisted choice after mount`, JSON.stringify(reloaded));
    await page.locator('[data-theme-option="system"]').click();
    const back = await state();
    report(back.attr === null && back.pressed.join() === "system", `${label}: System removes data-theme again`, JSON.stringify(back));
    await context.close();
    return;
  }

  const toggle = page.locator("[data-theme-toggle]");
  report((await toggle.count()) === 1, `${label}: exactly one theme toggle button in the top bar`);
  report((await toggle.getAttribute("title")) === null, `${label}: no native title attribute on the toggle`);

  const stateOf = () =>
    page.evaluate(() => {
      const el = document.querySelector("[data-theme-toggle]");
      return {
        attr: document.documentElement.getAttribute("data-theme"),
        choice: el?.getAttribute("data-theme-choice") ?? null,
        label: el?.getAttribute("aria-label") ?? null,
      };
    });

  const start = await stateOf();
  report(start.choice === "system" && start.attr === null, `${label}: starts on System with no data-theme attribute`, JSON.stringify(start));

  await toggle.click();
  const afterLight = await stateOf();
  report(afterLight.choice === "light" && afterLight.attr === "light", `${label}: first click switches to Light and sets data-theme="light"`, JSON.stringify(afterLight));

  await toggle.click();
  const afterDark = await stateOf();
  report(afterDark.choice === "dark" && afterDark.attr === "dark", `${label}: second click switches to Dark and sets data-theme="dark"`, JSON.stringify(afterDark));
  report(
    new Set([start.label, afterLight.label, afterDark.label]).size === 3,
    `${label}: aria-label reflects the current choice at every step`,
    JSON.stringify([start.label, afterLight.label, afterDark.label]),
  );

  // Persistence: reload should land back on "dark" -- BEFORE the app mounts
  // (index.html's inline bootstrap script), not only once React re-reads
  // localStorage a moment later. Checked immediately after
  // "domcontentloaded", ahead of waiting for the map itself.
  await page.reload({ waitUntil: "domcontentloaded" });
  const immediatelyAfterReload = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
  report(immediatelyAfterReload === "dark", `${label}: the Dark choice survives a reload, applied before the app mounts`, String(immediatelyAfterReload));
  await page.waitForSelector("svg.map-svg path.hit");
  const afterReload = await stateOf();
  report(afterReload.choice === "dark" && afterReload.attr === "dark", `${label}: toggle itself reflects the persisted choice after mount`, JSON.stringify(afterReload));

  // Third distinct transition (dark -> system) plus a clean reset, so later
  // checks in this run (and screenshots.mjs, which assumes the default
  // theme unless it explicitly passes `colorScheme`) see the app's normal
  // starting state.
  await toggle.click();
  const backToSystem = await stateOf();
  report(backToSystem.choice === "system" && backToSystem.attr === null, `${label}: third click cycles back to System and removes data-theme`, JSON.stringify(backToSystem));

  await context.close();
}

async function checkThemeRepaintsMapColours(browser, base, profile) {
  const label = `theme toggle repaints map colours / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();

  for (const [query, selector, what] of [
    ["?geo=r&layer=d", "svg.map-svg path.hit[data-k^='d:']", "district"],
    ["?geo=r&layer=p", "svg.map-svg path.hit[data-k^='f:']", "package"],
  ]) {
    await page.goto(`${base}/django/django${query}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(selector);
    await page.waitForTimeout(300);
    // getComputedStyle, not the raw `fill` attribute: the "package" layer's
    // "other" group (packageLayout.ts's PACKAGE_OTHER_COLOR) paints its files
    // with the literal attribute string "var(--dim)", which the browser
    // already resolves live -- correct, but an attribute-string comparison
    // would see the SAME literal text before and after and wrongly report no
    // repaint for whichever file happens to be `.first()` in that group.
    // Computed style is also the more general check regardless: it's
    // correct whether the DOM has a literal hex/rgb() or a var() reference.
    const before = await page.locator(selector).first().evaluate((el) => getComputedStyle(el).fill);
    if (profile.isMobile) {
      // The phone's control is the Layers sheet's segmented one (§4.6).
      await openLayersSheet(page);
      await page.locator('[data-theme-option="light"]').click();
      await page.locator('[data-theme-option="dark"]').click();
    } else {
      await page.locator("[data-theme-toggle]").click(); // system -> light
      await page.locator("[data-theme-toggle]").click(); // light -> dark
    }
    await page.waitForTimeout(300);
    const after = await page.locator(selector).first().evaluate((el) => getComputedStyle(el).fill);
    report(!!before && !!after && before !== after, `${label}: ${what} layer fill changes after switching to dark`, `before=${before} after=${after}`);
    if (profile.isMobile) {
      await page.locator('[data-theme-option="system"]').click();
      await closeLayersSheet(page);
    } else {
      await page.locator("[data-theme-toggle]").click(); // dark -> system, reset for the next iteration/check
    }
  }

  await context.close();
}

async function checkLinkLegendWrapsAtHighDegree(browser, base, profile) {
  const label = `link legend wraps at three-digit counts (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  const inDeg = new Map();
  for (const [, b] of doc.E) inDeg.set(b, (inDeg.get(b) ?? 0) + 1);
  let bestFile = -1;
  let bestDeg = -1;
  for (const [f, deg] of inDeg) {
    if (deg > bestDeg) {
      bestFile = f;
      bestDeg = deg;
    }
  }
  report(bestDeg >= 100, `${label}: fixture has a file with a three-digit imported-by count (setup)`, `deg=${bestDeg}`);

  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(doc.F[bestFile])}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-selection-panel]");
  // docs/UX.md §4.5: the two counts are side by side, each a label over a
  // number; the full count must show, unclipped -- in the phone sheet and in
  // the desktop inspector, which hosts the same card (§5).
  if (profile.isMobile) await setSheetDetent(page, "half");
  const cell = page.locator('[data-link-count="in"]');
  await cell.waitFor();
  const shape = await cell.evaluate((el) => ({
    text: (el.textContent ?? "").replace(/\s+/g, " "),
    clipped: [...el.querySelectorAll("span")].some((s) => s.scrollWidth > s.clientWidth + 1),
  }));
  report(shape.text.includes(bestDeg.toLocaleString("en-US")) && !shape.text.includes("…"), `${label}: full three-digit imported-by count is visible, not ellipsised`, JSON.stringify(shape));
  report(!shape.clipped, `${label}: the count's text is not clipped`, JSON.stringify(shape));
  await context.close();
}

async function checkChromeContrast(browser, base) {
  const label = "floating chrome text contrast";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-command-bar]");
  await page.waitForSelector("[data-desktop-panel].glass");

  const ratios = await page.evaluate(() => {
    const lum = (rgb) => {
      const channels = rgb.match(/\d+(\.\d+)?/g).map(Number).slice(0, 3);
      const [r, g, b] = channels.map((c) => c / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a, b) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    const toRgb = (hex) => {
      const h = hex.trim().replace("#", "");
      return `rgb(${[0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).join(",")})`;
    };
    const root = document.documentElement;
    const previous = root.getAttribute("data-theme");
    const out = {};
    for (const theme of ["light", "dark"]) {
      root.setAttribute("data-theme", theme);
      const css = getComputedStyle(root);
      const tok = (name) => toRgb(css.getPropertyValue(name));
      const on = tok("--on");
      const dim = tok("--dim");
      const chrome = tok("--chrome");
      const chrome2 = tok("--chrome2");
      const canvas = tok("--canvas");
      out[theme] = {
        onChrome: ratio(on, chrome),
        dimChrome: ratio(dim, chrome),
        onChrome2: ratio(on, chrome2),
        dimChrome2: ratio(dim, chrome2),
        // docs/UX.md §8.3's new tokens. Text uses are checked at AA (4.5:1)
        // on both chrome surfaces: --accent (links, the selected row),
        // --link-out/--link-in (the file card's colour-coded counts, and
        // --link-out for destructive text), --warn (the "too large" note),
        // and --on-accent on an --accent button. The link colours are also
        // map strokes, checked at the non-text 3:1 against --canvas.
        accentChrome: ratio(tok("--accent"), chrome),
        accentChrome2: ratio(tok("--accent"), chrome2),
        onAccent: ratio(tok("--on-accent"), tok("--accent")),
        linkOutChrome: ratio(tok("--link-out"), chrome),
        linkOutChrome2: ratio(tok("--link-out"), chrome2),
        linkInChrome: ratio(tok("--link-in"), chrome),
        linkInChrome2: ratio(tok("--link-in"), chrome2),
        linkOutCanvas: ratio(tok("--link-out"), canvas),
        linkInCanvas: ratio(tok("--link-in"), canvas),
        warnChrome: ratio(tok("--warn"), chrome),
        warnChrome2: ratio(tok("--warn"), chrome2),
        grabberChrome: ratio(tok("--grabber"), chrome),
        grabberChrome2: ratio(tok("--grabber"), chrome2),
      };
    }
    if (previous == null) root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", previous);
    return out;
  });

  for (const theme of ["light", "dark"]) {
    const r = ratios[theme];
    report(r.onChrome >= 4.5, `${label}: --on on --chrome clears AA (4.5:1) in ${theme}`, r.onChrome.toFixed(2));
    report(r.dimChrome >= 4.5, `${label}: --dim on --chrome clears AA (4.5:1) in ${theme}`, r.dimChrome.toFixed(2));
    report(r.onChrome2 >= 4.5, `${label}: --on on --chrome2 clears AA (4.5:1) in ${theme}`, r.onChrome2.toFixed(2));
    report(r.dimChrome2 >= 4.5, `${label}: --dim on --chrome2 clears AA (4.5:1) in ${theme}`, r.dimChrome2.toFixed(2));
    for (const [key, fg, bg, min] of [
      ["accentChrome", "--accent", "--chrome", 4.5],
      ["accentChrome2", "--accent", "--chrome2", 4.5],
      ["onAccent", "--on-accent", "--accent", 4.5],
      ["linkOutChrome", "--link-out", "--chrome", 4.5],
      ["linkOutChrome2", "--link-out", "--chrome2", 4.5],
      ["linkInChrome", "--link-in", "--chrome", 4.5],
      ["linkInChrome2", "--link-in", "--chrome2", 4.5],
      ["linkOutCanvas", "--link-out", "--canvas", 3],
      ["linkInCanvas", "--link-in", "--canvas", 3],
      ["warnChrome", "--warn", "--chrome", 4.5],
      ["warnChrome2", "--warn", "--chrome2", 4.5],
      // The sheet grabber (phase 2) is a decorative affordance, not the only
      // way to identify or operate the sheet (its header is the drag handle
      // and a real button), so it is not held to 3:1; docs/UX.md §8.3's own
      // values sit at 1.6-1.9:1, like the platform grabbers they copy. This
      // floor only catches it vanishing into the surface behind it.
      ["grabberChrome", "--grabber", "--chrome", 1.5],
      ["grabberChrome2", "--grabber", "--chrome2", 1.5],
    ]) {
      report(r[key] >= min, `${label}: ${fg} on ${bg} clears ${min}:1 in ${theme}`, r[key].toFixed(2));
    }
  }

  await context.close();
}

// ---------------------------------------------------------------------------
// docs/UX.md phase 2: the phone shell -- search pill, control column, one
// bottom sheet with three detents, the back stack, re-centring above the
// sheet, tap-outside dismissal, the Layers sheet and path mode. The pure
// parts (detents, snap, safe rect, back-stack reducer) are unit-tested in
// check-phone-shell.ts; these drive the real page.
// ---------------------------------------------------------------------------

const PHONE_SIZES = [
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: "phone-360", viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: "phone-320", viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
];

async function phonePage(browser, profile) {
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  return { context, page: await context.newPage() };
}

/** A slow or fast vertical drag with the mouse (pointer events either way;
 * the sheet does not care which pointer type drags it). */
async function dragVertical(page, x, y0, dy, { slow = false } = {}) {
  const steps = slow ? Math.max(8, Math.round(Math.abs(dy) / 10)) : 3;
  await page.mouse.move(x, y0);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(x, y0 + (dy * i) / steps);
    if (slow) await page.waitForTimeout(60);
  }
  await page.mouse.up();
  await page.waitForTimeout(420);
}

/** §3 / §3.1 on each phone size: the chrome, the heights, the grabber and
 * the drag physics. */
async function checkPhoneShellChrome(browser, base, profile) {
  const label = `phone shell chrome and sheet detents (dify) / ${profile.name} ${profile.viewport.width}x${profile.viewport.height}`;
  console.log(`\n${label}`);
  const { context, page } = await phonePage(browser, profile);
  const { width: W } = profile.viewport;
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);

  const map = await page.locator("[data-phone-shell]").boundingBox();
  const pill = await page.locator("[data-search-pill]").boundingBox();
  report(!!pill && Math.abs(pill.y - map.y - 12) <= 1 && Math.abs(pill.height - 48) <= 1 && Math.abs(pill.x - 12) <= 1 && Math.abs(pill.x + pill.width - (W - 12)) <= 1,
    `${label}: a 48 px search pill, 12 px from the top and sides of the map`, JSON.stringify(pill));
  const pillText = await page.locator("[data-search-pill]").innerText();
  const switchRepo = await page.locator("[data-search-pill] button[data-switch-repo]").evaluateAll((els) => els.map((el) => {
    const r = el.getBoundingClientRect();
    return { text: el.textContent, popup: el.getAttribute("aria-haspopup"), h: Math.round(r.height), right: Math.round(r.right) };
  }));
  report(/Search/.test(pillText) && switchRepo.length === 1 && switchRepo[0].text.includes("langgenius/dify") && switchRepo[0].popup === "dialog" && switchRepo[0].h >= 44 && switchRepo[0].right <= W - 12,
    `${label}: the pill holds the search affordance and the repository as its own 44 px button (issue #177), inside the pill`, JSON.stringify({ pillText, switchRepo }));
  const controls = await page.locator("[data-control-column] button").evaluateAll((els) => els.map((el) => {
    const r = el.getBoundingClientRect();
    return { label: el.getAttribute("aria-label"), w: Math.round(r.width), h: Math.round(r.height) };
  }));
  report(controls.map((c) => c.label).join("|") === "Zoom in|Zoom out|Fit map|Map layers" && controls.every((c) => c.w >= 44 && c.h >= 44),
    `${label}: control column is zoom in, zoom out, fit and layers, each 44 x 44`, JSON.stringify(controls));
  report((await page.locator('button[aria-label="Enter fullscreen"], [aria-label="Cycle layer"], aside, [data-package-legend], [data-unconnected-chip], [data-reference-coverage], .tolmap-hover-card:visible').count()) === 0,
    `${label}: no fullscreen button, old top bar, drawer, legend or chip on the phone map`);

  const peek = await sheetVisibleHeight(page);
  const half = Math.min(480, Math.round(map.height * 0.57));
  const full = map.height - (12 + 48 + 8);
  report((await sheetDetent(page)) === "peek" && Math.abs(peek - 156) <= 1, `${label}: the sheet opens at Peek, 156 px (no bottom safe inset here)`, `shown=${peek}`);
  const overviewHeadline = page.locator('[data-sheet-card="overview"] [data-overview-headline] h3');
  const headlineMetrics = await overviewHeadline.evaluate((el) => ({
    text: el.textContent,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  report(/[\d,]+ districts(?: \+ [\d,]+ islands?)? · [\d,]+ files/.test(headlineMetrics.text ?? "") && headlineMetrics.scrollWidth <= headlineMetrics.clientWidth,
    `${label}: Peek shows the complete District-layer repository summary (§4.1)`, JSON.stringify(headlineMetrics));

  const grabber = page.locator("[data-sheet-grabber]");
  const g = await grabber.boundingBox();
  report(!!g && g.height >= 44 && g.width >= 44 && (await grabber.getAttribute("aria-expanded")) === "false", `${label}: the grabber is a 44 px button with aria-expanded`, JSON.stringify(g));
  const seen = [];
  for (let i = 0; i < 3; i++) {
    await grabber.click();
    await page.waitForTimeout(380);
    seen.push([await sheetDetent(page), Math.round(await sheetVisibleHeight(page))]);
  }
  report(JSON.stringify(seen) === JSON.stringify([["half", half], ["full", full], ["peek", 156]]),
    `${label}: tapping the grabber cycles peek -> half -> full -> peek at the §3.1 heights`, JSON.stringify({ seen, half, full }));

  // Drag physics (the prototype's): a slow drag settles at the nearest
  // detent, a flick goes one detent in its direction.
  const sheetTop = () => page.locator("[data-phone-sheet]").evaluate((el) => el.getBoundingClientRect().top);
  let top = await sheetTop();
  await dragVertical(page, W / 2, top + 40, -(half - 156) - 20, { slow: true });
  report((await sheetDetent(page)) === "half", `${label}: a slow drag up past Half settles at Half`, await sheetDetent(page));
  top = await sheetTop();
  await dragVertical(page, W / 2, top + 40, 60);
  report((await sheetDetent(page)) === "peek", `${label}: a quick flick down from Half returns to Peek`, await sheetDetent(page));
  top = await sheetTop();
  await dragVertical(page, W / 2, top + 40, -60);
  report((await sheetDetent(page)) === "half", `${label}: a quick flick up from Peek goes to Half`, await sheetDetent(page));
  top = await sheetTop();
  await dragVertical(page, W / 2, top + 40, 40, { slow: true });
  report((await sheetDetent(page)) === "half", `${label}: a short slow drag springs back to the detent it started at`, await sheetDetent(page));
  await setSheetDetent(page, "peek");
  top = await sheetTop();
  await dragVertical(page, W / 2, top + 40, 120, { slow: true });
  report((await sheetDetent(page)) === "peek" && Math.abs((await sheetVisibleHeight(page)) - 156) <= 1, `${label}: dragging below Peek springs back to Peek (§3.5)`);
  await context.close();
}

/** §3.2, §3.3, §3.5: a selection made by TAPPING THE MAP opens the sheet at
 * Peek with the target visible above it; raising the sheet keeps it in the
 * safe rect; panning drops the sheet back to Peek; an empty tap clears. */
async function checkPhoneTapSelection(browser, base, profile) {
  const label = `phone map-tap selection above the sheet (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const { context, page } = await phonePage(browser, profile);
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  const sheetTop = () => page.locator("[data-phone-sheet]").evaluate((el) => el.getBoundingClientRect().top);

  const district = await pickDistrictPoint(page, true);
  if (!district) {
    report(false, `${label}: setup`, "no tappable district label");
    await context.close();
    return;
  }
  await tap(page, profile, district.x, district.y);
  const d = district.key.split(":")[1];
  report(new URL(page.url()).searchParams.get("d") === d && (await sheetDetent(page)) === "peek" && (await page.locator('[data-sheet-card="district"]').count()) === 1,
    `${label}: tapping a district on the map opens its card at Peek`);
  report(district.y < (await sheetTop()), `${label}: the tapped district is above the sheet`);

  // A file inside that district: now one tap (two-step tap, #82 C2).
  const file = await page.evaluate(() => {
    for (const el of document.querySelectorAll('svg.map-svg .hit[data-k^="f:"]')) {
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (y < 90 || y > innerHeight - 200 || x < 20 || x > innerWidth - 80) continue;
      const hit = document.elementFromPoint(x, y)?.closest?.("[data-k]");
      if (hit?.getAttribute("data-k") !== el.getAttribute("data-k")) continue;
      return { x, y, key: el.getAttribute("data-k") };
    }
    return null;
  });
  if (!file) {
    report(false, `${label}: a file on the map is tappable`, "none found");
    await context.close();
    return;
  }
  const index = Number(file.key.slice(2));
  await tap(page, profile, file.x, file.y);
  if (new URL(page.url()).searchParams.get("file") !== doc.F[index]) await tap(page, profile, file.x, file.y);
  report(new URL(page.url()).searchParams.get("file") === doc.F[index] && (await sheetDetent(page)) === "peek" && (await page.locator('[data-sheet-card="file"]').count()) === 1,
    `${label}: tapping a file on the map opens its card at Peek`, page.url());
  const inSafe = async () => {
    const dot = await readDot(page, file.key);
    const rect = await mapFrameRect(page, "safe");
    const top = await sheetTop();
    return { dot, rect, top, ok: !!dot && dot.cx >= rect[0] && dot.cx <= rect[2] && dot.cy >= rect[1] && dot.cy <= rect[3] && dot.cy < top };
  };
  const atPeek = await inSafe();
  report(atPeek.ok, `${label}: the selected file sits in the safe rect, above the sheet at Peek`, JSON.stringify(atPeek));

  // §3.3: raising the sheet eases the camera only if it would cover the file.
  await page.locator("[data-sheet-grabber]").click();
  await page.waitForTimeout(800);
  const atHalf = await inSafe();
  report((await sheetDetent(page)) === "half" && atHalf.ok, `${label}: at Half the file is still in the (smaller) safe rect, above the sheet`, JSON.stringify(atHalf));

  // §3.5: panning the map with the sheet raised returns it to Peek (> 24 px).
  const empty = await findEmptyPoint(page, profile.viewport.width, 360);
  const from = empty ?? [profile.viewport.width / 2, 200];
  await page.mouse.move(from[0], from[1]);
  await page.mouse.down();
  const sx = from[0] > profile.viewport.width / 2 ? -1 : 1; // stay on screen
  await page.mouse.move(from[0] + 15 * sx, from[1], { steps: 3 });
  await page.waitForTimeout(100);
  const mid = await sheetDetent(page);
  await page.mouse.move(from[0] + 50 * sx, from[1] + 10, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(450);
  report(mid === "half" && (await sheetDetent(page)) === "peek" && new URL(page.url()).searchParams.get("file") === doc.F[index],
    `${label}: a pan under 24 px leaves the sheet; past 24 px it returns to Peek, selection kept`, `mid=${mid} after=${await sheetDetent(page)}`);

  // §3.5: a tap on empty map clears the selection in one step (no zoom).
  const blank = await findEmptyPointWithZoomOut(page, profile.viewport.width, profile.viewport.height);
  if (blank) {
    const beforeTap = await stableBox(page);
    await tap(page, profile, blank[0], blank[1]);
    const url = new URL(page.url());
    report(!url.searchParams.has("file") && !url.searchParams.has("d") && (await page.locator('[data-sheet-card="overview"]').count()) === 1,
      `${label}: one tap on empty map clears the selection`, url.toString());
    report(boxesClose(beforeTap, await stableBox(page)), `${label}: and does not move or zoom the map`);
  } else {
    report(false, `${label}: an empty-map tap clears the selection`, "no empty map point");
  }

  // The close button clears too (§3.5). (The empty-tap step may have
  // zoomed out to find water, so the district is picked again.)
  const again = await pickDistrictPoint(page, true);
  if (again) await tap(page, profile, again.x, again.y);
  const close = page.locator('[data-phone-sheet] button[aria-label="Clear selection"]');
  if (await close.count()) {
    const box = await close.boundingBox();
    await close.click();
    await page.waitForTimeout(300);
    report(box.width >= 44 && box.height >= 44 && !new URL(page.url()).searchParams.has("d") && !new URL(page.url()).searchParams.has("file"),
      `${label}: the sheet's 44 px close button clears the selection`);
  } else {
    report(false, `${label}: the sheet's close button clears the selection`, "no selection to close");
  }
  await context.close();
}

/** §3.4: back pops search, the Layers sheet, the sheet height and the
 * selection, in that order, and only then leaves the map. Deep links land
 * on their selection; a reload never lands in an overlay. */
async function checkPhoneBackStack(browser, base, profile) {
  const label = `phone back stack (django) / ${profile.name}`;
  console.log(`\n${label}`);
  const { context, page } = await phonePage(browser, profile);
  const back = async () => {
    await page.goBack({ waitUntil: "commit", timeout: 5000 }).catch(() => null);
    await page.waitForTimeout(500);
  };
  const stateOf = async () => {
    const url = new URL(page.url());
    return {
      path: url.pathname,
      d: url.searchParams.get("d"),
      file: url.searchParams.get("file"),
      search: (await page.locator("[data-search-layer]").count()) > 0,
      layers: (await page.locator("[data-layers-sheet]").count()) > 0,
      detent: (await page.locator("[data-phone-sheet]").count()) ? await sheetDetent(page) : null,
    };
  };
  const open = async () => {
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(300);
    await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("svg.map-svg path.hit");
    await page.waitForTimeout(700);
    const pt = await pickDistrictPoint(page, true);
    if (pt) await tap(page, profile, pt.x, pt.y);
    return pt?.key.split(":")[1] ?? null;
  };

  // Selection, Half, Layers.
  let d = await open();
  if (!d) {
    report(false, `${label}: setup`, "no tappable district");
    await context.close();
    return;
  }
  await page.locator("[data-sheet-details]").click();
  await page.waitForTimeout(380);
  await openLayersSheet(page);
  const s0 = await stateOf();
  report(s0.d === d && s0.detent === "half" && s0.layers, `${label}: setup -- a district tapped on the map, sheet at Half, Layers open`, JSON.stringify(s0));
  await back();
  const s1 = await stateOf();
  report(!s1.layers && s1.detent === "half" && s1.d === d && s1.path === "/django/django", `${label}: back 1 closes the Layers sheet only`, JSON.stringify(s1));
  await back();
  const s2 = await stateOf();
  report(s2.detent === "peek" && s2.d === d && s2.path === "/django/django", `${label}: back 2 returns the sheet to Peek, selection kept`, JSON.stringify(s2));
  await back();
  const s3 = await stateOf();
  report(!s3.d && !s3.file && s3.path === "/django/django", `${label}: back 3 clears the selection and stays on the map`, JSON.stringify(s3));
  await back();
  const s4 = await stateOf();
  report(s4.path === "/", `${label}: back 4 leaves the map`, JSON.stringify(s4));

  // Selection, Half, Search.
  d = await open();
  await page.locator("[data-sheet-details]").click();
  await page.waitForTimeout(380);
  await page.locator("[data-open-search]").click();
  await page.waitForSelector("[data-search-layer]");
  const input = await page.locator('[data-search-layer] input[data-search-input]').evaluate((el) => ({
    focused: document.activeElement === el,
    size: parseFloat(getComputedStyle(el).fontSize),
  }));
  report(input.focused && input.size >= 16, `${label}: the pill opens search full screen, focused, at 16 px`, JSON.stringify(input));
  await back();
  const t1 = await stateOf();
  report(!t1.search && t1.detent === "half" && t1.d === d, `${label}: back first closes search, restoring the selection`, JSON.stringify(t1));
  await back();
  const t2 = await stateOf();
  report(t2.detent === "peek" && t2.d === d, `${label}: then the sheet height`, JSON.stringify(t2));
  await back();
  const t3 = await stateOf();
  report(!t3.d && t3.path === "/django/django", `${label}: then the selection`, JSON.stringify(t3));
  await back();
  report((await stateOf()).path === "/", `${label}: and only then leaves the map`);

  // An overlay closed from the UI costs no extra back press.
  d = await open();
  await page.locator("[data-sheet-details]").click();
  await page.waitForTimeout(380);
  await openLayersSheet(page);
  await closeLayersSheet(page);
  await page.locator("[data-sheet-grabber]").click(); // half -> full
  await page.waitForTimeout(380);
  await page.locator("[data-sheet-grabber]").click(); // full -> peek
  await page.waitForTimeout(380);
  await back();
  const u1 = await stateOf();
  report(!u1.d && u1.path === "/django/django", `${label}: with the sheet and Layers closed from the UI, one back clears the selection`, JSON.stringify(u1));

  // A deep link lands on its selection; back clears it before leaving.
  const doc = await (await context.request.get(`${base}/maps/django/django.json`)).json();
  const file = doc.F[doc.L[0][0]];
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.goto(`${base}/django/django?file=${encodeURIComponent(file)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  report(new URL(page.url()).searchParams.get("file") === file && (await page.locator('[data-sheet-card="file"]').count()) === 1 && (await sheetDetent(page)) === "peek",
    `${label}: a ?file= deep link lands on its card at Peek`);
  // A reload never lands in an overlay, and keeps the selection (the URL).
  await page.locator("[data-open-search]").click();
  await page.waitForSelector("[data-search-layer]");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(700);
  const r = await stateOf();
  report(!r.search && !r.layers && r.detent === "peek" && r.file === file, `${label}: a reload never lands in an overlay and keeps the selection`, JSON.stringify(r));
  await back();
  const r1 = await stateOf();
  report(!r1.file && r1.path === "/django/django", `${label}: back from the reloaded deep link clears its selection first`, JSON.stringify(r1));
  await back();
  report((await stateOf()).path === "/", `${label}: then leaves the map`);
  await context.close();
}

/** Issue #177 (the owner's iPhone pass, 2026-09-28: "no way to go back or
 * switch repos"): the pill's repository button opens the repository sheet
 * -- the map on screen, the other mapped repositories as 56 px rows, Map
 * another repository, Home. Picking a row loads that map; Home reaches /;
 * Map another repository reaches Home's field, focused; back closes the
 * sheet first. Also in landscape, where it opens as a left panel. */
async function checkPhoneRepoSheet(browser, base, profile) {
  const label = `phone repository sheet (django) / ${profile.name}`;
  console.log(`\n${label}`);
  const { context, page } = await phonePage(browser, profile);
  const back = async () => {
    await page.goBack({ waitUntil: "commit", timeout: 5000 }).catch(() => null);
    await page.waitForTimeout(500);
  };
  const open = async (query = "") => {
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(300);
    await page.goto(`${base}/django/django${query}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("svg.map-svg path.hit");
    await page.waitForTimeout(700);
  };
  const openSheet = async () => {
    await page.locator("[data-switch-repo]").click();
    await page.waitForSelector("[data-repo-sheet]");
    await page.waitForTimeout(200);
  };

  await open();
  await openSheet();
  const sheet = await page.evaluate(() => {
    const el = document.querySelector("[data-repo-sheet]");
    const r = el.getBoundingClientRect();
    return {
      current: el.querySelector("[data-repo-current]")?.textContent ?? "",
      rows: [...el.querySelectorAll("[data-repo-row]")].map((a) => ({ slug: a.getAttribute("data-repo-row"), h: Math.round(a.getBoundingClientRect().height), href: a.getAttribute("href") })),
      another: el.querySelector("[data-repo-map-another]")?.getBoundingClientRect().height ?? 0,
      home: el.querySelector("[data-repo-home]")?.getBoundingClientRect().height ?? 0,
      box: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) },
      expanded: document.querySelector("[data-switch-repo]")?.getAttribute("aria-expanded"),
    };
  });
  report(sheet.current.includes("django/django") && /files/.test(sheet.current), `${label}: the sheet shows the repository on screen`, sheet.current);
  report(sheet.rows.length > 0 && sheet.rows.every((r) => r.h >= 56 && r.slug !== "django/django" && r.href?.startsWith("/")),
    `${label}: the other mapped repositories are 56 px rows, links to their maps`, JSON.stringify(sheet.rows));
  report(sheet.another >= 56 && sheet.home >= 56, `${label}: "Map another repository" and "Home" are 56 px rows`, JSON.stringify({ another: sheet.another, home: sheet.home }));
  report(sheet.expanded === "true", `${label}: the pill's repository button says the sheet is open`);
  const vw = profile.viewport.width;
  const vh = profile.viewport.height;
  const map = await page.locator("[data-phone-shell]").boundingBox();
  report(
    profile.landscape ? sheet.box.left === 0 && sheet.box.top === Math.round(map.y) && sheet.box.bottom === vh && sheet.box.right <= 400 : sheet.box.left === 0 && sheet.box.right === vw && sheet.box.bottom === vh,
    `${label}: it opens as ${profile.landscape ? "a left panel, full height (§9)" : "a bottom sheet"}`,
    JSON.stringify(sheet.box),
  );

  // Back closes it first: a selection and a raised sheet stay.
  const pt = await (async () => {
    await page.locator('button[aria-label="Close repositories"]').click();
    await page.waitForTimeout(200);
    return pickDistrictPoint(page, true);
  })();
  if (pt) {
    await tap(page, profile, pt.x, pt.y);
    const d = pt.key.split(":")[1];
    if (!profile.landscape) {
      await page.locator("[data-sheet-details]").click();
      await page.waitForTimeout(380);
    }
    await openSheet();
    await back();
    const after = {
      path: new URL(page.url()).pathname,
      d: new URL(page.url()).searchParams.get("d"),
      repos: await page.locator("[data-repo-sheet]").count(),
      detent: await sheetDetent(page),
    };
    report(after.repos === 0 && after.path === "/django/django" && after.d === d && after.detent === (profile.landscape ? "peek" : "half"),
      `${label}: back closes the repository sheet first, keeping the selection and the sheet height`, JSON.stringify(after));
  } else {
    report(false, `${label}: back closes the repository sheet first`, "no tappable district");
  }

  // Picking another mapped repository loads its map.
  await open();
  await openSheet();
  const target = sheet.rows.find((r) => r.slug === "prometheus/prometheus")?.slug ?? sheet.rows[0]?.slug;
  if (target) {
    await page.locator(`[data-repo-row="${target}"]`).click();
    await page.waitForURL((u) => u.pathname === `/${target}`, { timeout: 10_000 }).catch(() => null);
    await page.waitForSelector("svg.map-svg path.hit");
    await page.waitForTimeout(800);
    const pill = await page.locator("[data-switch-repo]").textContent();
    report(new URL(page.url()).pathname === `/${target}` && pill.includes(target) && (await page.locator("[data-repo-sheet]").count()) === 0,
      `${label}: picking ${target} loads its map, with the sheet closed`, `${page.url()} pill=${pill}`);
    report(fitsWithinRect(await districtUnionBox(page), await mapFrameRect(page)), `${label}: and the new map fits its own frame`);
    await back();
    report(new URL(page.url()).pathname === "/django/django" && (await page.locator("[data-repo-sheet]").count()) === 0,
      `${label}: back from it returns to the previous map, not to a stale repository sheet`, page.url());
  } else {
    report(false, `${label}: picking another mapped repository loads its map`, "the catalogue lists no other repository");
  }

  // Home from the sheet reaches /.
  await open();
  await openSheet();
  await page.locator("[data-repo-home]").click();
  await page.waitForURL((u) => u.pathname === "/", { timeout: 10_000 }).catch(() => null);
  await page.waitForTimeout(400);
  report(new URL(page.url()).pathname === "/" && (await page.locator("[data-catalogue-row], [data-repo-field]").count()) > 0, `${label}: Home in the sheet reaches Home (/)`, page.url());

  // Map another repository: Home's field, focused.
  await open();
  await openSheet();
  await page.locator("[data-repo-map-another]").click();
  await page.waitForURL((u) => u.pathname === "/", { timeout: 10_000 }).catch(() => null);
  await page.waitForTimeout(500);
  const focused = await page.evaluate(() => document.activeElement?.hasAttribute("data-repo-field") ?? false);
  report(new URL(page.url()).pathname === "/" && focused, `${label}: "Map another repository" lands on Home with the repository field focused`, `${page.url()} focused=${focused}`);

  // Back from the map reaches Home when Home is where it was opened from.
  await open();
  await back();
  report(new URL(page.url()).pathname === "/", `${label}: back from a map opened from Home reaches Home`, page.url());
  await context.close();
}

/** Drags a finger through Chromium's real touch pipeline (CDP), so
 * touch-action, native scrolling and pointercancel all apply as on a phone
 * -- Playwright's mouse would never scroll the sheet's content. */
async function touchDragVertical(page, cdp, x, y0, dy, steps = 14) {
  const pt = (y) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pt(y0) });
  for (let i = 1; i <= steps; i++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pt(y0 + (dy * i) / steps) });
    await page.waitForTimeout(24);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(500);
}

/** Issue #177 (owner, 2026-09-28: "when details opened, unable to drag down
 * to collapse because of scrolling"): at Full, a downward drag that starts
 * with the content at its top lowers the sheet; one that starts mid-scroll
 * scrolls the content, and the next drag lowers the sheet; an upward drag
 * scrolls; the grabber always drags. map/phoneShell.ts's dragOwner is the
 * rule; this drives it with real touches. */
async function checkPhoneSheetDragFromContent(browser, base, profile) {
  const label = `phone sheet drag from scrolled content (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const { context, page } = await phonePage(browser, profile);
  const cdp = await context.newCDPSession(page);
  const { width: W, height: H } = profile.viewport;
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  const body = page.locator("[data-phone-sheet] [data-sheet-body]");
  const scroll = () => body.evaluate((el) => ({ top: Math.round(el.scrollTop), max: el.scrollHeight - el.clientHeight }));
  const toFull = async () => {
    await setSheetDetent(page, "full");
    await page.waitForTimeout(600);
  };
  // Details whose content is taller than the Full sheet: a file's card
  // first; its key-symbol list is capped, so it may fit, and then the
  // largest district's card, then the District index (the overview).
  const sizes = new Map();
  for (const row of doc.N) sizes.set(row[0], (sizes.get(row[0]) ?? 0) + 1);
  const largest = [...sizes].sort((a, b) => b[1] - a[1])[0][0];
  const candidates = [
    { name: "web/app/components/workflow/types.ts's file card", query: `?file=${encodeURIComponent("web/app/components/workflow/types.ts")}` },
    { name: `the largest district's card (d=${largest})`, query: `?d=${largest}` },
    { name: "the District index", query: "" },
  ];
  let used = null;
  let s0 = null;
  for (const c of candidates) {
    await page.goto(`${base}/langgenius/dify${c.query}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("svg.map-svg path.hit");
    await page.waitForTimeout(800);
    await toFull();
    s0 = await scroll();
    if ((await sheetDetent(page)) === "full" && s0.max > 240) {
      used = c.name;
      break;
    }
  }
  report(!!used, `${label}: setup -- details at Full with content taller than the sheet (${used ?? "none found"})`, JSON.stringify(s0));
  // Start in the content, well below the card header (it scrolls away
  // anyway once scrolled) and clear of the grabber.
  const x = W / 2;
  const yContent = Math.round(H * 0.62);

  // Scrolled to the top: a drag down lowers the sheet.
  await body.evaluate((el) => (el.scrollTop = 0));
  await touchDragVertical(page, cdp, x, yContent, 260);
  const a = { detent: await sheetDetent(page), scroll: await scroll() };
  report(a.detent !== "full", `${label}: content at its top, a touch drag down lowers the sheet`, JSON.stringify(a));

  // Mid-scroll: the first drag down scrolls the content, not the sheet...
  await toFull();
  await body.evaluate((el) => (el.scrollTop = 200));
  await page.waitForTimeout(150);
  const before = await scroll();
  await touchDragVertical(page, cdp, x, yContent, 100);
  const b = { detent: await sheetDetent(page), before, scroll: await scroll() };
  report(before.top === 200 && b.detent === "full" && b.scroll.top < before.top, `${label}: content mid-scroll, the first drag down scrolls the content and the sheet stays at Full`, JSON.stringify(b));
  // ...and once it is back at its top, the next drag lowers the sheet.
  await body.evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(150);
  await touchDragVertical(page, cdp, x, yContent, 260);
  const c = { detent: await sheetDetent(page), scroll: await scroll() };
  report(c.detent !== "full", `${label}: back at the top, the next drag down lowers the sheet`, JSON.stringify(c));

  // At Full a drag up scrolls the content.
  await toFull();
  await body.evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(150);
  await touchDragVertical(page, cdp, x, yContent, -180);
  const d = { detent: await sheetDetent(page), scroll: await scroll() };
  report(d.detent === "full" && d.scroll.top > 0, `${label}: at Full a drag up scrolls the content`, JSON.stringify(d));

  // The grabber drags the sheet even with the content scrolled.
  const g = await page.locator("[data-sheet-grabber]").boundingBox();
  await touchDragVertical(page, cdp, g.x + g.width / 2, g.y + g.height / 2, 300);
  const e = { detent: await sheetDetent(page), scroll: await scroll() };
  report(e.detent !== "full", `${label}: with the content scrolled, a drag on the grabber still lowers the sheet`, JSON.stringify(e));

  // Every detent owns a visible scroll viewport. An upward touch scrolls
  // its content; the grabber remains the way to raise the sheet.
  for (const detent of ["half", "peek"]) {
    await setSheetDetent(page, detent);
    await page.waitForTimeout(500);
    // At Peek the card header can fill the visible area; move into the
    // content so this tests content scrolling rather than the drag zone.
    await body.evaluate((el, start) => (el.scrollTop = start), detent === "peek" ? 200 : 0);
    const start = await scroll();
    const box = await body.boundingBox();
    await touchDragVertical(page, cdp, x, Math.min(H - 35, box.y + box.height - 35), -70);
    const state = { detent: await sheetDetent(page), scroll: await scroll() };
    report(state.detent === detent && state.scroll.top > start.top, `${label}: at ${detent} an upward content drag scrolls within the visible sheet`, JSON.stringify(state));
    const geometry = await body.evaluate((el) => ({ bottom: el.getBoundingClientRect().bottom, height: el.clientHeight, shellTop: el.closest("[data-phone-shell]").scrollTop }));
    report(geometry.bottom <= H + 1 && geometry.shellTop === 0, `${label}: at ${detent} the scroll viewport ends on screen and the shell never scrolls`, JSON.stringify(geometry));
  }
  const handle = await page.locator("[data-sheet-grabber]").boundingBox();
  await touchDragVertical(page, cdp, handle.x + handle.width / 2, handle.y + handle.height / 2, -260);
  report((await sheetDetent(page)) !== "peek", `${label}: an upward grabber drag raises the sheet from Peek`, await sheetDetent(page));
  await context.close();
}

/** §4.6: the Layers sheet -- four layers with a meaning each, the ramp and
 * its range for churn and complexity, the package legend, Appearance. */
async function checkPhoneLayersSheet(browser, base, profile) {
  const label = `phone Layers sheet (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const { context, page } = await phonePage(browser, profile);
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(600);
  await openLayersSheet(page);
  const radios = await page.locator('[data-layers-sheet] [role="radio"]').evaluateAll((els) => els.map((el) => ({
    id: el.getAttribute("data-layer-option"), checked: el.getAttribute("aria-checked"), h: el.getBoundingClientRect().height, text: el.textContent,
  })));
  report(radios.map((r) => r.id).join() === "d,c,x,p" && radios.every((r) => r.h >= 44) && radios.filter((r) => r.checked === "true").map((r) => r.id).join() === "d",
    `${label}: a radio list of District, Churn, Complexity, Package, the current one checked`, JSON.stringify(radios));
  const maxCh = Math.max(1, ...doc.N.map((row) => row[5]));
  const maxCx = Math.max(1, ...doc.N.map((row) => row[4]));
  const ramps = await page.locator("[data-ramp-legend]").evaluateAll((els) => els.map((el) => ({ id: el.getAttribute("data-ramp-legend"), text: el.textContent, gradient: getComputedStyle(el.firstElementChild).backgroundImage })));
  report(ramps.length === 2 && ramps[0].text.includes(`1 → ${maxCh}`) && ramps[1].text.includes(`0 → ${maxCx}`) && ramps.every((r) => r.gradient.includes("gradient")),
    `${label}: churn and complexity show the renderer's ramp with its range`, JSON.stringify(ramps));
  await page.locator('[data-layer-option="c"]').click();
  report(new URL(page.url()).searchParams.get("layer") === "c" && (await page.locator('[data-layer-option="c"]').getAttribute("aria-checked")) === "true",
    `${label}: picking Churn switches the map layer`);
  await page.locator('[data-layer-option="p"]').click();
  report((await page.locator("[data-layers-sheet] [data-package-legend]").count()) === 1, `${label}: the package legend is shown under Package`);
  report((await page.locator("[data-layers-sheet] [data-theme-segmented] button").count()) === 3, `${label}: Appearance offers System, Light and Dark`);
  await page.locator("[data-layers-scrim]").click({ position: { x: 20, y: 20 } });
  await page.waitForTimeout(200);
  report((await page.locator("[data-layers-sheet]").count()) === 0 && (await sheetDetent(page)) === "peek", `${label}: tapping the scrim closes it, back to the map sheet`);
  await context.close();
}

/** §4.7: "Path from here" puts the sheet into path mode; the next file tap
 * on the map sets the other end. User-facing copy says path, never route. */
async function checkPhonePathMode(browser, base, profile) {
  const label = `phone path mode (django) / ${profile.name}`;
  console.log(`\n${label}`);
  const { context, page } = await phonePage(browser, profile);
  const doc = await (await context.request.get(`${base}/maps/django/django.json`)).json();
  const anchor = doc.L[0][0];
  await page.goto(`${base}/django/django?file=${encodeURIComponent(doc.F[anchor])}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(800);
  await setSheetDetent(page, "full");
  // (The card's own symbol list may legitimately name code "route"; the
  // copy under test is the card's controls.)
  const pathButtons = await page.locator("[data-path-start]").allInnerTexts();
  report(pathButtons.join("|") === "Path from here|Path to here",
    `${label}: the file card offers "Path from here" / "Path to here" (never "route")`, JSON.stringify(pathButtons));
  await page.locator('[data-path-start="from"]').click();
  await page.waitForTimeout(400);
  const picking = page.locator('[data-sheet-card="path"][data-path-state="picking"]');
  report((await picking.count()) === 1 && (await sheetDetent(page)) === "peek" && (await picking.innerText()).includes(doc.F[anchor].split("/").pop()),
    `${label}: path mode at Peek: "From <file> · pick a destination"`, (await picking.count()) ? await picking.innerText() : "");
  // The next file tapped on the map is the destination -- even in another
  // district (no two-step district tap while picking).
  // The largest tappable file target on screen: Chromium's touch
  // adjustment retargets a tap on a tiny dot to a bigger neighbour (a CI run
  // tapped registry.py's dot and got exceptions.py), which is the browser
  // choosing the file, not path mode.
  const target = await page.evaluate((a) => {
    let best = null;
    for (const el of document.querySelectorAll('svg.map-svg .hit[data-k^="f:"]')) {
      const k = el.getAttribute("data-k");
      if (k === `f:${a}`) continue;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (y < 90 || y > innerHeight - 220 || x < 20 || x > innerWidth - 80) continue;
      if (document.elementFromPoint(x, y)?.closest?.("[data-k]")?.getAttribute("data-k") !== k) continue;
      const area = r.width * r.height;
      if (!best || area > best.area) best = { x, y, index: Number(k.slice(2)), area };
    }
    return best;
  }, anchor);
  if (!target) {
    report(false, `${label}: a destination file is tappable`, "none found");
    await context.close();
    return;
  }
  await tap(page, profile, target.x, target.y);
  const card = page.locator('[data-sheet-card="path"]');
  const state = await card.getAttribute("data-path-state");
  const ends = await card.getAttribute("data-path-ends");
  const text = await card.innerText();
  const tapped = new URL(page.url()).searchParams.get("file") === doc.F[anchor];
  report((state === "found" || state === "none") && ends === `${anchor},${target.index}` && tapped,
    `${label}: tapping a file on the map sets the destination and shows the path`,
    JSON.stringify({ state, ends, expected: `${anchor},${target.index}`, anchor: doc.F[anchor], target: doc.F[target.index], text: text.replace(/\s+/g, " ") }));
  report(!/\broute\b/i.test(text) && new URL(page.url()).searchParams.get("file") === doc.F[anchor], `${label}: the path card says "path", and the selection is unchanged`);
  if (state === "found") {
    await setSheetDetent(page, "half");
    report((await page.locator("[data-path-files] li").count()) >= 2, `${label}: at Half the path's files are listed in order`);
  }
  await page.locator('[data-phone-sheet] button[aria-label="Close path"]').click();
  await page.waitForTimeout(300);
  report((await page.locator('[data-sheet-card="path"]').count()) === 0 && (await page.locator('[data-sheet-card="file"]').count()) === 1,
    `${label}: closing the path returns to the file card`);
  await context.close();
}

// ---------------------------------------------------------------------------
// docs/UX.md phase 6: Home (§4.9) -- the plain one-screen page: wordmark and
// theme button, "Map a codebase" with its field and button, "Mapped
// repositories" as 64px rows built only from what the catalogue actually
// returns, and its States: a loaded catalogue, empty, service unavailable
// with a retry (that state's own copy calls it transient), and input
// validation in plain words (the reserved-name refusal is part of that same
// state -- routes/reserved.ts). The pure parsing behind validation is
// check-repo-input.ts; this drives the real page, against the mock API
// (mock-api-server.mjs, already running for the job-progress checks below)
// and route-mocked catalogue responses -- the same page.route() technique
// check-legacy-terrain.mjs and checkDistrictRefinement already use.
// ---------------------------------------------------------------------------

async function reportHomeInformation(page, label, bindings) {
  const { checkBlockInformation } = await import(pathToFileURL(process.env.TOLMAP_BLOCK_CHECK).href);
  const information = await checkBlockInformation(page, bindings);
  report(information.findings.length === 0, label, JSON.stringify(information));
}

async function checkHomeLoaded(browser, base) {
  const label = "Home: loaded catalogue (mock API + bundled maps)";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.locator("[data-catalogue-row]").first().waitFor({ timeout: 15_000 });

  report((await page.locator("h1", { hasText: "Map a codebase" }).count()) === 1, `${label}: leads with "Map a codebase"`);
  report((await page.locator("[data-repo-field]").count()) === 1, `${label}: has the repository field`);
  report((await page.locator('button[type="submit"]', { hasText: "Map it" }).count()) === 1, `${label}: has the "Map it" button`);
  report((await page.locator("[data-theme-toggle]").count()) === 1, `${label}: has the theme button`);

  // mock-api-server.mjs's cached entry: files: 2, districts: 1, lang: "py" --
  // this row must show exactly that, nothing invented, and "district"
  // singular for a count of 1.
  const row = page.locator("[data-catalogue-row]", { hasText: "mockorg/already-indexed" });
  report((await row.count()) === 1, `${label}: the mock API's cached repo appears as a row`);
  const rowText = (await row.innerText()).replace(/\s+/g, " ");
  report(
    /\b2\b.*files/.test(rowText) && /\b1\b.*district\b/.test(rowText) && /\bpy\b/.test(rowText) && !/districts/.test(rowText),
    `${label}: the row shows files, districts (singular for a count of 1) and language, straight from the API`,
    rowText,
  );
  await reportHomeInformation(page, `${label}: repository counts appear once`, {
    metrics: [{
      key: "files-and-districts/mockorg-already-indexed/current-map",
      selector: '[data-catalogue-row]:has-text("mockorg/already-indexed")',
      required: true,
    }],
  });

  await context.close();
}

async function checkHomeEmptyCatalogue(browser, base) {
  const label = "Home: empty catalogue";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  // Static index AND the (reachable) service both empty -- the merge
  // (src/data/queries.ts) has nothing from either side, which is "empty",
  // not "unavailable". The service is left reachable on purpose: a review
  // screenshot of this state visually confirmed that failing /api/healthz
  // instead also disabled the submit form and showed its own "service isn't
  // reachable" line, which reads as two contradictory messages on one
  // screen -- this is a genuinely empty catalogue, not an outage.
  await page.route("**/maps/index.json", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/maps", (route) => route.fulfill({ json: [] }));
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.locator("[data-catalogue-empty]").waitFor({ timeout: 15_000 });
  report((await page.locator("[data-catalogue-row]").count()) === 0, `${label}: no rows`);
  report(/no repositories mapped/i.test(await page.locator("[data-catalogue-empty]").innerText()), `${label}: plain empty-state copy, not a raw "0 results"`);
  report((await page.locator("[data-catalogue-error]").count()) === 0, `${label}: not shown as an error -- an empty list is not a failure`);
  report(!(await page.locator('[data-repo-field]').isDisabled()), `${label}: the service is reachable -- the submit field stays enabled`);
  await reportHomeInformation(page, `${label}: empty catalogue stays compact`, {
    states: [{ id: "empty-catalogue", selector: "[data-catalogue-empty]", state: "empty",
      maxHeight: 44, fullCard: '[data-catalogue-empty]:has(h1, h2)', required: true }],
  });
  await context.close();

  // A Docker image can omit the generated index altogether. A missing static
  // index is the same as an empty one; it must not turn Home into an outage.
  const missingContext = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const missingPage = await missingContext.newPage();
  await missingPage.route("**/maps/index.json", (route) => route.fulfill({ status: 404, body: "" }));
  await missingPage.route("**/api/maps", (route) => route.fulfill({ json: [] }));
  await missingPage.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await missingPage.locator("[data-catalogue-empty]").waitFor({ timeout: 15_000 });
  report((await missingPage.locator("[data-catalogue-row]").count()) === 0, `${label}: a missing static index has no rows`);
  report((await missingPage.locator("[data-catalogue-error]").count()) === 0, `${label}: a missing static index is treated as empty, not an error`);
  report(!(await missingPage.locator('[data-repo-field]').isDisabled()), `${label}: a missing static index leaves the reachable service enabled`);
  await missingContext.close();
}

async function checkUnknownMapDeepLink(browser, base) {
  const label = "Map: unknown deep link reaches the not-mapped state";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const slug = "not-mapped-yet/repository";
  await page.route("**/maps/index.json", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/maps", (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/maps/${slug}`, (route) => route.fulfill({ status: 404, body: "" }));
  await page.route(`**/maps/${slug}.json`, (route) => route.fulfill({ status: 404, body: "" }));
  await page.goto(`${base}/${slug}`, { waitUntil: "domcontentloaded" });
  const state = page.getByText(`couldn't load ${slug}.`, { exact: true });
  await state.waitFor({ timeout: 15_000 });
  report((await state.count()) === 1, `${label}: shows MapView's existing not-mapped state`);
  report(pageErrors.length === 0, `${label}: no page exception`, pageErrors.join("; "));
  await context.close();
}

async function checkHomeServiceUnavailable(browser, base) {
  const label = "Home: service unavailable, with a retry (transient)";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  let failing = true;
  await page.route("**/maps/index.json", (route) => (failing ? route.fulfill({ status: 500, body: "" }) : route.continue()));
  await page.route("**/api/healthz", (route) => (failing ? route.fulfill({ status: 503, body: "" }) : route.continue()));
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.locator("[data-catalogue-error]").waitFor({ timeout: 15_000 });
  const msg = (await page.locator("[data-catalogue-error]").innerText()).replace(/\s+/g, " ");
  report(!/\{|error_code|fetch|failed|500|503/i.test(msg) && msg.trim().length > 0, `${label}: a clear message, not a raw fetch error`, msg);
  report((await page.locator("[data-catalogue-retry]").count()) === 1, `${label}: offers a retry`);

  // The outage clears; Retry must recover without a page reload.
  failing = false;
  await page.locator("[data-catalogue-retry]").click();
  await page.locator("[data-catalogue-row]").first().waitFor({ timeout: 15_000 });
  report((await page.locator("[data-catalogue-error]").count()) === 0, `${label}: retry recovers without a reload`);
  await context.close();
}

async function checkHomeValidation(browser, base) {
  const label = "Home: input validation (plain words)";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  const field = page.locator("[data-repo-field]");
  await field.waitFor();

  await field.fill("not a repo at all");
  await page.locator('button[type="submit"]').click();
  const shapeMsg = await page.locator("[data-repo-validation-error]").innerText();
  report(
    /owner\/name|github\.com/i.test(shapeMsg) && !/\{|error_code|invalid_request/i.test(shapeMsg),
    `${label}: an unparseable value gets a plain-words message, not the wire shape`,
    shapeMsg,
  );
  report(new URL(page.url()).pathname === "/", `${label}: nothing is submitted`);

  // Reserved-name refusal (routes/reserved.ts) is client-side, same as the
  // router's own belt-and-braces check -- part of this same State.
  await field.fill("admin/anything");
  await page.locator('button[type="submit"]').click();
  const reservedMsg = await page.locator("[data-repo-validation-error]").innerText();
  report(/reserved/i.test(reservedMsg) && /admin/.test(reservedMsg), `${label}: a reserved owner is refused client-side`, reservedMsg);

  await field.fill("django/django");
  await page.waitForTimeout(150);
  report((await page.locator("[data-repo-validation-error]").count()) === 0, `${label}: the message clears once the field changes`);

  await context.close();
}

// ---------------------------------------------------------------------------
// docs/UX.md phase 3: search (§4.8, §7.2) on both profiles. The pure parts
// (grouping, district ranking, highlighting, the keyboard reducer) are
// unit-tested in check-search.ts; these drive the real page: the combobox
// and its listbox, grouped rows with counts and highlights, the empty and
// no-results states, nothing covering the results on the district and the
// package layer, a pick framed above the sheet at Peek (phone), and on
// desktop `/`, the arrows, Enter, Esc, an outside click and focus return.
// ---------------------------------------------------------------------------

/** The search state as the page renders it: the combobox's ARIA, the
 * groups (kind, header count, row count) and the rows. */
async function searchState(page) {
  return page.evaluate(() => {
    const input = document.querySelector("input[data-search-input]");
    if (!input) return null;
    const listId = input.getAttribute("aria-controls");
    const list = listId ? document.getElementById(listId) : null;
    const groups = [...document.querySelectorAll("[data-search-group]")].map((g) => ({
      kind: g.getAttribute("data-search-group"),
      header: g.querySelector("[data-search-group-header]")?.textContent ?? "",
      rows: g.querySelectorAll('[role="option"]').length,
    }));
    const options = [...document.querySelectorAll('[role="listbox"] [role="option"]')].map((o) => {
      const r = o.getBoundingClientRect();
      return {
        id: o.id,
        key: o.getAttribute("data-search-key"),
        kind: o.getAttribute("data-search-option"),
        selected: o.getAttribute("aria-selected"),
        h: r.height,
        fits: o.scrollWidth <= o.clientWidth + 1,
        marks: [...o.querySelectorAll("mark")].map((m) => m.textContent),
        visible: r.bottom > 0 && r.top < innerHeight,
      };
    });
    return {
      role: input.getAttribute("role"),
      expanded: input.getAttribute("aria-expanded"),
      active: input.getAttribute("aria-activedescendant"),
      focused: document.activeElement === input,
      fontSize: parseFloat(getComputedStyle(input).fontSize),
      listRole: list?.getAttribute("role") ?? null,
      groups,
      options,
      state: document.querySelector("[data-search-state]")?.getAttribute("data-search-state") ?? null,
    };
  });
}

/** Every visible result row hit-tests to itself at its centre and at both
 * ends: nothing (the pill, the control column, the sheet, the package
 * legend, the selection panel) draws over the results (§4.8). */
async function resultsUncovered(page) {
  return page.evaluate(() => {
    const out = [];
    let tested = 0;
    for (const o of document.querySelectorAll('[role="listbox"] [role="option"]')) {
      const r = o.getBoundingClientRect();
      // Only rows wholly inside the scrolling list's own box: one scrolled
      // past its edge is clipped by the list, not covered by other chrome.
      const clip = o.closest("[data-search-dropdown], [data-search-results]")?.getBoundingClientRect();
      if (!clip || r.top < clip.top || r.bottom > clip.bottom || r.bottom > innerHeight || r.height === 0) continue;
      const y = Math.min(r.top + r.height / 2, innerHeight - 1);
      tested++;
      for (const x of [r.left + 4, r.left + r.width / 2, r.right - 4]) {
        const hit = document.elementFromPoint(x, y);
        if (!hit || hit.closest('[role="option"]') !== o) out.push({ key: o.getAttribute("data-search-key"), x: Math.round(x), y: Math.round(y), hit: hit?.outerHTML.slice(0, 80) ?? null });
      }
    }
    return { tested, covered: out };
  });
}

async function checkSearch(browser, base, profile) {
  const phone = !!profile.isMobile;
  const label = `search (dify) / ${profile.name} ${profile.viewport.width}x${profile.viewport.height}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  const minRow = phone ? 56 : 32;
  const load = async (query = "") => {
    await page.goto(`${base}/langgenius/dify${query}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("svg.map-svg path.hit");
    await page.waitForTimeout(600);
  };
  const open = async (query = "") => {
    await load(query);
    if (phone) {
      await page.locator("[data-open-search]").click();
      await page.waitForSelector("[data-search-layer] input[data-search-input]");
    } else {
      await page.locator("[data-open-desktop-search]").click();
      await page.waitForSelector("[data-desktop-search] input[data-search-input]");
    }
    await page.waitForTimeout(200);
  };
  const type = async (text) => {
    await page.locator("input[data-search-input]").fill(text);
    await page.waitForTimeout(200);
  };

  // Opened, empty: the combobox is focused (16 px on a phone) and shows the
  // empty state -- a hint and the largest districts -- not a blank layer.
  await open();
  let s = await searchState(page);
  report(!!s && s.role === "combobox" && s.expanded === "true" && s.listRole === "listbox" && s.focused,
    `${label}: search opens as a focused combobox controlling a listbox (§7.2)`, JSON.stringify(s && { role: s.role, expanded: s.expanded, listRole: s.listRole, focused: s.focused }));
  if (phone) report(s.fontSize >= 16, `${label}: the input is 16 px (no iPhone focus zoom, §4.8)`, String(s.fontSize));
  const emptyGroupsExpected = phone
    ? s.groups.length === 1 && s.groups[0].kind === "district" && s.groups[0].rows > 0
    : s.groups.length === 2 && s.groups[0].kind === "district" && s.groups[0].rows > 0 && s.groups[1].kind === "command" && s.groups[1].rows > 0;
  report(s.state === "empty" && emptyGroupsExpected,
    `${label}: empty query shows the largest districts${phone ? "" : " and commands"}`, JSON.stringify({ state: s.state, groups: s.groups }));
  if (phone) {
    const box = await page.locator("[data-search-layer]").boundingBox();
    report(!!box && box.x === 0 && box.y === 0 && Math.abs(box.width - profile.viewport.width) <= 1 && Math.abs(box.height - profile.viewport.height) <= 1,
      `${label}: the search layer fills the visible viewport`, JSON.stringify(box));
  }

  // "workflow": grouped District, Files, Symbols, each header with its count,
  // rows tall enough, the match highlighted, names shown in full.
  await type("workflow");
  s = await searchState(page);
  const order = s.groups.map((g) => g.kind);
  report(order.length >= 2 && order[0] === "district" && order.includes("file") && order.join() === ["district", "file", "symbol"].filter((k) => order.includes(k)).join(),
    `${label}: results are grouped District, Files, Symbols in that order`, JSON.stringify(s.groups));
  report(s.groups.every((g) => g.header.replace(/\s+/g, " ").endsWith(String(g.rows)) && /^(districts?|files?|symbols?)/i.test(g.header)),
    `${label}: every group has a header with its count`, JSON.stringify(s.groups.map((g) => g.header)));
  report(s.options.length > 0 && s.options.every((o) => o.h >= minRow),
    `${label}: every result row is at least ${minRow} px tall`, JSON.stringify(s.options.map((o) => Math.round(o.h))));
  report(s.options.some((o) => o.marks.length) && s.options.every((o) => o.marks.every((m) => m.toLowerCase() === "workflow")),
    `${label}: the match is highlighted, and only the match`, JSON.stringify(s.options.map((o) => o.marks).slice(0, 6)));
  report(s.options.every((o) => o.fits),
    `${label}: long names and paths wrap inside the row instead of being cut (§7.2)`, JSON.stringify(s.options.filter((o) => !o.fits).map((o) => o.key)));
  report(s.options.every((o) => o.selected === "false") && !s.active, `${label}: no row is highlighted before the keyboard moves`);
  const covered = await resultsUncovered(page);
  report(covered.tested > 0 && covered.covered.length === 0, `${label}: nothing covers the results on the district layer`, JSON.stringify({ tested: covered.tested, covered: covered.covered.slice(0, 4) }));

  // Arrow keys move the highlight (aria-activedescendant), wrapping.
  const input = page.locator("input[data-search-input]");
  await input.press("ArrowDown");
  await input.press("ArrowDown");
  s = await searchState(page);
  report(s.active === s.options[1]?.id && s.options[1]?.selected === "true" && s.focused,
    `${label}: ArrowDown moves through the results, focus stays in the input`, JSON.stringify({ active: s.active, second: s.options[1]?.id }));
  await input.press("ArrowUp");
  await input.press("ArrowUp");
  s = await searchState(page);
  report(s.active === s.options[s.options.length - 1]?.id, `${label}: ArrowUp from the first wraps to the last`, JSON.stringify({ active: s.active }));

  // No results.
  await type("zzqqxxj");
  s = await searchState(page);
  report(s.state === "no-results" && s.options.length === 0, `${label}: a query with no match says so`, JSON.stringify({ state: s.state, n: s.options.length }));

  if (phone) {
    // The clear button empties the field and keeps the keyboard up.
    await page.locator("[data-search-clear]").click();
    s = await searchState(page);
    report((await input.inputValue()) === "" && s.focused && s.state === "empty", `${label}: the clear button empties the query, focus kept`);
    const clearBox = await page.locator("[data-search-clear]").count();
    report(clearBox === 0, `${label}: the clear button is gone with the query`);

    // Esc and the back arrow close search; focus returns to the pill.
    await input.press("Escape");
    await page.waitForTimeout(200);
    report((await page.locator("[data-search-layer]").count()) === 0 &&
      (await page.evaluate(() => document.activeElement?.hasAttribute("data-open-search"))),
      `${label}: Esc closes search and focus returns to the pill`);
    await page.locator("[data-open-search]").click();
    await page.locator('[data-search-layer] button[aria-label="Close search"]').click();
    await page.waitForTimeout(200);
    report((await page.locator("[data-search-layer]").count()) === 0, `${label}: the back arrow closes search`);
    // OS back closes search first and stays on the map.
    await page.locator("[data-open-search]").click();
    await page.waitForSelector("[data-search-layer]");
    await page.goBack({ waitUntil: "commit", timeout: 5000 }).catch(() => null);
    await page.waitForTimeout(500);
    report((await page.locator("[data-search-layer]").count()) === 0 && new URL(page.url()).pathname === "/langgenius/dify",
      `${label}: back closes search first and stays on the map (§3.4)`, page.url());

    // A picked file: search closes, the file is selected with the sheet at
    // Peek, and it sits in the safe rect above the sheet (§4.8, §3.3).
    const workflowFile = doc.F.indexOf("web/app/components/workflow/types.ts");
    await load();
    await setSheetDetent(page, "half");
    await page.locator("[data-open-search]").click();
    await type("workflow/types.ts");
    const row = page.locator(`[data-search-key="f${workflowFile}"]`);
    if (workflowFile < 0 || !(await row.count())) {
      report(false, `${label}: a file result is listed for its path`, `index=${workflowFile}`);
    } else {
      await row.click();
      await page.waitForTimeout(900);
      const dot = await readDot(page, `f:${workflowFile}`);
      const rect = await mapFrameRect(page, "safe");
      const top = await page.locator("[data-phone-sheet]").evaluate((el) => el.getBoundingClientRect().top);
      report((await page.locator("[data-search-layer]").count()) === 0 && new URL(page.url()).searchParams.get("file") === doc.F[workflowFile] &&
        (await sheetDetent(page)) === "peek" && (await page.locator('[data-sheet-card="file"]').count()) === 1,
        `${label}: picking a file closes search and selects it with the sheet at Peek (even from Half)`, page.url());
      report(!!dot && dot.cx >= rect[0] && dot.cx <= rect[2] && dot.cy >= rect[1] && dot.cy <= rect[3] && dot.cy < top,
        `${label}: the picked file is in the safe rect, above the sheet`, JSON.stringify({ dot, rect, top }));
    }

    // A picked district: selected, card at Peek, its label above the sheet.
    await page.locator("[data-open-search]").click();
    await type("workflow");
    const dRow = page.locator('[data-search-option="district"]').first();
    const dKey = await dRow.getAttribute("data-search-key");
    await dRow.click();
    await page.waitForTimeout(900);
    const d = dKey?.slice(1);
    const top2 = await page.locator("[data-phone-sheet]").evaluate((el) => el.getBoundingClientRect().top);
    // The district's outline and name (every element keyed d:<id>), as one
    // box: how much of it shows between the pill and the sheet.
    const shown = await page.evaluate(({ d, top }) => {
      let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      for (const el of document.querySelectorAll(`svg.map-svg [data-k="d:${d}"]`)) {
        const q = el.getBoundingClientRect();
        if (!q.width && !q.height) continue;
        l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom);
      }
      if (!Number.isFinite(l)) return null;
      const w = Math.min(r, innerWidth) - Math.max(l, 0);
      const h = Math.min(b, top) - Math.max(t, 60);
      return { box: [l, t, r, b].map(Math.round), visibleArea: Math.max(0, w) * Math.max(0, h) };
    }, { d, top: top2 });
    report(new URL(page.url()).searchParams.get("d") === d && (await sheetDetent(page)) === "peek" && (await page.locator('[data-sheet-card="district"]').count()) === 1,
      `${label}: picking a district selects it with its card at Peek`, page.url());
    report(!!shown && shown.visibleArea >= 2000,
      `${label}: the picked district is on screen above the sheet`, JSON.stringify({ shown, top2 }));
  } else {
    // Esc closes the desktop command palette and returns focus to its opener.
    await input.press("Escape");
    await page.locator("[data-desktop-search]").waitFor({ state: "detached" });
    report((await page.locator("[data-search-palette]").count()) === 0 &&
      (await page.evaluate(() => document.activeElement?.matches("[data-open-desktop-search]") ?? false)),
      `${label}: Esc closes the palette and focus returns to Search`);

    // `/` from a map control opens search; Esc hands focus back to that control.
    const zoomIn = page.locator('button[aria-label="Zoom in"]');
    await zoomIn.focus();
    await page.keyboard.press("/");
    await page.locator("[data-desktop-search] input[data-search-input]").waitFor();
    s = await searchState(page);
    report(s.focused && s.expanded === "true" && (await page.locator("[data-desktop-search]").count()) === 1,
      `${label}: / opens desktop search with its combobox focused`);
    await page.keyboard.press("Escape");
    await page.locator("[data-desktop-search]").waitFor({ state: "detached" });
    report((await page.locator("[data-search-palette]").count()) === 0 &&
      (await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Zoom in",
      `${label}: Esc closes it and focus returns to the opener`);

    // Enter picks the highlighted row; focus returns to the opener.
    await zoomIn.focus();
    await page.keyboard.press("/");
    await type("workflow");
    s = await searchState(page);
    const target = s.options.find((o) => o.kind === "file");
    const steps = s.options.findIndex((o) => o.kind === "file") + 1;
    for (let k = 0; k < steps; k++) await input.press("ArrowDown");
    await input.press("Enter");
    await page.waitForTimeout(500);
    const pickedFile = target ? doc.F[Number(target.key.slice(1))] : null;
    report(!!target && new URL(page.url()).searchParams.get("file") === pickedFile && (await page.locator("[data-search-palette]").count()) === 0,
      `${label}: Enter picks the highlighted result and closes the palette`, JSON.stringify({ target, url: page.url() }));
    report((await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Zoom in", `${label}: after a pick, focus is back on the opener`);

    // The modal palette owns the page until it closes. Typing filters its
    // result list; Esc returns to the search icon, and ? opens the keyboard
    // list from the map.
    await page.locator("[data-open-desktop-search]").click();
    await page.locator("[data-desktop-search] input[data-search-input]").waitFor();
    await input.click();
    await type("types");
    report((await page.locator("[data-search-palette]").count()) === 1 &&
      (await page.locator('[data-search-group="file"]').count()) > 0,
      `${label}: typing filters results inside the palette`);
    await input.press("Escape");
    await page.locator("[data-desktop-search]").waitFor({ state: "detached" });
    report((await page.locator("[data-search-palette]").count()) === 0 &&
      (await page.evaluate(() => document.activeElement?.matches("[data-open-desktop-search]") ?? false)),
      `${label}: Esc closes the filtered palette and restores focus`);
    await page.keyboard.press("Shift+/");
    await page.locator("[data-keyboard-dialog]").waitFor();
    report((await page.locator("[data-keyboard-dialog]").count()) === 1, `${label}: ? opens the keyboard dialog`);
    await page.keyboard.press("Escape");
    await page.locator("[data-keyboard-dialog]").waitFor({ state: "detached" });

    // A picked district is selected and panned to.
    await page.locator("[data-open-desktop-search]").click();
    await page.locator("[data-desktop-search] input[data-search-input]").waitFor();
    await input.click();
    await type("workflow");
    await page.locator('[data-search-option="district"]').first().click();
    await page.waitForTimeout(600);
    report(new URL(page.url()).searchParams.has("d") && (await page.locator("[data-search-palette]").count()) === 0,
      `${label}: clicking a district result selects the district`, page.url());
  }

  // The package layer: its legend (desktop, bottom-left; phone, in the
  // Layers sheet) and every other chrome layer stay under the results.
  await open("?layer=p");
  await type("a");
  const coveredP = await resultsUncovered(page);
  s = await searchState(page);
  report(s.options.length > 0 && coveredP.tested > 0 && coveredP.covered.length === 0, `${label}: nothing covers the results on the package layer`, JSON.stringify({ tested: coveredP.tested, covered: coveredP.covered.slice(0, 4) }));
  if (!phone) {
    report((await page.locator("[data-package-legend]").count()) === 1, `${label}: (the package legend is on screen under the dropdown)`);
  }
  await context.close();
}

// ---------------------------------------------------------------------------
// docs/UX.md phase 7a: landscape, tablet and desktop (§5, §9). The pure
// parts -- the profile table, the safe rectangles with every safe-area
// inset, the repository select's counts (issue #171) -- are unit-tested in
// check-layout-profile.ts; these drive the real page at each profile's
// sizes: the layout the page chose and its chrome, the fit, and CLAUDE.md's
// acceptance bar (districts named, landmarks listed, tapping or clicking a
// district, a file and a symbol each produces a card) on every profile.
// ---------------------------------------------------------------------------

const LAYOUT_PROFILES = [
  { name: "landscape-667x375", expect: "landscape", viewport: { width: 667, height: 375 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: "landscape-844x390", expect: "landscape", viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: "tablet-768x1024", expect: "tablet", viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: "tablet-1024x768", expect: "tablet", viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: "desktop-1440x900", expect: "desktop", viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false },
];

/** A file that hit-tests to itself, with symbols, on the visible map. */
async function pickFileTarget(page, doc) {
  return page.evaluate((doc) => {
    const els = [...document.querySelectorAll('svg.map-svg .hit[data-k^="f:"]')];
    const withSymbols = els.filter((el) => doc.S?.[el.getAttribute("data-k").slice(2)]?.length);
    for (const el of [...withSymbols, ...els]) {
      const index = Number(el.getAttribute("data-k").slice(2));
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue;
      if (document.elementFromPoint(x, y)?.closest?.("[data-k]")?.getAttribute("data-k") !== `f:${index}`) continue;
      return { x, y, index, file: doc.F[index] };
    }
    return null;
  }, doc);
}

async function checkProfileLayout(browser, base, profile) {
  const label = `layout and acceptance bar (django) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const { width: vw, height: vh } = profile.viewport;
  const doc = await (await context.request.get(`${base}/maps/django/django.json`)).json();
  await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(800);

  const got = await layoutProfileOf(page);
  report(got === profile.expect, `${label}: the page chose the ${profile.expect} layout (§9)`, String(got));
  report(fitsWithinRect(await districtUnionBox(page), await mapFrameRect(page)), `${label}: the opening fit lies within the safe rect`);
  if (profile.expect === "landscape") {
    const map = await page.locator("[data-phone-shell]").boundingBox();
    const sheet = await page.locator("[data-side-sheet]").boundingBox();
    const pill = await page.locator("[data-search-pill]").boundingBox();
    const column = await page.locator("[data-control-column]").boundingBox();
    report(!!sheet && Math.abs(sheet.x) <= 1 && Math.abs(sheet.width - 360) <= 1 && Math.abs(sheet.height - map.height) <= 1,
      `${label}: the 360 px side sheet spans the height of the map`, JSON.stringify(sheet));
    report(!!pill && !!sheet && pill.x >= sheet.x + sheet.width && pill.x + pill.width <= vw && pill.height === 48,
      `${label}: the search pill sits over the map beside the sheet, as in portrait`, JSON.stringify(pill));
    report(!!column && column.x + column.width <= vw - 11 && column.y + column.height <= vh && (await page.locator("[data-side-toggle]").count()) === 1,
      `${label}: the control column is on screen, with the side-sheet toggle`, JSON.stringify(column));
    const ctl = await page.locator("[data-control-column] button").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
    report(ctl.length === 5 && ctl.every((h) => h >= 44), `${label}: control buttons are 44 px`, JSON.stringify(ctl));
    report((await page.locator('[data-desktop-shell], [data-command-bar], [data-desktop-actions], button[aria-label="Enter fullscreen"]').count()) === 0,
      `${label}: never the desktop layout below 500 px of height`);
    const safe = await mapFrameRect(page, "safe");
    report(!!sheet && safe[0] >= sheet.x + sheet.width, `${label}: the map's safe rect is the rest of the screen, right of the sheet`, JSON.stringify(safe));
    await page.locator("[data-side-toggle]").click();
    await page.waitForTimeout(450);
    const shut = await page.locator("[data-side-sheet]").evaluate((el) => el.getBoundingClientRect().right);
    const safeShut = await mapFrameRect(page, "safe");
    report(shut <= 1 && safeShut[0] < 60, `${label}: the toggle collapses the side sheet and the map takes its width`, JSON.stringify({ shut, safeShut }));
    await context.close();
    return;
  }

  const shell = await page.locator("[data-desktop-shell]").boundingBox();
  const header = await page.locator("[data-app-shell]").boundingBox();
  const command = await page.locator("[data-command-bar]").boundingBox();
  const actions = await page.locator("[data-desktop-actions]").boundingBox();
  const panel = page.locator("[data-desktop-panel]");
  const panelBox = await panel.boundingBox();
  const startsOpen = vw >= 900;
  report(!!shell && shell.x === 0 && shell.y === header.y + header.height && Math.abs(shell.width - vw) <= 1 && Math.abs(shell.y + shell.height - vh) <= 1,
    `${label}: the desktop/tablet map fills the viewport below the shared header`, JSON.stringify(shell));
  report(!!command && Math.abs(command.height - 44) <= 1 && Math.abs(command.x - 16) <= 1 && Math.abs(command.y - shell.y - 16) <= 1,
    `${label}: the command bar is 44 px at the 16 px map inset`, JSON.stringify(command));
  report(!!actions && Math.abs(actions.y - shell.y - 16) <= 1 && actions.x + actions.width <= vw - 15,
    `${label}: the action group sits at the top right of the map`, JSON.stringify(actions));
  report((await page.locator('[data-top-bar], aside[data-rail], [data-rail], [data-inspector], [data-quality-strip]').count()) === 0,
    `${label}: no old top bar, rail, inspector or quality strip remains in the desktop DOM`);
  report((await panel.getAttribute("aria-hidden")) === String(!startsOpen),
    `${label}: the panel starts ${startsOpen ? "open" : "hidden"} at the 900 px breakpoint`);
  const zoom = await page.locator('button[aria-label="Zoom in"]').boundingBox();
  const wantedControl = profile.expect === "tablet" ? 44 : 40;
  report(!!zoom && Math.abs(zoom.width - wantedControl) <= 1 && Math.abs(zoom.height - wantedControl) <= 1,
    `${label}: map controls are ${wantedControl} px`, JSON.stringify(zoom));
  const labelsVisible = await page.locator("[data-layer-label]").evaluateAll((els) => els.every((el) => getComputedStyle(el).display !== "none"));
  report(labelsVisible === (vw >= 1180), `${label}: layer labels follow the 1180 px breakpoint`, String(labelsVisible));
  if (profile.expect === "tablet") {
    report(await page.locator("[data-desktop-shell]").getAttribute("data-touch") === "", `${label}: tablet chrome declares touch targets`);
    if (startsOpen) {
      const targets = await page.locator('[data-ui-navigation] a, [data-repo-switcher], [data-layer-segmented] button, [data-action-buttons] button, [data-map-controls] button, [data-hide-panel], [data-index-tab], [data-district-index-row]')
        .evaluateAll((els) => els.map((el) => ({ what: el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 16), h: Math.round(el.getBoundingClientRect().height) })));
      report(targets.length >= 15 && targets.every((t) => t.h >= 44), `${label}: tablet chrome and panel targets are at least 44 px`, JSON.stringify(targets.filter((t) => t.h < 44)));
    } else {
      const tab = await page.locator("[data-panel-tab]").boundingBox();
      report(!!tab && tab.height >= 44, `${label}: the hidden-panel tab remains a 44 px target`, JSON.stringify(tab));
    }
  }

  if (!startsOpen) {
    await page.locator("[data-panel-tab]").click();
    await page.waitForTimeout(350);
  }

  // CLAUDE.md's desktop/tablet acceptance bar: the District overview names
  // districts and the district card keeps the detailed key-file list.
  const overview = page.locator("[data-desktop-overview]");
  const indexText = (await overview.innerText().catch(() => "")) ?? "";
  const biggest = Object.keys(doc.districts).filter((d) => doc.districts[d].class !== "island" && doc.districts[d].class !== "unconnected")
    .sort((a, b) => doc.districts[b].size - doc.districts[a].size)[0];
  const keyFileEls = page.locator("[data-district-index-key-file]");
  const keyFileIndices = await keyFileEls.evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-district-index-key-file"))));
  report(indexText.includes(doc.names[biggest]) && keyFileIndices.length > 0,
    `${label}: districts are named and compact key files are listed in the overview`, `keyFiles=${keyFileIndices.length}`);
  const largestRow = page.locator(`[data-district-index-row="${biggest}"]`);
  if (profile.hasTouch) await largestRow.tap();
  else await largestRow.click();
  const districtCard = page.locator('[data-selection-panel] [data-sheet-card="district"]');
  await districtCard.waitFor();
  await districtCard.locator("[data-district-files-toggle]").click();
  const cardLandmarkIndices = await districtCard.locator("[data-district-key-file]").evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-district-key-file"))));
  const biggestLandmarks = doc.L.filter(([file, kind]) => kind !== "capital" && doc.N[file][0] === Number(biggest)).map(([file]) => file);
  report(cardLandmarkIndices.length > 0 && biggestLandmarks.some((file) => cardLandmarkIndices.includes(file)),
    `${label}: the district card retains its file and landmark detail`, JSON.stringify({ cardLandmarkIndices, biggestLandmarks }));

  const dpt = await pickDistrictPoint(page, profile.hasTouch);
  if (!dpt) {
    report(false, `${label}: tapping a district produces its card`, "no unobstructed district label");
  } else {
    await tap(page, profile, dpt.x, dpt.y);
    report(new URL(page.url()).searchParams.get("d") === dpt.key.split(":")[1] && (await page.locator('[data-selection-panel] [data-sheet-card="district"]').count()) === 1,
      `${label}: tapping a district produces its card`, page.url());
  }
  const empty = await findEmptyPointWithZoomOut(page, vw, vh);
  if (empty) {
    await tap(page, profile, empty[0], empty[1]);
    await page.waitForTimeout(350);
    const url = new URL(page.url());
    report(!url.searchParams.has("d") && !url.searchParams.has("file") && (await page.locator("[data-desktop-overview]").count()) === 1,
      `${label}: an empty map click returns to the District overview`, page.url());
  } else {
    report(false, `${label}: an empty map click returns to the District overview`, "no unobstructed empty point");
  }
  const ft = await pickFileTarget(page, doc);
  if (!ft) {
    report(false, `${label}: tapping a file produces its card`, "no unobstructed file on the map");
  } else {
    await tap(page, profile, ft.x, ft.y);
    // Issue #82 C2's two-step tap: the first tap may select its district.
    if (new URL(page.url()).searchParams.get("file") !== ft.file) {
      const again = await page.evaluate((k) => {
        const el = document.querySelector(`svg.map-svg .hit[data-k="${k}"]`);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        return document.elementFromPoint(x, y)?.closest?.("[data-k]")?.getAttribute("data-k") === k ? { x, y } : null;
      }, `f:${ft.index}`);
      if (again) await tap(page, profile, again.x, again.y);
    }
    report(new URL(page.url()).searchParams.get("file") === ft.file && (await page.locator('[data-selection-panel] [data-sheet-card="file"]').count()) === 1,
      `${label}: tapping a file produces its card`, `expected=${ft.file} url=${page.url()}`);
    const openedPanel = await page.locator("[data-desktop-panel]").boundingBox();
    const safe = await mapFrameRect(page, "safe");
    report(!!openedPanel && Math.abs(openedPanel.width - 360) <= 1 && Math.abs(openedPanel.x - 16) <= 1 && Math.abs(openedPanel.y - shell.y - 72) <= 1,
      `${label}: the selection card is in the 360 px floating panel at 16/72 px`, JSON.stringify(openedPanel));
    report(!!openedPanel && safe[0] >= openedPanel.x + openedPanel.width + 23,
      `${label}: the fit rectangle reserves the open panel and its gap`, JSON.stringify(safe));
    await page.waitForSelector("button[data-outline-row]", { timeout: 15_000 }).catch(() => null);
    const row = page.locator("button[data-outline-row]").first();
    if (await row.count()) {
      const global = await row.getAttribute("data-outline-row");
      if (profile.hasTouch) await row.tap();
      else await row.click();
      await page.waitForTimeout(400);
      report(new URL(page.url()).searchParams.get("hsym") === global && (await page.locator('[data-selection-panel] [data-sheet-card="symbol"]').count()) === 1,
        `${label}: tapping a symbol produces its card`, page.url());
      const symbolRow = await row.boundingBox();
      const symbolHeight = profile.expect === "desktop" ? 34 : 44;
      report(!!symbolRow && Math.abs(symbolRow.height - symbolHeight) <= 1,
        `${label}: symbol rows are ${symbolHeight} px on ${profile.expect}`, JSON.stringify(symbolRow));
    } else {
      report(false, `${label}: tapping a symbol produces its card`, "the file card lists no symbol");
    }
  }
  if (await page.locator('[data-sheet-card="symbol"]').count()) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
    report(!new URL(page.url()).searchParams.has("hsym") && (await page.locator('[data-selection-panel] [data-sheet-card="file"]').count()) === 1,
      `${label}: Esc pops symbol to file`, page.url());
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
    report(!new URL(page.url()).searchParams.has("file") && new URL(page.url()).searchParams.has("d") &&
      (await page.locator('[data-selection-panel] [data-sheet-card="district"]').count()) === 1,
    `${label}: Esc pops file to district`, page.url());
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
    report(!new URL(page.url()).searchParams.has("d") && (await page.locator("[data-desktop-overview]").count()) === 1,
      `${label}: Esc pops district to overview`, page.url());
  }
  await context.close();
}

/** Issue #171, phase 7a: the floating repository menu uses the current map's
 * own file count even when that map is absent from the catalogue. */
async function checkRepoSelectCounts(browser, base) {
  const label = "repository menu and file counts (issue #171, phase 7a) / desktop";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const doc = await (await context.request.get(`${base}/maps/langgenius/dify.json`)).json();
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(500);
  const switcher = page.locator("[data-repo-switcher]");
  await switcher.click();
  const menu = page.locator('[role="menu"][data-repository-menu]');
  await menu.waitFor();
  const current = menu.locator('[data-repository-row="langgenius/dify"]');
  const currentText = (await current.innerText()).replace(/\s+/g, " ").trim();
  report((await menu.count()) === 1 && currentText.includes(`${doc.F.length.toLocaleString("en-US")} files`) && await current.getAttribute("aria-current") === "true",
    `${label}: the current row is checked and counts the ${doc.F.length} files in the map document`, currentText);
  const rows = await menu.locator("[data-repository-row]").evaluateAll((els) => els.map((el) => el.innerText.replace(/\s+/g, " ").trim()));
  report(rows.length > 1, `${label}: mapped repositories appear in the menu`, JSON.stringify(rows));
  const footerLayout = await menu.evaluate((el) => {
    const list = el.querySelector("[data-repository-list]");
    const footer = el.querySelector("[data-repository-footer]");
    const actions = [el.querySelector("[data-repo-map-another]"), el.querySelector("[data-repo-home]")];
    const menuRect = el.getBoundingClientRect();
    const visible = (node) => {
      if (!node || getComputedStyle(node).visibility === "hidden" || getComputedStyle(node).display === "none") return false;
      const r = node.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= menuRect.top && r.bottom <= menuRect.bottom && r.left >= menuRect.left && r.right <= menuRect.right;
    };
    return {
      rows: el.querySelectorAll("[data-repository-row]").length,
      listScrollTop: list?.scrollTop ?? -1,
      listOverflows: !!list && list.scrollHeight > list.clientHeight,
      menuScrolls: el.scrollHeight > el.clientHeight,
      footerHasRule: !!footer && getComputedStyle(footer).borderTopStyle !== "none",
      footerVisible: visible(footer),
      actionsVisible: actions.map(visible),
    };
  });
  report(footerLayout.rows >= 10 && footerLayout.listScrollTop === 0 && footerLayout.listOverflows && !footerLayout.menuScrolls &&
    footerLayout.footerHasRule && footerLayout.footerVisible && footerLayout.actionsVisible.every(Boolean),
  `${label}: with 10+ repositories, both footer actions stay visible without scrolling`, JSON.stringify(footerLayout));
  await menu.locator("[data-repository-list]").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const footerAfterListScroll = await menu.evaluate((el) => {
    const footer = el.querySelector("[data-repository-footer]");
    const menuRect = el.getBoundingClientRect();
    return [...el.querySelectorAll("[data-repo-map-another], [data-repo-home]")].every((node) => {
      const r = node.getBoundingClientRect();
      return r.height > 0 && r.top >= menuRect.top && r.bottom <= menuRect.bottom;
    }) && !!footer && footer.getBoundingClientRect().bottom <= menuRect.bottom;
  });
  report(footerLayout.rows < 10 || footerAfterListScroll, `${label}: scrolling the repository list leaves the footer fixed`);
  await menu.locator("[data-repository-list]").evaluate((el) => { el.scrollTop = 0; });
  const firstFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-repository-row"));
  await page.keyboard.press("ArrowDown");
  const down = await page.evaluate(() => document.activeElement?.getAttribute("data-repository-row"));
  await page.keyboard.press("ArrowUp");
  const up = await page.evaluate(() => document.activeElement?.getAttribute("data-repository-row"));
  report(down !== firstFocus && up === firstFocus, `${label}: arrow keys move through menu rows and back`, JSON.stringify({ firstFocus, down, up }));
  await page.keyboard.press("Escape");
  report((await menu.count()) === 0 && await page.evaluate(() => document.activeElement?.matches("[data-repo-switcher]") ?? false),
    `${label}: Escape closes the menu and returns focus to its button`);
  // The wordmark and menu's Home action both lead to the repository form.
  report((await page.locator("[data-ui-navigation] a").getAttribute("href")) === "/", `${label}: the shared wordmark links Home`);
  await switcher.click();
  const another = page.locator("[data-repo-map-another]");
  report((await another.count()) === 1 && (await another.getAttribute("href"))?.includes("repo-field"), `${label}: Map another repository targets Home's repository field`);
  await another.click();
  await page.waitForURL((url) => url.pathname === "/" && url.hash === "#repo-field", { timeout: 10_000 }).catch(() => null);
  await page.waitForFunction(() => document.activeElement?.matches("[data-repo-field]"), null, { timeout: 5000 }).catch(() => null);
  report(new URL(page.url()).pathname === "/" && new URL(page.url()).hash === "#repo-field" &&
    await page.evaluate(() => document.activeElement?.matches("[data-repo-field]") ?? false),
  `${label}: Map another repository opens Home with its field focused`, page.url());
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-repo-switcher]");
  await page.locator("[data-repo-switcher]").click();
  await page.locator("[data-repo-home]").click();
  await page.waitForURL((url) => url.pathname === "/", { timeout: 10_000 }).catch(() => null);
  report(new URL(page.url()).pathname === "/", `${label}: the menu's Home action reaches Home`, page.url());
  await context.close();
}

/** Review follow-up: keep the selected file readable while older crumbs
 * yield their width, using the real Dify file named in the review. */
async function checkDesktopBreadcrumbCurrentFits(browser, base) {
  const label = "desktop breadcrumb current file fit / 1440x900";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const path = "web/app/components/workflow/types.ts";
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(path)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-selection-panel] [data-sheet-card=\"file\"]");
  const crumbs = page.locator("[data-panel-crumb]");
  await crumbs.last().waitFor();
  const fit = await crumbs.last().evaluate((el) => ({
    text: el.textContent?.trim() ?? "",
    title: el.getAttribute("title"),
    ariaLabel: el.getAttribute("aria-label"),
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  report(await crumbs.count() === 3 && fit.scrollWidth <= fit.clientWidth,
    `${label}: selected file text fits in the last crumb`, JSON.stringify(fit));
  report(fit.title === fit.text && fit.ariaLabel === fit.text,
    `${label}: the full current crumb remains in title and aria-label`, JSON.stringify(fit));
  const root = page.locator("[data-panel-crumb='0']");
  report(await root.getAttribute("aria-label") === "Overview · langgenius/dify" && await root.locator("svg").count() === 1,
    `${label}: a three-deep trail uses the accessible overview icon`, await root.getAttribute("aria-label"));
  await context.close();
}

/** Phase 7a's new tablet-sized icon-only toolbar and desktop keyboard routes. */
async function checkDesktopChromeInteractions(browser, base) {
  const label = "desktop chrome interactions / 1100x800";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, hasTouch: true });
  const page = await context.newPage();
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(500);
  const layers = await page.locator("[data-layer-segmented] button[data-layer]").evaluateAll((els) => els.map((el) => ({
    label: el.getAttribute("aria-label"),
    title: el.getAttribute("title"),
    visible: [...el.children].filter((child) => child.hasAttribute("data-layer-label")).some((child) => getComputedStyle(child).display !== "none"),
  })));
  report(layers.length === 4 && layers.every((row) => row.label?.endsWith("layer") && !row.visible) &&
    layers.some((row) => row.title === "Churn  2"),
  `${label}: the four icon-only layer buttons retain accessible names and titles`, JSON.stringify(layers));

  for (const [key, expected] of [["1", "d"], ["2", "c"], ["3", "x"], ["4", "p"]]) {
    await page.keyboard.press(key);
    await page.waitForFunction((layer) => (new URL(location.href).searchParams.get("layer") ?? "d") === layer, expected);
    const actual = await page.evaluate(() => new URL(location.href).searchParams.get("layer") ?? "d");
    report(actual === expected, `${label}: ${key} switches to the ${expected} layer`, actual);
  }
  await page.keyboard.press("1");
  await page.waitForFunction(() => (new URL(location.href).searchParams.get("layer") ?? "d") === "d");

  await page.locator("[data-open-desktop-search]").click();
  await page.locator("[data-search-palette]").waitFor();
  const palette = await page.evaluate(() => ({
    dialog: document.querySelector("[data-search-palette]")?.getAttribute("role"),
    listbox: document.querySelector("[data-search-palette] [role=listbox]")?.getAttribute("role"),
    groups: [...document.querySelectorAll("[data-search-palette] [data-search-group]")].map((group) => group.getAttribute("data-search-group")),
  }));
  report(palette.dialog === "dialog" && palette.listbox === "listbox", `${label}: the palette is a dialog with a listbox`, JSON.stringify(palette));
  report(palette.groups.includes("district") && palette.groups.includes("command"), `${label}: empty query shows districts and commands`, JSON.stringify(palette.groups));
  await page.keyboard.press("Escape");
  await page.locator("[data-search-palette]").waitFor({ state: "detached" });
  report(await page.evaluate(() => document.activeElement?.matches("[data-open-desktop-search]") ?? false),
    `${label}: Esc closes the palette and restores focus to its opener`);

  await page.keyboard.press("Control+k");
  await page.locator("input[data-search-input]").waitFor();
  await page.keyboard.press("f");
  report(await page.locator("input[data-search-input]").inputValue() === "f",
    `${label}: a single-letter shortcut is typed in the palette field`);
  await page.keyboard.press("Escape");
  await page.locator("[data-search-palette]").waitFor({ state: "detached" });

  await page.keyboard.press("BracketLeft");
  await page.waitForTimeout(300);
  report(await page.locator("[data-desktop-panel]").getAttribute("aria-hidden") === "true" &&
    (await page.locator("[data-panel-tab]").count()) === 1,
  `${label}: [ hides the panel and leaves its floating tab`);
  await page.keyboard.press("BracketLeft");
  await page.waitForTimeout(300);
  report(await page.locator("[data-desktop-panel]").getAttribute("aria-hidden") === "false",
    `${label}: [ shows the panel again`);

  await page.keyboard.press("Control+k");
  report((await page.locator("[data-desktop-search]").count()) === 1,
    `${label}: Ctrl K opens search`);
  await page.keyboard.press("Escape");
  await page.locator("[data-desktop-search]").waitFor({ state: "detached" });
  await page.keyboard.press("Meta+k");
  report((await page.locator("[data-desktop-search]").count()) === 1,
    `${label}: Command K opens search`);
  await page.keyboard.press("Escape");
  await page.locator("[data-desktop-search]").waitFor({ state: "detached" });
  await page.keyboard.press("/");
  report((await page.locator("[data-desktop-search]").count()) === 1,
    `${label}: / opens search on a map route`);
  await page.keyboard.press("Escape");
  await page.locator("[data-desktop-search]").waitFor({ state: "detached" });
  await page.keyboard.press("Shift+/");
  await page.locator("[data-keyboard-dialog]").waitFor();
  report(/District, Churn, Complexity, Package/.test(await page.locator("[data-keyboard-dialog]").innerText()) &&
    /Zoom to the selection/.test(await page.locator("[data-keyboard-dialog]").innerText()),
  `${label}: ? opens the complete keyboard list`);
  await page.keyboard.press("Escape");
  await page.locator("[data-keyboard-dialog]").waitFor({ state: "detached" });
  await context.close();
}

async function hoverAtMapKey(page, selector) {
  const point = await page.evaluate((query) => {
    const element = document.querySelector(query);
    if (!(element instanceof SVGElement)) return null;
    const box = element.getBoundingClientRect();
    const key = element.getAttribute("data-k");
    for (let yi = 1; yi < 20; yi++) {
      for (let xi = 1; xi < 20; xi++) {
        const x = box.left + (box.width * xi) / 20;
        const y = box.top + (box.height * yi) / 20;
        const hit = document.elementFromPoint(x, y)?.closest("[data-k]");
        if (hit?.getAttribute("data-k") === key) return { x, y };
      }
    }
    return null;
  }, selector);
  if (point) await page.mouse.move(point.x, point.y);
  return point;
}

async function checkDesktopOverviewKeyboardAndHover(browser, base) {
  const label = "desktop overview keyboard and linked hover / 1440x900";
  console.log(`\n${label}`);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: false });
  const page = await context.newPage();
  await page.goto(`${base}/langgenius/dify?layer=c`, { waitUntil: "domcontentloaded" });
  await page.locator("[data-overview-headline]").waitFor({ timeout: 15_000 });
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(() => document.activeElement?.hasAttribute("data-overview-district-row"));
  const selectedDistrict = await page.evaluate(() => document.activeElement?.getAttribute("data-overview-district-row"));
  const lit = page.locator(`svg.map-svg [data-k="d:${selectedDistrict}"].hovered`);
  await lit.first().waitFor({ timeout: 5_000 });
  report(!!selectedDistrict && await lit.count() > 0, `${label}: ArrowDown focuses an index row and lights its district`, selectedDistrict);

  for (const [key, layer] of [["1", "d"], ["2", "c"], ["3", "x"], ["4", "p"]]) {
    await page.keyboard.press(key);
    await page.waitForFunction((id) => document.querySelector(`[data-overview-headline][data-overview-layer="${id}"]`), layer);
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction(() => document.activeElement?.matches("[data-district-index-row], [data-overview-district-row], [data-overview-file], [data-package-overview-row]"));
    const activeLayer = await page.locator("[data-overview-headline]").getAttribute("data-overview-layer");
    const activeRow = await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 180));
    report(activeLayer === layer, `${label}: ArrowDown reaches the ${layer} overview index`, activeRow);
  }

  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.locator("[data-district-index-row]").first().waitFor({ timeout: 15_000 });
  const districtRow = page.locator("[data-district-index-row]").first();
  const districtId = await districtRow.getAttribute("data-district-index-row");
  const districtName = (await districtRow.locator("span.truncate").first().innerText()).trim();
  // The district polygon sits below file footprints; hitTestFootprint can
  // resolve a point inside it to a file. Its text label has the same district
  // key and resolves directly to the district hover card.
  const districtSelector = `svg.map-svg text.hit[data-k="d:${districtId}"]`;
  const districtPoint = await hoverAtMapKey(page, districtSelector);
  const districtCard = page.locator(".tolmap-hover-card");
  await districtCard.waitFor({ state: "visible", timeout: 5_000 });
  const districtText = await districtCard.innerText();
  const districtBox = await districtCard.boundingBox();
  const districtPointClear = !!districtBox && !!districtPoint && !(districtPoint.x >= districtBox.x && districtPoint.x <= districtBox.x + districtBox.width && districtPoint.y >= districtBox.y && districtPoint.y <= districtBox.y + districtBox.height);
  // The card is a title and a sans subline ("919 files · mostly api/"); each
  // value carries data-hover-field, so the check reads the fields rather than
  // the old "mostly folder:" key-value wording.
  const districtFields = await districtCard.evaluate((card) => Object.fromEntries([...card.querySelectorAll("[data-hover-field]")].map((el) => [el.getAttribute("data-hover-field"), el.textContent])));
  report(districtText.includes(districtName) && /\bfiles\b/.test(districtText) && /^\d+$/.test(districtFields.files ?? "") &&
    (districtFields.mostly === "mixed folders" || (!!districtFields.mostly && districtText.includes(`mostly ${districtFields.mostly}`))),
  `${label}: district hover shows name, files and mostly-folder`, JSON.stringify({ districtText, districtFields }));
  report(districtPointClear, `${label}: the district hover card stays away from the pointer target`, JSON.stringify({ districtPoint, districtBox }));

  // Give the same district a hit area at the right edge so neither move depends on the map's packing.
  const edge = await page.locator("svg.map-svg").evaluate((svg, key) => {
    const target = document.createElementNS(svg.namespaceURI, "rect");
    const { width, height } = svg.viewBox.baseVal;
    for (const [name, value] of Object.entries({
      x: width - 24, y: height / 2 - 32, width: 24, height: 64, fill: "transparent", "pointer-events": "all", "data-k": key,
    })) target.setAttribute(name, value);
    svg.append(target);
    const { left, top } = target.getBoundingClientRect();
    return { x: left + 8, y: top + 48 };
  }, `d:${districtId}`);
  await page.mouse.move(edge.x, edge.y - 40);
  const before = await districtCard.evaluate((card) => card.getBoundingClientRect().toJSON());
  await page.mouse.move(edge.x, edge.y);
  const after = await districtCard.evaluate((card) => {
    const box = card.getBoundingClientRect().toJSON();
    const shell = card.closest("[data-map-area]");
    const area = shell.getBoundingClientRect();
    const panel = shell.querySelector('[data-desktop-panel][aria-hidden="false"]')?.getBoundingClientRect();
    const inside = box.left >= (panel?.right ?? area.left) + 7 && box.right <= area.right - 7 &&
      box.top >= area.top + 7 && box.bottom <= area.bottom - 7;
    return { box, inside };
  });
  report(after.inside && after.box.height > 0 && after.box.width > 0 && after.box.width <= 301 &&
    Math.abs(after.box.width - before.width) <= 1 && Math.abs(after.box.top - before.top - 40) <= 1 && after.box.right < edge.x,
  `${label}: the district hover card follows the pointer along the map edge`, JSON.stringify({ edge, before, after }));

  const map = await (await fetch(`${base}/maps/langgenius/dify.json`)).json();
  const file = map.F.findIndex((path) => path === "web/app/components/workflow/types.ts");
  await page.goto(`${base}/langgenius/dify?file=${encodeURIComponent(map.F[file])}`, { waitUntil: "domcontentloaded" });
  await page.locator(`svg.map-svg [data-k="f:${file}"]`).first().waitFor({ timeout: 15_000 });
  const filePoint = await hoverAtMapKey(page, `svg.map-svg [data-k="f:${file}"]`);
  await districtCard.waitFor({ state: "visible", timeout: 5_000 });
  const fileText = await districtCard.innerText();
  const fileBox = await districtCard.boundingBox();
  const filePointClear = !!fileBox && !!filePoint && !(filePoint.x >= fileBox.x && filePoint.x <= fileBox.x + fileBox.width && filePoint.y >= fileBox.y && filePoint.y <= fileBox.y + fileBox.height);
  const fileFields = await districtCard.evaluate((card) => Object.fromEntries([...card.querySelectorAll("[data-hover-field]")].map((el) => [el.getAttribute("data-hover-field"), el.textContent])));
  // The landmark is the file card's badge, present exactly when the map
  // document lists the file as a landmark, and naming the same kind.
  const expectedLandmark = map.L.find(([landmarkFile]) => landmarkFile === file)?.[1] ?? null;
  report(fileText.includes("types.ts") && fileFields.path === "web/app/components/workflow" &&
    /imported by \d+ files?/.test(fileText) && /^\d+$/.test(fileFields["imported-by"] ?? "") &&
    (fileFields.landmark ?? null) === expectedLandmark,
  `${label}: file hover shows name, path, imported-by and landmark`, JSON.stringify({ fileText, fileFields, expectedLandmark }));
  report(filePointClear, `${label}: the file hover card stays away from the pointer target`, JSON.stringify({ filePoint, fileBox }));
  await context.close();
}

/** §9: CSS fullscreen fallback keeps the floating shell, including command
 * and action rows, below the safe-area inset. */
async function checkFullscreenFallback(browser, base, profile) {
  const label = `CSS fullscreen fallback (dify) / ${profile.name}`;
  console.log(`\n${label}`);
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
  });
  await context.addInitScript(() => {
    Object.defineProperty(Element.prototype, "requestFullscreen", { value: undefined, configurable: true, writable: true });
  });
  const page = await context.newPage();
  const { width: vw, height: vh } = profile.viewport;
  await page.goto(`${base}/langgenius/dify`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("svg.map-svg path.hit");
  await page.waitForTimeout(600);
  report(await page.evaluate(() => typeof document.documentElement.requestFullscreen === "undefined"), `${label}: requestFullscreen is stubbed out`);
  await page.locator('button[aria-label="Enter fullscreen"]').click();
  await page.waitForTimeout(500);
  const area = await page.locator("[data-map-area]").boundingBox();
  report(!!area && area.x === 0 && area.y === 0 && Math.abs(area.width - vw) <= 1 && Math.abs(area.height - vh) <= 1,
    `${label}: the map covers the whole screen`, JSON.stringify(area));
  report((await page.locator('[data-top-bar], aside[data-rail], [data-rail], [data-inspector], [data-quality-strip], [data-fullscreen-search]').count()) === 0 &&
    (await page.locator('button[aria-label="Exit fullscreen"]').count()) === 1,
  `${label}: fullscreen retains the new shell and controls, with no old chrome`);
  const command = await page.locator("[data-command-bar]").boundingBox();
  const actions = await page.locator("[data-desktop-actions]").boundingBox();
  report(!!command && command.y >= 15 && command.height === 44 && !!actions && actions.y >= 15,
    `${label}: the command bar and actions remain below the top inset`, JSON.stringify({ command, actions }));
  report((await page.locator("[data-desktop-panel]").count()) === 1 && (await page.locator("[data-map-controls]").count()) === 1,
    `${label}: the panel and map controls remain in the shell`);
  const insets = await page.locator("[data-fit-insets]").getAttribute("data-fit-insets");
  report(Number(insets.split(",")[1]) === 76, `${label}: the fit rect clears the command row in fullscreen too`, insets);
  await page.locator("[data-open-desktop-search]").click();
  report((await page.locator("[data-desktop-search]").count()) === 1,
    `${label}: search still opens from the fullscreen shell`);
  await page.keyboard.press("Escape");
  await page.locator('button[aria-label="Exit fullscreen"]').focus();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  report((await page.locator("[data-desktop-shell]").count()) === 1 && (await page.locator('button[aria-label="Enter fullscreen"]').count()) === 1,
    `${label}: Esc leaves the fallback`);
  await context.close();
}


async function checkStartupProgress(browser, base, profile) {
  const context = await browser.newContext(profile);
  try {
    const page = await context.newPage();
    await page.route("**/api/healthz", route => route.fulfill({ status: 503 }));
    const map = Promise.withResolvers();
    await page.route("**/maps/django/django.json", async route => {
      await map.promise;
      await route.continue();
    });
    await page.addInitScript(() => {
      const probes = { appended: 0, measured: 0, allSides: true };
      const isInsetProbe = node => node instanceof HTMLDivElement && node.style.position === "fixed" &&
        node.style.visibility === "hidden" && node.style.cssText.includes("safe-area-inset-");
      new MutationObserver(records => {
        for (const record of records) {
          if (record.target === document.body) for (const node of record.addedNodes) {
            if (isInsetProbe(node)) probes.appended++;
          }
        }
      }).observe(document, { childList: true, subtree: true });
      const getStyle = window.getComputedStyle;
      window.getComputedStyle = (element, pseudo) => {
        if (isInsetProbe(element)) {
          probes.measured++;
          probes.allSides &&= ["top", "right", "bottom", "left"].every(side =>
            element.style.padding.includes(`safe-area-inset-${side}`));
        }
        return getStyle.call(window, element, pseudo);
      };
      const startup = { firstY: null, maxShift: 0, gapFrames: 0, painted: false, probes };
      window.startup = startup;
      const sample = () => {
        if (document.querySelector("svg.map-svg path.hit[data-k^='d:']")) {
          startup.painted = true;
          return;
        }
        const progress = document.querySelector("[data-map-progress]:not([data-map-progress='boot']) p");
        if (progress?.textContent.trim() && progress.checkVisibility({ checkVisibilityCSS: true })) {
          const y = progress.getBoundingClientRect().y;
          startup.firstY ??= y;
          startup.maxShift = Math.max(startup.maxShift, Math.abs(y - startup.firstY));
        } else if (startup.firstY != null) {
          startup.gapFrames++;
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.goto(`${base}/django/django`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.startup.firstY != null);
    map.resolve();
    await page.waitForFunction(() => window.startup.painted);
    await page.locator("[data-map-progress]:not([data-map-progress='boot'])").waitFor({ state: "detached" });
    const { gapFrames, maxShift, probes } = await page.evaluate(() => window.startup);
    const label = `startup progress (Django) / ${profile.name}`;
    report(gapFrames === 0 && maxShift === 0, `${label}: loader stays in place through first paint`,
      `gapFrames=${gapFrames} Δy=${maxShift}`);
    report(probes.allSides && probes.measured > 0 && probes.appended === probes.measured,
      `${label}: each safe-area measurement uses one probe for all four insets`, JSON.stringify(probes));
  } finally {
    await context.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  PROFILES = args.profile == null ? ALL_PROFILES : ALL_PROFILES.filter((profile) => profile.name === args.profile);
  await preflight(args.base);
  const browser = await chromium.launch();
  try {
    const phoneProfile = PROFILES.find((p) => p.name === "phone");
    const primaryProfile = args.profile !== "phone";
    if (args.featureOnly) {
      for (const slug of MAPS) for (const profile of PROFILES) await checkFitFraming(browser, args.base, slug, profile);
      if (primaryProfile) await checkFolderWinsFileCollision(browser, args.base);
      for (const profile of PROFILES) await checkFolderLabelsAndUnconnected(browser, args.base, args.beforeBase, profile);
      return;
    }
    for (const profile of PROFILES) await checkStartupProgress(browser, args.base, profile);
    for (const slug of MAPS) {
      for (const profile of PROFILES) {
        await checkFitFraming(browser, args.base, slug, profile);
        await runOne({ browser, base: args.base, slug, profile });
      }
    }
    if (primaryProfile) await checkFolderWinsFileCollision(browser, args.base);
    for (const profile of PROFILES) await checkRepoSwitch(browser, args.base, profile);
    if (primaryProfile) await checkMultiPolygonHover(browser, args.base);
    for (const profile of PROFILES) await checkSelectionDim(browser, args.base, profile);
    for (const profile of PROFILES) await checkPackageLayout(browser, args.base, profile);
    await checkDistrictRefinement(browser, args.base);
    for (const profile of PROFILES) await checkDifyDistrictSummary(browser, args.base, profile);
    for (const profile of PROFILES) await checkFolderIslandFade(browser, args.base, profile);
    for (const profile of PROFILES) await checkViewerCards(browser, args.base, profile);
    // Issue #82 "district index"/"link colour legend"/"fit icon"
    for (const profile of PROFILES) await checkDistrictIndex(browser, args.base, profile);
    for (const profile of PROFILES) await checkLinkColourLegend(browser, args.base, profile);
    for (const profile of PROFILES) await checkFitButtonIcon(browser, args.base, profile);
    for (const profile of PROFILES) await checkLayerAwareOverview(browser, args.base, profile);
    if (primaryProfile) await checkLayerBrightnessParity(browser, args.base);
    for (const profile of PROFILES) await checkFolderLabelsAndUnconnected(browser, args.base, args.beforeBase, profile);
    // Issue #82 A1
    if (primaryProfile) await checkEmptyTapStepBack(browser, args.base);
    for (const profile of PROFILES) await checkBreadcrumbNoMove(browser, args.base, profile);
    for (const profile of PROFILES) await checkFullscreenPreservesView(browser, args.base, profile);
    if (primaryProfile) {
      await checkFileLabelTapSelects(browser, args.base);
      await checkDragThresholdNoSelect(browser, args.base);
      await checkSearchPanOffscreen(browser, args.base);
    }
    // issue #82 (district hues, import roads, hub rings, always-on district names)
    if (primaryProfile) await checkDistrictHueAdjacency(browser, args.base);
    for (const profile of PROFILES) await checkRoadTap(browser, args.base, profile);
    for (const profile of PROFILES) await checkHubRingTap(browser, args.base, profile);
    // B4 (nested footprints, issue #82): scope item 9(a)-(f)
    for (const profile of PROFILES) await checkFootprintModeDrawsPolygons(browser, args.base, profile);
    for (const profile of PROFILES) await checkFootprintCoordinateHitTest(browser, args.base, profile);
    if (primaryProfile) await checkImportLinesAnchorOnFootprintCentroids(browser, args.base);
    for (const profile of PROFILES) await checkStreetsAndTap(browser, args.base, profile);
    for (const profile of PROFILES) await checkNeighbourhoodLabelsAtDeeperZoom(browser, args.base, profile);
    for (const profile of PROFILES) await checkLabelsFitTheirBoxes(browser, args.base, profile);
    if (args.profile !== "phone") {
      await checkDesktopLabelPlacement(browser, args.base);
      await checkDesktopLabelRules(browser, args.base);
      await checkDesktopZoomCameraAgreement(browser, args.base);
    }
    if (phoneProfile) await checkPhoneLabelRules(browser, args.base);
    if (primaryProfile) await checkLegacyMapWithoutFootprints(browser, args.base);
    // Issue #82 C2: symbol cards, rolled-up references, outline tree.
    for (const profile of PROFILES) await checkNoCardsAtFitZoom(browser, args.base, profile);
    if (primaryProfile) {
      await checkCardsAppearAtSymbolGate(browser, args.base);
      await checkClassExpandsAtShortSide(browser, args.base);
      await checkCardTapSelectsSymbolAndBreadcrumb(browser, args.base);
      await checkReferenceLineEndpoints(browser, args.base);
      await checkInheritanceLineAndCard(browser, args.base);
      await checkOutlineHoverHighlightsCard(browser, args.base);
      await checkSymbolCardsCarryLabelOrChild(browser, args.base);
      await checkSymbolCardsSingleSubpath(browser, args.base);
      await checkStepBackThroughSymbolLevels(browser, args.base);
    }
    if (phoneProfile) await checkPhoneHubRingDeclutter(browser, args.base);
    if (primaryProfile) await checkMapWithoutSymbolsStillWorks(browser, args.base);
    // Issue #82 "chrome follows the theme"
    for (const profile of PROFILES) await checkThemeToggleCycles(browser, args.base, profile);
    for (const profile of PROFILES) await checkThemeRepaintsMapColours(browser, args.base, profile);
    for (const profile of PROFILES) await checkLinkLegendWrapsAtHighDegree(browser, args.base, profile);
    if (primaryProfile) await checkChromeContrast(browser, args.base);
    // docs/UX.md phase 2: the phone shell.
    if (phoneProfile) {
      for (const profile of PHONE_SIZES) await checkPhoneShellChrome(browser, args.base, profile);
      await checkPhoneTapSelection(browser, args.base, phoneProfile);
      await checkPhoneBackStack(browser, args.base, phoneProfile);
      // Issue #177: the owner's iPhone pass -- a way home and a working
      // repository switch; the sheet drags down from scrolled content.
      await checkPhoneRepoSheet(browser, args.base, phoneProfile);
      await checkPhoneRepoSheet(browser, args.base, { name: "landscape-844x390", viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, landscape: true });
      await checkPhoneSheetDragFromContent(browser, args.base, phoneProfile);
      await checkPhoneLayersSheet(browser, args.base, phoneProfile);
      await checkPhonePathMode(browser, args.base, phoneProfile);
    }
    // docs/UX.md phase 3: search on both profiles, and the narrowest phone.
    for (const profile of PROFILES) await checkSearch(browser, args.base, profile);
    if (phoneProfile) await checkSearch(browser, args.base, PHONE_SIZES.find((p) => p.name === "phone-320"));
    // docs/UX.md phase 5: landscape, tablet and desktop (§5, §9), issue
    // #171, and the CSS fullscreen fallback.
    if (primaryProfile) {
      for (const profile of LAYOUT_PROFILES) await checkProfileLayout(browser, args.base, profile);
      await checkRepoSelectCounts(browser, args.base);
      await checkDesktopBreadcrumbCurrentFits(browser, args.base);
      await checkDesktopChromeInteractions(browser, args.base);
      await checkDesktopOverviewKeyboardAndHover(browser, args.base);
      await checkFullscreenFallback(browser, args.base, LAYOUT_PROFILES.find((p) => p.expect === "desktop"));
      await checkFullscreenFallback(browser, args.base, LAYOUT_PROFILES.find((p) => p.name === "tablet-1024x768"));
    }
    // docs/UX.md phase 6: Home (§4.9) -- loaded, empty, service-unavailable
    // with a retry, and input validation. Empty also covers a missing static
    // index; an unlisted deep link exercises MapView's not-mapped state.
    if (primaryProfile) {
      await checkHomeLoaded(browser, args.base);
      await checkHomeEmptyCatalogue(browser, args.base);
      await checkUnknownMapDeepLink(browser, args.base);
      await checkHomeServiceUnavailable(browser, args.base);
      await checkHomeValidation(browser, args.base);
      // docs/UX.md §6 and §12 (phase 4): the indexing, queue and failure
      // pages and the early handover (check-view-jobs.mjs, against
      // mock-api-server.mjs). Replaces issue #97's and #162's job-page checks.
      await runJobPageChecks(browser, args.base, report);
    }
  } finally {
    await browser.close();
  }
}

let runError = false;
try {
  await main();
} catch (err) {
  console.error(err);
  runError = true;
  process.exitCode = 1;
} finally {
  console.log(`\n${checks - failures}/${checks} checks passed${runError ? " (run aborted)" : ""}`);
  if (failures) {
    console.error(`${failures} check(s) failed`);
    process.exitCode = 1;
  }
}
