export const URL_INSPECTION_STRATEGY = 'priority-and-rotating-guides';
export const URL_INSPECTION_REPORT_VERSION = 'live-recovery-v1';
export const TURNSTILE_BROWSER_SCENARIO_VERSION = 'scoped-newsletter-page-v2';
export const EDITORIAL_COLLECTION_VERSION = 'official-syndic-adil40-v1';

export function connectorReportVersionMatches(reportName, report) {
  if (reportName === 'editorial-autopilot-report.json') return report?.collector_version === EDITORIAL_COLLECTION_VERSION;
  if (reportName === 'seo-autopilot-report.json') return report?.gsc?.url_inspections?.selection_strategy === URL_INSPECTION_STRATEGY && report?.gsc?.url_inspections?.report_version === URL_INSPECTION_REPORT_VERSION;
  if (reportName === 'local-turnstile-browser-smoke-report.json') return report?.scenario_version === TURNSTILE_BROWSER_SCENARIO_VERSION;
  return true;
}
