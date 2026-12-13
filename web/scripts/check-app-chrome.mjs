#!/usr/bin/env node
// Run the same routes and fixtures against the exact base and head checkouts.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { chromium, webkit } from "playwright";
import { settleCamera } from "./camera-settle.mjs";

const [base, revision, sha] = process.argv.slice(2);
const sheetChecker = process.env.TOLMAP_BOTTOM_SHEET_CHECK;
if (revision === "head") assert.ok(sheetChecker, "TOLMAP_BOTTOM_SHEET_CHECK is required for UI-28");
const safeTop = 47;
const out = "shots/app-chrome";
const now = "2026-12-05T12:00:00Z";
const indexedAt = "2026-12-04T12:00:00Z";
const repo = "acme/platform";
const historyPath = "/repositories/chrome-repo/history";
const batchPath = "/new/batches/chrome-batch";
const jobPath = "/new?job=chrome-running&slug=acme%2Fplatform";

const onboarding = {
  offered_repositories_path: "/fixture/offered",
  batch_index_path: "/fixture/batch",
  batch_progress_path: "/fixture/batches/{batch_id}",
  open_sheet_parameter: "add",
  install: null,
  manage_access: null,
};

const profiles = {
  oss: null,
  personal: {
    version: 1, private: true, workspace: "Personal library", repositories: [], actions: [],
    onboarding: {
      ...onboarding,
      offered_repositories_path: "/api/personal/scan",
      batch_index_path: "/api/personal/index",
      batch_progress_path: "/api/personal/batches/{batch_id}",
    },
  },
  hosted: {
    version: 1, private: true, workspace: "Acme’s workspace",
    repositories: [{ value: repo, label: repo }],
    actions: [
      { label: "Connections", path: "/workspace" },
      { label: "Settings", path: "/settings" },
      { label: "Sign out", path: "/logout", method: "post" },
    ],
    onboarding,
  },
};
profiles.embedded = { ...profiles.hosted, embedded: true };

const viewports = {
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
};

const commit = "1".repeat(40);
const snapshot = { id: "snapshot", commit, indexed_at: indexedAt, files: 42, districts: 5, core_revision: null };
const open = { method: "GET", path: "/acme/platform?commit=" + commit };
const mapFixture = JSON.parse(gunzipSync(await readFile(new URL("../check-fixtures/django__django.json.gz", import.meta.url))));
const personalHeaders = {
  "x-tolmap-snapshot": "snapshot", "x-tolmap-commit": commit,
  "x-tolmap-repository-id": "chrome-repo",
};
const fileDetails = Object.fromEntries(mapFixture.F.map((path, i) => [i, {
  path, node: mapFixture.N[i], code_lines: mapFixture.C?.[i], is_test: false,
  parcel: mapFixture.P?.[i], symbols: mapFixture.S?.[i] ?? [],
  centroid: mapFixture.footprint_centroids?.[i], neighbourhood: mapFixture.file_neighbourhoods?.[i],
}]));
const mapView = "svg.map-svg path.hit[data-k^='d:']";
const mapPath = host => host === "personal" ? "/snapshot/snapshot" : "/acme/platform";

async function fixtureJob(state, id, slug) {
  const seed = await fetch(base + "/api/index", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo: "mockstate/" + state }),
  });
  assert.equal(seed.status, 202, "mock job fixture must be available");
  const issued = await seed.json();
  const result = await fetch(base + "/api/jobs/" + issued.job_id);
  assert.equal(result.status, 200);
  return { ...await result.json(), job_id: id, slug, started_at: "2026-12-05T11:58:48Z" };
}

const job = await fixtureJob("read", "chrome-running", repo);
const failed = await fixtureJob("failed-clone_failed", "chrome-failed", "acme/tools");

