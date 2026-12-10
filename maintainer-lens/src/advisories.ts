import { calculateBaseScore } from '@brightsec/cvss';
import { valid } from 'semver';
import { asObject, subjectKey, validPackageName, type Advisory, type AdvisoryCheck, type Subject } from './engine';

const OSV = 'https://api.osv.dev/v1';
const idPattern = /^[a-z0-9][a-z0-9._-]{0,99}$/i;
const baseMetrics3 = new Set(['AV', 'AC', 'PR', 'UI', 'S', 'C', 'I', 'A']);
const baseMetrics4 = new Set(['AV', 'AC', 'AT', 'PR', 'UI', 'VC', 'VI', 'VA', 'SC', 'SI', 'SA']);
export const snapshotLimit = 8 * 1024 * 1024;
export const onlineSubjectLimit = 3000;

function requireObject(input: unknown): Record<string, unknown> {
  const object = asObject(input);
  if (!object) throw new Error('Expected a JSON object.');
  return object;
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value));
}

function advisoryIds(input: unknown): string[] {
  if (!Array.isArray(input) || !input.every(id => typeof id === 'string' && idPattern.test(id))) {
    throw new Error('Expected a list of advisory IDs.');
  }
  return [...new Set<string>(input)];
}

function deduplicate(advisories: Advisory[]): Advisory[] {
  const groups: Advisory[] = [];
  for (const advisory of advisories) {
    const ids = new Set([advisory.id, ...advisory.aliases]);
    const related = groups.filter(entry => [entry.id, ...entry.aliases].some(id => ids.has(id)));
    const best = [advisory, ...related].sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.id.localeCompare(b.id, 'en'))[0];
    for (const entry of related) {
      groups.splice(groups.indexOf(entry), 1);
      ids.add(entry.id);
      for (const alias of entry.aliases) ids.add(alias);
    }
    ids.delete(best.id);
    groups.push({ ...best, aliases: [...ids].sort() });
  }
  return groups.sort((a, b) => a.id.localeCompare(b.id, 'en'));
}

export function parseSnapshot(text: string): Map<string, AdvisoryCheck> {
  const root = requireObject(JSON.parse(text));
  const observedAt = root.observedAt;
  if (root.schemaVersion !== 1 || !timestamp(observedAt) || !Array.isArray(root.checks) || root.checks.length > 30_000) {
    throw new Error('Expected a version 1 advisory snapshot with a UTC observation time and checked subjects.');
  }
  const checks = new Map<string, AdvisoryCheck>();
  for (const item of root.checks) {
    const { name, version, advisories, observedAt: subjectDate } = requireObject(item);
    if (typeof name !== 'string' || !validPackageName(name) || typeof version !== 'string' || !valid(version) || !Array.isArray(advisories)) {
      throw new Error('Snapshot contains an invalid package coordinate or advisory list.');
    }
    if (subjectDate !== undefined && !timestamp(subjectDate)) throw new Error('Snapshot contains an invalid subject observation time.');
    const subject = { name, version };
    const key = subjectKey(subject);
    if (checks.has(key)) throw new Error(`Duplicate snapshot subject: ${key}.`);
    const parsed = advisories.map(entry => {
      const { id, aliases, summary, score, vector } = requireObject(entry);
      if (typeof id !== 'string' || !idPattern.test(id) ||
          (summary !== undefined && (typeof summary !== 'string' || summary.length > 3000)) ||
          (score !== undefined && (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 10)) ||
          (vector !== undefined && (typeof vector !== 'string' || vector.length > 400))) {
        throw new Error(`Invalid advisory entry for ${key}.`);
      }
      return { id, aliases: advisoryIds(aliases ?? []), summary, score, vector };
    });
    checks.set(key, { subject, advisories: deduplicate(parsed), observedAt: subjectDate ?? observedAt, source: 'snapshot' });
  }
  return checks;
}

