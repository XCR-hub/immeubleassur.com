import assert from 'node:assert/strict';
import { test } from 'node:test';
import { safeInspectionResultLink, summarizeInspection, inspectionNeedsAction, inspectLivePage, inspectionRecoveryAction } from './google-indexation-recovery.js';

const site = 'https://immeubleassur.com';
const page = site + '/devis-assurance-immeuble';
const inspectionLink = 'https://search.google.com/search-console/inspect?resource_id=https%3A%2F%2Fimmeubleassur.com%2F&id=local-fixture';
const html = (head = '') => `<!doctype html><html lang="fr"><head>${head}</head><body><h1>Page de test locale</h1></body></html>`;
const response = (body = html(), options = {}) => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, ...options });
const probe = (body = html(), options = {}) => inspectLivePage(page, { fetchImpl: async () => response(body, options) });
const oldGoogleRow = () => ({ url: page, ok: true, status: 200, verdict: 'NEUTRAL', coverage_state: 'Introuvable (404)', page_fetch_state: 'NOT_FOUND', robots_txt_state: 'ALLOWED', last_crawl_time: '2026-10-23T19:49:51Z', inspection_result_link: inspectionLink });

test('inspection links retain only the official HTTPS inspection endpoint', () => {
  assert.equal(safeInspectionResultLink(inspectionLink), inspectionLink);
  assert.equal(safeInspectionResultLink(inspectionLink.replace('search.google.com', 'search.google.com:443')), inspectionLink);
  for (const value of [undefined, {}, '', '/search-console/inspect', 'javascript:alert(1)', 'http://search.google.com/search-console/inspect', 'https://search.google.com.evil.test/search-console/inspect', 'https://search.google.com:444/search-console/inspect', 'https://user:password@search.google.com/search-console/inspect', 'https://search.google.com/search-console/inspect/other', 'https://search.google.com/search-console/users']) {
    assert.equal(safeInspectionResultLink(value), '', String(value));
  }
});

test('the original Google inspection fields and the provided safe link survive summarization', () => {
  const data = { inspectionResult: { inspectionResultLink: inspectionLink, indexStatusResult: { verdict: 'NEUTRAL', coverageState: 'Introuvable (404)', indexingState: 'INDEXING_STATE_UNSPECIFIED', robotsTxtState: 'ALLOWED', pageFetchState: 'NOT_FOUND', userCanonical: page, googleCanonical: page, lastCrawlTime: '2026-10-23T19:49:51Z' } } };
  assert.deepEqual(summarizeInspection(page, data, 200, true), { url: page, ok: true, status: 200, verdict: 'NEUTRAL', coverage_state: 'Introuvable (404)', indexing_state: 'INDEXING_STATE_UNSPECIFIED', robots_txt_state: 'ALLOWED', page_fetch_state: 'NOT_FOUND', user_canonical: page, google_canonical: page, last_crawl_time: '2026-10-23T19:49:51Z', inspection_result_link: inspectionLink });
  assert.equal(summarizeInspection(page, { inspectionResult: { inspectionResultLink: 'https://evil.test/' } }, 403, false).inspection_result_link, '');
  assert.equal(summarizeInspection(page, null, 500, false).last_crawl_time, '');
});

test('a live public page uses one monitored GET and requires no real network in tests', async () => {
  const calls = [];
  const result = await inspectLivePage(page, { fetchImpl: async (url, options) => { calls.push({ url, options }); return response(html('<meta name="robots" content="index, follow"><link rel="canonical" href="/devis-assurance-immeuble">')); } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, page);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.redirect, 'manual');
  assert.equal(calls[0].options.headers['User-Agent'], 'ImmeubleAssurDiscoverabilityMonitor/1.0');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.match(result.checked_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(result.status, 'indexable');
  assert.equal(result.http_status, 200);
  assert.equal(result.canonical, page);
  assert.equal(result.robots_indexable, true);
  assert.equal(result.indexable, true);
});

test('external, credentialed, private and encoded private URLs cannot start a request', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error('A blocked URL must never fetch'); };
  for (const url of ['http://immeubleassur.com/page', 'https://evil.test/page', 'https://immeubleassur.com.evil.test/page', 'https://immeubleassur.com:8443/page', 'https://user:password@immeubleassur.com/page', 'https://127.0.0.1/page', 'https://169.254.169.254/latest/meta-data', '/relative', site + '/api', site + '/api/leads', site + '/api?test=1', site + '/admin', site + '/admin.html', site + '/admin/users', site + '/%61pi/leads', site + '/%2561pi/leads', site + '/folder/../api/leads', site + '/%5cadmin', site + '/%00']) {
    const result = await inspectLivePage(url, { fetchImpl });
    assert.equal(result.status, 'blocked-url', url);
    assert.equal(result.http_status, null, url);
    assert.equal(result.indexable, false, url);
  }
  const invalidSite = await inspectLivePage(page, { site: 'http://immeubleassur.com', fetchImpl });
  assert.equal(invalidSite.status, 'blocked-url');
  assert.equal(calls, 0);
});

