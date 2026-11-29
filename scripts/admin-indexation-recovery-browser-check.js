import assert from 'node:assert/strict';

const fixtureToken = 'LOCAL-INDEXATION-FIXTURE-NOT-A-SECRET';
const pageUrls = [
  'https://immeubleassur.com/assurance-immeuble-syndic-benevole',
  'https://immeubleassur.com/assurance-parties-communes',
  'https://immeubleassur.com/devis-assurance-immeuble'
];
const inspectionUrl = 'https://search.google.com/search-console/inspect?resource_id=sc-domain%3Aimmeubleassur.com&id=local-indexation-fixture';
const normalise = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export async function checkAdminIndexationRecovery(browser, origin) {
  assert.equal(new URL(origin).hostname, '127.0.0.1', 'Admin fixtures require an isolated preview');
  const rows = [];
  for (const authenticated of [true, false]) for (const width of [390, 1280]) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const apiRequests = [];
    const errors = [];
    const hostileLinks = authenticated
      ? width === 390
        ? ['https://search.google.com.evil.invalid/search-console/inspect', 'javascript:window.__adminIndexationHostileExecuted=true']
        : ['https://fixture-user@search.google.com/search-console/inspect', 'https://search.google.com/search-console/other']
      : width === 390
        ? ['http://search.google.com/search-console/inspect', 'javascript:window.__adminIndexationHostileExecuted=true']
        : ['https://search.google.com:444/search-console/inspect', 'https://search.google.com/search-console/other'];
    const actions = pageUrls.map((url, index) => ({
      source: 'url-inspection', url, priority: 'high',
      action: 'Vérifier le prochain passage de Google sur cette page rétablie.',
      recommendation: 'Comparer le résultat d’inspection au contrôle actuel.',
      action_type: 'verify-indexation',
      verdict: 'FAIL', coverage_state: 'Not found (404)', page_fetch_state: 'NOT_FOUND',
      last_crawl_time: '2025-10-08T10:11:12.000Z',
      inspection_result_link: index === 0 ? inspectionUrl : hostileLinks[index - 1],
      live_page: { status: 'indexable', http_status: 200, indexable: true, canonical: url, robots_indexable: true, checked_at: '2026-11-29T10:11:12.000Z' },
      indexing_requested: false, recrawl_requested: false
    }));
    const ordinaryUrl = '/local-ordinary-' + (authenticated ? 'api' : 'public') + '-opportunity';
    const publicReport = {
      generated_at: '2026-11-29T10:11:13.000Z', pages_checked: 213, average_score: 90, opportunities_count: 1,
      google_feedback_loop: { status: 'action-required', actions },
      google_api_health: { url_inspection_checked: 3, url_inspection_needs_action: 3 },
      top_opportunities: [{ score: 999, opportunity_type: 'ordinary-public-fixture', url: '/local-ordinary-public-opportunity', recommendation: 'Vérifier une opportunité courante.' }]
    };
    const apiReport = { success: true, opportunities: [{ score: 999, opportunity_type: 'ordinary-api-fixture', url: '/local-ordinary-api-opportunity', recommendation: 'Vérifier une opportunité courante.' }] };
    try {
      await page.setViewport({ width, height: 844, isMobile: width < 500, hasTouch: width < 500 });
      await page.evaluateOnNewDocument(() => {
        window.__adminIndexationActivations = [];
        window.__adminIndexationHostileExecuted = false;
        // Record native keyboard activation without allowing navigation outside
        // the localhost fixture, including links that intentionally open a tab.
        document.addEventListener('click', event => {
          const link = event.target.closest?.('[data-google-indexation-recovery] a');
          if (!link) return;
          event.preventDefault();
          window.__adminIndexationActivations.push({ href: link.href, trusted: event.isTrusted, inspection: link.hasAttribute('data-google-inspection-link') });
        }, { capture: true });
      });
      page.on('pageerror', error => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', async request => {
        const url = new URL(request.url());
        if (url.pathname.startsWith('/api/')) {
          assert.equal(url.origin, origin, 'Admin fixtures cannot reach production APIs');
          apiRequests.push({ path: url.pathname, method: request.method(), authorization: request.headers().authorization || '' });
          void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(url.pathname === '/api/admin/seo' ? apiReport : { success: true }) });
        } else if (url.origin !== origin) void request.abort('blockedbyclient');
        else if (url.pathname.endsWith('.json')) {
          const body = url.pathname === '/assets/seo-autopilot-latest.json' ? publicReport : url.pathname === '/assets/local-antifraud-latest.json' ? { status: 'passed' } : {};
          void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        } else void request.continue();
      });
      await page.goto(origin + '/admin', { waitUntil: 'networkidle0' });
      const focus = async selector => {
        await page.$eval(selector, element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await page.focus(selector);
        assert.equal(await page.$eval(selector, element => document.activeElement === element), true, 'The intended admin control receives the keyboard action');
      };
      if (authenticated) {
        await focus('#admin-token'); await page.keyboard.type(fixtureToken);
        assert.equal(await page.$eval('#admin-token', input => input.value), fixtureToken);
      }
      await focus('#load-seo'); await page.keyboard.press('Enter');
      await page.waitForFunction(expected => document.querySelector('#seo-opportunities-body')?.textContent.includes(expected), {}, ordinaryUrl);
      const panel = '[data-google-indexation-recovery]';
      await page.waitForSelector(panel + ' [data-indexation-action]');
      assert.equal(await page.$$eval(panel, panels => panels.length), 1, 'One recovery panel remains present beside populated opportunities');
      assert.equal(await page.$$eval(panel + ' [data-indexation-action]', cards => cards.length), actions.length, 'Every inspection action is retained');
      assert.equal(await page.$eval(panel, element => {
        const summary = document.querySelector('#seo-summary');
        const table = document.querySelector('#seo-opportunities-body');
        return Boolean(summary.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) && Boolean(element.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING);
      }), true, 'Inspection recovery precedes ordinary opportunities');
      const cardTexts = [];
      for (let index = 0; index < actions.length; index++) {
        const cards = await page.$$(panel + ' [data-indexation-action]');
        const card = cards[index];
        await card.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
        const state = await card.evaluate(element => {
          const box = element.getBoundingClientRect();
          return { text: element.innerText, visible: element.checkVisibility(), left: box.left, right: box.right, width: innerWidth };
        });
        assert.equal(state.visible, true, 'The recovery action is visible');
        assert.ok(state.left >= 0 && state.right <= state.width, 'The action fits the mobile or desktop viewport');
        assert.ok(state.text.includes(actions[index].action), 'The administrator can read the action itself');
        assert.match(state.text, /\b404\b/);
        assert.match(state.text, /\b200\b/);
        assert.match(state.text, /2025/);
        assert.match(state.text, /2026/);
        const affirmative = normalise(state.text).split(/[.!?\n]+/).filter(sentence => !/\b(aucune?|non|pas|jamais|inconnue?|a verifier)\b/.test(sentence)).join(' ');
        assert.doesNotMatch(affirmative, /\b(indexee?s?|indexation (?:confirmee|demandee|reussie)|demande[^.!?]{0,40}envoyee)\b/, 'A current HTTP200 does not establish indexation or a request sent to Google');
        cardTexts.push(state.text);
      }
      assert.equal(await page.$$eval(panel + ' [data-google-inspection-link]', links => links.length), 1, 'Hostile inspection links never become anchors');
      assert.deepEqual(await page.$$eval(panel + ' [data-indexation-page]', links => links.map(link => link.href)), pageUrls, 'Public page destinations stay distinct from inspection links');
      const link = panel + ' [data-google-inspection-link]';
      const linkState = await page.$eval(link, element => ({ href: element.href, target: element.target, rel: element.rel.split(/\s+/), tabIndex: element.tabIndex }));
      assert.equal(linkState.href, inspectionUrl);
      assert.equal(linkState.target, '_blank');
      assert.ok(linkState.rel.includes('noopener') && linkState.rel.includes('noreferrer'));
      assert.ok(linkState.tabIndex >= 0);
      const hrefs = await page.$$eval(panel + ' a', links => links.map(link => link.href));
      assert.ok(hostileLinks.every(url => !hrefs.includes(url)));
      assert.equal(hrefs.some(url => /^javascript:/i.test(url)), false);
      await focus('#load-seo');
      for (let tabs = 0; tabs < 16 && !await page.$eval(link, element => document.activeElement === element); tabs++) await page.keyboard.press('Tab');
      assert.equal(await page.$eval(link, element => document.activeElement === element), true, 'Tab navigation reaches the inspection link');
      await page.keyboard.press('Enter');
      assert.deepEqual(await page.evaluate(() => window.__adminIndexationActivations), [{ href: inspectionUrl, trusted: true, inspection: true }], 'Enter activates the official destination with a trusted browser event');
      await focus(panel + ' [data-indexation-page]'); await page.keyboard.press('Enter');
      assert.deepEqual(await page.evaluate(() => window.__adminIndexationActivations.at(-1)), { href: pageUrls[0], trusted: true, inspection: false }, 'The public-page link also keeps its intended destination');
      assert.equal(await page.evaluate(() => window.__adminIndexationHostileExecuted), false);
      assert.equal(new URL(page.url()).pathname, '/admin');
      const seoRequests = apiRequests.filter(request => request.path === '/api/admin/seo');
      assert.equal(seoRequests.length, authenticated ? 1 : 0);
      if (authenticated) assert.equal(seoRequests[0].authorization, 'Bearer ' + fixtureToken);
      assert.deepEqual(apiRequests.filter(request => !['GET', 'HEAD'].includes(request.method)), [], 'Reading and opening inspection actions never writes to an API');
      assert.deepEqual(errors, []);
      rows.push({ width, fixture_authenticated: authenticated, ordinary_opportunity_retained: true, inspection_actions: actions.length, official_links: 1, hostile_links_ignored: hostileLinks.length, keyboard_destination: inspectionUrl, historical_and_live_states_distinct: true, api_write_requests: 0, production_requests: 0, card_texts: cardTexts, passed: true });
    } catch (error) {
      throw new Error(`admin indexation ${authenticated ? 'API' : 'public'} ${width}px: ${error.message}`, { cause: error });
    } finally { await context.close(); }
  }
  return rows;
}
