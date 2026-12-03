import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";

const require = createRequire(new URL("../../reviewed-viewer/web/package.json", import.meta.url));
const { chromium } = require("playwright");
const [base, slug] = process.argv.slice(2);
const browser = await chromium.launch();
const path = `/${slug}/`;
console.log(JSON.stringify({ slug, chromium: browser.version(), origin: "runner loopback" }));

async function svgHit(page, selector, keys = null) {
  const hit = await page.waitForFunction(({ selector, keys }) => {
    for (const target of document.querySelectorAll(selector)) {
      const key = target.getAttribute("data-k");
      if (keys && !keys.includes(key)) continue;
      const rect = target.getBoundingClientRect();
      for (const dy of [0.5, 0.3, 0.7]) {
        for (const dx of [0.5, 0.3, 0.7]) {
          const x = rect.x + rect.width * dx;
          const y = rect.y + rect.height * dy;
          if (document.elementFromPoint(x, y)?.closest("[data-k]")?.getAttribute("data-k") === key) {
            return { key, x, y };
          }
        }
      }
    }
    return null;
  }, { selector, keys });
  return hit.jsonValue();
}

try {
  for (const width of [390, 1280]) {
    const phone = width === 390;
    const page = await browser.newPage({
      viewport: { width, height: phone ? 844 : 820 },
      isMobile: phone, hasTouch: phone, colorScheme: "light", reducedMotion: "reduce",
    });
    page.setDefaultTimeout(7500);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.name));
    await page.route("**/*", (route) => {
      if (!route.request().url().startsWith(base + "/") || route.request().method() !== "GET") {
        errors.push("unexpected outbound request");
        return route.abort();
      }
      return route.continue();
    });
    let phase = "load";
    let namedFile;
    try {
      const start = performance.now();
      assert.equal((await page.goto(base + path, { waitUntil: "domcontentloaded" })).status(), 200);
      const firstDistrict = page.locator("svg.map-svg text[data-k^='d:']").first();
      await firstDistrict.waitFor();
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const ready = Math.round(performance.now() - start);
      assert.equal(await page.evaluate(() => innerWidth), width);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const navigation = await page.evaluate(() => {
        const nav = performance.getEntriesByType("navigation")[0];
        return { response_end_ms: Math.round(nav.responseEnd), dcl_ms: Math.round(nav.domContentLoadedEventEnd) };
      });
      console.log(JSON.stringify({ slug, width, ready_ms: ready, ...navigation }));

      phase = "select a district on the map";
      const { landmarkRoutes, mappedFiles } = await page.evaluate(() => {
        const map = JSON.parse(document.getElementById("curated-data").textContent).map;
        return {
          landmarkRoutes: map.L.map(([index]) => ({ district: `d:${map.N[index][0]}`, file: map.F[index] })),
          mappedFiles: map.F.length,
        };
      });
      assert(landmarkRoutes.length > 0);
      const searchControls = await page.getByRole("searchbox").count()
        + await page.getByRole("button", { name: /search|find/i }).count();
      console.log(JSON.stringify({
        slug, width, mapped_files: mappedFiles, landmark_routes: new Set(landmarkRoutes.map(({ file }) => file)).size,
        landmark_districts: new Set(landmarkRoutes.map(({ district }) => district)).size,
        search_controls: searchControls,
      }));
      const svg = page.locator("svg.map-svg");
      await svg.scrollIntoViewIfNeeded();
      const district = await svgHit(page, "svg.map-svg text[data-k^='d:']",
        landmarkRoutes.map((route) => route.district));
      const interactionStart = performance.now();
      if (phone) await page.touchscreen.tap(district.x, district.y);
      else await page.mouse.click(district.x, district.y);
      const districtCard = page.getByRole("article", { name: "District details" });
      await districtCard.waitFor();

      phase = "select a named landmark from district details";
      const { file } = landmarkRoutes.find((route) => route.district === district.key);
      namedFile = file;
      const button = districtCard.getByRole("list", { name: "Landmarks" })
        .getByRole("button", { name: file, exact: true });
      const namedStart = performance.now();
      if (phone) await button.tap();
      else await button.click();
      await page.getByRole("article", { name: "File details" })
        .getByRole("heading", { name: file, exact: true }).waitFor();
      console.log(JSON.stringify({
        slug, width, named_file: file, route: "Map district, district landmark list", actions: 2,
        search_controls: searchControls,
        landmark_to_details_ms: Math.round(performance.now() - namedStart),
        interaction_ms: Math.round(performance.now() - interactionStart),
      }));
      assert.deepEqual(errors, []);
    } catch (error) {
      console.log(JSON.stringify({
        slug, width, browser_failure_phase: phase, named_file: namedFile, error_type: error.name, page_errors: errors,
      }));
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
