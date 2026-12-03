import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { chromium, errors as playwrightErrors } from "playwright";

const [base, output] = process.argv.slice(2);
const browser = await chromium.launch();
const path = "/onsager-ai/tolmap/";

async function logHitTimeout(page, width, selector, keys) {
  const diagnostic = await page.evaluate(({ selector, keys }) => {
    const rect = (element) => element?.getBoundingClientRect().toJSON() ?? null;
    const candidates = [];
    for (const target of document.querySelectorAll(selector)) {
      const key = target.getAttribute("data-k");
      if (keys && !keys.includes(key)) continue;
      const box = rect(target);
      const points = [];
      for (const dy of [0.5, 0.3, 0.7]) {
        for (const dx of [0.5, 0.3, 0.7]) {
          const x = box.x + box.width * dx;
          const y = box.y + box.height * dy;
          const top = document.elementFromPoint(x, y);
          points.push({
            x, y,
            elementFromPoint: top && {
              tag: top.localName,
              id: top.id,
              class: top.getAttribute("class"),
            },
            topKey: top?.closest("[data-k]")?.getAttribute("data-k") ?? null,
          });
        }
      }
      candidates.push({ key, rect: box, points });
    }
    const visual = window.visualViewport;
    return {
      selector,
      keys,
      viewport: {
        width: innerWidth, height: innerHeight, scrollX, scrollY,
        visual: visual && {
          width: visual.width, height: visual.height,
          offsetLeft: visual.offsetLeft, offsetTop: visual.offsetTop, scale: visual.scale,
        },
      },
      svgRect: rect(document.querySelector("svg.map-svg")),
      candidates,
    };
  }, { selector, keys });
  const data = JSON.stringify(diagnostic, null, 2);
  console.error(`${width}px hit() timeout\n${data}`);
  await writeFile(`${output}/tolmap-${width}-hit-timeout.json`, data + "\n");
}

// Use coordinates the SVG actually exposes to browser hit testing. Some
// footprint and symbol boxes are irregular or overlap a more specific mark.
async function hit(page, width, selector, keys = null) {
  const lookup = ({ selector, keys }) => {
    for (const target of document.querySelectorAll(selector)) {
      const key = target.getAttribute("data-k");
      if (keys && !keys.includes(key)) continue;
      const box = target.getBoundingClientRect();
      for (const dy of [0.5, 0.3, 0.7]) {
        for (const dx of [0.5, 0.3, 0.7]) {
          const x = box.x + box.width * dx;
          const y = box.y + box.height * dy;
          if (document.elementFromPoint(x, y)?.closest("[data-k]")?.getAttribute("data-k") === key) {
            return { key, x, y };
          }
        }
      }
    }
    return null;
  };
  try {
    const handle = await page.waitForFunction(lookup, { selector, keys });
    return handle.jsonValue();
  } catch (error) {
    if (error instanceof playwrightErrors.TimeoutError) {
      await logHitTimeout(page, width, selector, keys).catch(console.error);
    }
    throw error;
  }
}