test('an explicitly configured HTTPS origin remains bounded to that origin', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return response(); };
  const result = await inspectLivePage('https://example.test/page', { site: 'https://example.test/', fetchImpl });
  assert.equal(result.indexable, true);
  assert.equal((await inspectLivePage(page, { site: 'https://example.test/', fetchImpl })).status, 'blocked-url');
  assert.equal(calls, 1);
});

test('manual redirects are not followed or treated as indexable HTML', async () => {
  let calls = 0;
  let bodyRead = false;
  const result = await inspectLivePage(page, { fetchImpl: async (_url, options) => { calls++; assert.equal(options.redirect, 'manual'); return { status: 302, headers: new Headers({ location: 'https://evil.test/' }), text: async () => { bodyRead = true; return html(); } }; } });
  assert.equal(result.status, 'redirect');
  assert.equal(result.http_status, 302);
  assert.equal(result.indexable, false);
  assert.equal(calls, 1);
  assert.equal(bodyRead, false);
});

test('noindex and none directives are recognized in robots, googlebot and HTTP headers', async () => {
  for (const head of ['<meta name="robots" content="noindex, follow">', "<META CONTENT='NONE' NAME='GOOGLEBOT'>", '<meta name=googlebot content=noindex>', '<meta name="robots" content="no&#105;ndex">']) {
    const result = await probe(html(head));
    assert.equal(result.status, 'noindex', head);
    assert.equal(result.robots_indexable, false);
    assert.equal(result.indexable, false);
  }
  for (const header of ['noindex', 'googlebot:none', 'googlebot: none, nofollow']) {
    const result = await probe(html(), { headers: { 'content-type': 'text/html', 'x-robots-tag': header } });
    assert.equal(result.status, 'noindex', header);
    assert.equal(result.robots_indexable, false);
  }
});

test('comments, script strings and other metadata do not become robots directives', async () => {
  const result = await probe(html('<!-- <meta name="robots" content="noindex"> --><script>const example = \'<meta name="robots" content="none">\';</script><meta name="description" content="noindex"><meta name="robots" content="index, follow">'));
  assert.equal(result.indexable, true);
  assert.equal(result.robots_indexable, true);
});

test('canonical matching supports attributes in either order and rejects conflicting or unsafe targets', async () => {
  assert.equal((await probe(html('<link href="/devis-assurance-immeuble" rel="CANONICAL">'))).indexable, true);
  assert.equal((await probe(html())).indexable, true, 'A missing canonical does not by itself forbid indexing');
  for (const head of [`<link rel="canonical" href="${site}/autre-page">`, '<link rel="canonical" href="https://evil.test/">', '<link rel="canonical" href="javascript:alert(1)">', '<link rel="canonical" href="https://user:password@immeubleassur.com/devis-assurance-immeuble">', `<link rel="canonical" href="${page}"><link rel="canonical" href="${site}/other">`]) {
    const result = await probe(html(head));
    assert.equal(result.status, 'canonical-mismatch', head);
    assert.equal(result.robots_indexable, true, head);
    assert.equal(result.indexable, false, head);
  }
});

test('HTTP failures, non-HTML and unreadable response bodies stay non-indexable', async () => {
  const notFound = await probe('PRIVATE ERROR BODY', { status: 404 });
  assert.equal(notFound.status, 'http-error');
  assert.equal(notFound.http_status, 404);
  assert.equal(notFound.indexable, false);
  assert.ok(!JSON.stringify(notFound).includes('PRIVATE'));
  assert.equal((await probe('{"success":true}', { headers: { 'content-type': 'application/json' } })).status, 'not-html');
  assert.equal((await probe('')).status, 'not-html');
  const failedBody = await inspectLivePage(page, { fetchImpl: async () => ({ status: 200, headers: new Headers({ 'content-type': 'text/html' }), text: async () => { throw Error('PRIVATE BODY ERROR'); } }) });
  assert.equal(failedBody.status, 'request-failed');
  assert.equal(failedBody.http_status, 200);
  assert.equal(failedBody.indexable, false);
  assert.ok(!JSON.stringify(failedBody).includes('PRIVATE'));
});

