import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const [checkerPath, playwrightPath] = process.argv.slice(2);
const { chromium } = await import(playwrightPath.startsWith('/') ? pathToFileURL(playwrightPath).href : playwrightPath);
const { checkBlockInformation } = await import(pathToFileURL(checkerPath).href);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const states = [
    { id: 'empty', selector: '.empty', state: 'empty', maxHeight: 48, fullCard: '.card', required: true },
    { id: 'ok', selector: '.ok', state: 'ok', maxHeight: 48, required: true },
    { id: 'unavailable-card', selector: '.unavailable-card', state: 'unavailable', maxHeight: 48, fullCard: '.card', reason: '.reason', required: true },
    { id: 'unavailable-compact', selector: '.unavailable-compact', state: 'unavailable', maxHeight: 48, reason: '.reason', required: true },
  ];
  const metrics = [{ key: 'count/today', selector: '.count', required: true }];
  await page.setContent(`
    <p class="empty">Nothing queued</p>
    <p class="ok">All clear</p>
    <p class="unavailable-card">Unavailable <span class="reason">Sync is paused</span></p>
    <p class="unavailable-compact">Unavailable <span class="reason">Sync is paused</span></p>
    <p class="count">3 today</p>
  `);
  assert.deepEqual((await checkBlockInformation(page, { states, metrics })).findings, []);

  await page.setContent(`
    <div class="empty card">Nothing queued</div>
    <p class="ok" style="height:80px">All clear</p>
    <div class="unavailable-card card">Unavailable <span class="reason">Sync is paused</span></div>
    <p class="unavailable-compact">Unavailable <span class="reason" hidden>Sync is paused</span></p>
    <p class="count">3 today</p>
    <p class="count">Today: 3</p>
  `);
  const findings = (await checkBlockInformation(page, { states, metrics })).findings;
  assert.deepEqual(findings.map(({ code, id, key }) => [code, id ?? key]), [
    ['status-needs-compact-row', 'empty'],
    ['status-needs-compact-row', 'ok'],
    ['status-needs-compact-row', 'unavailable-card'],
    ['unavailable-needs-visible-reason', 'unavailable-compact'],
    ['duplicate-metric', 'count/today'],
  ]);

  const regexStates = [{
    id: 'unavailable-regex', selector: '.unavailable-regex', state: 'unavailable',
    maxHeight: 48, reason: /Sync is paused|[.!?]+/u, required: true,
  }];
  for (const [reason, expected] of [
    ['<span>Sync is paused</span>', []],
    ['', [['unavailable-needs-visible-reason', 'unavailable-regex']]],
    ['<span hidden>Sync is paused</span>', [['unavailable-needs-visible-reason', 'unavailable-regex']]],
    ['<span>?!</span>', [['unavailable-needs-visible-reason', 'unavailable-regex']]],
  ]) {
    await page.setContent(`<p class="unavailable-regex">Unavailable ${reason}</p>`);
    const { findings } = await checkBlockInformation(page, { states: regexStates });
    assert.deepEqual(findings.map(({ code, id, key }) => [code, id ?? key]), expected, reason || 'missing reason');
  }
  await page.close();
} finally { await browser.close(); }