async function installFixtures(context, host, mapResponse) {
  const profile = profiles[host];
  const batchApi = profile?.onboarding.batch_progress_path.replace("{batch_id}", "chrome-batch");
  const responses = {
    "/maps/index.json": [],
    "/api/maps": Array.from({ length: 27 }, (_, index) => ({
      ...snapshot, repository_id: index === 0 ? "chrome-repo" : `chrome-repo-${index}`, latest_snapshot_id: "snapshot",
      slug: index === 0 ? (host === "personal" ? "personal/chrome-repo" : repo) : `acme/platform-${index}`, owner: "acme", repo: "platform", label: index === 0 ? repo : `acme/platform-${index}`, lang: "Rust", modularity: 0.6,
    })),
    "/api/repositories/chrome-repo/history": {
      repository_id: "chrome-repo", name: repo, current_core_revision: null, status: null,
      actions: { reopen: open, reindex: { method: "POST", path: "/api/index" } },
      snapshots: [{ ...snapshot, reopen: open }],
    },
    "/api/jobs/chrome-running": job,
    "/api/jobs/chrome-failed": failed,
    "/fixture/offered": [],
  };
  if (batchApi) responses[batchApi] = { batch_id: "chrome-batch", jobs: [job, failed] };
  await context.route("**/*", async route => {
    const { pathname: path, searchParams } = new URL(route.request().url());
    if (host === "personal" && path === "/api/maps/snapshot/snapshot/query") {
      const kind = searchParams.get("kind");
      if (kind === "overview") {
        await mapResponse.pending;
        const { q, lang, names, districts, roads, coverage } = mapFixture;
        const landmarks = mapFixture.L;
        const files = Object.fromEntries(landmarks.map(([file]) => [file, { ...fileDetails[file], parcel: null, symbols: [] }]));
        const data = {
          repo, q, lang, names, districts, roads, coverage, landmarks, files,
          file_count: mapFixture.F.length, has_parcels: !!mapFixture.P,
          map_sha256: "app-chrome-fixture", flows: [], summaries: {},
        };
        return route.fulfill({ json: { kind, data }, headers: personalHeaders });
      }
      if (kind === "district") {
        const data = {
          district: Number(searchParams.get("district")), files: fileDetails,
          edges: mapFixture.E, uses: mapFixture.U, neighbourhoods: mapFixture.neighbourhoods ?? {},
          symbols: null,
        };
        return route.fulfill({ json: { kind, data }, headers: personalHeaders });
      }
    }
    if (path === "/api/maps" + mapPath(host)) {
      await mapResponse.pending;
      return route.fulfill({
        json: { ...mapFixture, repo },
        headers: { "x-tolmap-commit": commit, "x-tolmap-repository-id": "chrome-repo" },
      });
    }
    if (Object.hasOwn(responses, path)) return route.fulfill({ json: responses[path] });
    if (path === "/api/jobs/chrome-running/events") return route.fulfill({ status: 204 });
    if (profile && route.request().resourceType() === "document") {
      const response = await route.fetch();
      const hostTag = '<script id="tolmap-host" type="application/json">' + JSON.stringify(profile) + "</script>";
      const personalTag = host === "personal" ? '<meta name="tolmap-personal" content="1">' : "";
      let body = (await response.text()).replace("</head>", personalTag + hostTag + "</head>");
      if (profile.embedded) {
        body = body.replace('<div id="root"></div>', `
          <div style="display:flex;flex-direction:column;height:100%;background:var(--chrome);color:var(--on)">
            <header data-test-host-header style="padding:16px;border-bottom:1px solid var(--rule)">Acme</header>
            <main id="root" style="flex:1;min-height:0;position:relative;overflow:auto"></main>
          </div>`);
      }
      return route.fulfill({ response, body });
    }
    return route.continue();
  });
}

async function assertChrome(page, host) {
  const root = page.locator("[data-ui-shell]");
  const header = root.locator(":scope > [data-app-shell]");
  const main = root.locator(":scope > main");
  const nav = header.getByRole("navigation", { name: "Primary" });
  await nav.getByRole("link", { name: "tolmap home" }).waitFor();
  assert.equal(await root.count(), 1);
  assert.equal(await page.locator("[data-app-shell]").count(), 1);
  assert.equal(await page.getByRole("main").count(), 1);
  assert.equal(await main.locator("[data-ui-topbar], [data-ui-navigation], [data-theme-toggle]").count(), 0);
  await header.locator("[data-theme-toggle]").waitFor();
  assert.equal(await header.getByRole("button", { name: "Add repository" }).count(), Number(host !== "oss"));
  assert.equal(await header.getByLabel("Account menu").count(), Number(host === "hosted"));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "page overflows horizontally");
  return header;
}

