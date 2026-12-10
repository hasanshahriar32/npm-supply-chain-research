import { valid } from 'semver';
import { asObject, subjectKey, validPackageName, type Subject } from './engine';
import { readMembershipSnapshot, type MembershipSnapshot } from './workflows';

const registry = 'https://registry.npmjs.org';
const bodyLimit = 8 * 1024 * 1024;
export const membershipLimit = 600;

async function readRegistry(path: string, signal: AbortSignal, accept = 'application/json'): Promise<unknown> {
  const response = await fetch(`${registry}/${path}`, {
    headers: { Accept: accept }, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok || !response.body) throw new Error(`The public npm registry returned HTTP ${response.status}.`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let output = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > bodyLimit) {
      await reader.cancel();
      throw new Error('The npm registry response exceeded the size limit.');
    }
    output += decoder.decode(value, { stream: true });
  }
  return JSON.parse(output + decoder.decode());
}

export async function publishedVersions(name: string, signal: AbortSignal, { includeDeprecated = false } = {}): Promise<string[]> {
  if (!validPackageName(name)) throw new Error('Invalid public npm package name.');
  const listing = asObject(await readRegistry(encodeURIComponent(name), signal, 'application/vnd.npm.install-v1+json'));
  const versions = asObject(listing?.versions);
  if (listing?.name !== name || !versions) throw new Error('The registry response does not identify this exact package.');
  return Object.entries(versions).flatMap(([version, metadata]) => {
    const row = asObject(metadata);
    return valid(version) && row?.name === name && row.version === version && (includeDeprecated || !row.deprecated) ? [version] : [];
  });
}

export async function collectMemberships(subjects: Subject[], signal: AbortSignal): Promise<{ snapshot: MembershipSnapshot; failed: number }> {
  const unique = [...new Map(subjects.map(subject => [subjectKey(subject), subject])).values()];
  if (unique.length > membershipLimit) throw new Error(`Live maintainer collection supports up to ${membershipLimit} exact versions. Import a snapshot for a larger set.`);
  const snapshot: MembershipSnapshot = { observedAt: new Date().toISOString(), records: new Map() };
  let failed = 0;
  for (let start = 0; start < unique.length; start += 6) {
    signal.throwIfAborted();
    const rows = await Promise.allSettled(unique.slice(start, start + 6).map(async subject => {
      const { name, version } = subject;
      if (!validPackageName(name) || !valid(version)) throw new Error('Invalid public npm coordinate.');
      const record = asObject(await readRegistry(`${encodeURIComponent(name)}/${encodeURIComponent(version)}`, signal));
      if (record?.name !== name || record.version !== version || !Array.isArray(record.maintainers)) throw new Error('No exact-version maintainer list was returned.');
      const accounts = record.maintainers.map(value => asObject(value)?.name);
      return readMembershipSnapshot({ schemaVersion: 1, observedAt: snapshot.observedAt, memberships: [{ name, version, accounts }] }).records.get(subjectKey(subject))!;
    }));
    signal.throwIfAborted();
    for (const row of rows) {
      if (row.status === 'fulfilled') snapshot.records.set(subjectKey(row.value.subject), row.value);
      else failed++;
    }
  }
  return { snapshot, failed };
}
