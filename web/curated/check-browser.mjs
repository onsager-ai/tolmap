import assert from "node:assert/strict";
import { chromium } from "playwright";

const [base, output] = process.argv.slice(2);
const browser = await chromium.launch();
const path = "/onsager-ai/tolmap/";

// Use coordinates the SVG actually exposes to browser hit testing. Some
// footprint and symbol boxes are irregular or overlap a more specific mark.
async function hit(page, selector, keys = null) {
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
  const handle = await page.waitForFunction(lookup, { selector, keys });
  return handle.jsonValue();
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

    const district = await hit(page, "svg.map-svg text[data-k^='d:']");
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
    const file = await hit(page, "svg.map-svg [data-landmark-pin]", pins);
    await tap(file);
    await page.getByRole("article", { name: "File details" }).waitFor();
    await page.locator("svg.map-svg").dispatchEvent("wheel", {
      clientX: file.x, clientY: file.y, deltaY: -1500, ctrlKey: true,
    });
    const symbol = await hit(page, "svg.map-svg [data-k^='hs:']");
    await tap(symbol);
    await page.getByRole("article", { name: "Symbol details" }).waitFor();
    assert.deepEqual(errors, []);
    assert.equal((await open("/unknown/repo/")).status(), 404);
    assert.equal((await open("/maps/onsager-ai/tolmap.json")).status(), 404);
    await page.close();
    console.log(`${width}px directory, map and district/file/symbol taps verified`);
  }
} finally {
  await browser.close();
}