test('network errors and aborts expose no raw diagnostics', async () => {
  const failed = await inspectLivePage(page, { fetchImpl: async () => { throw Error('PRIVATE HOST PATH AND TOKEN'); } });
  assert.equal(failed.status, 'request-failed');
  assert.equal(failed.http_status, null);
  assert.ok(!JSON.stringify(failed).includes('PRIVATE'));
  const timedOut = await inspectLivePage(page, { timeoutMs: 5, fetchImpl: async (_url, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(response()), 100);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(Error('PRIVATE TIMEOUT')); }, { once: true });
  }) });
  assert.equal(timedOut.status, 'request-failed');
  assert.ok(!JSON.stringify(timedOut).includes('PRIVATE'));
});

test('old Google 404 and live 200 remain distinct without clearing Google needs_action', async () => {
  const row = { ...oldGoogleRow(), live_page: await probe(html(`<link rel="canonical" href="${page}">`)) };
  const before = structuredClone(row);
  const action = inspectionRecoveryAction(row);
  assert.equal(inspectionNeedsAction(row), true);
  assert.equal(action.verdict, 'NEUTRAL');
  assert.equal(action.page_fetch_state, 'NOT_FOUND');
  assert.equal(action.last_crawl_time, '2026-10-23T19:49:51Z');
  assert.equal(action.live_page.http_status, 200);
  assert.equal(action.live_page.indexable, true);
  assert.equal(action.inspection_result_link, inspectionLink);
  assert.equal(action.indexing_requested, false);
  assert.match(action.action, /ancienne erreur 404/i);
  assert.match(action.action, /tester l’URL en ligne puis demander l’indexation/i);
  assert.match(action.action, /aucune demande n’a été envoyée/i);
  assert.equal(action.recommendation, action.action);
  assert.deepEqual(row, before, 'The Google snapshot is not rewritten by a successful live probe');
});

test('public actions persist only the intended historical and live metadata', () => {
  const live = { checked_at: '2026-11-29T17:22:48.803Z', status: 'indexable', http_status: 200, canonical: page + '?private_token=SECRET#fragment', robots_indexable: true, indexable: true, body: 'SECRET BODY', headers: { authorization: 'SECRET TOKEN' }, error: 'SECRET PATH' };
  const action = inspectionRecoveryAction({ ...oldGoogleRow(), url: page + '?private_token=SECRET#fragment', live_page: live, indexing_requested: true, error: 'SECRET RAW GOOGLE ERROR' });
  const roundTrip = JSON.parse(JSON.stringify(action));
  assert.equal(roundTrip.url, page);
  assert.equal(roundTrip.live_page.canonical, page);
  assert.equal(roundTrip.coverage_state, 'Introuvable (404)');
  assert.equal(roundTrip.page_fetch_state, 'NOT_FOUND');
  assert.equal(roundTrip.last_crawl_time, '2026-10-23T19:49:51Z');
  assert.equal(roundTrip.indexing_requested, false);
  assert.equal(roundTrip.recommendation, roundTrip.action);
  assert.deepEqual(Object.keys(roundTrip.live_page).sort(), ['canonical', 'checked_at', 'http_status', 'indexable', 'robots_indexable', 'status']);
  assert.ok(!JSON.stringify(roundTrip).includes('SECRET'));
});

test('unsafe links and a current live failure cannot become a successful recrawl claim', async () => {
  const row = { ...oldGoogleRow(), inspection_result_link: 'https://search.google.com.evil.test/search-console/inspect', live_page: await probe(html(), { status: 404 }) };
  const action = inspectionRecoveryAction(row);
  assert.equal(action.inspection_result_link, '');
  assert.equal(action.live_page.http_status, 404);
  assert.equal(action.live_page.indexable, false);
  assert.equal(action.indexing_requested, false);
  assert.match(action.action, /corriger la réponse/i);
  assert.doesNotMatch(action.action, /répond maintenant HTTP 200/i);
});

test('a healthy Google PASS has no recovery action, preserving the existing predicate', async () => {
  const row = { ...oldGoogleRow(), verdict: 'PASS', coverage_state: 'Envoyée et indexée', page_fetch_state: 'SUCCESSFUL', robots_txt_state: 'ALLOWED', live_page: await probe() };
  assert.equal(inspectionNeedsAction(row), false);
  assert.equal(inspectionRecoveryAction(row), null);
  assert.equal(inspectionNeedsAction({ ...row, ok: false }), true);
  assert.equal(inspectionNeedsAction({ ...row, robots_txt_state: 'DISALLOWED' }), true);
  assert.equal(inspectionNeedsAction({ ...row, page_fetch_state: 'SERVER_ERROR' }), true);
});