try {
  for (const width of [390, 728]) {
    const phone = width === 390;
    const page = await browser.newPage({
      viewport: { width, height: phone ? 844 : 820 },
      isMobile: phone,
      hasTouch: phone,
      colorScheme: "light",
      reducedMotion: "reduce",
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      if (!request.url().startsWith(base + "/") || request.method() !== "GET") {
        errors.push(`Unexpected request ${request.method()} ${request.url()}`);
      }
    });

    try {
      const open = (route) => page.goto(base + route);
      const tap = ({ x, y }) => phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
      const fit = () => page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
      await open("/");
      await page.getByRole("link", { name: "onsager-ai/tolmap" }).waitFor();
      await fit();
      // The directory includes one third-party fixture. Keep CI screenshots of
      // the first-party repository page only.
      await open(path);
      await page.getByRole("heading", { name: "Landmarks" }).waitFor();
      await page.locator("svg.map-svg text[data-k^='d:']").first().waitFor();
      await page.evaluate(() => document.fonts.ready);
      await fit();
      assert.equal(await page.locator("svg.map-svg [data-k^='hs:'], svg.map-svg [data-k^='s:']").count(), 0);
      await page.screenshot({ path: `${output}/tolmap-${width}.png` });

      const district = await hit(page, width, "svg.map-svg text[data-k^='d:']");
      await tap(district);
      await page.getByRole("article", { name: "District details" }).waitFor();
      await page.getByRole("button", { name: "Zoom to district" }).click();
      await page.locator("svg.map-svg").scrollIntoViewIfNeeded();
      const pins = await page.evaluate((key) => {
        const map = JSON.parse(document.getElementById("curated-data").textContent).map;
        return map.L.filter(([index]) => `d:${map.N[index][0]}` === key)
          .map(([index]) => `f:${index}`);
      }, district.key);
      assert(pins.length > 0, "the fixture district must have a landmark");
      const file = await hit(page, width, "svg.map-svg [data-landmark-pin]", pins);
      await tap(file);
      await page.getByRole("article", { name: "File details" }).waitFor();
      if (width === 728) {
        await page.screenshot({ path: `${output}/tolmap-${width}-file-details.png` });
      }
      await page.locator("svg.map-svg").dispatchEvent("wheel", {
        clientX: file.x, clientY: file.y, deltaY: -1500, ctrlKey: true,
      });
      const symbol = await hit(page, width, "svg.map-svg [data-k^='hs:']");
      await tap(symbol);
      await page.getByRole("article", { name: "Symbol details" }).waitFor();

      // On the pinned map the schema.rs landmark sits by the parcels.rs
      // footprint. Its nearest label-sized symbol contour is solve (hs:582).
      // Isolate that pair because the first visible district differs by width.
      await open(path);
      await page.getByRole("button", { name: "bin & partition", exact: true }).click();
      await page.getByRole("button", { name: "Zoom to district" }).click();
      const mapSvg = page.locator("svg.map-svg");
      await mapSvg.scrollIntoViewIfNeeded();
      const schemaPin = "svg.map-svg [data-landmark-pin='19']";
      const solveCard = "svg.map-svg [data-k='hs:582']";
      const anchor = await hit(page, width, schemaPin);
      await mapSvg.dispatchEvent("wheel", {
        clientX: anchor.x, clientY: anchor.y, deltaY: -450, ctrlKey: true,
      });
      await page.locator("svg.map-svg.previewing").waitFor({ state: "detached" });
      const solve = await hit(page, width, solveCard);
      const schema = await hit(page, width, schemaPin);
      await tap(solve);
      const symbolDetails = page.getByRole("article", { name: "Symbol details" });
      await symbolDetails.getByRole("heading", { name: "solve", exact: true }).waitFor();
      await symbolDetails.getByText("src/parcels.rs", { exact: false }).waitFor();
      await page.screenshot({ path: `${output}/tolmap-${width}-parcels-solve.png`, fullPage: true });
      await mapSvg.scrollIntoViewIfNeeded();
      await tap(await hit(page, width, schemaPin));
      await page.getByRole("article", { name: "File details" })
        .getByRole("heading", { name: "src/schema.rs", exact: true }).waitFor();
      await page.screenshot({ path: `${output}/tolmap-${width}-schema-landmark.png`, fullPage: true });
      console.log(`${width}px neighboring targets verified: ${schema.key} src/schema.rs, ${solve.key} src/parcels.rs::solve`);

      assert.deepEqual(errors, []);
      assert.equal((await open("/unknown/repo/")).status(), 404);
      assert.equal((await open("/maps/onsager-ai/tolmap.json")).status(), 404);
      console.log(`${width}px directory, map and district/file/symbol taps verified`);
    } catch (error) {
      console.error(`${width}px browser acceptance failed`, error);
      process.exitCode = 1;
      await page.screenshot({ path: `${output}/tolmap-${width}-failure.png` }).catch(console.error);
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