async function assertEmbeddedChrome(page) {
  assert.equal(await page.locator("[data-ui-shell], [data-app-shell]").count(), 0);
  await page.locator("[data-test-host-header]").waitFor();
  assert.equal(await page.getByRole("main").count(), 1, "the host owns the main landmark");
}

async function checkSheet(page, assertModalBottomSheet, {
  sheet, trigger, closeLabel, scrollBody, prepareContent, scrim,
}) {
  const panel = page.locator(sheet);
  const open = async () => {
    await trigger.click();
    await panel.waitFor();
  };
  const close = () => panel.getByRole("button", { name: closeLabel }).click();
  const tapBackdrop = async () => {
    const box = await panel.boundingBox();
    const top = scrim ? (await scrim.boundingBox()).y : 0;
    assert.ok(box && box.y > top + 4, "the sheet must leave a tappable backdrop");
    const x = box.x + box.width / 2;
    const y = (top + box.y) / 2;
    if (scrim) {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 12, y);
      await page.mouse.up();
      assert.ok(await panel.isVisible(), "releasing a scrim drag must leave the sheet open");
    }
    await page.touchscreen.tap(x, y);
  };
  const { width, height } = page.viewportSize();
  const engine = page.context().browser().browserType().name();
  const name = `${sheet} ${width}x${height} ${engine}`;
  const handle = panel.locator("[data-ui-sheet-handle]");
  // The shared check covers slow drags. A synchronous pointer probe gives
  // the sub-threshold flick a reproducible velocity on both engines.
  const drag = distance => handle.evaluate((element, dy) => {
    const panel = element.closest('[role="dialog"], dialog');
    const { x, y, width, height } = element.getBoundingClientRect();
    const clientX = x + width / 2;
    const startY = y + height / 2;
    const dispatch = (type, clientY, buttons) => element.dispatchEvent(new PointerEvent(type, {
      bubbles: true, pointerType: "touch", pointerId: 7, isPrimary: true, buttons, clientX, clientY,
    }));
    dispatch("pointerdown", startY, 1);
    dispatch("pointermove", startY + dy, 1);
    const translation = panel.style.transform;
    dispatch("pointerup", startY + dy, 0);
    return { translation, snapDuration: parseFloat(getComputedStyle(panel).transitionDuration) };
  }, distance);

  for (const reducedMotion of ["no-preference", "reduce"]) {
    await page.emulateMedia({ reducedMotion });
    for (const dismiss of [close, () => page.keyboard.press("Escape"), tapBackdrop]) {
      await open();
      await dismiss();
      await panel.waitFor({ state: "detached" });
    }

    await open();
    const short = await drag(28);
    assert.equal(short.translation, "translateY(28px)", `${name} must follow the pointer`);
    assert.equal(short.snapDuration, reducedMotion === "reduce" ? 0 : 0.16, `${name} snap-back (${reducedMotion})`);
    assert.ok(await panel.isVisible(), `${name} short drag must snap back`);
    const flick = await drag(48);
    assert.equal(flick.translation, "translateY(48px)", `${name} must follow a pointer flick`);
    await panel.waitFor({ state: "detached" });

    await assertModalBottomSheet(page, {
      name: `${name} (${reducedMotion})`,
      sheet,
      scrollBody,
      backgroundScrollTarget: "[data-ui-shell] > main",
      close,
      open: async () => {
        await open();
        await prepareContent?.();
        assert.ok(await panel.locator(scrollBody).evaluate(
          body => body.scrollHeight - body.clientHeight > 24,
        ), `${name} fixture must exercise internal scrolling`);
      },
    });
  }
  console.log(`PASS: UI-28 ${name}`);
}

