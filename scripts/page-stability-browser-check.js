import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import * as chromeLauncher from 'chrome-launcher';
import { checkLeadSubmissions } from './lead-submission-browser-check.js';
import { checkMobileReading } from './mobile-reading-browser-check.js';
import { checkServiceDiagnostics } from './service-diagnostic-browser-check.js';
import { checkQuoteDiagnosticIntents } from './quote-diagnostic-intent-browser-check.js';
import { checkQuoteLandings } from './quote-landing-browser-check.js';
import { checkQuoteReceiptUpdates } from './quote-receipt-update-browser-check.js';
import { checkQuoteFormNavigation } from './quote-form-navigation-browser-check.js';
import { checkQuoteContactHandoff } from './quote-contact-handoff-browser-check.js';
import { checkQuoteHeaderNavigation } from './quote-header-browser-check.js';
import { checkTurnstileLoading } from './turnstile-load-browser-check.js';
import { checkReadinessMessages } from './readiness-message-browser-check.js';
import { checkQuoteReadingOverlays } from './quote-reading-overlay-browser-check.js';
import { checkQuoteCoproprieteRoles } from './quote-copropriete-role-browser-check.js';
import { checkAdminIndexationRecovery } from './admin-indexation-recovery-browser-check.js';
import { checkQuoteContactModes } from './quote-contact-mode-browser-check.js';

