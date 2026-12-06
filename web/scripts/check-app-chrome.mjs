#!/usr/bin/env node
// Run the same routes and fixtures against the exact base and head checkouts.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";

const [base, revision, sha] = process.argv.slice(2);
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

const viewports = {
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
};

const commit = "1".repeat(40);
const snapshot = { id: "snapshot", commit, indexed_at: indexedAt, files: 42, districts: 5, core_revision: null };
const open = { method: "GET", path: "/acme/platform?commit=" + commit };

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

async function installFixtures(context, host) {
  const profile = profiles[host];
  const batchApi = profile?.onboarding.batch_progress_path.replace("{batch_id}", "chrome-batch");
  const responses = {
    "/maps/index.json": [],
    "/api/maps": Array.from({ length: 27 }, (_, index) => ({
      ...snapshot, repository_id: index === 0 ? "chrome-repo" : `chrome-repo-${index}`, latest_snapshot_id: "snapshot",
      slug: index === 0 ? repo : `acme/platform-${index}`, owner: "acme", repo: "platform", label: index === 0 ? repo : `acme/platform-${index}`, lang: "Rust", modularity: 0.6,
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
    const path = new URL(route.request().url()).pathname;
    if (Object.hasOwn(responses, path)) return route.fulfill({ json: responses[path] });
    if (path === "/api/jobs/chrome-running/events") return route.fulfill({ status: 204 });
    if (profile && route.request().resourceType() === "document") {
      const response = await route.fetch();
      const hostTag = '<script id="tolmap-host" type="application/json">' + JSON.stringify(profile) + "</script>";
      const personalTag = host === "personal" ? '<meta name="tolmap-personal" content="1">' : "";
      const body = (await response.text()).replace("</head>", personalTag + hostTag + "</head>");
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
  assert.equal(await page.locator("[data-app-shell]").count(), 1);
  assert.equal(await page.getByRole("main").count(), 1);
  assert.equal(await main.locator("[data-ui-topbar], [data-ui-navigation], [data-theme-toggle]").count(), 0);
  await header.locator("[data-theme-toggle]").waitFor();
  assert.equal(await header.getByRole("button", { name: "Add repository" }).count(), Number(host !== "oss"));
  assert.equal(await header.getByLabel("Account menu").count(), Number(host === "hosted"));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "page overflows horizontally");
  return header;
}

await mkdir(out, { recursive: true });
const captures = [];
const browser = await chromium.launch();
try {
  for (const host of Object.keys(profiles)) {
    for (const [viewport, options] of Object.entries(viewports)) {
      for (const colorScheme of ["light", "dark"]) {
        const context = await browser.newContext({ ...options, colorScheme, locale: "en-US", timezoneId: "UTC" });
        await installFixtures(context, host);
        const page = await context.newPage();
        await page.clock.setFixedTime(new Date(now));
        for (const [name, path, ready] of [
          ["catalogue", "/", "[data-catalogue-row]"],
          ["repository", historyPath, "[data-snapshot-row]"],
          ["index-job", jobPath, '[data-job-state="indexing"]'],
          ["batch", batchPath, host === "oss" ? '[role="alert"]' : "[data-batch-job]"],
          ["reserved", "/settings", "h1"],
        ]) {
          await page.goto(base + path);
          await page.locator(ready).first().waitFor();
          if (revision === "head") {
            await assertChrome(page, host);
            if (name === "reserved") assert.equal(await page.locator("h1").textContent(), "/settings");
          }
          const image = [host, viewport, colorScheme, name].join("-") + ".png";
          await page.screenshot({ path: out + "/" + image, animations: "disabled" });
          captures.push({ host, viewport: options.viewport, colorScheme, path, image });
        }
        if (revision === "head") {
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
          await rows.first().getByRole("link", { name: "View repository " + repo }).click();
          await page.locator("[data-snapshot-row]").first().waitFor();
          assert.equal(await page.locator("[data-ui-shell] > main").evaluate(element => element.scrollTop), 0, "route changes must reset the main scroller");
          assert.equal(await header.evaluate(element => element.getBoundingClientRect().top), 0, "the shared header must remain pinned after a route change");
        }
        await page.goto(base + "/acme/platform");
        await page.getByText("couldn't load acme/platform.", { exact: true }).waitFor();
        assert.equal(await page.locator("[data-app-shell]").count(), Number(host !== "oss"), "map chrome follows the host profile");
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  await writeFile(out + "/manifest.json", JSON.stringify({ revision, sha, captures }, null, 2) + "\n");
}
