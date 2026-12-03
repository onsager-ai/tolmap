import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { chromium } from "playwright";

const [base, slug, work] = process.argv.slice(2);
const browser = await chromium.launch();
const path = `/${slug}/`;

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
    try {
      const start = performance.now();
      assert.equal((await page.goto(base + path, { waitUntil: "domcontentloaded" })).status(), 200);
      const firstDistrict = page.locator("svg.map-svg text[data-k^='d:']").first();
      await firstDistrict.waitFor();
      await page.getByRole("heading", { name: "Landmarks" }).waitFor();
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const ready = Math.round(performance.now() - start);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const navigation = await page.evaluate(() => {
        const nav = performance.getEntriesByType("navigation")[0];
        return { response_end_ms: Math.round(nav.responseEnd), dcl_ms: Math.round(nav.domContentLoadedEventEnd) };
      });
      console.log(JSON.stringify({ slug, width, ready_ms: ready, ...navigation }));
      await page.screenshot({ path: `${work}/${width}-overview.png`, timeout: 5000 });

      phase = "named file via the landmarks list";
      const targets = await page.evaluate(() => {
        const map = JSON.parse(document.getElementById("curated-data").textContent).map;
        const landmarks = new Set(map.L.map(([index]) => index));
        const named = map.F[map.L[0][0]];
        const unlisted = map.F.find((_path, index) => !landmarks.has(index));
        return { named, unlisted };
      });
      assert(targets.named);
      const searchControls = await page.getByRole("searchbox").count()
        + await page.getByRole("button", { name: /search|find/i }).count();
      const unlistedControl = targets.unlisted
        ? await page.getByRole("button", { name: targets.unlisted, exact: true }).count()
        : null;
      const button = page.getByRole("button", { name: targets.named, exact: true });
      const namedStart = performance.now();
      if (phone) await button.tap();
      else await button.click();
      const fileCard = page.getByRole("article", { name: "File details" });
      await fileCard.getByRole("heading", { name: targets.named, exact: true }).waitFor();
      console.log(JSON.stringify({
        slug, width, named_file: targets.named, route: "Landmarks list", actions: 1,
        control_to_details_ms: Math.round(performance.now() - namedStart),
        search_controls: searchControls, unlisted_file_sample: targets.unlisted, unlisted_file_controls: unlistedControl,
      }));
      await page.screenshot({ path: `${work}/${width}-file.png`, timeout: 5000 });

      phase = "district and file on the map";
      await page.getByRole("button", { name: "Districts", exact: true }).click();
      await page.getByRole("button", { name: "Fit map", exact: true }).click();
      const svg = page.locator("svg.map-svg");
      await svg.scrollIntoViewIfNeeded();
      const tap = ({ x, y }) => phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
      const interactionStart = performance.now();
      const district = await svgHit(page, "svg.map-svg text[data-k^='d:']");
      await tap(district);
      await page.getByRole("article", { name: "District details" }).waitFor();
      const zoom = page.getByRole("button", { name: "Zoom to district" });
      if (phone) await zoom.tap();
      else await zoom.click();
      await svg.scrollIntoViewIfNeeded();
      const pins = await page.evaluate((key) => {
        const map = JSON.parse(document.getElementById("curated-data").textContent).map;
        return map.L.filter(([index]) => key === "d:" + map.N[index][0]).map(([index]) => "f:" + index);
      }, district.key);
      assert(pins.length, "district has a landmark");
      await tap(await svgHit(page, "svg.map-svg [data-landmark-pin]", pins));
      await fileCard.waitFor();
      console.log(JSON.stringify({
        slug, width, route: "Map district, Zoom to district, landmark pin",
        file: await fileCard.getByRole("heading").textContent(), actions: 3,
        interaction_ms: Math.round(performance.now() - interactionStart),
      }));
      assert.deepEqual(errors, []);
    } catch (error) {
      console.log(JSON.stringify({ slug, width, browser_failure_phase: phase, error_type: error.name }));
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
