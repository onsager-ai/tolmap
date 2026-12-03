import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium, errors as playwrightErrors } from "playwright";
import { createServer } from "vite";

const [base, output] = process.argv.slice(2);
const browser = await chromium.launch();
const path = "/onsager-ai/tolmap/";

async function checkReferenceLoadOrders() {
  // Use the production adapter and renderer's rollup against the served
  // first-party fixture. This checks network arrival order independently of
  // camera-driven requests, which vary by viewport.
  const root = fileURLToPath(new URL("../", import.meta.url));
  const vite = await createServer({
    root, configFile: false, resolve: { alias: { "@": `${root}src` } },
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  try {
    const { districtReferenceReader, incomingSources } = await vite.ssrLoadModule("/src/curated/references.ts");
    const { rollReferences } = await vite.ssrLoadModule("/src/map/symbolCards.ts");
    const html = await (await fetch(base + path)).text();
    const index = JSON.parse(html.match(/id="curated-data">(.*?)<\/script>/)[1]);
    const component = async (name, count) => {
      const parts = await Promise.all(Array.from({ length: count }, (_, i) =>
        fetch(base + index.root + `${name}-${i}.part`).then((response) => response.text())));
      return JSON.parse(parts.join(""));
    };
    const overview = await component("map", index.mapParts);
    const shard = async (district) => {
      const name = `d${district}`;
      const count = Number(await (await fetch(base + index.root + `${name}.json`)).text());
      return { ...await component(name, count), kinds: overview.symbol_edge_kinds };
    };
    const [target, source] = await Promise.all([shard(0), shard(1)]);
    assert.deepEqual(incomingSources(target, 765), new Set([1])); // schema.rs::symbol_edge_kinds
    assert.deepEqual(incomingSources(target, 703), new Set([1])); // polyglot.rs::run
    for (const order of [[[0, target], [1, source]], [[1, source], [0, target]]]) {
      const read = districtReferenceReader(new Map(order));
      const result = (district, global) => {
        const decoded = read(district);
        return rollReferences(decoded, decoded.globalToLocal.get(global), new Set([765, 1215, 703, 507]));
      };
      assert.equal(result(0, 765).in.get("s:1215"), 1);
      assert.equal(result(1, 1215).out.get("s:765"), 1);
      assert.equal(result(0, 703).in.get("s:507"), 1);
      assert.equal(result(1, 507).out.get("s:703"), 1);
    }
    console.log("Cross-district schema.rs::symbol_edge_kinds and polyglot.rs::run references match in both district load orders");
  } finally {
    await vite.close();
  }
}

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
          if (document.elementFromPoint(x, y)?.closest("[data-k]") === target) {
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

async function checkIncomingLine(page, width, order, districtRequests) {
  const open = () => page.goto(base + path);
  const map = page.locator("svg.map-svg");
  const sourceDescriptor = /\/chunks\/[a-f0-9]{40}-v3\/d1\.json$/;
  const targetDescriptor = /\/chunks\/[a-f0-9]{40}-v3\/d0\.json$/;
  // The pinned main → run edge has short labels and large enough cards for
  // the phone map. The zoom anchors are the card centres within each file bbox.
  const sourceCard = "path[data-k='hs:507']";
  const targetCard = "path[data-k='hs:703']";
  const line = map.locator("path[data-symref='in']:is([data-symref-target='s:507'], [data-symref-target='f:9'])");
  const search = page.getByRole("searchbox", { name: "Find a file" });
  const selectFile = async (name) => {
    await search.fill(name);
    await page.getByRole("list", { name: "Matching files" }).getByRole("button", { name, exact: true }).click();
  };
  const zoomIntoCard = async (file, x, y) => {
    await map.scrollIntoViewIfNeeded();
    await page.locator("svg.map-svg.previewing").waitFor({ state: "detached" });
    const box = await map.locator(`path[data-footprint-cell='${file}']`).boundingBox();
    assert(box, `file footprint ${file} is unavailable`);
    await map.dispatchEvent("wheel", {
      clientX: box.x + x * box.width, clientY: box.y + y * box.height, deltaY: -1050, ctrlKey: true,
    });
    await page.locator("svg.map-svg.previewing").waitFor({ state: "detached" });
  };

  districtRequests.length = 0;
  await open();
  await map.locator("text[data-k^='d:']").first().waitFor();
  assert.deepEqual(districtRequests, []);

  const { promise: release, resolve } = Promise.withResolvers();
  const heldDescriptor = order === "source-first" ? targetDescriptor : sourceDescriptor;
  const holdShard = async (route) => { await release; await route.continue(); };
  await page.route(heldDescriptor, holdShard);
  try {
    if (order === "source-first") {
      await selectFile("src/main.rs");
      assert(!districtRequests.some((url) => targetDescriptor.test(url)));
      await page.getByRole("navigation", { name: "Map selection" })
        .getByRole("button", { name: "District", exact: true }).click();
      await page.getByRole("button", { name: "Zoom to district" }).click();
      await selectFile("src/main.rs");
      await zoomIntoCard(9, 0.47, 0.37);
      await hit(page, width, `svg.map-svg ${sourceCard}`);
      assert(districtRequests.some((url) => sourceDescriptor.test(url)));
      assert.equal(await map.locator(targetCard).count(), 0);
      resolve();
      await page.getByRole("navigation", { name: "Map selection" })
        .getByRole("button", { name: "Districts", exact: true }).click();
    }
    await page.getByRole("button", { name: "bin & partition", exact: true }).click();
    await page.getByRole("button", { name: "Zoom to district" }).click();
    await selectFile("src/polyglot.rs");
    await zoomIntoCard(17, 0.56, 0.74);
    const target = await hit(page, width, `svg.map-svg ${targetCard}`);
    assert(districtRequests.some((url) => targetDescriptor.test(url)));

    const tap = () => width === 390 ? page.touchscreen.tap(target.x, target.y) : page.mouse.click(target.x, target.y);
    if (order === "target-first") {
      assert(!districtRequests.some((url) => sourceDescriptor.test(url)), "source requested before selecting target");
      await Promise.all([page.waitForRequest(sourceDescriptor), tap()]);
    } else {
      await tap();
    }
    const details = page.getByRole("article", { name: "Symbol details" });
    await details.getByRole("heading", { name: "run", exact: true }).waitFor({ state: "attached" });
    await details.getByText("src/polyglot.rs", { exact: false }).waitFor({ state: "attached" });
    if (order === "target-first") {
      assert.equal(await line.count(), 0, "incoming line appeared before its source arrived");
      resolve();
    }
    await line.waitFor({ state: "visible" });
    assert.equal(await line.getAttribute("stroke-dasharray"), "5 3");
    console.log(`${width}px ${order}: selected polyglot.rs::run and drew incoming main.rs::main reference`);
  } finally {
    resolve();
    await page.unroute(heldDescriptor, holdShard);
  }
}

async function checkLegacyGeneration(origin) {
  const kept = "/pallets/flask/";
  const withdrawn = "/onsager-ai/tolmap";
  const legacyPin = "c62a96869a86940dcdb8eaa251f43e31b481c181";
  for (const width of [390, 1280]) {
    const phone = width === 390;
    const page = await browser.newPage({
      viewport: { width, height: phone ? 844 : 820 },
      isMobile: phone, hasTouch: phone, reducedMotion: "reduce",
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      assert.equal((await page.goto(origin + "/")).status(), 200);
      assert.equal(await page.getByRole("link", { name: "pallets/flask" }).count(), 1);
      assert.equal(await page.getByRole("link", { name: "onsager-ai/tolmap" }).count(), 0);
      for (const route of [withdrawn, withdrawn + "/", withdrawn + "/index.html",
        `${withdrawn}/chunks/${legacyPin}/map-0.part`]) {
        assert.equal((await page.request.get(origin + route)).status(), 404);
      }
      assert.equal((await page.goto(origin + kept)).status(), 200);
      await page.locator("svg.map-svg text[data-k^='d:']").first().waitFor();
      const file = "src/flask/app.py";
      await page.getByRole("searchbox", { name: "Find a file" }).fill(file);
      const match = page.getByRole("list", { name: "Matching files" }).getByRole("button", { name: file });
      if (phone) await match.tap();
      else await match.click();
      await page.getByRole("article", { name: "File details" })
        .getByRole("heading", { name: file, exact: true }).waitFor();
      assert.deepEqual(errors, []);
      console.log(`${width}px historical Flask viewer rendered and opened ${file} after Tolmap withdrawal`);
    } finally {
      await page.close();
    }
  }
}

try {
  if (process.env.CURATED_LEGACY_URL) await checkLegacyGeneration(process.env.CURATED_LEGACY_URL);
  await checkReferenceLoadOrders();
  for (const width of [390, 1280, 728]) {
    const phone = width === 390;
    const page = await browser.newPage({
      viewport: { width, height: phone ? 844 : 820 },
      isMobile: phone,
      hasTouch: phone,
      colorScheme: "light",
      reducedMotion: "reduce",
    });
    const errors = [];
    const districtRequests = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (pathname.includes("/chunks/") && /\/d\d+(?:\.json|-\d+\.part)$/.test(pathname)) {
        districtRequests.push(pathname);
      }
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
      assert.equal(await page.locator(".curated-omissions").innerText(),
        "File omission counts are unavailable for this map.");
      assert.deepEqual(districtRequests, []);
      await page.evaluate(() => document.fonts.ready);
      await fit();
      assert.equal(await page.locator("svg.map-svg [data-k^='hs:'], svg.map-svg [data-k^='s:']").count(), 0);
      await page.screenshot({ path: `${output}/tolmap-${width}.png` });

      const mapSvg = page.locator("svg.map-svg");
      const districtDetails = page.getByRole("article", { name: "District details" });
      const fileDetails = page.getByRole("article", { name: "File details" });
      const schemaHeading = fileDetails.getByRole("heading", { name: "src/schema.rs", exact: true });
      const schemaFootprint = "svg.map-svg path[data-footprint-cell='19']";
      const solveCard = "svg.map-svg path[data-k='hs:582']";
      const oldPins = mapSvg.locator("[data-landmark-pin]");

      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [width, phone ? 844 : 820]);
      assert.equal(await oldPins.count(), 0);
      const district = await hit(page, width, "svg.map-svg text[data-k^='d:']");
      const districtName = await mapSvg.locator(`text[data-k="${district.key}"]`).textContent();
      await tap(district);
      await districtDetails.getByRole("heading", { name: districtName, exact: true }).waitFor();

      // In the pinned bin & partition district, schema.rs neighbors the
      // parcels.rs symbol solve. Check both paths at the same zoom and use
      // the district's landmark button to select schema.rs again.
      districtRequests.length = 0;
      await open(path);
      await page.getByRole("button", { name: "bin & partition", exact: true }).click();
      await districtDetails.getByRole("button", { name: "Zoom to district" }).click();
      await mapSvg.scrollIntoViewIfNeeded();
      const anchor = await hit(page, width, schemaFootprint);
      await mapSvg.dispatchEvent("wheel", {
        clientX: anchor.x, clientY: anchor.y, deltaY: -450, ctrlKey: true,
      });
      await page.locator("svg.map-svg.previewing").waitFor({ state: "detached" });
      await tap(await hit(page, width, solveCard));
      const symbolDetails = page.getByRole("article", { name: "Symbol details" });
      await symbolDetails.getByRole("heading", { name: "solve", exact: true }).waitFor({ state: "attached" });
      await symbolDetails.getByText("src/parcels.rs", { exact: false }).waitFor({ state: "attached" });
      assert(districtRequests.some((pathname) => /\/[a-f0-9]{40}-v3\/d0\.json$/.test(pathname)));
      assert(districtRequests.some((pathname) => /\/[a-f0-9]{40}-v3\/d0-0\.part$/.test(pathname)));
      await mapSvg.locator("path[data-symref='in']").first().waitFor({ state: "attached" });
      await mapSvg.locator("path[data-symref='out']").first().waitFor({ state: "attached" });
      await page.screenshot({ path: `${output}/tolmap-${width}-parcels-solve.png` });
      await tap(await hit(page, width, schemaFootprint));
      await schemaHeading.waitFor({ state: "attached" });

      const districtCrumb = page.getByRole("navigation", { name: "Map selection" })
        .getByRole("button", { name: "District", exact: true });
      await districtCrumb.click();
      const landmarks = districtDetails.getByRole("list", { name: "Landmarks" });
      assert.deepEqual(await landmarks.getByRole("button").allTextContents(), ["src/schema.rs", "src/geometry.rs"]);
      const schemaLandmark = landmarks.getByRole("button", { name: "src/schema.rs", exact: true });
      await schemaLandmark.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${output}/tolmap-${width}-district-landmarks.png` });
      if (phone) await schemaLandmark.tap();
      else await schemaLandmark.click();
      await schemaHeading.waitFor({ state: "attached" });
      await page.evaluate(() => window.scrollTo(0, 0));

      const selectedFootprint = mapSvg.locator("[data-selected-footprint='19']");
      await selectedFootprint.waitFor();
      assert.equal(await selectedFootprint.getAttribute("d"), await page.locator(schemaFootprint).getAttribute("d"));
      assert(await selectedFootprint.evaluate((outline) => {
        const style = getComputedStyle(outline);
        const box = outline.getBoundingClientRect();
        const map = outline.ownerSVGElement.getBoundingClientRect();
        return style.stroke !== "none" && parseFloat(style.strokeWidth) >= 2 &&
          style.pointerEvents === "none" &&
          box.width > 0 && box.height > 0 && box.left >= Math.max(0, map.left) &&
          box.right <= Math.min(innerWidth, map.right) && box.top >= Math.max(0, map.top) &&
          box.bottom <= Math.min(innerHeight, map.bottom);
      }), "the selected footprint must have a visible outline inside the viewport");
      assert.equal(await oldPins.count(), 0);
      await page.screenshot({ path: `${output}/tolmap-${width}-schema-landmark.png` });

      if (width === 1280) {
        await districtCrumb.click();
        await schemaLandmark.focus();
        await page.keyboard.press("Enter");
        await schemaHeading.waitFor();
      }

      if (width === 390 || width === 1280) {
        await checkIncomingLine(page, width, "target-first", districtRequests);
        await checkIncomingLine(page, width, "source-first", districtRequests);
      }

      assert.deepEqual(errors, []);
      assert.equal((await open("/unknown/repo/")).status(), 404);
      assert.equal((await open("/maps/onsager-ai/tolmap.json")).status(), 404);
      console.log(`${width}px directory, map and district, schema.rs footprint, parcels.rs::solve and landmark button verified`);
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
