import { compare, major, prerelease, satisfies, valid } from 'semver';
import { asObject, subjectKey, validPackageName, type DeclarationResult, type Edge, type Graph, type Subject } from './engine';

export type CapturedInputs = { manifest: string; lock: string; root: string; importer: string };
export type ScanEvidence = { graph: Graph; rows: DeclarationResult[]; checkedKeys: ReadonlySet<string> };
type FindingRow = { packageName: string; id: string; aliases: Set<string>; routes: Set<string> };

function findings(rows: DeclarationResult[]): FindingRow[] {
  const byPackage = new Map<string, FindingRow[]>();
  for (const row of rows) {
    for (const finding of row.findings) {
      const { occurrence, advisory, path } = finding;
      const group = byPackage.get(occurrence.name) ?? [];
      const aliases = new Set([advisory.id, ...advisory.aliases]);
      const related = group.filter(item => [...aliases].some(id => item.aliases.has(id)));
      const routes = new Set([`${row.declaration.group} → ${path.map(edge => edge.to).join(' → ')} (${occurrence.version})`]);
      let id = advisory.id;
      for (const item of related) {
        if (item.id < id) id = item.id;
        for (const alias of item.aliases) aliases.add(alias);
        for (const route of item.routes) routes.add(route);
      }
      byPackage.set(occurrence.name, [...group.filter(item => !related.includes(item)), { packageName: occurrence.name, id, aliases, routes }]);
    }
  }
  return [...byPackage.values()].flat();
}

export function fullyObserved(scan: ScanEvidence): boolean {
  return scan.graph.status === 'complete' && [...scan.graph.occurrences.values()].every(node =>
    node.publicRegistry && scan.checkedKeys.has(subjectKey(node)));
}

export function compareEvidence(before: ScanEvidence, after: ScanEvidence) {
  const left = findings(before.rows);
  const right = findings(after.rows);
  const previouslyComplete = fullyObserved(before);
  const currentlyComplete = fullyObserved(after);
  const related = (a: FindingRow, b: FindingRow) => a.packageName === b.packageName && [...a.aliases].some(id => b.aliases.has(id));
  const changes = left.map(prior => {
    const current = right.filter(item => related(prior, item));
    return {
      name: prior.packageName, id: prior.id,
      status: current.length ? 'Persists' : currentlyComplete ? 'Cleared in checked scope' : 'Unresolved after change',
      before: [...prior.routes].sort(), after: [...new Set(current.flatMap(item => [...item.routes]))].sort(),
    };
  });
  for (const current of right) {
    if (left.some(prior => related(prior, current))) continue;
    changes.push({ name: current.packageName, id: current.id, status: previouslyComplete ? 'New finding' : 'Newly documented', before: [], after: [...current.routes].sort() });
  }
  return { changes, previouslyComplete, currentlyComplete };
}

export function candidateVersions(versions: string[], current: string, range: string, maximum = 12, proposed = false): string[] {
  const allowed = [...new Set(versions)].filter(version => valid(version) && !prerelease(version) && (proposed ? satisfies(version, range) : compare(version, current) > 0)).sort(compare);
  if (proposed) return allowed.slice(-maximum).reverse();
  const within = allowed.filter(version => satisfies(version, range));
  const outside = allowed.filter(version => !satisfies(version, range));
  // Include nearby fixes, the latest in range, and an option across the next release boundary.
  const selected = new Set([...within.slice(0, 5), ...within.slice(-2), ...outside.slice(0, 3), ...allowed.slice(-2)]);
  return [...selected].sort(compare).slice(0, maximum);
}

export function describeCandidate(version: string, current: string, range: string): string {
  if (satisfies(version, range)) return 'Within declared range';
  return major(version) !== major(current) ? 'Major version change' : 'Outside declared range';
}

export type Membership = { subject: Subject; accounts: string[] };
export type MembershipSnapshot = { observedAt: string; records: Map<string, Membership> };
export type ReviewProject = { label: string; graph?: Graph; fingerprints?: { manifest: string; lockfile: string; rootManifest: string } };
const accountPattern = /^[a-z0-9][a-z0-9._~-]{0,213}$/i;

export function parseAccountList(input: string): string[] {
  const names = input.split(/[\s,]+/).filter(Boolean);
  if (!names.length || names.length > 100 || !names.every(name => accountPattern.test(name))) {
    throw new Error('Enter between 1 and 100 npm account names separated by commas.');
  }
  if (new Set(names).size !== names.length) throw new Error('Each account can appear only once in a review plan.');
  return names;
}

