// Browser check: load index.html with synthetic hostile tasks and prove they render as text.
//
//   node tests/browser/hostile-tasks.mjs --root <dir with index.html> --out <screenshot dir> --label after --assert \
//        --playwright <path to node_modules/playwright>
//
// The page is served from a local static server. Every request that is not to that server's own host:port is
// either answered by the Apps Script stub below (script.google.com: getAll returns the fixture, POSTs are
// recorded and answered 200) or aborted, so nothing leaves the machine and the real sheet is never touched.
// Without --assert the script only records what happened (used for the "before" run on the old page).
import http from 'node:http';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : dflt; };
const ROOT = path.resolve(opt('root', '.'));
const OUT = path.resolve(opt('out', './screenshots'));
const LABEL = opt('label', 'run');
const ASSERT = args.includes('--assert');
const PW = opt('playwright', process.env.PLAYWRIGHT_MODULE || 'playwright');
const FIXTURE = readFileSync(new URL('../fixtures/hostile-tasks.json', import.meta.url), 'utf8');
const fixture = JSON.parse(FIXTURE);
const ID_RE = /^[0-9]{10,16}$/;

const require = createRequire(import.meta.url);
const { chromium } = require(PW);

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/' || u.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(readFileSync(path.join(ROOT, 'index.html')));
  } else { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ORIGIN_HOST = `127.0.0.1:${server.address().port}`;
const URL0 = `http://${ORIGIN_HOST}/`;

const browser = await chromium.launch();
const results = { label: LABEL, root: ROOT, viewports: {} };

async function openPage(viewport) {
  const ctx = await browser.newContext(viewport);
  const page = await ctx.newPage();
  const log = { posts: [], aborted: [], dialogs: [], pageErrors: [], getAll: 0 };
  await page.route('**/*', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.host === ORIGIN_HOST) return route.continue();
    if (u.hostname === 'script.google.com') {
      if (req.method() === 'GET' && u.searchParams.get('action') === 'getAll') {
        log.getAll++;
        return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: FIXTURE });
      }
      if (req.method() === 'POST') {
        log.posts.push(req.postData());
        return route.fulfill({ status: 200, body: '' });
      }
    }
    log.aborted.push(u.origin);
    return route.abort();
  });
  page.on('dialog', async (d) => { log.dialogs.push(d.message()); await d.dismiss(); });
  page.on('pageerror', (e) => log.pageErrors.push(String(e)));
  await page.goto(URL0);
  await page.waitForFunction(() => getComputedStyle(document.getElementById('loadingScreen')).display === 'none', null, { timeout: 10000 });
  await page.waitForTimeout(300);
  return { ctx, page, log };
}

const pwned = (page) => page.evaluate(() => (window.__pwned === undefined ? 'undefined' : String(window.__pwned)));
const activeCount = (page, sel) => page.evaluate((s) => document.querySelectorAll(s).length, sel);
const lastPost = (log) => { const p = log.posts[log.posts.length - 1]; return p ? JSON.parse(p) : null; };

const VIEWPORTS = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 },
};
mkdirSync(OUT, { recursive: true });