async function checkRepositorySheet(page, assertModalBottomSheet, host) {
  const personal = host === "personal";
  const sheet = personal ? "dialog[data-personal-add]" : "dialog[data-add-repository]";
  const panel = page.locator(sheet);
  const offered = Array.from({ length: 15 }, (_, index) => ({
    provider_id: `ui28-${index}`,
    full_name: personal ? `/fixture/checkouts/repo-${index}` : `acme/offered-${index}`,
    visibility: "private",
    connected_repository_id: null,
  }));
  const fixturePath = url => url.pathname === profiles[host].onboarding.offered_repositories_path;
  const fixture = route => route.fulfill({ json: offered });
  await page.route(fixturePath, fixture);
  try {
    await checkSheet(page, assertModalBottomSheet, {
      sheet,
      trigger: page.locator("[data-app-shell]").getByRole("button", { name: "Add repository", exact: true }),
      closeLabel: "Close add repository",
      scrollBody: ".offered-repositories",
      prepareContent: async () => {
        if (personal) {
          await panel.getByRole("textbox").fill("/fixture/checkouts");
          await panel.getByRole("button", { name: "Scan folder" }).click();
        }
        await panel.getByText(offered.at(-1).full_name, { exact: true }).waitFor();
      },
    });
  } finally {
    await page.unroute(fixturePath, fixture);
  }
}

async function checkPhoneMapSheets(page, assertModalBottomSheet) {
  await page.goto(base + mapPath("hosted"));
  await page.locator(mapView).first().waitFor();
  // Keep the map in view while the checker injects scroll range into main.
  // Let the unlock probe's wheel reach main past the renderer's zoom handler.
  await page.addStyleTag({ content: `
    [data-ui-shell] > main { overflow-y: auto; }
    [data-phone-shell] { position: sticky; top: 0; }
    [data-phone-shell] .map-surface, [data-phone-shell] .map-surface * { pointer-events: none !important; }
    [data-layers-sheet] [data-ui-sheet-scroll]::after { content: ""; display: block; height: 64vh; }
  ` });
  await checkSheet(page, assertModalBottomSheet, {
    sheet: "[data-layers-sheet]",
    trigger: page.getByRole("button", { name: "Map layers", exact: true }),
    closeLabel: "Close layers",
    scrollBody: "[data-ui-sheet-scroll]",
    scrim: page.locator("[data-layers-scrim]"),
  });
  await checkSheet(page, assertModalBottomSheet, {
    sheet: "[data-repo-sheet]",
    trigger: page.locator("[data-switch-repo]"),
    closeLabel: "Close repositories",
    scrollBody: "[data-ui-sheet-scroll]",
    scrim: page.locator("[data-repo-scrim]"),
    prepareContent: () => page.locator("[data-repo-row]").nth(24).waitFor(),
  });
}

async function checkPhoneSheets(browser, assertModalBottomSheet) {
  for (const viewport of [{ width: 360, height: 800 }, viewports.phone.viewport]) {
    for (const host of ["hosted", "personal"]) {
      const context = await browser.newContext({ ...viewports.phone, viewport, locale: "en-US", timezoneId: "UTC" });
      try {
        await installFixtures(context, host, {});
        const page = await context.newPage();
        await page.goto(base + "/");
        await page.locator("[data-catalogue-row]").nth(26).waitFor();
        await checkRepositorySheet(page, assertModalBottomSheet, host);
        if (host === "hosted") await checkPhoneMapSheets(page, assertModalBottomSheet);
      } finally {
        await context.close();
      }
    }
  }
}

async function checkEmbeddedMap(page, viewport) {
  await page.getByRole("link", { name: "Open latest map for " + repo, exact: true }).click();
  await page.waitForURL(url => url.pathname === mapPath("embedded"));
  await page.locator(mapView).first().waitFor();
  await assertEmbeddedChrome(page);
  const mount = await page.locator("#root").boundingBox();
  const map = page.locator(viewport === "phone" ? "[data-phone-shell]" : "[data-map-area]");
  assert.deepEqual(await map.boundingBox(), mount, "the map fills the host's content area");
  await page.goBack();
  await page.waitForURL(url => url.pathname === "/");
  await page.locator("[data-catalogue-row]").first().waitFor();
  await assertEmbeddedChrome(page);
}

