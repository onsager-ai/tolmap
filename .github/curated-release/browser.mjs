import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { chromium } = require("playwright");
const [base, slug, navigationFile] = process.argv.slice(2);
const navigationData = JSON.parse(await readFile(navigationFile, "utf8"));
const browser = await chromium.launch();
const path = `/${slug}/`;
console.log(JSON.stringify({ slug, chromium: browser.version(), origin: "runner loopback" }));

function expectedOmissions({ tests, generated, other }) {
  const counts = [[tests, "test"], [generated, "generated"], [other, "other source"]];
  const categories = counts.filter(([count]) => count > 0).map(([count, category]) =>
    `${count.toLocaleString("en-US")} ${category} file${count === 1 ? "" : "s"}`);
  if (!categories.length) return "This map includes all staged source files.";
  const list = new Intl.ListFormat("en-US", { type: "conjunction" }).format(categories);
  return `This map leaves out ${list}.`;
}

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
          if (document.elementFromPoint(x, y)?.closest("[data-k]") === target) {
            return { key, name: target.textContent, x, y };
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
    // Desktop names have a font weight. The unweighted file-count subtitle
    // shares the district's data-k and can also receive clicks.
    const districtLabels = phone ? "svg.map-svg text[data-k^='d:']"
      : "svg.map-svg text[font-weight][data-k^='d:']";
    const page = await browser.newPage({
      viewport: { width, height: phone ? 844 : 820 },
      isMobile: phone, hasTouch: phone, colorScheme: "light", reducedMotion: "reduce",
    });
    page.setDefaultTimeout(7500);
    const errors = [];
    const requests = [];
    page.on("request", (request) => requests.push(new URL(request.url()).pathname));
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
      assert.equal((await page.goto(base + "/", { waitUntil: "domcontentloaded" })).status(), 200);
      const mapLinks = page.locator(".curated-list a");
      assert.deepEqual(await mapLinks.evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
        ["/pingdotgg/t3code", "/yetone/magpie"]);
      const start = performance.now();
      assert.equal((await page.goto(base + path, { waitUntil: "domcontentloaded" })).status(), 200);
      const firstDistrict = page.locator(districtLabels).first();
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
      phase = "read the map test count";
      const total = page.locator(".curated-heading .curated-test-total");
      const expectedCount = `${navigationData.mapped_tests.toLocaleString("en-US")} test files mapped`;
      assert.equal(await total.innerText(), expectedCount);
      assert(await total.isVisible());
      const totalBox = await total.boundingBox();
      assert(totalBox && totalBox.y >= 0 && totalBox.y + totalBox.height <= (phone ? 844 : 820));
      console.log(JSON.stringify({ slug, width, visible_map_test_files: navigationData.mapped_tests }));
      phase = "read the omission summary";
      const summary = page.locator(".curated-omissions");
      assert(await summary.isVisible());
      const omissionText = await summary.innerText();
      assert.equal(omissionText, expectedOmissions(navigationData.omissions));

      phase = "select a district on the map";
      const { landmarks: landmarkRoutes, mapped_files: mappedFiles, overview_parts: overviewParts } = navigationData;
      assert(landmarkRoutes.length > 0);
      const startup = requests.filter((pathname) => pathname.startsWith(path + "chunks/"));
      assert.equal(startup.length, overviewParts);
      assert(startup.every((pathname) => /\/map-\d+\.part$/.test(pathname)));
      console.log(JSON.stringify({
        slug, width, mapped_files: mappedFiles, overview_requests: startup.length, startup_district_requests: 0,
        landmark_routes: new Set(landmarkRoutes.map(({ file }) => file)).size,
        landmark_districts: new Set(landmarkRoutes.map(({ district }) => district)).size,
      }));
      const svg = page.locator("svg.map-svg");
      await svg.scrollIntoViewIfNeeded();
      const district = await svgHit(page, districtLabels, landmarkRoutes.map((route) => route.district));
      const districtName = district.name;
      assert(districtName?.trim());
      const interactionStart = performance.now();
      if (phone) await page.touchscreen.tap(district.x, district.y);
      else await page.mouse.click(district.x, district.y);
      const districtCard = page.getByRole("article", { name: "District details" });
      await districtCard.getByRole("heading", { name: districtName, exact: true }).waitFor();

      phase = "select a named landmark from district details";
      const { file, test } = landmarkRoutes.find((route) => route.district === district.key);
      const button = districtCard.getByRole("list", { name: "Landmarks" })
        .getByRole("button", { name: test ? `${file} Test` : file, exact: true });
      const namedStart = performance.now();
      if (phone) await button.tap();
      else await button.click();
      await page.getByRole("article", { name: "File details" })
        .getByRole("heading", { name: file, exact: true }).waitFor();
      console.log(JSON.stringify({
        slug, width, route: "Map district, district landmark list",
        actions: 2, [phone ? "taps" : "clicks"]: 2,
        landmark_to_details_ms: Math.round(performance.now() - namedStart),
        interaction_ms: Math.round(performance.now() - interactionStart),
      }));
      phase = "find the named non-landmark test";
      const namedFile = navigationData.test_file;
      assert(!landmarkRoutes.some(({ file }) => file === namedFile));
      const search = page.getByRole("searchbox", { name: "Find a file" });
      const searchStart = performance.now();
      if (phone) await search.tap();
      else await search.click();
      await page.keyboard.insertText(namedFile);
      const match = page.getByRole("list", { name: "Matching files" })
        .getByRole("button", { name: `${namedFile} Test`, exact: true });
      await match.getByText("Test", { exact: true }).waitFor();
      const matchReady = performance.now();
      if (phone) await match.tap();
      else await match.click();
      const fileCard = page.getByRole("article", { name: "File details" });
      await fileCard.getByRole("heading", { name: namedFile, exact: true }).waitFor();
      await fileCard.getByText("Test file", { exact: true }).waitFor();
      console.log(JSON.stringify({
        slug, width, route: "Find a file, exact test result", landmark: false,
        actions: 3, [phone ? "taps" : "clicks"]: 2, text_entries: 1,
        result_ms: Math.round(matchReady - searchStart),
        action_to_details_ms: Math.round(performance.now() - matchReady),
        interaction_ms: Math.round(performance.now() - searchStart),
      }));
      phase = "verify the test's current district";
      const districtCrumb = page.getByRole("navigation", { name: "Map selection" })
        .getByRole("button", { name: "District", exact: true });
      if (phone) await districtCrumb.tap();
      else await districtCrumb.click();
      await districtCard.getByRole("heading", { name: navigationData.test_district, exact: true }).waitFor();
      const testCount = navigationData.district_tests;
      await districtCard.getByText(`${testCount} test ${testCount === 1 ? "file" : "files"}`, { exact: true }).waitFor();
      console.log(JSON.stringify({ slug, width, test_badge: true, district_test_files: testCount }));
      assert.deepEqual(errors, []);
    } catch (error) {
      console.log(JSON.stringify({
        slug, width, browser_failure_phase: phase, error_type: error.name, page_error_count: errors.length,
      }));
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