for (const [name, vp] of Object.entries(VIEWPORTS)) {
  const { ctx, page, log } = await openPage(vp);
  const shot = path.join(OUT, `${LABEL}-${name}.png`);
  await page.screenshot({ path: shot, fullPage: true });
  const r = {
    screenshot: shot,
    pwnedAfterRender: await pwned(page),
    activeElementsInList: await activeCount(page, '#tasksContainer img, #tasksContainer script, #tasksContainer svg, #tasksContainer iframe'),
    cards: await page.$$eval('#tasksContainer .task-card', (cs) => cs.map((c) => ({ id: c.getAttribute('data-id'), onclick: c.getAttribute('onclick'), name: c.querySelector('.task-name')?.textContent }))),
    banner: await page.evaluate(() => { const b = document.getElementById('skippedBanner'); return b ? { hidden: b.hidden, text: b.textContent } : null; }),
  };
  // Hover every chip (the old page let a hostile urgency break out of its class attribute into onmouseover).
  for (const c of await page.$$('#tasksContainer .chip')) await c.hover({ force: true }).catch(() => {});
  r.pwnedAfterHover = await pwned(page);
  results.viewports[name] = r;

  if (name !== 'desktop') { r.log = log; await ctx.close(); continue; }

  // Open the hostile-field task (valid id) and look at the detail grid.
  const hostile = fixture[2];
  const hostileCard = page.locator('#tasksContainer .task-card[data-pillar="Sharp Ninja Academy"]').first();
  if (await hostileCard.count()) {
    await hostileCard.click();
    await page.waitForTimeout(200);
    r.hostileDetail = {
      title: await page.textContent('#detailTitle'),
      grid: await page.$$eval('#detailGrid .detail-item-value', (vs) => vs.map((v) => v.textContent)),
      notes: await page.textContent('#detailNotes'),
      activeInGrid: await activeCount(page, '#detailGrid img, #detailGrid script, #detailGrid svg'),
    };
    r.pwnedAfterHostileDetail = await pwned(page);
    await page.click('#detailModal .btn-secondary');
  }
  // Old page only: click the cards that carry hostile ids, to show the inline-handler breakout.
  for (const txt of ['Hostile id: inline handler breakout', 'Hostile id: attribute breakout']) {
    const c = page.locator('#tasksContainer .task-card', { hasText: txt });
    if (await c.count()) { await c.first().click({ force: true }).catch(() => {}); await page.waitForTimeout(150); }
    if (await page.isVisible('#detailModal.open')) await page.click('#detailModal .btn-secondary');
  }
  r.pwnedAfterHostileClicks = await pwned(page);
  r.dialogsAfterHostileClicks = [...log.dialogs];

  if (ASSERT) {
    const n = fixture[0];
    // Literal text.
    const byName = Object.fromEntries(r.cards.map((c) => [c.name, c]));
    check(byName[hostile.name], 'hostile name is not shown literally as a card title');
    check(r.hostileDetail && r.hostileDetail.title === hostile.name, 'detail title is not the literal hostile name');
    check(r.hostileDetail && r.hostileDetail.notes === hostile.notes, 'detail notes are not the literal hostile notes');
    for (const v of [hostile.subcategory, hostile.assignee, hostile.createdBy, hostile.urgency]) {
      check(r.hostileDetail && r.hostileDetail.grid.includes(v), `detail grid does not show ${JSON.stringify(v)} literally`);
    }
    check(r.hostileDetail && r.hostileDetail.activeInGrid === 0, 'detail grid contains active elements');
    const notesText = await page.$$eval('#tasksContainer .task-notes', (ns) => ns.map((x) => x.textContent));
    check(notesText.includes(n.notes) && notesText.includes(hostile.notes), 'card notes are not literal text');
    check(byName[n.name], 'quotes/ampersand/emoji task name not literal');
    // Nothing executed.
    for (const k of ['pwnedAfterRender', 'pwnedAfterHover', 'pwnedAfterHostileDetail', 'pwnedAfterHostileClicks']) check(r[k] === 'undefined', `window.__pwned set (${k}=${r[k]})`);
    check(r.activeElementsInList === 0, `task list contains ${r.activeElementsInList} img/script/svg/iframe elements`);
    check(log.dialogs.length === 0, `dialogs fired: ${log.dialogs.join(', ')}`);
    check(log.pageErrors.length === 0, `page errors: ${log.pageErrors.join(' | ')}`);
    // Invalid ids refused visibly.
    check(r.cards.every((c) => ID_RE.test(c.id) && c.onclick === null), 'a card has an invalid data-id or an inline onclick');
    check(r.cards.length === 3, `expected 3 cards (3 valid ids), got ${r.cards.length}`);
    check(!r.cards.some((c) => /^Hostile id|no id/.test(c.name || '')), 'a record with an invalid id was rendered');
    check(r.banner && !r.banner.hidden && /3 records were not shown: invalid task id/.test(r.banner.text), `skipped banner wrong: ${JSON.stringify(r.banner)}`);
    check(results.viewports.phone.banner && !results.viewports.phone.banner.hidden, 'skipped banner hidden on phone');

    // Normal task still opens, changes status, edits, and new tasks still save.
    const flow = {};
    await page.locator('#tasksContainer .task-card', { hasText: 'sharpeners' }).click();
    flow.detailOpen = await page.isVisible('#detailModal.open');
    flow.detailTitle = await page.textContent('#detailTitle');
    flow.detailGrid = await page.$$eval('#detailGrid .detail-item-value', (vs) => vs.map((v) => v.textContent));
    check(flow.detailOpen && flow.detailTitle === n.name, 'normal task detail did not open with its name');
    check(JSON.stringify(flow.detailGrid) === JSON.stringify(['Cutco', 'Supply Orders', '—', '—', 'Dec 3', 'High', 'No', 'Nov 30']), `detail grid: ${JSON.stringify(flow.detailGrid)}`);
    await page.click('#statusOptIP');
    await page.waitForTimeout(150);
    let post = lastPost(log);
    check(post && post.action === 'syncAll' && post.tasks.length === fixture.length, `status sync did not send all ${fixture.length} records`);
    check(post && post.tasks.find((t) => t.id === n.id)?.status === 'In Progress', 'status change not synced');
    const sentHostileIds = post ? post.tasks.filter((t) => !ID_RE.test(String(t.id))).map((t) => t.id) : [];
    check(JSON.stringify(sentHostileIds) === JSON.stringify([fixture[3].id, fixture[4].id, undefined]), `refused records not passed through unchanged: ${JSON.stringify(sentHostileIds)}`);
    check(post && JSON.stringify(post.tasks.slice(3)) === JSON.stringify(fixture.slice(3)), 'refused records changed on the way back to the sheet');
    await page.click('#detailModal .btn-primary'); // Edit
    flow.editPrefill = await page.inputValue('#taskName');
    check(flow.editPrefill === n.name, 'edit form not prefilled with the task name');
    await page.fill('#taskName', 'Edited: ' + n.name);
    await page.click('#addModal .btn-primary'); // Save Changes
    await page.waitForTimeout(150);
    flow.afterEditNames = await page.$$eval('#tasksContainer .task-name', (ns) => ns.map((x) => x.textContent));
    check(flow.afterEditNames.includes('Edited: ' + n.name), 'edited name not rendered');
    post = lastPost(log);
    check(post && post.tasks.find((t) => t.id === n.id)?.name === 'Edited: ' + n.name, 'edit not synced');
    await page.click('.add-btn');
    await page.fill('#taskName', 'Synthetic new task <i>x</i> & co');
    await page.selectOption('#taskPillar', 'Personal');
    await page.click('#addModal .btn-primary');
    await page.waitForTimeout(150);
    const newCard = await page.$$eval('#tasksContainer .task-card', (cs) => cs.map((c) => ({ id: c.dataset.id, name: c.querySelector('.task-name').textContent })).find((c) => c.name.startsWith('Synthetic new task')));
    flow.newCard = newCard;
    check(newCard && /^[0-9]{13}$/.test(newCard.id) && newCard.name === 'Synthetic new task <i>x</i> & co', `new task card wrong: ${JSON.stringify(newCard)}`);
    post = lastPost(log);
    check(post && post.tasks.length === fixture.length + 1, 'new task not synced with all records');
    await page.click('.pillar-tab[data-pillar="Cutco"]');
    flow.cutcoOnly = await page.$$eval('#tasksContainer .task-card', (cs) => cs.map((c) => c.getAttribute('data-pillar')));
    check(flow.cutcoOnly.length === 1 && flow.cutcoOnly[0] === 'Cutco', `Cutco filter shows ${JSON.stringify(flow.cutcoOnly)}`);
    await page.click('.pillar-tab[data-pillar="all"]');
    flow.pwnedAtEnd = await pwned(page);
    check(flow.pwnedAtEnd === 'undefined', 'window.__pwned set by the end of the flow');
    r.flow = flow;
  }
  r.log = { getAll: log.getAll, posts: log.posts.length, aborted: [...new Set(log.aborted)], dialogs: log.dialogs, pageErrors: log.pageErrors };
  await ctx.close();
}

await browser.close();
server.close();
results.failures = failures;
writeFileSync(path.join(OUT, `${LABEL}-results.json`), JSON.stringify(results, null, 2));
const d = results.viewports.desktop;
console.log(`[${LABEL}] cards=${d.cards.length} banner=${JSON.stringify(d.banner && d.banner.text)} pwned(render/hover/detail/clicks)=${d.pwnedAfterRender}/${d.pwnedAfterHover}/${d.pwnedAfterHostileDetail}/${d.pwnedAfterHostileClicks} activeInList=${d.activeElementsInList} dialogs=${JSON.stringify(d.log.dialogs)} aborted=${JSON.stringify(d.log.aborted)}`);
if (ASSERT) {
  if (failures.length) { console.log(`FAIL (${failures.length})\n - ` + failures.join('\n - ')); process.exit(1); }
  console.log('PASS: all browser checks');
}