export function readMembershipSnapshot(input: unknown): MembershipSnapshot {
  const root = asObject(input);
  const observedAt = root?.observedAt;
  const memberships = root?.memberships;
  if (root?.schemaVersion !== 1 || typeof observedAt !== 'string' || !observedAt.endsWith('Z') || !Number.isFinite(Date.parse(observedAt)) || !Array.isArray(memberships) || memberships.length > 30_000) {
    throw new Error('Expected a version 1 npm maintainer snapshot with a UTC observation time and membership records.');
  }
  const records = new Map<string, Membership>();
  for (const entry of memberships) {
    const { name, version, accounts } = asObject(entry) ?? {};
    if (typeof name !== 'string' || !validPackageName(name) || typeof version !== 'string' || !valid(version) || !Array.isArray(accounts) || !accounts.every(account => typeof account === 'string' && accountPattern.test(account))) {
      throw new Error('The snapshot includes an invalid package or maintainer record.');
    }
    const subject = { name, version };
    const key = subjectKey(subject);
    if (records.has(key)) throw new Error(`Duplicate maintainer observation for ${key}.`);
    records.set(key, { subject, accounts: [...new Set<string>(accounts)].sort() });
  }
  return { observedAt, records };
}

export function reviewInputs(projects: ReviewProject[], snapshot: MembershipSnapshot) {
  return projects.map(project => {
    const witnesses = new Map<string, { subject: string; location: string; path: string[] }>();
    const predecessors = new Map<string, Edge>();
    for (const edge of project.graph?.edges ?? []) if (!predecessors.has(edge.to)) predecessors.set(edge.to, edge);
    const trace = (location: string): string[] => {
      const result: string[] = [];
      const visited = new Set<string>();
      for (let edge = predecessors.get(location); edge && !visited.has(edge.to); edge = predecessors.get(edge.from)) {
        visited.add(edge.to);
        result.push(edge.to);
      }
      return result.reverse();
    };
    let missing = 0;
    for (const occurrence of project.graph?.occurrences.values() ?? []) {
      const subject = subjectKey(occurrence);
      const record = occurrence.publicRegistry ? snapshot.records.get(subject) : undefined;
      if (!record) {
        missing++;
        continue;
      }
      const newAccounts = record.accounts.filter(account => !witnesses.has(account));
      if (newAccounts.length) {
        const witness = { subject, location: occurrence.location, path: trace(occurrence.location) };
        for (const account of newAccounts) witnesses.set(account, witness);
      }
    }
    return { label: project.label, fingerprints: project.fingerprints, witnesses, complete: project.graph?.status === 'complete' && missing === 0, missing };
  });
}

type ReviewInput = ReturnType<typeof reviewInputs>[number];

export function suggestPlans(projects: ReviewInput[], budget: number) {
  const coverage = new Map<string, Set<number>>();
  for (const [index, project] of projects.entries()) {
    for (const account of project.witnesses.keys()) {
      const visited = coverage.get(account) ?? new Set<number>();
      visited.add(index);
      coverage.set(account, visited);
    }
  }
  const sorted = [...coverage.keys()].sort((a, b) => coverage.get(b)!.size - coverage.get(a)!.size || a.localeCompare(b, 'en'));
  if (budget < 1 || budget > 100 || !Number.isInteger(budget) || budget > sorted.length) throw new Error(`Select a whole-number budget of at least 1, at most 100, and within the ${sorted.length} observed accounts.`);
  const greedy: string[] = [];
  const covered = new Set<number>();
  const remaining = new Set(sorted);
  while (greedy.length < budget) {
    let best = '';
    let gain = -1;
    for (const account of remaining) {
      const additional = [...coverage.get(account)!].filter(index => !covered.has(index)).length;
      if (additional > gain || (additional === gain && account.localeCompare(best, 'en') < 0)) {
        best = account;
        gain = additional;
      }
    }
    greedy.push(best);
    for (const index of coverage.get(best)!) covered.add(index);
    remaining.delete(best);
  }
  return { baseline: sorted.slice(0, budget), greedy };
}

export function compareReviewPlans(projects: ReviewInput[], a: string[], b: string[]) {
  if (!projects.length || !a.length || a.length !== b.length) throw new Error('Select projects and two review plans with the same nonzero budget.');
  const same = a.every(account => b.includes(account));
  const rows = projects.map(project => {
    const hit = (accounts: string[]) => accounts.flatMap(account => {
      const witness = project.witnesses.get(account);
      return witness ? [{ account, ...witness }] : [];
    });
    const left = hit(a);
    const right = hit(b);
    const feasible: number[][] = [];
    for (const x of [0, 1]) for (const y of [0, 1]) {
      if ((left.length && !x) || (right.length && !y) || (same && x !== y)) continue;
      if (project.complete && (x !== Number(!!left.length) || y !== Number(!!right.length))) continue;
      feasible.push([x, y]);
    }
    return { label: project.label, fingerprints: project.fingerprints, left, right, feasible, complete: project.complete, missing: project.missing };
  });
  const totals = rows.reduce((total, row) => {
    const net = row.feasible.map(([x, y]) => y - x);
    const changes = net.map(Math.abs);
    return [total[0] + Math.min(...changes), total[1] + Math.max(...changes), total[2] + Math.min(...net), total[3] + Math.max(...net)];
  }, [0, 0, 0, 0]);
  return { rows, turnover: totals.slice(0, 2).map(total => total / rows.length), net: totals.slice(2).map(total => total / rows.length) };
}