async function checkMapNavigation(page, host, viewport, mapResponse, topInset) {
  const header = await assertChrome(page, host);
  const main = page.getByRole("main");
  await header.evaluate(element => element.dataset.navigationProbe = "");
  await main.evaluate(element => element.dataset.navigationProbe = "");
  let release;
  mapResponse.pending = new Promise(resolve => { release = resolve; });
  try {
    const openMap = page.getByRole("link", { name: "Open latest map for " + repo, exact: true });
    await openMap.press("Enter");
    await page.waitForURL(url => url.pathname === mapPath(host));
    await main.locator("[data-load-progress]").waitFor();
    await assertChrome(page, host);
  } finally {
    release();
    mapResponse.pending = undefined;
  }

  const canvas = main.locator("svg.map-svg");
  await main.locator(mapView).first().waitFor();
  await canvas.evaluate(element => element.setAttribute("data-navigation-probe", ""));
  const probe = main.locator("svg.map-svg[data-navigation-probe]");
  const geometry = () => probe.locator("path.hit[data-k^='d:']").evaluateAll(paths => paths.map(path => {
    const { x, y, width, height } = path.getBoundingClientRect();
    return [x, y, width, height].map(Math.round);
  }));
  const fitted = await geometry();
  await main.getByRole("button", { name: "Zoom in", exact: true }).click();
  await settleCamera(page);
  const camera = await geometry();
  assert.notDeepEqual(camera, fitted, "the map is zoomed before shell interactions");
  const theme = header.locator("[data-theme-toggle]");
  await theme.press("Space");
  assert.equal(await theme.getAttribute("data-theme-choice"), "light");
  assert.ok(await theme.evaluate(element => element === document.activeElement));
  if (viewport === "phone") {
    const search = main.locator("[data-open-search]");
    await search.press("Enter");
    await main.getByRole("button", { name: "Close search" }).click();
    await page.waitForFunction(() => document.activeElement?.matches("[data-open-search]"));
    await main.locator("[data-switch-repo]").click();
    await main.getByRole("button", { name: "Close repositories" }).click();
  } else {
    const switcher = main.locator("[data-repo-switcher]");
    await switcher.press("Enter");
    await main.getByRole("menu", { name: "Mapped repositories" }).waitFor();
    await page.keyboard.press("Escape");
    assert.ok(await switcher.evaluate(element => element === document.activeElement), "Escape restores map menu focus");
  }
  if (host !== "oss") {
    const add = header.getByRole("button", { name: "Add repository" });
    await add.click();
    const dialog = page.locator("dialog[open]").filter({ has: page.getByRole("heading", { name: "Add repository" }) });
    const close = dialog.getByRole("button", { name: "Close add repository" });
    if (viewport === "phone") await close.click();
    else {
      const callsLayer = main.locator('button[data-layer="c"]');
      assert.equal(await callsLayer.getAttribute("aria-pressed"), "false");
      await close.focus();
      await page.keyboard.press("2");
      assert.equal(await callsLayer.getAttribute("aria-pressed"), "false", "native dialog owns keys on a focused button");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 3000 });
    }
  }
  assert.deepEqual(await geometry(), camera, "shell interactions preserve the camera and the canvas");
  if (topInset) await checkSafeTop(page, viewport, topInset);
  if (host !== "oss" && viewport === "desktop") {
    const layer = main.locator('button[data-layer="c"]');
    await main.locator("[data-repo-switcher]").press("2");
    await page.locator('button[data-layer="c"][aria-pressed="true"]').waitFor();
    await layer.press("1");
    await page.locator('button[data-layer="d"][aria-pressed="true"]').waitFor();
  }
  assert.equal(await page.locator("[data-app-shell][data-navigation-probe], main[data-navigation-probe]").count(), 2);
  const home = header.getByRole("link", { name: "tolmap home" });
  await home.press("Enter");
  await page.waitForURL(url => url.pathname === "/");
  await page.locator("[data-catalogue-row]").first().waitFor();
  assert.ok(await home.evaluate(element => element === document.activeElement), "Home retains keyboard focus");
  await page.goBack();
  await page.waitForURL(url => url.pathname === mapPath(host));
  await main.locator(mapView).first().waitFor();
  assert.equal(await page.locator("[data-app-shell][data-navigation-probe], main[data-navigation-probe]").count(), 2);
}