// Delay the application until after first paint: this reproduces the cold-load
// race that previously inserted a second quote selector into the viewport.
const chromePath = process.env.CHROME_PATH || chromeLauncher.Launcher.getInstallations()[0];
if (!chromePath) throw new Error('Chrome is required for the page stability check.');
const reserve = createServer();
await new Promise(r => reserve.listen(0, '127.0.0.1', r));
const port = reserve.address().port;
await new Promise(r => reserve.close(r));
const origin = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['scripts/local-static-server.js'], { cwd: resolve('.'), env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', x => { output += x; });
child.stderr.on('data', x => { output += x; });
let browser;
const rows = [];
const navigationRows = [];
const quoteJourneys = [];
// The external anti-bot service is replaced only inside this isolated browser.
// Tokens are withheld until the test explicitly releases them, so the actual
// application's consent and anti-bot gates are exercised without live CI access.
const turnstileTestKey = '1x00000000000000000000AA';
const turnstileFixture = readFileSync(new URL('./fixtures/turnstile-browser-fixture.js', import.meta.url), 'utf8');
const deadline = Date.now() + 30000;
try {
  while (true) {
    if (child.exitCode !== null) throw new Error(`Preview failed: ${output.slice(-300)}`);
    try { if ((await fetch(origin + '/', { signal: AbortSignal.timeout(1000) })).ok) break; } catch {}
    if (Date.now() > deadline) throw new Error('Preview did not start.');
    await new Promise(r => setTimeout(r, 100));
  }
  browser = await puppeteer.launch({ executablePath: chromePath, headless: true, timeout: 60000, args: ['--no-first-run'] });
  for (const path of ['/assurance-immeuble', '/devis-assurance-immeuble', '/', '/guide-recherche-fuite-immeuble', '/assurance-garages-parkings', '/comparateur-assurance-immeuble', '/guides', '/blog/franchise-degat-des-eaux-immeuble', '/assurance-immeuble-vacant']) {
    const page = await browser.newPage();
    const errors = [];
    const trackedEvents = [];
    let leadSubmissions = 0;
    const localCallbacks = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.evaluateOnNewDocument((testKey, checkReadingPrompt) => {
      if (location.hostname !== '127.0.0.1') return;
      if (checkReadingPrompt) {
        const setTimer = window.setTimeout.bind(window);
        window.setTimeout = (callback, delay, ...args) => setTimer(callback, delay === 20000 ? 200 : delay, ...args);
      }
      const useTestKey = () => document.querySelectorAll('.cf-turnstile[data-sitekey]').forEach(widget => { widget.dataset.sitekey = testKey; });
      new MutationObserver(useTestKey).observe(document, { childList: true, subtree: true });
      document.addEventListener('DOMContentLoaded', useTestKey, { once: true });
    }, turnstileTestKey, path === '/blog/franchise-degat-des-eaux-immeuble');
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    const cdp = await page.createCDPSession();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.setRequestInterception(true);
    page.on('request', async request => {
      const url = new URL(request.url());
      if (url.hostname === 'challenges.cloudflare.com' && url.pathname === '/turnstile/v0/api.js') {
        void request.respond({ status: 200, contentType: 'application/javascript', body: turnstileFixture });
      } else if (url.pathname.startsWith('/api/')) {
        if (url.pathname === '/api/leads') {
          assert.equal(url.origin, origin, 'Lead checks are confined to the isolated preview.');
          leadSubmissions++;
          localCallbacks.push(JSON.parse(request.postData() || await request.fetchPostData()));
          void request.respond({ status: 200, contentType: 'application/json', body: '{"success":true,"reference":"LOCAL-CALLBACK-FIXTURE","notification":"test-only"}' });
          return;
        }
        if (url.pathname === '/api/events') {
          try {
            const body = request.postData() || await request.fetchPostData();
            trackedEvents.push(JSON.parse(body || '{}'));
          } catch { /* Assertion below requires valid initial events. */ }
        }
        void request.respond({ status: 200, contentType: 'application/json', body: '{"success":true}' });
      } else if (url.origin !== origin) {
        void request.abort('blockedbyclient');
      } else if (url.pathname === '/assets/app.js') {
        setTimeout(() => { void request.continue(); }, 1500);
      } else { void request.continue(); }
    });
    await page.evaluateOnNewDocument(() => {
      window.__pageStabilityShifts = [];
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.__pageStabilityShifts.push({ value: entry.value, at: entry.startTime });
      }).observe({ type: 'layout-shift', buffered: true });
    });
    const response = await page.goto(origin + path, { waitUntil: 'networkidle0', timeout: 30000 });
    const analyticsRefusal = await page.$('[data-analytics-choice="denied"]');
    if (analyticsRefusal && await analyticsRefusal.isVisible()) await analyticsRefusal.click();
    await page.waitForSelector(path === '/' || path === '/devis-assurance-immeuble' ? '[data-instant-callback-form][data-bound="1"]' : '.lead-action-bar', { timeout: 10000 });
    await new Promise(r => setTimeout(r, 2000));
    const row = await page.evaluate(() => {
      let cls = 0, sessionValue = 0, sessionStart = 0, previous = 0;
      for (const entry of window.__pageStabilityShifts) {
        if (entry.at - previous < 1000 && entry.at - sessionStart < 5000) sessionValue += entry.value;
        else { sessionValue = entry.value; sessionStart = entry.at; }
        previous = entry.at;
        cls = Math.max(cls, sessionValue);
      }
      return { cls, duplicateSelectors: document.querySelectorAll('.quote-fast-track').length, overflow: document.documentElement.scrollWidth > innerWidth, h1: document.querySelectorAll('h1').length };
    });
    assert.equal(response.status(), 200, path);
    if (process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT && ['/devis-assurance-immeuble', '/assurance-garages-parkings', '/assurance-immeuble-vacant'].includes(path)) {
      const screenshotRoot = resolve(process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT);
      mkdirSync(screenshotRoot, { recursive: true });
      await page.screenshot({ path: resolve(screenshotRoot, path.slice(1) + '.png') });
    }
    if (path === '/devis-assurance-immeuble') {
      const startVisible = await page.$eval('[data-instant-callback-source="quote-inline-callback"] input[name="contact"]', field => {
        const box = field.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= innerHeight;
      });
      assert.equal(startVisible, true, 'The first contact field is visible on mobile without scrolling.');
      const submitVisible = await page.$eval('[data-instant-callback-source="quote-inline-callback"] button[type="submit"]', button => {
        const box = button.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= innerHeight;
      });
      assert.equal(submitVisible, true, 'The callback submit button is also visible on the first mobile screen.');
      assert.equal(await page.$('.lead-action-bar'), null, 'A duplicate sticky bar must not cover the callback or consent.');
      row.quoteStartVisible = true;
    }
    const widgetState = await page.evaluate(testKey => {
      const widgets = [...document.querySelectorAll('.cf-turnstile[data-sitekey]')];
      return { count: widgets.length, valid: widgets.every(widget => widget.dataset.sitekey === testKey) };
    }, turnstileTestKey);
    assert.equal(widgetState.valid, true, `${path}: production Turnstile key entered the local test`);
    if (!['/guide-recherche-fuite-immeuble', '/guides'].includes(path)) assert.ok(widgetState.count > 0, `${path}: expected Turnstile widget missing`);
    row.turnstileTestKeyVerified = true;
    row.turnstileWidgets = widgetState.count;
    assert.ok(row.cls <= .1, `${path}: CLS ${row.cls.toFixed(3)} exceeds 0.1 with delayed JavaScript`);
    assert.equal(row.duplicateSelectors, 0, `${path}: duplicate quote selector`);
    assert.equal(row.overflow, false, `${path}: horizontal overflow`);
    assert.equal(row.h1, 1, path);
    const menu = '[data-mobile-navigation]';
    assert.equal(await page.$eval(menu, element => element.open), false);
    await page.focus(menu + ' > summary');
    await page.keyboard.press('Enter');
    assert.equal(await page.$eval(menu, element => element.open), true, `${path}: the menu opens from the keyboard`);
    assert.ok(await page.$eval(menu + ' .mobile-navigation-panel', element => {
      const box = element.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth;
    }), `${path}: the menu stays inside the mobile viewport`);
    assert.equal(await page.$eval(menu + ' a[href="tel:+33180855786"]', element => element.checkVisibility()), true);
    if (process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT && path === '/devis-assurance-immeuble') {
      await page.screenshot({ path: resolve(process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT, 'mobile-navigation-open.png') });
    }
    assert.equal(await page.$eval(menu + ' .mobile-navigation-panel', panel => {
      const last = [...panel.querySelectorAll('a')].at(-1);
      last.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      const box = last.getBoundingClientRect();
      const target = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return target === last || last.contains(target);
    }), true, `${path}: floating quote buttons do not cover the last menu link`);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.track), 'mobile-navigation-quote');
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval(menu, element => element.open), false);
    assert.equal(await page.$eval(menu + ' > summary', element => document.activeElement === element), true, 'Escape restores focus');
    await page.click(menu + ' > summary');
    await page.evaluate(() => document.querySelector('h1').click());
    assert.equal(await page.$eval(menu, element => element.open), false);
    row.mobileNavigationVerified = true;
    assert.equal(trackedEvents.filter(event => event.event_type === 'page_view').length, 1, `${path}: initial visit missing or duplicated`);
    assert.equal(trackedEvents.filter(event => event.event_type === 'experiment_view').length, 1, `${path}: experiment context missing or duplicated`);
    assert.match(trackedEvents.find(event => event.event_type === 'page_view').viewport, /^\d+x\d+$/, 'Deferred tracking retains measured viewport dimensions');
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    await new Promise(r => setTimeout(r, 150));
    assert.equal(trackedEvents.filter(event => event.event_type === 'page_view').length, 1, `${path}: navigation duplicated the initial visit`);
    row.initialTrackingVerified = true;
    if (path === '/assurance-immeuble' || path === '/devis-assurance-immeuble') {
      await page.waitForFunction(() => document.querySelector('[data-diagnostic]')?.dataset.route);
      await page.click('[data-diagnostic-option][data-step="profile"][data-value="sci"]');
      await page.waitForFunction(() => document.querySelector('[data-diagnostic]')?.dataset.route === 'sci');
      await page.click('.diagnostic-cta');
      const values = await page.evaluate(() => ({ profile: document.querySelector('#lead-form [name="profile"]').value, need: document.querySelector('#lead-form [name="need"]').value }));
      assert.equal(values.profile, 'sci');
      assert.equal(values.need, 'multirisque-immeuble');
      row.diagnosticPrefillVerified = true;
    }
    if (path === '/') {
      const callback = '[data-instant-callback-source="homepage-inline-callback"]';
      assert.equal(await page.$('.lead-action-bar'), null, 'The homepage contact is not covered by a second quote bar');
      for (const selector of ['[data-home-quote-entry] [data-short-quote-entry]', callback + ' input[name="contact"]', callback + ' button[type="submit"]']) {
        assert.equal(await page.$eval(selector, element => { const box = element.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; }), true, `${selector}: the homepage quote starts on the first mobile screen`);
      }
      await new Promise(resolve => setTimeout(resolve, 4500));
      assert.equal(await page.$('.traffic-no-click-rescue'), null, 'An idle popup does not cover the visible homepage contact');
      await page.evaluate(() => window.addEventListener('click', event => {
        if (!event.target.closest('[data-track="homepage-call"]')) return;
        window.__homepagePhonePrevented = event.defaultPrevented;
        event.preventDefault();
      }));
      await page.click('[data-track="homepage-call"]');
      assert.equal(await page.evaluate(() => window.__homepagePhonePrevented), false, 'The phone link must not be turned into a form scroll');
      await page.focus('.hero-inline-callback input[name="contact"]');
      await new Promise(r => setTimeout(r, 150));
      assert.ok(trackedEvents.some(event => event.event_type === 'form_start' && event.source === 'homepage-inline-callback'), 'The visible homepage callback records an actual form start');
      await page.type(callback + ' input[name="contact"]', '0100000000');
      await page.click(callback + ' input[name="consent"]');
      await page.click(callback + ' button[type="submit"]');
      await page.waitForFunction(() => window.__localTurnstileFixture?.rendered > 0);
      assert.equal(leadSubmissions, 0, 'The homepage callback still waits for anti-bot verification');
      await page.evaluate(() => window.__localTurnstileFixture.release());
      await page.waitForFunction(selector => document.querySelector(selector + ' [data-instant-callback-status]').textContent.includes('LOCAL-CALLBACK-FIXTURE'), { timeout: 25000 }, callback);
      assert.equal(localCallbacks.length, 1);
      assert.equal(localCallbacks[0].source, 'homepage-inline-callback');
      assert.equal(localCallbacks[0].need, 'multirisque-immeuble');
      assert.equal(localCallbacks[0].phone, '0100000000');
      assert.equal(localCallbacks[0].consent, true);
      row.instantCallbackVerified = true;
      row.homepageFirstScreenVerified = true;
    }
    if (path === '/assurance-immeuble') {
      await page.evaluate(() => {
        const f = document.querySelector('#lead-form');
        f.elements.name.value = 'Verification locale';
        f.elements.phone.value = '0612345678';
        for (const name of ['profile', 'property_type']) f.elements[name].value = [...f.elements[name].options].find(o => o.value).value;
        f.elements.city.value = '';
        f.elements.consent.checked = true;
        f.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      await new Promise(r => setTimeout(r, 700));
      const validation = await page.evaluate(() => {
        const input = document.querySelector('#lead-form').elements.city;
        const box = input.getBoundingClientRect();
        return { focused: document.activeElement === input, visible: box.top >= 0 && box.bottom <= innerHeight,
          invalid: input.getAttribute('aria-invalid'), message: document.querySelector('#lead-form .form-status').textContent };
      });
      assert.equal(validation.focused, true);
      assert.equal(validation.visible, true);
      assert.equal(validation.invalid, 'true');
      assert.match(validation.message, /ville du bien/);
      row.missingCityVerified = true;
    }
    if (path === '/devis-assurance-immeuble') {
      const callback = '[data-instant-callback-source="quote-inline-callback"]';
      await page.$eval(callback, element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await page.type(callback + ' input[name="contact"]', '0100000000');
      await page.click(callback + ' button[type="submit"]');
      await new Promise(r => setTimeout(r, 400));
      assert.equal(leadSubmissions, 0, 'Consent is required before the callback can be sent.');
      assert.equal(new URL(page.url()).pathname, path, 'An invalid callback does not navigate away from the form');
      await page.click(callback + ' input[name="consent"]');
      await page.click(callback + ' button[type="submit"]');
      await page.waitForFunction(() => window.__localTurnstileFixture?.rendered > 0);
      await new Promise(r => setTimeout(r, 400));
      assert.equal(leadSubmissions, 0, 'Consent alone cannot submit a protected form without an anti-bot token.');
      await page.evaluate(() => window.__localTurnstileFixture.release());
      await page.waitForFunction(selector => document.querySelector(selector + ' [data-instant-callback-status]').textContent.includes('LOCAL-CALLBACK-FIXTURE'), { timeout: 25000 }, callback);
      assert.equal(localCallbacks.length, 1);
      assert.equal(localCallbacks[0].source, 'quote-inline-callback');
      assert.equal(localCallbacks[0].profile, 'sci', 'The callback retains the selected SCI journey.');
      assert.equal(localCallbacks[0].need, 'multirisque-immeuble');
      assert.equal(localCallbacks[0].phone, '0100000000');
      assert.equal(localCallbacks[0].consent, true);
      assert.equal(localCallbacks[0].submission_mode, 'express-callback');
      assert.match(localCallbacks[0].message, /page de devis/);
      assert.match(localCallbacks[0].turnstile_token, /^local-turnstile-fixture-widget-/, 'Only the released local fixture token reaches the mocked lead endpoint.');
      assert.equal(await page.$('.traffic-no-click-rescue'), null, 'The visible callback is not covered by a duplicate overlay.');
      row.quoteCallbackVerified = true;
      row.antiBotGateVerified = true;
    }
    if (path === '/assurance-garages-parkings') {
      assert.equal(await page.$eval('#lead-form [name="property_type"]', field => field.value), 'parking');
      assert.equal(await page.$eval('#lead-form [name="profile"]', field => field.value), 'bailleur');
      row.parkingPrefillVerified = true;
    }
    if (path === '/assurance-immeuble-vacant') {
      assert.equal(await page.$eval('#lead-form [name="property_type"]', field => field.value), 'immeuble-vacant');
      assert.ok((await page.$eval('[data-short-quote-entry]', link => link.href)).includes('intent=immeuble-vacant'));
      row.vacantBuildingVerified = true;
    }
    if (path === '/comparateur-assurance-immeuble') {
      const tool = '[data-quote-comparison]';
      await page.waitForSelector(tool + '[data-bound="1"]');
      assert.equal(await page.$$eval(tool, elements => elements.length), 1, 'One calculator is rendered');
      assert.equal(await page.$eval('#comparison-premiumA', input => input.form), null, 'Calculator inputs cannot submit the lead form');
      const calculate = async () => {
        await page.$eval('[data-comparison-run]', button => button.scrollIntoView({ behavior: 'instant', block: 'center' }));
        await page.click('[data-comparison-run]');
      };
      await calculate();
      assert.equal(await page.$eval('[data-comparison-error]', element => element.hidden), false);
      assert.equal(await page.$eval('#comparison-premiumA', input => input.getAttribute('aria-invalid')), 'true');
      for (const [field, value] of Object.entries({ premiumA: '1 000,10', deductibleA: '600', premiumB: '1200', deductibleB: '200', loss: '1000' })) await page.type('#comparison-' + field, value);
      await calculate();
      const result = key => page.$eval(`[data-comparison-result="${key}"]`, element => element.textContent.replace(/\s/g, ''));
      assert.equal(await page.$eval('[data-comparison-output]', element => element.hidden), false);
      assert.equal(await result('totalA'), '1600,10€');
      assert.equal(await result('totalB'), '1400,00€');
      if (process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT) {
        const panel = await page.$('[data-comparison-output]');
        await panel.screenshot({ path: resolve(process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT, 'quote-comparison-mobile.png') });
      }
      await page.$eval('#comparison-loss', input => { input.value = '50'; });
      await calculate();
      assert.equal(await result('retainedA'), '50,00€');
      assert.equal(await result('retainedB'), '50,00€');
      await page.$eval('#comparison-deductibleA', input => { input.value = '10%'; });
      await calculate();
      assert.equal(await page.$eval('[data-comparison-output]', element => element.hidden), true);
      assert.equal(await page.$eval('#comparison-deductibleA', input => input.getAttribute('aria-invalid')), 'true');
      await page.$eval('[data-comparison-clear]', button => button.scrollIntoView({ behavior: 'instant', block: 'center' }));
      await page.click('[data-comparison-clear]');
      assert.equal(await page.$$eval('[data-comparison-field]', inputs => inputs.every(input => input.value === '')), true);
      assert.equal(leadSubmissions, 0, 'Calculating never sends a lead');
      assert.equal(trackedEvents.some(event => event.event_type === 'form_start'), false, 'Calculator use is not counted as a quote form start');
      assert.ok(trackedEvents.every(event => !JSON.stringify(event).includes('1 000,10')), 'Entered amounts are not transmitted to analytics');
      assert.equal(new URL(page.url()).search, '', 'Entered amounts are not stored in the URL');
      row.comparisonCalculatorVerified = true;
      row.privateCalculationVerified = true;
    }
    if (path === '/guides') {
      assert.equal(await page.$('.quote-fast-track'), null, 'Reading topics remain stable without an injected second quote selector');
      assert.equal(await page.$$eval('[data-guide-card]', cards => cards.length), 9);
    }
    if (path === '/blog/franchise-degat-des-eaux-immeuble') {
      assert.equal(await page.$('.content-lead-bridge'), null, 'Reading is not interrupted by a duplicate generic quote prompt');
      assert.equal(await page.$$eval('[data-article-reading]', sections => sections.length), 1);
      assert.equal(await page.$$eval('[data-article-reading] li', items => items.length), 3);
      const destinations = await page.$eval('[data-article-reading]', section => ({ quote: section.querySelector('[data-track="cluster-conversion-primary"]').href, guide: section.querySelector('[data-track="cluster-conversion-secondary"]').getAttribute('href') }));
      assert.equal(new URL(destinations.quote).searchParams.get('source_path'), path);
      assert.equal(new URL(destinations.quote).searchParams.get('intent'), 'audit-contrat');
      assert.equal(destinations.guide, '/guide-recherche-fuite-immeuble');
      assert.equal(await page.$eval('.article-layout', article => {
        const text = article.querySelector('.article-body').getBoundingClientRect();
        const form = article.querySelector('.article-cta').getBoundingClientRect();
        return text.width >= innerWidth - 50 && form.top >= text.bottom;
      }), true, 'The article stays readable and its full form follows the text on mobile');
      row.articleNextStepsVerified = true;
    }
    assert.equal(leadSubmissions, path === '/' || path === '/devis-assurance-immeuble' ? 1 : 0, 'Only the isolated callback fixture may be submitted.');
    assert.deepEqual(errors, [], path);
    rows.push({ path, ...row, lead_submissions: leadSubmissions });
    await page.close();
  }
  // Also exercise the native disclosure with JavaScript disabled, including
  // archived pages and layouts from each independent content generator.
  const navigationCases = [
    ['/', 320, 720], ['/assurance-sci', 390, 844],
    ['/assurance-immeuble-syndic-professionnel', 320, 720],
    ['/assurance-immeuble-obligatoire', 320, 720], ['/assurance-immeuble-de-rapport', 320, 720],
    ['/assurance-pno-cno', 390, 844], ['/recherches-assurance-immeuble', 390, 844],
    ['/blog/assurance-immeuble-ancien', 390, 844],
    ['/blog/assurance-sci-patrimoine-locatif', 320, 720],
    ['/blog/cno-coproprietaire-non-occupant-obligatoire', 390, 844],
    ['/assurance-immeuble-vacant', 390, 844],
    ['/news/veille-assurance-immeuble-2026-08-03', 390, 844],
    ['/guides', 1024, 768], ['/guides', 320, 720], ['/faq', 720, 360], ['/comparateur-assurance-immeuble', 390, 844],
    ['/assurance-immeuble', 1280, 900]
  ];
  for (const [path, width, height] of navigationCases) {
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setViewport({ width, height });
    const response = await page.goto(origin + path, { waitUntil: 'networkidle0' });
    assert.equal(response.status(), 200, path);
    if (path === '/comparateur-assurance-immeuble') {
      assert.equal(await page.$eval('[data-comparison-run]', element => element.disabled), true);
      assert.match(await page.$eval('[data-quote-comparison]', element => element.textContent), /Exemple fictif/);
    }
    if (path === '/guides') {
      const directory = await page.evaluate(() => ({
        links: [...document.querySelectorAll('[data-guide-card] h3 a')].map(link => ({ name: link.textContent, url: link.href })),
        collection: [...document.querySelectorAll('script[type="application/ld+json"]')].map(script => JSON.parse(script.textContent)).find(schema => schema['@type'] === 'CollectionPage'),
        overflow: document.documentElement.scrollWidth > innerWidth
      }));
      assert.equal(directory.links.length, 9, 'All nine resources remain available without JavaScript');
      assert.equal(directory.overflow, false, `Guide directory fits ${width}px`);
      assert.deepEqual(directory.collection.mainEntity.itemListElement.map(item => ({ name: item.name, path: new URL(item.url).pathname })), directory.links.map(link => ({ name: link.name, path: new URL(link.url).pathname })), 'Search metadata matches the visible directory');
      if (width === 320) {
        const topicGeometry = await page.$$eval('.guide-topic-nav a', links => links.map(link => {
          const box = link.getBoundingClientRect();
          return { text: link.textContent, top: box.top, bottom: box.bottom, header: document.querySelector('.site-header').getBoundingClientRect().bottom, height: innerHeight };
        }));
        assert.equal(topicGeometry.length, 3);
        assert.equal(topicGeometry.every(box => box.top >= box.header && box.bottom <= box.height), true, `All three topics are visible on the first small mobile screen: ${JSON.stringify(topicGeometry)}`);
        if (process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT) {
          mkdirSync(process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT, { recursive: true });
          await page.screenshot({ path: resolve(process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT, 'guide-directory-mobile.png'), fullPage: true });
          await page.screenshot({ path: resolve(process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT, 'guide-directory-mobile-top.png') });
        }
        for (const link of directory.links) {
          assert.equal(new URL(link.url).origin, origin, 'Resource checks remain in the isolated preview');
          const response = await fetch(link.url);
          assert.equal(response.status, 200, link.name);
          const html = await response.text();
          assert.equal((html.match(/<h1\b/g) || []).length, 1, link.name);
          const quote = html.match(/data-track="mobile-navigation-quote" href="([^\"]+)"/);
          assert.ok(quote, link.name);
          assert.equal(new URL(quote[1].replaceAll('&amp;', '&'), origin).searchParams.get('source_path'), new URL(link.url).pathname, 'The guide is retained when asking for a quote');
        }
        for (const hash of await page.$$eval('.guide-topic-nav a', links => links.map(link => link.hash))) {
          await page.focus(`.guide-topic-nav a[href="${hash}"]`);
          await page.keyboard.press('Enter');
          // Poll from Node so this no-JavaScript check does not depend on
          // callbacks scheduled inside the document.
          let geometry;
          const deadline = Date.now() + 5000;
          do {
            geometry = await page.$eval(hash + ' > h2', heading => {
              const box = heading.getBoundingClientRect();
              return { top: box.top, bottom: box.bottom, header: document.querySelector('.site-header').getBoundingClientRect().bottom, height: innerHeight, hash: location.hash };
            });
            if (geometry.hash === hash && geometry.top >= geometry.header && geometry.bottom <= geometry.height) break;
            await new Promise(resolve => setTimeout(resolve, 100));
          } while (Date.now() < deadline);
          assert.ok(geometry.hash === hash && geometry.top >= geometry.header && geometry.bottom <= geometry.height, `Topic heading remains visible: ${JSON.stringify(geometry)}`);
          assert.equal(new URL(page.url()).hash, hash, 'Topic links reveal headings below the fixed header');
        }
      }
    }
    const summary = '[data-mobile-navigation] > summary';
    if (width <= 1100) {
      assert.equal(await page.$eval(summary, element => element.checkVisibility()), true, `${path}: menu available without JavaScript`);
      await page.focus(summary);
      await page.keyboard.press('Enter');
      assert.equal(await page.$eval('[data-mobile-navigation]', element => element.open), true);
      const geometry = await page.$eval('.mobile-navigation-panel', element => {
        const box = element.getBoundingClientRect();
        return { inViewport: box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth,
          scrollable: element.scrollHeight > element.clientHeight, overflow: getComputedStyle(element).overflowY };
      });
      assert.equal(geometry.inViewport, true, `${path}: menu fits ${width}x${height}`);
      if (geometry.scrollable) assert.equal(geometry.overflow, 'auto', 'Every link remains reachable in a short viewport');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.track), 'mobile-navigation-quote');
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.keyboard.press('Enter')]);
      assert.equal(new URL(page.url()).pathname, '/devis-assurance-immeuble', 'The native quote link works without JavaScript');
      if (['/assurance-immeuble-syndic-professionnel', '/assurance-immeuble-obligatoire', '/assurance-immeuble-de-rapport'].includes(path)) {
        assert.equal(new URL(page.url()).searchParams.get('intent'), path === '/assurance-immeuble-de-rapport' ? 'immeuble' : 'copropriete');
        assert.equal(new URL(page.url()).searchParams.get('source_path'), path);
      }
    } else {
      assert.equal(await page.$eval('.site-header > .nav', element => element.checkVisibility()), true);
      assert.equal(await page.$eval(summary, element => element.checkVisibility()), false);
      assert.equal(await page.$eval('.site-header', element => element.scrollWidth > element.clientWidth), false);
    }
    navigationRows.push({ path, width, height, javascript: false, passed: true });
    await page.close();
  }
  const navigationPage = await browser.newPage();
  await navigationPage.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await navigationPage.setRequestInterception(true);
  navigationPage.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) {
      assert.equal(request.url().startsWith(origin + '/api/'), true);
      void request.respond({ status: 200, contentType: 'application/json', body: '{"success":true}' });
    } else if (url.origin === origin) void request.continue();
    else void request.abort('blockedbyclient');
  });
  await navigationPage.goto(origin + '/', { waitUntil: 'networkidle0' });
  await navigationPage.click('[data-mobile-navigation] > summary');
  await Promise.all([navigationPage.waitForNavigation({ waitUntil: 'networkidle0' }), navigationPage.click('[data-track="mobile-navigation-quote"]')]);
  assert.equal(new URL(navigationPage.url()).pathname, '/devis-assurance-immeuble', 'Header navigation opens the short quote page when JavaScript is enabled');
  await navigationPage.waitForSelector('[data-instant-callback-source="quote-inline-callback"][data-bound="1"]');
  navigationRows.push({ path: '/', width: 390, height: 844, javascript: true, shortQuoteNavigation: true, passed: true });
  await navigationPage.close();
  const quoteHeaderRows = await checkQuoteHeaderNavigation(browser, origin, turnstileFixture, turnstileTestKey);
  console.log(`Quote header navigation checks passed: ${quoteHeaderRows.length} checks.`);
  const quoteCoproprieteRoleRows = await checkQuoteCoproprieteRoles(browser, origin, turnstileFixture, turnstileTestKey);
  console.log(`Quote copropriete role checks passed: ${quoteCoproprieteRoleRows.length} checks.`);
  const adminIndexationRecoveryRows = await checkAdminIndexationRecovery(browser, origin);
  console.log(`Admin indexation recovery checks passed: ${adminIndexationRecoveryRows.length} checks.`);
  const quoteContactModeRows = await checkQuoteContactModes(browser, origin, turnstileFixture, turnstileTestKey);
  console.log(`Quote contact mode checks passed: ${quoteContactModeRows.length} checks.`);
  const quoteReadingOverlayRows = await checkQuoteReadingOverlays(browser, origin);
  console.log(`Quote reading overlay checks passed: ${quoteReadingOverlayRows.length} checks.`);
  const turnstileLoadingRows = await checkTurnstileLoading(browser, origin, turnstileFixture, turnstileTestKey);
  const readinessMessageRows = await checkReadinessMessages(browser, origin, turnstileFixture, turnstileTestKey);
  console.log(`Quote recovery checks passed: ${turnstileLoadingRows.length} challenge-loading checks, ${readinessMessageRows.length} message-preservation checks.`);
  const journeyCases = [
    { from: '/', entry: 'home-faq', width: 320, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'Un rappel pour votre devis' },
    { from: '/contact', desktop: true, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif' },
    { from: '/contact', entry: 'hero', width: 320, testDetailedForm: true, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif' },
    { from: '/contact', entry: 'sticky', width: 320, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif' },
    { from: '/assurance-local-commercial', desktop: true, intent: 'local-commercial', profile: 'bailleur', need: 'multirisque-immeuble', property: 'local-commercial', label: 'Local' },
    { from: '/assurance-local-commercial', entry: 'hero', intent: 'local-commercial', profile: 'bailleur', need: 'multirisque-immeuble', property: 'local-commercial', label: 'Local' },
    { from: '/assurance-local-commercial', entry: 'sticky', width: 320, intent: 'local-commercial', profile: 'bailleur', need: 'multirisque-immeuble', property: 'local-commercial', label: 'Local' },
    { from: '/assurance-immeuble-resilie', desktop: true, intent: 'sinistre', profile: 'bailleur', need: 'audit-contrat', property: 'immeuble-locatif', label: 'Sinistre' },
    { from: '/assurance-immeuble-resilie', entry: 'hero', intent: 'sinistre', profile: 'bailleur', need: 'audit-contrat', property: 'immeuble-locatif', label: 'Sinistre' },
    { from: '/assurance-immeuble-resilie', entry: 'sticky', width: 320, intent: 'sinistre', profile: 'bailleur', need: 'audit-contrat', property: 'immeuble-locatif', label: 'Sinistre' },
    { from: '/assurance-immeuble-sinistre', desktop: true, intent: 'sinistre', profile: 'bailleur', need: 'audit-contrat', property: 'immeuble-locatif', label: 'Sinistre' },
    { from: '/assurance-immeuble-sinistre', entry: 'hero', intent: 'sinistre', profile: 'bailleur', need: 'audit-contrat', property: 'immeuble-locatif', label: 'Sinistre' },
    { from: '/assurance-immeuble-sinistre', entry: 'sticky', width: 320, intent: 'sinistre', profile: 'bailleur', need: 'audit-contrat', property: 'immeuble-locatif', label: 'Sinistre' },
    { from: '/', entry: 'homepage', intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'Un rappel pour votre devis', width: 320 },
    { from: '/', entry: 'homepage', desktop: true, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'Un rappel pour votre devis' },
    { from: '/courtier-assurance-immeuble', desktop: true, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'Un rappel pour votre devis' },
    { from: '/courtier-assurance-immeuble', entry: 'hero', intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'Un rappel pour votre devis' },
    { from: '/courtier-assurance-immeuble', entry: 'sticky', width: 320, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'Un rappel pour votre devis' },
    { from: '/assurance-immeuble-locatif', desktop: true, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif' },
    { from: '/assurance-immeuble-locatif', entry: 'hero', width: 320, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif' },
    { from: '/assurance-immeuble-locatif', entry: 'sticky', width: 320, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif' },
    { from: '/dommages-ouvrage-immeuble', desktop: true, intent: 'travaux', profile: 'syndic-professionnel', need: 'dommages-ouvrage', property: 'copropriete', label: 'Travaux' },
    { from: '/dommages-ouvrage-immeuble', entry: 'hero', intent: 'travaux', profile: 'syndic-professionnel', need: 'dommages-ouvrage', property: 'copropriete', label: 'Travaux' },
    { from: '/dommages-ouvrage-immeuble', entry: 'sticky', width: 320, intent: 'travaux', profile: 'syndic-professionnel', need: 'dommages-ouvrage', property: 'copropriete', label: 'Travaux' },
    { from: '/assurance-sci', intent: 'sci', profile: 'sci', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'SCI', desktop: true },
    { from: '/assurance-garages-parkings', intent: 'garages', profile: 'bailleur', need: 'multirisque-immeuble', property: 'parking', label: 'Garages' },
    { from: '/assurance-copropriete', intent: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-immeuble-syndic-professionnel', desktop: true, intent: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-immeuble-syndic-professionnel', width: 390, intent: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-immeuble-syndic-professionnel', entry: 'hero', width: 320, intent: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-immeuble-syndic-professionnel', entry: 'sticky', width: 320, testDetailedForm: true, intent: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-immeuble-syndic-professionnel', entry: 'hero', desktop: true, intent: 'copropriete', changeTo: 'sci', changeProfile: 'sci', changeProperty: 'immeuble-locatif', profile: 'sci', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'SCI' },
    { from: '/assurance-immeuble-syndic-benevole', desktop: true, intent: 'copropriete', profile: 'syndic-benevole', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-immeuble-syndic-benevole', entry: 'hero', width: 320, testDetailedForm: true, intent: 'copropriete', profile: 'syndic-benevole', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-parties-communes', desktop: true, intent: 'copropriete', profile: 'conseil-syndical', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-parties-communes', entry: 'sticky', width: 320, testDetailedForm: true, intent: 'copropriete', profile: 'conseil-syndical', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-immeuble-obligatoire', desktop: true, intent: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-immeuble-obligatoire', entry: 'hero', width: 320, intent: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-immeuble-obligatoire', entry: 'sticky', width: 320, testDetailedForm: true, intent: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-immeuble-obligatoire', entry: 'hero', desktop: true, intent: 'copropriete', changeTo: 'sci', changeProfile: 'sci', changeProperty: 'immeuble-locatif', profile: 'sci', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'SCI' },
    { from: '/assurance-immeuble-de-rapport', desktop: true, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'Un rappel pour votre devis' },
    { from: '/assurance-immeuble-de-rapport', entry: 'hero', width: 320, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'Un rappel pour votre devis' },
    { from: '/assurance-immeuble-de-rapport', entry: 'sticky', width: 320, testDetailedForm: true, intent: 'immeuble', profile: 'bailleur', detailedProfile: '', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'Un rappel pour votre devis' },
    { from: '/assurance-immeuble-de-rapport', entry: 'hero', desktop: true, intent: 'immeuble', changeTo: 'cno', changeProfile: 'administrateur-biens', changeProperty: 'lot-copropriete', profile: 'administrateur-biens', need: 'cno', property: 'lot-copropriete', label: 'CNO' },
    { from: '/assurance-copropriete', entry: 'copro-faq', width: 320, intent: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-pno', intent: 'pno', profile: 'bailleur', need: 'pno', property: 'logement-loue', label: 'PNO', desktop: true },
    { from: '/assurance-cno', intent: 'cno', profile: 'bailleur', need: 'cno', property: 'lot-copropriete', label: 'CNO', desktop: true },
    { from: '/assurance-pno-cno', intent: 'pno-cno', profile: 'bailleur', need: 'pno-cno', property: 'lot-copropriete', label: 'PNO' },
    { from: '/audit-contrat-assurance-immeuble', intent: 'audit-contrat', payloadIntent: 'audit', profile: 'bailleur', need: 'audit-contrat', property: 'immeuble-locatif', label: 'Audit' },
    { from: '/guide-lire-documents-assurance-immeuble', desktop: true, intent: 'audit-contrat', payloadIntent: 'audit', profile: 'bailleur', need: 'audit-contrat', property: 'immeuble-locatif', label: 'Audit' },
    { from: '/guide-recherche-fuite-immeuble', entry: 'guide', intent: 'audit-contrat', payloadIntent: 'audit', profile: 'bailleur', need: 'audit-contrat', property: 'immeuble-locatif', label: 'Audit' },
    { from: '/blog/assurance-sci-patrimoine-locatif', desktop: true, intent: 'sci', profile: 'sci', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'SCI' },
    { from: '/blog/cno-coproprietaire-non-occupant-obligatoire', entry: 'article', width: 320, intent: 'cno', profile: 'bailleur', need: 'cno', property: 'lot-copropriete', label: 'CNO' },
    { from: '/assurance-immeuble-vacant', desktop: true, intent: 'immeuble-vacant', profile: 'bailleur', need: 'multirisque-immeuble', property: 'immeuble-vacant', label: 'Immeuble vacant' },
    { from: '/assurance-immeuble-vacant', entry: 'hero', intent: 'immeuble-vacant', profile: 'bailleur', need: 'multirisque-immeuble', property: 'immeuble-vacant', label: 'Immeuble vacant' },
    { from: '/assurance-immeuble-vacant', entry: 'sticky', width: 320, intent: 'immeuble-vacant', profile: 'bailleur', need: 'multirisque-immeuble', property: 'immeuble-vacant', label: 'Immeuble vacant' },
    { from: '/assurance-immeuble-vacant', intent: 'immeuble-vacant', changeTo: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/blog/assurance-immeuble-vacant', desktop: true, intent: 'immeuble-vacant', profile: 'bailleur', need: 'multirisque-immeuble', property: 'immeuble-vacant', label: 'Immeuble vacant' },
    { from: '/blog/assurance-immeuble-vacant', entry: 'article', width: 320, intent: 'immeuble-vacant', profile: 'bailleur', need: 'multirisque-immeuble', property: 'immeuble-vacant', label: 'Immeuble vacant' },
    { from: '/blog/assurance-immeuble-vacant', entry: 'reading-sticky', width: 320, intent: 'immeuble-vacant', profile: 'bailleur', need: 'multirisque-immeuble', property: 'immeuble-vacant', label: 'Immeuble vacant' },
    { from: '/devis-assurance-immeuble', intent: 'immeuble', profile: 'bailleur', need: 'multirisque-immeuble', property: 'immeuble-locatif' },
    { from: '/assurance-sci', intent: 'sci', changeTo: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/assurance-sci', intent: 'sci', changeTo: 'cno', changeProfile: 'administrateur-biens', changeProperty: 'lot-copropriete', profile: 'administrateur-biens', need: 'cno', property: 'lot-copropriete', label: 'CNO' },
    { from: '/assurance-garages-parkings', entry: 'hero', intent: 'garages', profile: 'bailleur', need: 'multirisque-immeuble', property: 'parking', label: 'Garages' },
    { from: '/assurance-garages-parkings', entry: 'sticky', width: 320, intent: 'garages', profile: 'bailleur', need: 'multirisque-immeuble', property: 'parking', label: 'Garages' },
    { from: '/assurance-pno-cno', entry: 'sticky', intent: 'pno-cno', profile: 'bailleur', need: 'pno-cno', property: 'lot-copropriete', label: 'PNO' },
    { from: '/assurance-sci', entry: 'hero', testDetailedForm: true, desktop: true, intent: 'sci', profile: 'sci', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'SCI' },
    { from: '/assurance-copropriete', entry: 'hero', intent: 'copropriete', profile: 'syndic-professionnel', need: 'copropriete', property: 'copropriete', label: 'Copropriete' },
    { from: '/comparateur-assurance-immeuble', entry: 'hero', desktop: true, intent: 'prix', profile: 'bailleur', need: 'multirisque-immeuble', property: 'immeuble-locatif', label: 'Prix' }
  ];
  for (const journey of journeyCases) {
    const page = await browser.newPage();
    const callbacks = [];
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewport({ width: journey.width || (journey.desktop ? 1280 : 390), height: 844, isMobile: !journey.desktop, hasTouch: !journey.desktop });
    await page.evaluateOnNewDocument(testKey => {
      const replace = () => document.querySelectorAll('.cf-turnstile[data-sitekey]').forEach(widget => { widget.dataset.sitekey = testKey; });
      new MutationObserver(replace).observe(document, { childList: true, subtree: true });
      document.addEventListener('DOMContentLoaded', replace, { once: true });
    }, turnstileTestKey);
    await page.setRequestInterception(true);
    page.on('request', async request => {
      const url = new URL(request.url());
      if (url.hostname === 'challenges.cloudflare.com' && url.pathname === '/turnstile/v0/api.js') {
        void request.respond({ status: 200, contentType: 'application/javascript', body: turnstileFixture });
      } else if (url.pathname.startsWith('/api/')) {
        assert.equal(url.origin, origin, 'Journey fixtures cannot reach a production API');
        if (url.pathname === '/api/leads') callbacks.push(JSON.parse(request.postData() || await request.fetchPostData()));
        void request.respond({ status: 200, contentType: 'application/json', body: '{"success":true,"reference":"LOCAL-JOURNEY-FIXTURE"}' });
      } else if (url.origin === origin) void request.continue();
      else void request.abort('blockedbyclient');
    });
    await page.goto(origin + journey.from, { waitUntil: 'networkidle0' });
    if (journey.from !== '/devis-assurance-immeuble') {
      let selector = journey.desktop ? '.site-header > .nav a[href*="/devis-assurance-immeuble"]' : '[data-track="mobile-navigation-quote"]';
      if (journey.entry === 'homepage') {
        selector = '[data-home-quote-entry] [data-short-quote-entry]';
        for (const visible of [selector, '[data-instant-callback-source="homepage-inline-callback"] input[name="contact"]', '[data-instant-callback-source="homepage-inline-callback"] button[type="submit"]']) {
          const geometry = await page.$eval(visible, element => { const box = element.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, viewport: innerHeight }; });
          assert.ok(geometry.top >= 0 && geometry.bottom <= geometry.viewport, `${journey.width || 1280}px: ${visible} is visible on the first screen: ${JSON.stringify(geometry)}`);
        }
        const refusal = await page.$('[data-analytics-choice="denied"]');
        if (refusal && await refusal.isVisible()) await refusal.click();
      } else if (journey.entry === 'home-faq') {
        selector = '[data-home-quote-faq] [data-track="homepage-faq-quote"]';
        const refusal = await page.$('[data-analytics-choice="denied"]');
        if (refusal && await refusal.isVisible()) await refusal.click();
        await page.$eval('[data-home-quote-faq] summary', element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await page.click('[data-home-quote-faq] summary');
        assert.equal(await page.$eval('[data-home-quote-faq] details', element => element.open), true);
        await page.$eval(selector, link => link.scrollIntoView({ block: 'center', behavior: 'instant' }));
        assert.equal(await page.$('.content-lead-bridge'), null, 'Homepage answers stay readable before requesting a quote');
      } else if (journey.entry === 'copro-faq') {
        selector = '[data-copropriete-quote-guide] [data-track="copropriete-faq-quote"]';
        await page.waitForSelector('#lead-form .ux-form-proof');
        const refusal = await page.$('[data-analytics-choice="denied"]');
        if (refusal && await refusal.isVisible()) await refusal.click();
        await page.$eval(selector, link => link.scrollIntoView({ block: 'center', behavior: 'instant' }));
        assert.equal(await page.$('.content-lead-bridge'), null, 'The copropriete answers remain readable');
      } else if (journey.entry === 'reading-sticky') {
        await page.waitForSelector('.lead-action-bar[data-short-quote-bar="1"]');
        selector = '.lead-action-bar [data-track="sticky-devis"]';
      } else if (journey.entry === 'guide' || journey.entry === 'article') {
        selector = journey.entry === 'article' ? '[data-article-reading] [data-track="cluster-conversion-primary"]' : '.guide-cta [data-track="cta-primary"]';
        await page.$eval(selector, link => link.scrollIntoView({ block: 'center', behavior: 'instant' }));
        if (journey.entry === 'article') {
          await page.waitForSelector('#lead-form .ux-form-proof');
          await new Promise(resolve => setTimeout(resolve, 300));
          await page.$eval(selector, link => link.scrollIntoView({ block: 'center', behavior: 'instant' }));
          assert.equal(await page.$eval(selector, link => {
            const box = link.getBoundingClientRect();
            const target = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            return target === link || link.contains(target);
          }), true, 'The article study link receives the pointer on mobile');
        }
        if (journey.entry === 'article' && process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT) {
          mkdirSync(process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT, { recursive: true });
          await page.screenshot({ path: resolve(process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT, 'article-reading-mobile.png') });
        }
      } else if (journey.entry) {
        await page.waitForSelector('.lead-action-bar[data-short-quote-bar="1"]');
        const barLayout = await page.$eval('.lead-action-bar', bar => {
          const box = bar.getBoundingClientRect();
          const buttons = [...bar.querySelectorAll('.button')].map(button => {
            const child = button.getBoundingClientRect();
            return { left: child.left, right: child.right };
          });
          return { left: box.left, right: box.right, viewport: innerWidth, scroll: bar.scrollWidth, client: bar.clientWidth, buttons };
        });
        assert.equal(barLayout.left >= 0 && barLayout.right <= barLayout.viewport && barLayout.scroll <= barLayout.client && barLayout.buttons.every(button => button.left >= barLayout.left && button.right <= barLayout.right), true, `${journey.from} (${journey.entry}): the quote and phone buttons remain inside the bar: ${JSON.stringify(barLayout)}`);
        assert.equal(await page.$$eval('[data-short-quote-entry]', elements => elements.length), 1);
        assert.equal(await page.$$eval('[data-quote-entry-note]', elements => elements.length), 1);
        assert.equal(await page.$eval('[data-track="service-full-form"]', element => element.getAttribute('href')), '#lead-form');
        const refusal = await page.$('[data-analytics-choice="denied"]');
        if (refusal && await refusal.isVisible()) await refusal.click();
        if (journey.testDetailedForm) {
          await page.$eval('[data-track="service-full-form"]', link => link.scrollIntoView({ block: 'center', behavior: 'instant' }));
          assert.equal(await page.$eval('[data-track="service-full-form"]', link => {
            const box = link.getBoundingClientRect();
            const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            return hit === link || link.contains(hit);
          }), true, `${journey.from}: the detailed-form link receives the pointer above the fixed bar`);
          await page.click('[data-track="service-full-form"]');
          await page.waitForFunction(() => {
            const header = document.querySelector('.site-header').getBoundingClientRect().bottom;
            const bar = document.querySelector('.lead-action-bar')?.getBoundingClientRect();
            const bottom = bar?.height ? bar.top : innerHeight;
            return ['name', 'phone'].every(name => {
              const input = document.querySelector(`#lead-form [name="${name}"]`);
              const box = input.getBoundingClientRect();
              return box.top >= header && box.bottom <= bottom && document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === input;
            });
          }).catch(async error => {
            const geometry = await page.evaluate(() => {
              const rect = selector => {
                const element = document.querySelector(selector);
                if (!element) return null;
                const box = element.getBoundingClientRect();
                return { top: box.top, bottom: box.bottom };
              };
              return { path: location.pathname, hash: location.hash, scroll: scrollY, viewport: innerHeight, simple: document.querySelector('#lead-form')?.hasAttribute('data-simple-form'), header: rect('.site-header'), bar: rect('.lead-action-bar'), name: rect('#lead-form [name="name"]'), phone: rect('#lead-form [name="phone"]'), helperBlocks: document.querySelectorAll('#lead-form .form-advisor, #lead-form .ux-form-proof, #lead-form .lead-value-preview').length };
            });
            error.message = `${journey.from} (${journey.entry}): ${error.message}; ${JSON.stringify(geometry)}`;
            throw error;
          });
          assert.equal(new URL(page.url()).pathname, journey.from, 'The detailed form stays on its source page');
          assert.equal(callbacks.length, 0, 'Opening the detailed form creates no request');
          await page.$eval('.page-hero', element => element.scrollIntoView({ behavior: 'instant' }));
        }
        selector = journey.entry === 'hero' ? '[data-short-quote-entry]' : '.lead-action-bar [data-track="sticky-devis"]';
        if (journey.entry === 'hero' && !journey.testDetailedForm) assert.equal(await page.$eval(selector, element => {
          const box = element.getBoundingClientRect();
          return box.top >= 0 && box.bottom <= innerHeight;
        }), true, `${journey.from}: the first quote action is visible without scrolling`);
      } else if (!journey.desktop) await page.click('[data-mobile-navigation] > summary');
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click(selector)]);
      const destination = new URL(page.url());
      assert.equal(destination.pathname, '/devis-assurance-immeuble');
      assert.equal(destination.searchParams.get('intent'), journey.intent);
      assert.equal(destination.searchParams.get('source_path'), journey.from);
    }
    const callback = '[data-instant-callback-source="quote-inline-callback"]';
    await page.waitForSelector(callback + '[data-bound="1"]');
    await page.waitForFunction(() => document.querySelector('[data-diagnostic]')?.dataset.route);
    const refusal = await page.$('[data-analytics-choice="denied"]');
    if (refusal && await refusal.isVisible()) await refusal.click();
    if (journey.changeTo) {
      await page.click(`[data-diagnostic-option][data-step="profile"][data-value="${journey.changeProfile || 'syndic-professionnel'}"]`);
      if (journey.changeProperty) await page.click(`[data-diagnostic-option][data-step="property"][data-value="${journey.changeProperty}"]`);
      await page.click('.diagnostic-cta');
    }
    if (journey.label) {
      const heading = await page.$eval('[data-quote-context-title]', element => element.textContent);
      assert.ok(heading.includes(journey.label), `${journey.from} (${journey.entry || 'header'}): quote heading "${heading}" retains "${journey.label}"`);
    }
    if (journey.from !== '/devis-assurance-immeuble') {
      assert.equal(await page.$eval('#lead-form [name="profile"]', field => field.value), journey.detailedProfile ?? journey.profile, journey.from);
      assert.equal(await page.$eval('#lead-form [name="need"]', field => field.value), journey.need, journey.from);
      if (journey.intent === 'immeuble-vacant' || ['/assurance-immeuble-syndic-benevole', '/assurance-parties-communes'].includes(journey.from)) {
        assert.equal(await page.$eval('#lead-form [name="property_type"]', field => field.value), journey.property, 'The detailed form also retains the selected building type');
      }
    }
    await page.$eval(callback, element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
    const focusCallback = async selector => {
      await page.focus(selector);
      assert.equal(await page.$eval(selector, field => document.activeElement === field), true, 'The journey keyboard action targets the intended control');
    };
    await focusCallback(callback + ' [name="contact"]');
    await page.keyboard.type('quote-fixture@example.invalid');
    assert.equal(await page.$eval(callback + ' [name="contact"]', field => field.value), 'quote-fixture@example.invalid');
    await focusCallback(callback + ' [name="consent"]');
    await page.keyboard.press('Space');
    assert.equal(await page.$eval(callback + ' [name="consent"]', field => field.checked), true);
    await page.waitForFunction(() => window.__localTurnstileFixture?.rendered > 0);
    await page.evaluate(() => window.__localTurnstileFixture.release());
    await focusCallback(callback + ' button[type="submit"]');
    await page.keyboard.press('Enter');
    await page.waitForFunction(selector => document.querySelector(selector + ' [data-instant-callback-status]').textContent.includes('LOCAL-JOURNEY-FIXTURE'), {}, callback);
    assert.equal(callbacks.length, 1);
    const payload = callbacks[0];
    assert.equal(payload.profile, journey.profile, journey.from);
    assert.equal(payload.need, journey.need, journey.from);
    assert.equal(payload.property_type, journey.property, journey.from);
    assert.equal(payload.intent, journey.changeTo || journey.payloadIntent || journey.intent, 'An explicit visitor change takes priority over the original URL');
    assert.equal(payload.source_path, journey.from);
    assert.equal(payload.utm.source_path, journey.from);
    assert.equal(payload.landing_path, journey.from);
    assert.equal(payload.phone, '');
    assert.equal(payload.email, 'quote-fixture@example.invalid');
    assert.equal(payload.consent, true);
    assert.match(payload.turnstile_token, /^local-turnstile-fixture-widget-/);
    assert.deepEqual(errors, []);
    quoteJourneys.push({ from: journey.from, entry: journey.entry || 'header', detailed_form_verified: Boolean(journey.testDetailedForm), intent: payload.intent, profile: payload.profile, need: payload.need, property_type: payload.property_type, source_path: payload.source_path, passed: true });
    await page.close();
  }
  const leadSubmissionRows = await checkLeadSubmissions(browser, origin, turnstileFixture, turnstileTestKey);
  const mobileReadingRows = await checkMobileReading(browser, origin, process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT);
  const serviceDiagnosticRows = await checkServiceDiagnostics(browser, origin);
  const quoteDiagnosticRows = await checkQuoteDiagnosticIntents(browser, origin, turnstileFixture, turnstileTestKey);
  const quoteLandingRows = await checkQuoteLandings(browser, origin, turnstileFixture, turnstileTestKey, process.env.LOCAL_PAGE_STABILITY_SCREENSHOT_ROOT);
  const quoteReceiptUpdateRows = await checkQuoteReceiptUpdates(browser, origin, turnstileFixture, turnstileTestKey);
  const quoteFormNavigationRows = await checkQuoteFormNavigation(browser, origin);
  const quoteContactHandoffRows = await checkQuoteContactHandoff(browser, origin, turnstileFixture, turnstileTestKey);
  const report = { generated_at: new Date().toISOString(), success: true, viewport: { width: 390, height: 844 }, script_delay_ms: 1500, cpu_slowdown: 4, rows, navigationRows, quoteHeaderRows, quoteCoproprieteRoleRows, adminIndexationRecoveryRows, quoteContactModeRows, quoteReadingOverlayRows, turnstileLoadingRows, readinessMessageRows, quoteJourneys, leadSubmissionRows, mobileReadingRows, serviceDiagnosticRows, quoteDiagnosticRows, quoteLandingRows, quoteReceiptUpdateRows, quoteFormNavigationRows, quoteContactHandoffRows };
  const target = resolve(process.env.LOCAL_PAGE_STABILITY_REPORT || 'reports/page-stability-browser-report.json');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
  console.log(`Quote follow-up checks passed: ${quoteReceiptUpdateRows.length} receipt update checks, ${quoteFormNavigationRows.length} native navigation checks, ${quoteContactHandoffRows.length} contact handoff checks.`);
  console.log(`Page stability passed: ${rows.length} pages, worst delayed-load CLS=${Math.max(...rows.map(r => r.cls)).toFixed(3)}, ${navigationRows.length} navigation checks, ${quoteJourneys.length} quote journeys, ${leadSubmissionRows.length} submission recovery checks, ${mobileReadingRows.length} reading layout checks, ${serviceDiagnosticRows.length} service diagnostic checks, ${quoteDiagnosticRows.length} diagnostic submission checks, ${quoteLandingRows.length} quote landing checks, no production lead submitted.`);
} finally {
  if (browser) {
    let shutdownTimer;
    const forceClose = () => {
      const browserProcess = browser.process();
      if (browserProcess?.pid && process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(browserProcess.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
      else browserProcess?.kill();
      browser.disconnect();
    };
    try {
      await Promise.race([browser.close().catch(forceClose), new Promise(resolve => {
        shutdownTimer = setTimeout(() => { forceClose(); resolve(); }, 5000);
      })]);
    } finally { clearTimeout(shutdownTimer); }
  }
  child.kill();
  await new Promise(r => { child.once('exit', r); setTimeout(r, 1500); });
}
