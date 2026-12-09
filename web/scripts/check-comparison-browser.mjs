// Synthetic protocol fixture over the production map/panel/reader. CI only.
import { chromium } from 'playwright';
import { readFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { cameraBoxes, settleCamera } from './camera-settle.mjs';
const baseUrl = process.argv.find((arg) => arg.startsWith('http://') || arg.startsWith('https://')) ?? 'http://127.0.0.1:5176';
const profileArg = process.argv.indexOf('--profile');
const profiles = profileArg < 0 ? ['desktop', 'phone'] : [process.argv[profileArg + 1]];
if (profiles.some((profile) => !['desktop', 'phone'].includes(profile))) throw new Error('--profile must be desktop or phone');
const appOrigin = new URL(baseUrl).origin;
const base = 'a'.repeat(40), head = 'b'.repeat(40);
const map = JSON.parse(await readFile(new URL('../../data/flask.json', import.meta.url), 'utf8'));
const paths = map.F.slice(0, 4);
const d = map.N[0][0];
const file = (path, status, base_path = null) => ({path,status,base_path,district:status === 'added' ? null : d,placed:false});
const touched = [paths[0], paths[1], 'README.md', 'alone.py', 'renamed.py'].sort();
const value = {id:'fixture-comparison',report:{version:1,base,head,base_files:map.F.length,base_districts:Object.keys(map.districts).length,districts_crossed:1,districts:[{id:d,name:map.names[String(d)] ?? 'fixture district',changed_files:3}],files:[file(paths[0],'modified'),file(paths[1],'deleted'),file('renamed.py','renamed',paths[2]),file('alone.py','added')],unplaced_files:['alone.py'],modularity_base:0.5,modularity_head:0.499,delta_q:-0.001,edges_added:[{source:paths[0],target:paths[3],source_district:d,target_district:d+1,weight:0.2,static_import:true,cause:'code'}],edges_removed:[{source:paths[1],target:paths[3],source_district:d,target_district:d+1,weight:0.3,static_import:false,cause:'prune'}],landmark_touches:[{file:paths[0],kind:'hazard',detail:'Synthetic hazard context'}],thresholds:{source:'default',max_districts:4,max_dq:0.0001},verdict:'fail',lower_bound:true,spread:{files_touched:touched.length,districts_touched:1,outside_usual:touched,cochange_expected:touched.map(path => ({path,neighbors:[]})),percentile_districts:25}},provenance:{repository:'fixture/town',base,head,report_version:1,thresholds:{source:'default',max_districts:4,max_dq:0.0001},base_map_source:'stored',base_map_sha256:'fixture-sha256',base_files:map.F.length,base_districts:Object.keys(map.districts).length,indexed_changes:4,outside_graph:[file('README.md','modified')],tolmap_version:'fixture',build_revision:'fixture',resolution:1.1,prune:'node-relative',seed:7,refs:'hand',created_at:'0'}};

async function checkPersonalSnapshot(page, profile) {
  const slug = '/personal/town';
  const exact = '/snapshot/original';
  const snapshotRequests = [];
  const sourceRequests = [];
  const compareRequests = [];
  const delayed = {};
  const rebuiltDistrict = `${map.names[d]} (rebuilt)`;
  const { repo, q, lang, names, districts, roads, coverage } = map;
  const overview = { repo, q, lang, names, districts, roads, coverage, file_count: map.F.length,
    has_parcels: !!map.P, map_sha256: value.provenance.base_map_sha256, files: {}, landmarks: [], flows: [], summaries: {} };
  const fileDetails = Object.fromEntries(map.F.map((path, i) => [i, {
    path, node: map.N[i], code_lines: map.C[i], is_test: false, parcel: map.P?.[i], symbols: map.S[i] ?? [],
    centroid: map.footprint_centroids?.[i], neighbourhood: map.file_neighbourhoods?.[i],
  }]));
  await page.route(`**${slug}?*`, async route => {
    if (!route.request().isNavigationRequest()) return route.fallback();
    const response = await route.fetch();
    const body = (await response.text()).replace('<head>', '<head><meta name="tolmap-personal">');
    await route.fulfill({ response, body });
  });
  await page.route('**/api/maps/**', async route => {
    const url = new URL(route.request().url());
    const kind = url.searchParams.get('kind');
    const requestedCommit = url.searchParams.get('commit');
    const id = url.pathname.includes('/rebuilt') || (url.pathname === `/api/maps${slug}/query` && requestedCommit) ? 'rebuilt' : 'original';
    const headers = { 'x-tolmap-snapshot': id, 'x-tolmap-commit': id === 'original' ? base : head, 'x-tolmap-repository-id': 'town' };
    if (url.pathname.startsWith('/api/maps/snapshot/') || (url.pathname === `/api/maps${slug}/query` && kind)) {
      snapshotRequests.push(id);
    }
    if (kind === 'overview') {
      const data = id === 'original' ? overview : {
        ...overview, map_sha256: 'rebuilt-sha256', names: { ...names, [d]: rebuiltDistrict },
      };
      return route.fulfill({ json: { kind, data }, headers });
    }
    if (kind === 'search') {
      const i = map.F.indexOf(url.searchParams.get('q'));
      const data = i < 0 ? [] : [{ file: i, path: map.F[i], district: map.N[i][0], symbol_index: null, symbol: null }];
      return route.fulfill({ json: { kind, data }, headers });
    }
    if (kind === 'district') {
      const district = Number(url.searchParams.get('district'));
      if (district === d && delayed.district) await delayed.district.promise;
      const data = { district, files: fileDetails, edges: map.E, uses: map.U, neighbourhoods: map.neighbourhoods ?? {}, symbols: null };
      return route.fulfill({ json: { kind, data }, headers });
    }
    if (/^\/api\/maps\/snapshot\/(original|rebuilt)$/.test(url.pathname)) {
      if (delayed.whole) await delayed.whole.promise;
      return route.fulfill({ json: map, headers });
    }
    if (url.pathname.endsWith('/source')) sourceRequests.push(url.pathname);
    return route.fallback();
  });
  await page.route('**/api/compare/**', route => {
    const { pathname } = new URL(route.request().url());
    compareRequests.push(pathname);
    return route.fulfill({ json: value });
  });

  await page.goto(`${baseUrl}${slug}?file=${encodeURIComponent(paths[0])}`);
  const action = page.getByRole('button', { name: 'Read selected source', exact: true });
  await action.waitFor();
  const canvas = page.locator('svg.map-svg');
  const card = page.locator('[data-sheet-card="file"]');
  await card.waitFor();
  await canvas.evaluate(el => el.setAttribute('data-snapshot-test', 'original'));
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await settleCamera(page);
  const camera = await cameraBoxes(page);
  assert.ok(camera.length);
  const assertSnapshot = (start, action) => {
    const requests = snapshotRequests.slice(start);
    assert.ok(requests.every(id => id === 'original'),
      `${action} made a request resolving to a different saved snapshot`);
  };
  const beforeSource = snapshotRequests.length;
  await action.click();
  await page.locator('.cm-content').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('commit'), base, 'opening Source pins the omitted commit');
  assertSnapshot(beforeSource, 'Source');
  assert.deepEqual(sourceRequests, [`/api/maps${exact}/source`]);
  assert.equal(await canvas.getAttribute('data-snapshot-test'), 'original', 'pinning Source must preserve the mounted canvas');
  await page.getByRole('button', { name: 'Return to map', exact: true }).click();
  await card.waitFor();
  assert.equal(new URL(page.url()).searchParams.get('file'), paths[0]);
  await settleCamera(page);
  assert.deepEqual(await cameraBoxes(page), camera, 'Source must preserve the camera');

  const beforeCompare = snapshotRequests.length;
  await page.getByRole('button', { name: 'Compare commits', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Change impact' });
  await panel.getByRole('textbox', { name: 'Base commit' }).fill(base);
  await panel.getByRole('textbox', { name: 'Head commit' }).fill(head);
  await panel.getByRole('button', { name: 'Compare commits' }).click();
  await panel.getByText('Structural signal:', { exact: false }).waitFor();
  assert.ok(compareRequests.length && compareRequests.every(path => path === `/api/compare${exact}`));
  await settleCamera(page);
  assertSnapshot(beforeCompare, 'Compare');
  assert.equal(await canvas.getAttribute('data-snapshot-test'), 'original');
  assert.deepEqual(await cameraBoxes(page), camera, 'Compare must preserve the camera');
  const changed = panel.locator('li').filter({ has: page.getByRole('button', { name: paths[0], exact: true }) });
  await changed.getByRole('link', { name: 'base source' }).click();
  await page.locator('.cm-content').waitFor();
  assert.deepEqual(sourceRequests, [`/api/maps${exact}/source`, `/api/maps${exact}/source`]);
  assertSnapshot(beforeCompare, 'Compare base source');

  if (profile === 'desktop') await checkDelayedDesktopState(page, slug, delayed, rebuiltDistrict);
}

async function checkDelayedDesktopState(page, slug, delayed, rebuiltDistrict) {
  const panel = page.locator('[data-desktop-panel]');
  const back = panel.locator('[data-panel-back]');
  const folders = panel.locator('[data-district-folders-toggle]');
  const files = panel.locator('[data-district-files-toggle]');
  const assertDisclosures = async (expanded) => {
    assert.equal(await folders.getAttribute('aria-expanded'), String(expanded), 'folders disclosure');
    assert.equal(await files.getAttribute('aria-expanded'), String(expanded), 'key files disclosure');
  };
  const navigateMap = patch => page.evaluate(async patch => {
    const { router } = await import('/src/router.tsx');
    await router.navigate({ to: location.pathname, search: previous => ({ ...previous, ...patch }) });
  }, patch);

  delayed.district = Promise.withResolvers();
  await page.goto(`${baseUrl}${slug}?d=${d}`);
  try {
    await assertDisclosures(false);
    const requesting = page.waitForRequest(request => {
      const url = new URL(request.url());
      return url.searchParams.get('kind') === 'district' && url.searchParams.get('district') === String(d);
    });
    await folders.click();
    await files.click();
    await requesting;
    await panel.getByText('Loading district detail…', { exact: true }).waitFor({ state: 'attached' });
    await assertDisclosures(true);
  } finally {
    delayed.district.resolve();
  }
  await panel.locator('[data-district-path]').first().waitFor();
  await panel.locator('[data-district-key-file]').first().waitFor();
  await assertDisclosures(true);

  // Change the pin in the live route while keeping the district selected.
  await navigateMap({ commit: head });
  await panel.getByRole('heading', { name: rebuiltDistrict, exact: true }).waitFor();
  await assertDisclosures(false);

  const quality = panel.locator('[data-desktop-quality]');
  const path = panel.locator('[data-path-state="picking"]');
  const pendingWhole = page.getByText('Loading map data…', { exact: true });
  const activeCrumb = panel.locator('[data-panel-crumb][aria-current="page"]');
  const assertCrumb = async label => {
    assert.equal(await activeCrumb.getAttribute('aria-label'), label, 'active desktop breadcrumb');
  };
  await page.goto(`${baseUrl}${slug}?layer=d`);
  delayed.whole = Promise.withResolvers();
  try {
    await panel.locator('[data-open-map-quality]').click();
    await pendingWhole.waitFor();
    await quality.waitFor();
    await assertCrumb('Map quality');
  } finally {
    delayed.whole.resolve();
  }
  await pendingWhole.waitFor({ state: 'hidden' });
  await quality.waitFor();
  await assertCrumb('Map quality');
  await back.click();
  await panel.locator('[data-desktop-overview]').waitFor();
  await quality.waitFor({ state: 'hidden' });

  await page.goto(`${baseUrl}${slug}?file=${encodeURIComponent(paths[0])}`);
  const startPath = panel.locator('[data-path-start="from"]');
  delayed.whole = Promise.withResolvers();
  try {
    await startPath.click();
    await pendingWhole.waitFor();
    await path.waitFor();
    await assertCrumb('Path');
  } finally {
    delayed.whole.resolve();
  }
  await pendingWhole.waitFor({ state: 'hidden' });
  await path.waitFor();
  await assertCrumb('Path');
  await back.click();
  await startPath.waitFor();
  await assertCrumb(paths[0].split('/').at(-1));

  await startPath.click();
  await path.waitFor();
  await navigateMap({ file: undefined, d });
  await panel.locator('[data-sheet-card="district"]').waitFor();
  await path.waitFor({ state: 'hidden' });
  await assertCrumb(map.names[d]);
  assert.equal(new URL(page.url()).searchParams.get('d'), String(d));
  console.log('desktop: district disclosures, Map quality and Path survived delayed map data');
}

await mkdir('shots/comparison', {recursive:true});
const browser = await chromium.launch({headless:true});
try {
  for (const [profile, viewport] of [['desktop',{width:1440,height:900}],['phone',{width:390,height:844}]]) {
    if (!profiles.includes(profile)) continue;
    const context = await browser.newContext({viewport,hasTouch:profile === 'phone',isMobile:profile === 'phone'});
    const page = await context.newPage();
    const diagnostics = [];
    const nativeModuleRequests = new Set();
    const fixtureResponses = [];
    const record = (kind, detail) => {
      if (diagnostics.length < 100) diagnostics.push(`${kind}: ${String(detail).slice(0, 500)}`);
    };
    page.on('pageerror', error => record('pageerror', error.stack ?? error.message));
    page.on('console', message => {
      if (message.type() === 'error' || message.type() === 'warning') record(`console.${message.type()}`, message.text());
    });
    page.on('requestfailed', request => record('requestfailed', `${request.url()} ${request.failure()?.errorText ?? ''}`));
    page.on('response', response => {
      if (response.status() >= 400) record(`response.${response.status()}`, response.url());
    });
    let state = 'ready';
    const fulfillApi = async (route, options) => {
      const url = new URL(route.request().url());
      assert.equal(url.origin, appOrigin, 'fixture responses stay on the app origin');
      assert.ok(url.pathname.startsWith('/api/'), `fixture responses are limited to /api/: ${url.pathname}`);
      fixtureResponses.push(url.href);
      return route.fulfill(options);
    };
    try {
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== appOrigin || !url.pathname.startsWith('/api/')) {
          if (url.origin === appOrigin && url.pathname.startsWith('/src/')) nativeModuleRequests.add(url.href);
          await route.continue();
          return;
        }
        let json;
        if (url.pathname === '/api/healthz') json = {status:'ok'};
        else if (url.pathname === '/api/maps') json = [];
        else if (url.pathname === '/api/maps/fixture/town/symbols') {
          const district = Number(url.searchParams.get('district'));
          const files = map.N.flatMap((row, index) => row[0] === district ? [index] : []);
          assert.notEqual(files.length, 0, `fixture district ${district} has a file`);
          json = {district,files,symbol_indices:files.map((_, index) => index),symbols:files.map((file, index) => [file,'FixtureSymbol',1,2,0,-1,index,false]),edges:[],kinds:['unknown'],module_code_lines:Object.fromEntries(files.map(file => [file,0]))};
        } else if (url.pathname === '/api/compare/fixture/town') {
          if (state === 'error') return fulfillApi(route,{status:404,json:{error:'comparison_unavailable',message:'Committed source unavailable'}});
          json = state === 'stale' ? {...value,report:{...value.report,head:base}} : value;
        } else if (url.pathname.endsWith('/provenance')) json = {version:1,repository:'fixture/town',commit:url.searchParams.get('commit')};
        else if (url.pathname.endsWith('/source')) json = {version:1,repository:'fixture/town',commit:url.searchParams.get('commit'),path:url.searchParams.get('path'),status:'ready',text:'COMPARISON_SOURCE = 1\n',bytes:22,long_line:false};
        else if (url.pathname === '/api/maps/fixture/town') { assert.equal(url.searchParams.get('commit'),base); json = map; }
        else return fulfillApi(route,{status:404,json:{error:'not_found'}});
        return fulfillApi(route,{json});
      });
      const assertShell = async () => {
        if (profile === 'phone') assert.equal(await page.locator('[data-phone-shell]').evaluate(el => el.scrollTop), 0, 'comparison never scrolls the phone shell');
      };
      const url = `${baseUrl}/fixture/town?compare=true&base=${base}&head=${head}`;
      await page.goto(url);
      const panel = page.getByRole('complementary', {name:'Change impact'});
      await panel.getByText('Structural signal:',{exact:false}).waitFor();
      assert.ok(nativeModuleRequests.size > 0, 'Vite source modules use native requests');
      assert.ok(fixtureResponses.every(requestUrl => {
        const responseUrl = new URL(requestUrl);
        return responseUrl.origin === appOrigin && responseUrl.pathname.startsWith('/api/');
      }), 'no non-API request was fulfilled by the fixture');
      for (const name of ['Affected districts','Changed files','Unplaced files','Outside the graph','Cross-district edges added','Cross-district edges removed','Landmark touches']) await panel.getByRole('heading',{name,exact:true}).waitFor();
      if (profile === 'phone') {
        const sheet = page.locator('[data-phone-sheet]');
        await sheet.waitFor();
        await sheet.locator('[data-sheet-grabber]').click();
        await sheet.locator('[data-sheet-grabber]').click();
        const districtRow = sheet.locator(`[data-district-index-row="${d}"] button`).first();
        await districtRow.tap();
        await sheet.locator('[data-sheet-card="district"]').waitFor();
        await assertShell();
        await page.screenshot({path:'shots/comparison/phone-district-card.png'});
        await sheet.locator('[data-district-files-toggle]').tap();
        const fileRow = sheet.locator('[data-district-key-file]').first();
        await fileRow.waitFor();
        await page.screenshot({path:'shots/comparison/phone-district-files.png'});
        await fileRow.tap();
        await sheet.locator('[data-sheet-card="file"]').waitFor();
        const symbolRow = sheet.locator('button[data-outline-row]').first();
        await symbolRow.waitFor();
        await symbolRow.tap();
        await sheet.locator('[data-sheet-card="symbol"]').waitFor();
        await assertShell();
        assert.ok(await sheet.locator('[data-sheet-body]').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight + 1 && getComputedStyle(el).overflowY === 'auto'), 'card scroller fits the visible detent');
        await page.screenshot({path:'shots/comparison/phone-symbol-card.png'});
        assert.equal(new URL(page.url()).searchParams.get('compare'), 'true');
        await sheet.locator('[data-sheet-grabber]').click();
      }
      const item = panel.locator('li').filter({has:page.getByRole('button',{name:paths[1],exact:true})});
      assert.equal(await item.getByRole('link',{name:'head source'}).count(),0,'deleted file has no head');
      const rename = panel.locator('li').filter({has:page.getByRole('button',{name:`${paths[2]} → renamed.py`,exact:true})});
      assert.equal(new URL(await rename.getByRole('link',{name:'base source'}).getAttribute('href'),baseUrl).searchParams.get('file'),paths[2]);
      const first = panel.getByRole('button',{name:'Return to map',exact:true});
      await first.focus(); await page.keyboard.press('ArrowDown');
      assert.equal(await page.getByRole('textbox',{name:'Base commit',exact:true}).evaluate(e => e === document.activeElement),true,'arrow navigation');
      await panel.getByRole('heading',{name:'Change impact',exact:true}).scrollIntoViewIfNeeded();
      await page.screenshot({path:`shots/comparison/${profile}-form.png`});
      await panel.getByText('Structural signal:',{exact:false}).scrollIntoViewIfNeeded();
      await page.screenshot({path:`shots/comparison/${profile}-result.png`});
      const link = panel.locator('li').filter({has:page.getByRole('button',{name:paths[0],exact:true})}).getByRole('link',{name:'head source'});
      await link.click();
      await page.locator('.cm-content').getByText('COMPARISON_SOURCE = 1').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('base'),base);
      assert.equal(new URL(page.url()).searchParams.get('source_commit'),head);
      await page.getByRole('button',{name:'Return to map',exact:true}).first().click();
      await panel.waitFor();
      await page.reload();
      await panel.getByText('Structural signal:',{exact:false}).waitFor();
      for (const mode of ['stale','error']) {
        state = mode; await page.reload();
        await panel.getByRole('alert').waitFor();
        assert.equal(await panel.getByText('Structural signal:',{exact:false}).count(),0,'old result hidden');
      }
      await panel.getByRole('button',{name:'Return to map',exact:true}).click();
      await panel.waitFor({state:'detached'});
      const mapUrl = new URL(page.url());
      assert.equal(mapUrl.searchParams.get('base'),base,'returning keeps the comparison base pinned');
      assert.equal(mapUrl.searchParams.has('compare'),false,'returning closes comparison');
      await page.getByRole('button',{name:'Compare commits',exact:true}).waitFor();
      await assertShell();
      await checkPersonalSnapshot(page, profile);
      console.log(`${profile}: Source and Compare retained the original personal snapshot`);
    } catch (error) {
      console.error(`[comparison-browser:${profile}] ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      console.error(`[comparison-browser:${profile}] diagnostics: ${JSON.stringify(diagnostics)}`);
      try {
        const body = await page.locator('body').innerText({timeout:3000}).catch(() => '');
        console.error(`[comparison-browser:${profile}] DOM excerpt: ${String(body).slice(0, 4000)}`);
      } catch (diagnosticError) {
        record('DOM diagnostic failure', diagnosticError);
      }
      try {
        await page.screenshot({path:`shots/comparison/${profile}-failure.png`,fullPage:true,timeout:10000});
      } catch (screenshotError) {
        record('screenshot failure', screenshotError);
        console.error(`[comparison-browser:${profile}] screenshot failure: ${String(screenshotError).slice(0, 500)}`);
      }
      throw error;
    } finally {
      await context.close();
    }
  }
} finally { await browser.close(); }
console.log('comparison desktop/phone, lists, keyboard, source sides, reload and stale/unavailable states passed');