async function checkSafeTop(page, viewport, inset) {
  const phone = viewport === "phone";
  const map = page.locator(phone ? "[data-phone-shell]" : "[data-map-area]");
  const { y } = await map.boundingBox();
  assert.equal(await page.locator("[data-app-shell]").evaluate(header => parseFloat(getComputedStyle(header).paddingTop)), inset);
  assert.ok(y >= inset, "the header covers the viewport's safe top");
  if (phone) {
    const pill = await page.locator("[data-search-pill]").boundingBox();
    assert.equal(pill.y - y, 12, "search pill starts 12 px into the embedded map");
    assert.equal((await page.locator("[data-control-column]").boundingBox()).y - y, 68);
    const grabber = page.locator("[data-sheet-grabber]");
    await grabber.click();
    await grabber.click();
    const sheet = page.locator('[data-phone-sheet][data-detent="full"]');
    assert.equal((await sheet.boundingBox()).y - (pill.y + pill.height), 8, "Full stops just below the pill");
    await grabber.click();
    await page.locator("[data-open-search]").click();
    const search = page.locator("[data-search-layer]");
    assert.equal((await search.boundingBox()).y, 0, "phone search covers the header");
    const searchPadding = await search.getByRole("button", { name: "Close search" })
      .evaluate(button => parseFloat(getComputedStyle(button.parentElement).paddingTop));
    assert.equal(searchPadding, 12 + inset, "fixed search clears the viewport's safe top");
    await search.getByRole("button", { name: "Close search" }).click();
  } else {
    const bar = page.locator("[data-command-bar]");
    assert.equal((await bar.boundingBox()).y - y, 16, "command bar starts 16 px into the embedded map");
    assert.equal((await page.locator("[data-desktop-panel]").boundingBox()).y - y, 72);
    // Exercise the CSS fullscreen path even where Chromium offers the native API.
    await map.evaluate(el => Object.defineProperty(el, "requestFullscreen", { value: undefined }));
    await page.getByRole("button", { name: "Enter fullscreen" }).click();
    await page.waitForFunction(top => document.querySelector("[data-command-bar]").getBoundingClientRect().top === 16 + top, inset);
    assert.equal((await map.boundingBox()).y, 0, "fullscreen covers the header");
    assert.equal((await page.locator("[data-desktop-panel]").boundingBox()).y, 72 + inset);
    await page.getByRole("button", { name: "Exit fullscreen" }).click();
    await page.waitForFunction(top => document.querySelector("[data-command-bar]").getBoundingClientRect().top === top, y + 16);
  }
}

