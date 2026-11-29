const DEFAULT_SITE = 'https://immeubleassur.com';
const MONITOR_USER_AGENT = 'ImmeubleAssurDiscoverabilityMonitor/1.0';
const liveStatuses = new Set(['indexable', 'noindex', 'canonical-mismatch', 'redirect', 'http-error', 'not-html', 'request-failed', 'blocked-url']);

export function safeInspectionResultLink(value) {
  if (typeof value !== 'string' || value.length > 8192) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'search.google.com' && !url.port && !url.username && !url.password && url.pathname === '/search-console/inspect' ? url.href : '';
  } catch { return ''; }
}

export function summarizeInspection(url, data, status, ok) {
  const index = data?.inspectionResult?.indexStatusResult || {};
  return {
    url,
    ok: Boolean(ok),
    status,
    verdict: index.verdict || '',
    coverage_state: index.coverageState || '',
    indexing_state: index.indexingState || '',
    robots_txt_state: index.robotsTxtState || '',
    page_fetch_state: index.pageFetchState || '',
    user_canonical: index.userCanonical || '',
    google_canonical: index.googleCanonical || '',
    last_crawl_time: index.lastCrawlTime || '',
    inspection_result_link: safeInspectionResultLink(data?.inspectionResult?.inspectionResultLink)
  };
}

export function inspectionNeedsAction(row) {
  if (!row?.ok) return true;
  const verdict = String(row.verdict || '').toUpperCase();
  const coverage = String(row.coverage_state || '').toLowerCase();
  const robots = String(row.robots_txt_state || '').toUpperCase();
  const fetchState = String(row.page_fetch_state || '').toUpperCase();
  return (verdict && verdict !== 'PASS') || /not|excluded|blocked|error|duplicate|redirect/i.test(coverage) || robots.includes('DISALLOW') || fetchState.includes('ERROR');
}

function allowedPageUrl(value, site) {
  try {
    const allowed = new URL(site);
    const url = new URL(value);
    if (allowed.protocol !== 'https:' || allowed.username || allowed.password || allowed.port || allowed.pathname !== '/' || allowed.search || allowed.hash) return null;
    if (url.protocol !== 'https:' || url.origin !== allowed.origin || url.username || url.password || url.port) return null;
    let decoded = url.pathname;
    for (let round = 0; round < 4; round++) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
    if (decoded.includes('\0')) return null;
    const normalizedPath = new URL(decoded.replaceAll('\\', '/').replace(/\/{2,}/g, '/'), allowed.origin).pathname;
    if (/^\/(?:api|admin)(?:\/|\.|$)/i.test(normalizedPath)) return null;
    url.hash = '';
    return url;
  } catch { return null; }
}

function decodeEntities(value) {
  return value.replace(/&(?:#(\d+)|#x([a-f0-9]+)|(amp|quot|apos|lt|gt|colon));/gi, (source, decimal, hexadecimal, named) => {
    if (named) return ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', colon: ':' })[named.toLowerCase()];
    const point = Number.parseInt(decimal || hexadecimal, decimal ? 10 : 16);
    return point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : source;
  });
}

function attributes(tag) {
  const result = new Map();
  for (const match of tag.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = match[1].toLowerCase();
    if (!result.has(name)) result.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? ''));
  }
  return result;
}

function hasNoIndex(value) {
  return /(?:^|[,;\s])(?:noindex|none)(?=$|[,;\s])/i.test(String(value || '').replace(/\bgooglebot\s*:\s*/gi, ''));
}