async function request(url: string, signal: AbortSignal, body?: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok || !response.body) throw new Error(`OSV returned HTTP ${response.status}.`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > snapshotLimit) {
      await reader.cancel();
      throw new Error('OSV response exceeded the size limit.');
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

function osvSubject(item: unknown): { ids: string[]; next?: string } {
  const result = requireObject(item);
  const vulnerabilities = result.vulns === undefined ? [] : result.vulns;
  if (!Array.isArray(vulnerabilities)) throw new Error('OSV returned an invalid advisory list.');
  const next = result.next_page_token;
  if (next !== undefined && (typeof next !== 'string' || next.length > 4096)) throw new Error('Invalid OSV pagination token.');
  return { ids: advisoryIds(vulnerabilities.map(vulnerability => requireObject(vulnerability).id)), next };
}

function querySubject(subject: Subject) {
  return { package: { ecosystem: 'npm', name: subject.name }, version: subject.version };
}

async function readAdvisory(id: string, signal: AbortSignal): Promise<Advisory | undefined> {
  const record = requireObject(await request(`${OSV}/vulns/${encodeURIComponent(id)}`, signal));
  if (record.id !== id) throw new Error('OSV advisory identity did not match.');
  if (typeof record.withdrawn === 'string' && record.withdrawn) return undefined;
  let score: number | undefined;
  let vector: string | undefined;
  if (Array.isArray(record.severity)) {
    for (const entry of record.severity) {
      const candidate = asObject(entry)?.score;
      if (typeof candidate !== 'string' || !/^CVSS:(3\.[01]|4\.0)\//.test(candidate) || candidate.length > 400) continue;
      try {
        const [version, ...metrics] = candidate.split('/');
        const baseMetrics = version === 'CVSS:4.0' ? baseMetrics4 : baseMetrics3;
        const baseVector = [version, ...metrics.filter(metric => baseMetrics.has(metric.split(':')[0]))].join('/');
        const calculated = calculateBaseScore(baseVector);
        if (Number.isFinite(calculated) && calculated >= 0 && calculated <= 10 && (score === undefined || calculated > score)) {
          score = calculated;
          vector = baseVector;
        }
      } catch {
        continue;
      }
    }
  }
  return { id, aliases: advisoryIds(record.aliases ?? []), summary: typeof record.summary === 'string' ? record.summary.slice(0, 3000) : undefined, score, vector };
}

export async function checkOsv(subjects: Subject[], signal: AbortSignal): Promise<{ checks: AdvisoryCheck[]; failed: number }> {
  if (subjects.length > onlineSubjectLimit) throw new Error(`Online checks support up to ${onlineSubjectLimit} unique public versions per request.`);
  if (subjects.some(({ name, version }) => !validPackageName(name) || !valid(version))) throw new Error('Invalid OSV package coordinate.');
  const checks: AdvisoryCheck[] = [];
  const details = new Map<string, Promise<Advisory | undefined>>();
  let failed = 0;
  for (let start = 0; start < subjects.length; start += 100) {
    signal.throwIfAborted();
    const batch = subjects.slice(start, start + 100);
    let results: unknown[];
    try {
      const response = requireObject(await request(`${OSV}/querybatch`, signal, { queries: batch.map(querySubject) }));
      if (!Array.isArray(response.results) || response.results.length !== batch.length) throw new Error('OSV result count did not match the request.');
      results = response.results;
    } catch {
      signal.throwIfAborted();
      failed += batch.length;
      continue;
    }
    for (let index = 0; index < batch.length; index += 6) {
      const slice = batch.slice(index, index + 6);
      const rows = await Promise.allSettled(slice.map(async (subject, offset): Promise<AdvisoryCheck> => {
        let page = osvSubject(results[index + offset]);
        const ids = new Set(page.ids);
        const tokens = new Set<string>();
        while (page.next) {
          if (tokens.has(page.next) || tokens.size >= 10) throw new Error('Incomplete OSV results.');
          tokens.add(page.next);
          page = osvSubject(await request(`${OSV}/query`, signal, { ...querySubject(subject), page_token: page.next }));
          for (const id of page.ids) ids.add(id);
        }
        const advisoryRecords: Advisory[] = [];
        for (const id of ids) {
          if (!details.has(id)) details.set(id, readAdvisory(id, signal));
          const advisory = await details.get(id);
          if (advisory) advisoryRecords.push(advisory);
        }
        return { subject, advisories: deduplicate(advisoryRecords), observedAt: new Date().toISOString(), source: 'osv' };
      }));
      signal.throwIfAborted();
      for (const row of rows) {
        if (row.status === 'fulfilled') checks.push(row.value);
        else failed++;
      }
    }
  }
  return { checks, failed };
}
