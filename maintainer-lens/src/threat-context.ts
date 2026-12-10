import { asObject } from './engine';

const cvePattern = /^CVE-\d{4}-\d{4,12}$/;
const kevUrl = 'https://raw.githubusercontent.com/cisagov/kev-data/develop/known_exploited_vulnerabilities.json';
const epssUrl = 'https://api.first.org/data/v1/epss';

export type ThreatContext = { kev?: { dateAdded: string; catalogDate: string }; epss?: { probability: number; percentile: number; date: string } };

export function cveIds(ids: Iterable<string>): string[] {
  return [...new Set([...ids].filter(id => cvePattern.test(id)))].sort();
}

async function get(url: string, signal: AbortSignal) {
  const response = await fetch(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]) });
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 8 * 1024 * 1024) {
      await reader.cancel();
      throw new Error('Response exceeded size limit.');
    }
    text += decoder.decode(value, { stream: true });
  }
  return asObject(JSON.parse(text + decoder.decode()));
}

export async function fetchThreatContext(ids: string[], signal: AbortSignal) {
  const selected = cveIds(ids).slice(0, 70);
  const requested = new Set(selected);
  const context = new Map<string, ThreatContext>();
  if (!selected.length) return { context, unavailable: [] as string[], checked: 0 };
  const url = new URL(epssUrl);
  url.searchParams.set('cve', selected.join(','));
  url.searchParams.set('limit', '100');
  const [kev, epss] = await Promise.allSettled([get(kevUrl, signal), get(url.href, signal)]);
  signal.throwIfAborted();
  const unavailable: string[] = [];
  if (kev.status === 'fulfilled' && Array.isArray(kev.value?.vulnerabilities) && typeof kev.value.dateReleased === 'string') {
    for (const value of kev.value.vulnerabilities) {
      const row = asObject(value);
      if (typeof row?.cveID === 'string' && requested.has(row.cveID) && typeof row.dateAdded === 'string') {
        context.set(row.cveID, { kev: { dateAdded: row.dateAdded, catalogDate: kev.value.dateReleased } });
      }
    }
  } else unavailable.push('CISA KEV');
  if (epss.status === 'fulfilled' && Array.isArray(epss.value?.data)) {
    for (const value of epss.value.data) {
      const row = asObject(value);
      if (typeof row?.cve !== 'string' || !requested.has(row.cve) || typeof row.date !== 'string' || typeof row.epss !== 'string' || typeof row.percentile !== 'string' || !row.epss.trim() || !row.percentile.trim()) continue;
      const probability = Number(row.epss);
      const percentile = Number(row.percentile);
      if (![probability, percentile].every(score => Number.isFinite(score) && score >= 0 && score <= 1)) continue;
      context.set(row.cve, { ...context.get(row.cve), epss: { probability, percentile, date: row.date } });
    }
  } else unavailable.push('FIRST EPSS');
  return { context, unavailable, checked: selected.length };
}