await mkdir(out, { recursive: true });
const captures = [];
const browser = await chromium.launch();
try {
  for (const host of Object.keys(profiles)) {
    for (const [viewport, options] of Object.entries(viewports)) {
      for (const colorScheme of ["light", "dark"]) {
        const context = await browser.newContext({ ...options, colorScheme, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce" });
        const mapResponse = {};
        await installFixtures(context, host, mapResponse);
        const page = await context.newPage();
        const topInset = host === "personal" && colorScheme === "light" ? safeTop : 0;
        if (topInset) {
          const cdp = await context.newCDPSession(page);
          await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: topInset } });
        }
        await page.clock.setFixedTime(new Date(now));
        for (const [name, path, ready] of [
          ["catalogue", "/", "[data-catalogue-row]"],
          ["repository", historyPath, "[data-snapshot-row]"],
          ["index-job", jobPath, '[data-job-state="indexing"]'],
          ["batch", batchPath, host === "oss" ? '[role="alert"]' : "[data-batch-job]"],
          ["reserved", "/settings", "h1"],
          ["map", mapPath(host), mapView],
        ]) {
          await page.goto(base + path);
          await page.locator(ready).first().waitFor();
          if (name === "map") await page.locator("#root [data-map-progress]").waitFor({ state: "detached" });
          if (revision === "head") {
            if (host === "embedded") await assertEmbeddedChrome(page);
            else await assertChrome(page, host);
            if (name === "reserved") assert.equal(await page.locator("h1").textContent(), "/settings");
          }
          const image = [host, viewport, colorScheme, name].join("-") + ".png";
          await page.screenshot({ path: out + "/" + image, animations: "disabled" });
          captures.push({ host, viewport: options.viewport, colorScheme, topInset, path, image });
        }
        if (revision === "head" && host === "embedded") {
          await page.goto(base + "/");
          await checkEmbeddedMap(page, viewport);
        }
        if (revision === "head" && host !== "embedded") {
          const header = await assertChrome(page, host);
          // The same header survives a route transition via its primary link.
          await header.evaluate(element => element.setAttribute("data-navigation-probe", ""));
          await header.getByRole("link", { name: "tolmap home" }).click();
          await page.locator("[data-catalogue-row]").first().waitFor();
          await page.locator("[data-app-shell][data-navigation-probe]").waitFor();
          await page.getByRole("link", { name: "View repository " + repo, exact: true }).click();
          await page.locator("[data-snapshot-row]").first().waitFor();
          await header.locator("[data-theme-toggle]").click();
          assert.equal(await header.locator("[data-theme-toggle]").getAttribute("data-theme-choice"), "light");
          await header.locator("[data-theme-toggle]").click(); // dark
          await header.locator("[data-theme-toggle]").click(); // system
          if (host === "hosted") {
            await header.getByLabel("Account menu").click();
            await header.getByRole("link", { name: "Settings" }).waitFor();
            await header.getByLabel("Account menu").click();
          }
          if (host !== "oss") {
            await header.getByRole("button", { name: "Add repository" }).click();
            await page.locator(host === "personal" ? "dialog[data-personal-add][open]" : 'dialog[data-add-state="empty"][open]').waitFor();
          }
          await page.goto(base + "/");
          const rows = page.locator("[data-catalogue-row]");
          await rows.nth(26).waitFor();
          const main = page.locator("[data-ui-shell] > main");
          await main.evaluate(element => element.scrollTo(0, element.scrollHeight));
          await page.waitForFunction(() => document.querySelector("[data-ui-shell] > main").scrollTop > 0);
          assert.equal(await page.evaluate(() => window.scrollY), 0, "the document must not scroll behind the app shell");
          assert.equal(await header.evaluate(element => element.getBoundingClientRect().top), 0, "the shared header must remain pinned while the main scroller moves");
          await page.getByRole("link", { name: "View repository " + repo, exact: true }).click();
          await page.locator("[data-snapshot-row]").first().waitFor();
          assert.equal(await page.locator("[data-ui-shell] > main").evaluate(element => element.scrollTop), 0, "route changes must reset the main scroller");
          assert.equal(await header.evaluate(element => element.getBoundingClientRect().top), 0, "the shared header must remain pinned after a route change");
          await header.getByRole("link", { name: "tolmap home" }).click();
          await checkMapNavigation(page, host, viewport, mapResponse, topInset);
        }
        await page.goto(base + "/acme/missing");
        await page.getByText("couldn't load acme/missing.", { exact: true }).waitFor();
        if (revision === "head") {
          if (host === "embedded") await assertEmbeddedChrome(page);
          else await assertChrome(page, host);
        }
        await context.close();
      }
    }
  }
  if (revision === "head") {
    const { assertModalBottomSheet } = await import(pathToFileURL(sheetChecker).href);
    await checkPhoneSheets(browser, assertModalBottomSheet);
    const webkitBrowser = await webkit.launch();
    try {
      await checkPhoneSheets(webkitBrowser, assertModalBottomSheet);
    } finally {
      await webkitBrowser.close();
    }
  }
} finally {
  await browser.close();
  await writeFile(out + "/manifest.json", JSON.stringify({ revision, sha, captures }, null, 2) + "\n");
}