function htmlMetadata(html, requestedUrl) {
  const markup = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  let robotsIndexable = true;
  const canonicals = [];
  let invalidCanonical = false;
  for (const match of markup.matchAll(/<(meta|link)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
    const attrs = attributes(match[0]);
    if (match[1].toLowerCase() === 'meta' && ['robots', 'googlebot'].includes(String(attrs.get('name') || '').toLowerCase().trim())) {
      if (hasNoIndex(attrs.get('content'))) robotsIndexable = false;
    }
    if (match[1].toLowerCase() === 'link' && String(attrs.get('rel') || '').toLowerCase().split(/\s+/).includes('canonical')) {
      try {
        if (!attrs.has('href')) throw new Error('missing-canonical');
        const canonical = new URL(attrs.get('href'), requestedUrl);
        if (!['http:', 'https:'].includes(canonical.protocol) || canonical.username || canonical.password) throw new Error('invalid-canonical');
        canonical.hash = '';
        canonicals.push(canonical.href);
      } catch { invalidCanonical = true; }
    }
  }
  return { robotsIndexable, canonical: canonicals[0] || '', canonicalMismatch: invalidCanonical || canonicals.some(value => value !== requestedUrl.href) };
}

export async function inspectLivePage(url, { site = DEFAULT_SITE, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const live = { checked_at: new Date().toISOString(), status: 'blocked-url', http_status: null, canonical: '', robots_indexable: null, indexable: false };
  const target = allowedPageUrl(url, site);
  if (!target) return live;
  try {
    const milliseconds = Number(timeoutMs);
    const signal = AbortSignal.timeout(Number.isFinite(milliseconds) ? Math.max(1, Math.min(30000, Math.floor(milliseconds))) : 10000);
    const response = await fetchImpl(target.href, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': MONITOR_USER_AGENT, Accept: 'text/html,application/xhtml+xml' }, signal });
    live.http_status = Number.isInteger(response.status) ? response.status : null;
    if (response.redirected || live.http_status >= 300 && live.http_status < 400 || response.url && response.url !== target.href) return { ...live, status: 'redirect' };
    if (live.http_status !== 200) return { ...live, status: 'http-error' };
    const contentType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['text/html', 'application/xhtml+xml'].includes(contentType)) return { ...live, status: 'not-html' };
    const html = await response.text();
    if (!html.trim()) return { ...live, status: 'not-html' };
    const metadata = htmlMetadata(html, target);
    live.canonical = metadata.canonical;
    live.robots_indexable = metadata.robotsIndexable && !hasNoIndex(response.headers.get('x-robots-tag'));
    if (!live.robots_indexable) return { ...live, status: 'noindex' };
    if (metadata.canonicalMismatch) return { ...live, status: 'canonical-mismatch' };
    return { ...live, status: 'indexable', indexable: true };
  } catch { return { ...live, status: 'request-failed' }; }
}

function timestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? value : '';
}

function publicCanonical(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch { return ''; }
}

function publicLivePage(value) {
  if (!value || typeof value !== 'object') return null;
  const httpStatus = Number.isInteger(value.http_status) && value.http_status >= 100 && value.http_status <= 599 ? value.http_status : null;
  const status = liveStatuses.has(value.status) ? value.status : 'request-failed';
  const robotsIndexable = typeof value.robots_indexable === 'boolean' ? value.robots_indexable : null;
  return { checked_at: timestamp(value.checked_at), status, http_status: httpStatus, canonical: publicCanonical(value.canonical), robots_indexable: robotsIndexable, indexable: value.indexable === true && status === 'indexable' && httpStatus === 200 && robotsIndexable === true };
}

function shortText(value, maximum = 300) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maximum) : '';
}

export function inspectionRecoveryAction(row) {
  if (!inspectionNeedsAction(row)) return null;
  const live = publicLivePage(row?.live_page);
  const lastCrawlTime = timestamp(row?.last_crawl_time);
  const dated = lastCrawlTime ? ` (dernier passage : ${lastCrawlTime})` : '';
  let action;
  if (!row?.ok) action = 'La lecture de l’état Google a échoué. Réessayer la collecte Search Console avant de conclure sur l’indexation.';
  else if (String(row.page_fetch_state || '').toUpperCase() === 'NOT_FOUND' && live?.indexable) {
    action = `Google conserve une ancienne erreur 404${dated}. La page publiée répond maintenant HTTP 200 ; les contrôles robots et canonical passent. Dans Search Console, tester l’URL en ligne puis demander l’indexation. Aucune demande n’a été envoyée automatiquement.`;
  } else if (live && !live.indexable) {
    const problems = { noindex: 'Une directive noindex ou none empêche l’indexation.', 'canonical-mismatch': 'La balise canonical est invalide ou désigne une autre URL.', redirect: 'La réponse est une redirection ; vérifier sa destination.', 'not-html': 'La réponse ne contient pas de document HTML exploitable.', 'blocked-url': 'L’adresse ne correspond pas à une page publique autorisée pour ce contrôle.' };
    action = live.status === 'http-error' ? `La page publiée répond HTTP ${live.http_status || 'inconnu'}. Corriger la réponse avant une nouvelle demande d’indexation.` : problems[live.status] || 'Le contrôle de la page publiée n’a pas abouti. Tester l’URL en ligne dans Search Console avant de conclure.';
  } else {
    action = `Google indique « ${shortText(row.coverage_state) || 'état à vérifier'} »${dated}. Tester l’URL en ligne dans Search Console, puis demander l’indexation si la page est accessible et indexable. Aucune demande n’a été envoyée automatiquement.`;
  }
  const target = allowedPageUrl(row?.url, DEFAULT_SITE);
  if (target) target.search = '';
  return {
    priority: row?.ok ? 'high' : 'fix',
    source: 'url-inspection',
    url: target?.href || '',
    verdict: shortText(row?.verdict, 80),
    coverage_state: shortText(row?.coverage_state),
    page_fetch_state: shortText(row?.page_fetch_state, 80),
    last_crawl_time: lastCrawlTime,
    live_page: live,
    inspection_result_link: safeInspectionResultLink(row?.inspection_result_link),
    indexing_requested: false,
    action,
    recommendation: action
  };
}
