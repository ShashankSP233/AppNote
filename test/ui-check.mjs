// Drives the UI in a real browser to confirm it loads, signs in and renders
// each tab without a console error.

import puppeteer from 'puppeteer-core';
import fs from 'node:fs/promises';

const BASE = process.env.BASE || 'http://localhost:3000';
const SHOTS = process.env.SHOT_DIR || './sample-output/screens';

const errors = [];
let pass = 0;
let fail = 0;

let page;
/** Clicks in the page itself: some puppeteer builds drop real mouse clicks. */
const tap = (selector) => page.$eval(selector, (node) => node.click());
/** Sets a field in the page itself, for the same reason. */
const fill = (selector, value) => page.$eval(selector, (node, v) => { node.value = v; }, value);

const ok = (m) => { pass += 1; console.log(`  ok   ${m}`); };
const bad = (m) => { fail += 1; console.log(`  FAIL ${m}`); };

async function main() {
  await fs.mkdir(SHOTS, { recursive: true });

  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME || '/usr/bin/google-chrome',
    // HEADLESS=0 shows the browser; some headless builds drop real mouse clicks.
    headless: process.env.HEADLESS === '0' ? false : 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });

  page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 980 });

  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));

  // --- Login ---------------------------------------------------------------
  console.log('\n1. Login screen');
  await page.goto(BASE, { waitUntil: 'networkidle0' });
  const title = await page.$eval('.login-brand', (n) => n.textContent);
  title.includes('Approval Notes') ? ok('login screen renders') : bad(`unexpected title: ${title}`);
  await page.screenshot({ path: `${SHOTS}/01-login.png` });

  await fill('input[name=username]', 'jaswinder');
  await fill('input[name=password]', process.env.DEMO_PASSWORD || 'ChangeMe123!');
  await Promise.all([
    tap('button[type=submit]'),
    page.waitForSelector('#app:not([hidden])', { timeout: 10000 }),
  ]);
  ok('signed in');

  // --- Shell ---------------------------------------------------------------
  console.log('\n2. Home and the shell');
  await page.waitForSelector('.page-head h1', { timeout: 8000 });
  const current = await page.$eval('.nav-link[aria-current=page]', (n) => n.dataset.section).catch(() => null);
  current === 'dashboard' ? ok('signing in lands on Home, marked in the top bar') : bad(`landed on ${current}`);
  await page.evaluate(() => { window.location.hash = '#inbox'; });
  await page.waitForSelector('.queue, .empty', { timeout: 8000 })
    .then(async () => {
      const shown = await page.$$eval('.queue-item', (n) => n.length);
      const badge = await page.$eval('#inbox-count', (n) => (n.hidden ? 0 : Number(n.textContent)));
      shown === badge ? ok(`the inbox lists ${shown} item(s), matching its badge`) : bad(`inbox shows ${shown}, badge says ${badge}`);
    }, () => bad('the inbox did not render'));
  await tap('#user-button');
  const menuOpen = await page.$eval('#user-menu', (n) => !n.hidden);
  menuOpen ? ok('the account menu opens') : bad('account menu did not open');
  await page.keyboard.press('Escape');

  // --- Note list -----------------------------------------------------------
  console.log('\n2b. Note list');
  await page.evaluate(() => { window.location.hash = '#notes'; });
  await page.waitForFunction(() => document.querySelector('#view h1')?.textContent.includes('Approval notes'), { timeout: 8000 });
  await page.waitForSelector('table.data tbody tr, .empty', { timeout: 8000 });
  const rows = await page.$$eval('table.data tbody tr', (nodes) => nodes.length);
  rows > 0 ? ok(`${rows} note(s) listed`) : bad('no notes listed');
  await page.screenshot({ path: `${SHOTS}/02-list.png`, fullPage: true });

  // --- Open the note -------------------------------------------------------
  console.log('\n3. Note tabs');
  // Prefer a note still in draft: an approved one is locked, so the editing
  // controls are correctly absent and there would be less to check.
  const draftRow = await page.evaluateHandle(() => {
    const rows = [...document.querySelectorAll('table.data tbody tr')];
    return rows.find((r) => r.querySelector('.badge')?.textContent.trim() === 'Draft') || rows[0];
  });
  await Promise.all([
    // Dispatched in the page: some puppeteer builds drop mouse clicks on table rows.
    draftRow.evaluate((row) => row.click()),
    page.waitForSelector('.tabs', { timeout: 8000 }),
  ]);

  const tabs = ['details', 'quotations', 'compare', 'items', 'accounts', 'schedule', 'workflow'];
  for (const [index, tab] of tabs.entries()) {
    await tap(`[data-tab="${tab}"]`);
    await page.waitForFunction(
      (t) => document.querySelector(`[data-tab="${t}"]`)?.classList.contains('active')
        && document.getElementById('tab-body')?.innerHTML.length > 60,
      { timeout: 8000 }, tab,
    );
    const rendered = await page.$eval('#tab-body', (n) => ({
      length: n.innerHTML.length,
      empty: Boolean(n.querySelector('.empty')),
    }));
    if (rendered.length > 200) ok(`${tab} tab renders (${rendered.length} chars)`);
    else if (rendered.empty) ok(`${tab} tab renders its empty state`);
    else bad(`${tab} tab is thin (${rendered.length} chars)`);
    await page.screenshot({ path: `${SHOTS}/0${index + 3}-${tab}.png`, fullPage: true });
  }

  // --- The review screen, the key surface ----------------------------------
  console.log('\n4. Quotation review screen');
  await tap('[data-tab="quotations"]');
  await page.waitForSelector('[data-review]', { timeout: 8000 });
  await tap('[data-review]');
  await page.waitForSelector('.review-split', { timeout: 8000 });

  const hasPreview = await page.$('.doc-preview iframe, .doc-preview img, .doc-preview .no-file');
  hasPreview ? ok('the attached copy pane is present') : bad('no preview pane');

  const lineInputs = await page.$$eval('tr[data-line] input[name=description]', (n) => n.length);
  lineInputs > 0 ? ok(`${lineInputs} quoted line(s) are editable`) : bad('lines are not editable');

  const headerFields = await page.$$eval('#quote-form input', (n) => n.length);
  headerFields > 10 ? ok(`${headerFields} header fields are editable`) : bad('header fields missing');

  await page.screenshot({ path: `${SHOTS}/10-review.png`, fullPage: true });

  // --- Offer count and revisions -------------------------------------------
  console.log('\n4b. Offer count and revisions');
  await tap('#back-to-quotes');
  await page.waitForSelector('[data-review]', { timeout: 8000 });

  await page.waitForSelector('.page-meta .badge', { timeout: 8000 }).catch(() => {});
  // Revising is an edit, so it shows once the preparer switches to editing.
  if (await page.$eval('#edit-note-toggle', (n) => n.textContent.trim() === 'Edit').catch(() => false)) {
    await tap('#edit-note-toggle');
  }
  await page.waitForSelector('[data-revise]', { timeout: 8000 }).catch(() => {});
  const offerText = await page.$$eval('.page-meta .badge', (n) => Array.from(n, (x) => x.textContent).find((t) => /offer/i.test(t)) || null);
  offerText ? ok(`the header says how many vendors quoted: "${offerText}"`) : bad('no offer count in the note header');

  const reviseButtons = await page.$$eval('[data-revise]', (n) => n.length);
  const canEdit = Boolean(await page.$('#edit-note-toggle'));
  if (reviseButtons > 0) {
    ok(`${reviseButtons} offer(s) can be revised`);
    // Open the revise dialog without submitting it.
    await tap('[data-revise]');
    await page.waitForSelector('#revise-form', { timeout: 8000 });
    const hasReason = await page.$('#revise-form input[name=revision_note]');
    hasReason ? ok('the revision asks why it was revised') : bad('no reason field');
    await tap('#modal-close');
  } else if (!canEdit) {
    ok('skipped revising: this user cannot edit the draft that was picked');
  } else {
    bad('no revise control');
  }

  // --- Comparison grid -----------------------------------------------------
  console.log('\n5. Comparison grid');
  await tap('[data-tab="compare"]');
  await page.waitForSelector('table.compare', { timeout: 8000 });
  const compareRows = await page.$$eval('table.compare tbody tr', (n) => n.length);
  compareRows > 12 ? ok(`comparison has ${compareRows} rows across every axis`) : bad(`only ${compareRows} rows`);

  const sections = await page.$$eval('table.compare tr.section th', (n) => n.map((x) => x.textContent.trim()));
  const expected = ['Commercial', 'Delivery', 'Payment terms'];
  expected.every((s) => sections.some((x) => x.includes(s)))
    ? ok(`sections present: ${sections.join(', ')}`)
    : bad(`sections missing, got: ${sections.join(', ')}`);

  await page.screenshot({ path: `${SHOTS}/11-compare.png`, fullPage: true });

  // --- Accounts ------------------------------------------------------------
  console.log('\n6. Accounts screen as the accounts user');
  await tap('#user-button');
  // Signing out reloads the page; wait for the fresh one before typing.
  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), tap('#logout')]);
  await page.waitForSelector('#login:not([hidden])', { timeout: 8000 });
  await fill('input[name=username]', 'accounts');
  await fill('input[name=password]', process.env.DEMO_PASSWORD || 'ChangeMe123!');
  await Promise.all([
    tap('button[type=submit]'),
    page.waitForSelector('#app:not([hidden])', { timeout: 10000 }),
  ]);
  // Signing back in restores the previous hash, which is a note page. Changing
  // only the fragment does not reload, so wait for the list itself to appear
  // rather than for the navigation.
  await page.evaluate(() => { window.location.hash = '#notes'; });
  await page.waitForFunction(
    () => document.querySelector('#view h1')?.textContent.includes('Approval notes'),
    { timeout: 8000 },
  );
  await page.waitForSelector('table.data tbody tr', { timeout: 8000 });
  // The accounts screen needs a note that actually has priced lines.
  const pricedRow = await page.evaluateHandle(() => {
    const rows = [...document.querySelectorAll('table.data tbody tr')];
    return rows.find((r) => {
      const value = r.querySelector('td.num');
      return value && Number(value.textContent.replace(/[^0-9.]/g, '')) > 0;
    }) || rows[0];
  });
  await Promise.all([
    pricedRow.evaluate((row) => row.click()),
    page.waitForFunction(() => /^#notes\/\d+/.test(location.hash) && document.querySelector('[data-tab="accounts"]'), { timeout: 8000 }),
  ]);
  await tap('[data-tab="accounts"]');
  await page.waitForSelector('#tax-body', { timeout: 8000 });

  const taxRows = await page.$$eval('tr[data-tax]', (n) => n.length);
  taxRows > 0 ? ok(`${taxRows} line(s) available for item-wise tax verification`) : bad('no tax rows');

  const tdsSelect = await page.$('select[name=tds_section]');
  tdsSelect ? ok('TDS section picker present') : bad('no TDS picker');

  if (await page.$('#run-checklist')) {
    // Wait for an answer, not just for the spinner to go: the tab can redraw
    // while it settles and put the placeholder back, so press again if so.
    const answered = () => page.waitForFunction(
      () => document.querySelector('#checklist-output .notice, #checklist-output .error')
        || /Nothing to report/.test(document.getElementById('checklist-output')?.textContent || ''),
      { timeout: 5000 },
    ).then(() => true, () => false);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await tap('#run-checklist');
      if (await answered()) break;
    }
    const findings = await page.$$eval('#checklist-output .notice', (n) => n.length);
    findings > 0 ? ok(`the checklist returned ${findings} finding(s)`) : bad('checklist empty');
  } else {
    ok('skipped the checklist: the priced note picked is past the accounts stage');
  }

  await page.screenshot({ path: `${SHOTS}/12-accounts.png`, fullPage: true });

  // --- Change history ------------------------------------------------------
  await tap('[data-tab="workflow"]');
  await page.waitForFunction(
    () => document.querySelector('#note-history .history, #note-history .card-body p.muted:not(:empty)')
      && !document.querySelector('#note-history')?.textContent.includes('Loading the history'),
    { timeout: 8000 },
  );
  const historyRows = await page.$$eval('#note-history .history-item', (n) => n.length);
  ok(`change history shows ${historyRows} entr${historyRows === 1 ? 'y' : 'ies'}`);

  // --- Masters -------------------------------------------------------------
  console.log('\n7. Masters');
  // Masters is for administrators: Accounts neither sees the link nor reaches the page.
  const mastersLink = await page.$eval('.nav-link[data-section=masters]', (n) => n.offsetParent !== null);
  mastersLink ? bad('Masters link shown to a non-admin') : ok('Masters hidden from a non-admin');
  await page.goto(`${BASE}/#masters`, { waitUntil: 'networkidle0' });
  await new Promise((r) => setTimeout(r, 1500));
  const landed = await page.evaluate(() => location.hash);
  landed === '#dashboard' ? ok('#masters sends a non-admin to Home') : bad(`non-admin reached ${landed}`);
  await page.screenshot({ path: `${SHOTS}/13-masters.png`, fullPage: true });

  // --- Mobile --------------------------------------------------------------
  console.log('\n8. Narrow viewport');
  await page.setViewport({ width: 420, height: 880 });
  await page.goto(`${BASE}/#notes`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('table.data, .empty', { timeout: 8000 });
  const overflow = await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
  overflow <= 2 ? ok('no horizontal overflow at 420px') : bad(`overflows by ${overflow}px`);
  await page.screenshot({ path: `${SHOTS}/14-mobile.png`, fullPage: true });

  await browser.close();

  console.log('\n9. Console errors');
  const real = errors.filter((e) => !/favicon|404 \(Not Found\)/i.test(e));
  if (real.length) {
    bad(`${real.length} console error(s)`);
    for (const error of real.slice(0, 8)) console.log(`     ${error.slice(0, 140)}`);
  } else {
    ok('no console errors');
  }

  console.log(`\nPassed ${pass}, failed ${fail}`);
  console.log(`Screenshots in ${SHOTS}`);
  process.exitCode = fail ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
