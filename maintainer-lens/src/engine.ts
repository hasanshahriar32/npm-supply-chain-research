import { parseTree, getNodeValue, type ParseError } from 'jsonc-parser';
import { posix } from 'node:path';
import { satisfies, valid, validRange } from 'semver';
import type { ThreatContext } from './threat-context';

export const groups = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
type Group = typeof groups[number];
export type JsonObject = Record<string, unknown>;
export type Subject = { name: string; version: string };
export type Declaration = { group: Group; name: string; spec: string; offset: number; length: number; valueOffset: number; valueLength: number };
export type Manifest = { value: JsonObject; declarations: Declaration[] };
export type Occurrence = Subject & { location: string; publicRegistry: boolean };
export type Edge = { from: string; to: string; name: string; spec: string };
export type Issue = { from: string; name?: string; reason: string };
export type Graph = {
  importer: string;
  status: 'complete' | 'partial' | 'unavailable';
  occurrences: Map<string, Occurrence>;
  edges: Edge[];
  issues: Issue[];
};
export type Advisory = { id: string; aliases: string[]; summary?: string; score?: number; vector?: string; threat?: { cve: string; context: ThreatContext }[] };
export type AdvisoryCheck = { subject: Subject; advisories: Advisory[]; observedAt: string; source: 'osv' | 'snapshot' };
export type Finding = { occurrence: Occurrence; advisory: Advisory; check: AdvisoryCheck; path: Edge[] };
export type DeclarationResult = { declaration: Declaration; findings: Finding[]; checked: number; unchecked: number; issues: Issue[] };

export function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

export function validPackageName(name: string): boolean {
  return /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i.test(name);
}

export function subjectKey({ name, version }: Subject): string {
  return `${name}@${version}`;
}

export function parseManifest(text: string): Manifest {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { disallowComments: true });
  if (tree?.type !== 'object' || errors.length) throw new Error('The manifest has invalid JSON. Finish editing to refresh findings.');

  const declarations: Declaration[] = [];
  const seenGroups = new Set<string>();
  const value: JsonObject = Object.create(null);
  for (const property of tree.children ?? []) {
    const [key, entry] = property.children ?? [];
    if (!key || !entry || typeof key.value !== 'string') continue;
    const group = groups.find(candidate => candidate === key.value);
    if (!group) {
      value[key.value] = getNodeValue(entry);
      continue;
    }
    if (seenGroups.has(group) || entry.type !== 'object') throw new Error(`The manifest has an ambiguous ${group} block.`);
    seenGroups.add(group);
    const dependencies: JsonObject = Object.create(null);
    value[group] = dependencies;
    for (const dependency of entry.children ?? []) {
      const [name, specifier] = dependency.children ?? [];
      if (name?.type !== 'string' || specifier?.type !== 'string' || Object.hasOwn(dependencies, name.value)) {
        throw new Error(`The manifest has an invalid or duplicate declaration in ${group}.`);
      }
      dependencies[name.value] = specifier.value;
      declarations.push({ group, name: name.value, spec: specifier.value, offset: name.offset, length: name.length, valueOffset: specifier.offset, valueLength: specifier.length });
    }
  }
  return { value, declarations };
}

function dependencyMap(value: unknown): JsonObject | undefined {
  if (value === undefined) return {};
  const object = asObject(value);
  return object && Object.values(object).every(spec => typeof spec === 'string') ? object : undefined;
}

function sameDeclarations(manifest: unknown, lockfile: unknown): boolean {
  const left = dependencyMap(manifest);
  const right = dependencyMap(lockfile);
  return !!left && !!right && Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([name, spec]) => Object.hasOwn(right, name) && right[name] === spec);
}

function workspacePatterns(value: unknown): string[] | undefined {
  const patterns = Array.isArray(value) ? value : asObject(value)?.packages;
  if (!Array.isArray(patterns) || !patterns.every(pattern => typeof pattern === 'string')) return undefined;
  const normalized = patterns.map(pattern => pattern.replace(/^\.\//, '').replace(/\/$/, ''));
  if (!normalized.every(pattern => pattern.split('/').every(part => part === '*' || safeSegment(part)))) return undefined;
  return [...new Set(normalized)].sort();
}

function safeSegment(part: string): boolean {
  return /^[a-z0-9@._~-]+$/i.test(part) && !['.', '..', 'node_modules'].includes(part);
}

function isDeclaredWorkspace(importer: string, root: JsonObject, lockedRoot: JsonObject): boolean {
  const parts = importer.split('/');
  const patterns = workspacePatterns(root.workspaces);
  const lockPatterns = workspacePatterns(lockedRoot.workspaces);
  return !!patterns && !!lockPatterns && parts.every(safeSegment) &&
    JSON.stringify(patterns) === JSON.stringify(lockPatterns) && patterns.some(pattern => {
      const segments = pattern.split('/');
      return segments.length === parts.length && segments.every((segment, i) => segment === '*' || segment === parts[i]);
    });
}

function resolveLocation(packages: JsonObject, from: string, name: string): string | undefined {
  let directory = from;
  for (;;) {
    if (posix.basename(directory) !== 'node_modules') {
      const candidate = posix.join(directory, 'node_modules', name);
      if (Object.hasOwn(packages, candidate)) return candidate;
    }
    if (!directory) return undefined;
    const parent = posix.dirname(directory);
    directory = parent === '.' ? '' : parent;
  }
}

function publicTarball(name: string, version: string, resolved: unknown): boolean {
  if (typeof resolved !== 'string') return false;
  try {
    const url = new URL(resolved);
    const basename = name.split('/').at(-1);
    return url.origin === 'https://registry.npmjs.org' && !url.username && !url.password && !url.search && !url.hash &&
      decodeURIComponent(url.pathname) === `/${name}/-/${basename}-${version}.tgz`;
  } catch {
    return false;
  }
}

export function registrySpec(name: string, spec: string): { name: string; range: string } | undefined {
  let canonical = name;
  let range = spec;
  if (spec.startsWith('npm:')) {
    const alias = spec.slice(4);
    const separator = alias.lastIndexOf('@');
    if (separator <= 0) return undefined;
    canonical = alias.slice(0, separator);
    range = alias.slice(separator + 1);
  }
  return validPackageName(name) && validPackageName(canonical) && range.trim() !== '' && validRange(range)
    ? { name: canonical, range }
    : undefined;
}

export function resolveNpm(manifest: Manifest, input: unknown, importer = '', rootManifest = manifest): Graph {
  const graph: Graph = { importer, status: 'unavailable', occurrences: new Map(), edges: [], issues: [] };
  function unavailable(reason: string): Graph {
    graph.issues.push({ from: importer, reason });
    return graph;
  }

  const lock = asObject(input);
  if (!lock || (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3)) return unavailable('An npm lockfile in format 2 or 3 is required.');
  const packages = asObject(lock.packages);
  const lockedRoot = packages && asObject(packages['']);
  const start = packages && Object.hasOwn(packages, importer) && asObject(packages[importer]);
  if (!packages || !lockedRoot || !start || start.link) return unavailable('The lockfile has no record for this manifest.');
  if (importer && !isDeclaredWorkspace(importer, rootManifest.value, lockedRoot)) return unavailable('The parent manifest and lockfile do not confirm this npm workspace.');
  const overrides = rootManifest.value.overrides;
  if (overrides !== undefined && (!asObject(overrides) || Object.keys(asObject(overrides)!).length)) {
    return unavailable('Projects with npm overrides are outside the current resolver scope.');
  }
  if (['name', 'version'].some(key => start[key] !== undefined && manifest.value[key] !== start[key]) ||
      !groups.every(group => sameDeclarations(manifest.value[group], start[group]))) {
    return unavailable('The manifest and lockfile disagree. Findings will refresh when they match.');
  }

  const queue = [importer];
  const seen = new Set(queue);
  for (const from of queue) {
    const record = asObject(packages[from])!;
    const activeGroups = from === importer ? groups : groups.filter(group => group !== 'devDependencies');
    const maps = new Map(activeGroups.map(group => [group, dependencyMap(record[group])]));
    if ([...maps.values()].some(map => !map)) {
      graph.issues.push({ from, reason: 'Invalid dependency declarations in the lockfile.' });
      continue;
    }
    const optional = maps.get('optionalDependencies')!;
    const peer = maps.get('peerDependencies')!;
    const dependencies = maps.get('dependencies')!;
    const development = maps.get('devDependencies') ?? {};
    for (const name of new Set([...Object.keys(optional), ...Object.keys(peer)])) {
      graph.issues.push({ from, name, reason: 'Optional or peer dependency paths are outside the current resolver scope.' });
    }
    const supported = Object.entries({ ...development, ...dependencies }).sort(([a], [b]) => a.localeCompare(b, 'en'));
    for (const [name, spec] of supported) {
      if (Object.hasOwn(optional, name) || Object.hasOwn(peer, name)) continue;
      if (Object.hasOwn(development, name) && Object.hasOwn(dependencies, name)) {
        graph.issues.push({ from, name, reason: 'This dependency is declared in both production and development groups.' });
        continue;
      }
      const coordinate = registrySpec(name, spec as string);
      const location = coordinate && resolveLocation(packages, from, name);
      const target = location && asObject(packages[location]);
      if (!coordinate || !location || !target) {
        graph.issues.push({ from, name, reason: coordinate ? 'No matching lockfile location.' : 'Unsupported dependency specifier.' });
        continue;
      }
      const version = target.version;
      if (target.link || target.inBundle || target.extraneous || target.optional || target.devOptional ||
          (from === importer && Object.hasOwn(dependencies, name) && target.dev) ||
          ['os', 'cpu', 'libc'].some(key => target[key] !== undefined) ||
          (target.name !== undefined && target.name !== coordinate.name) ||
          (coordinate.name !== name && target.name !== coordinate.name) ||
          typeof version !== 'string' || !valid(version) || !satisfies(version, coordinate.range)) {
        graph.issues.push({ from, name, reason: 'The locked version or dependency placement is unsupported or inconsistent.' });
        continue;
      }
      graph.edges.push({ from, to: location, name, spec: spec as string });
      if (!seen.has(location)) {
        seen.add(location);
        queue.push(location);
        graph.occurrences.set(location, { name: coordinate.name, version, location, publicRegistry: publicTarball(coordinate.name, version, target.resolved) });
      }
    }
  }
  graph.status = graph.issues.length ? 'partial' : 'complete';
  return graph;
}

export function publicSubjects(graph: Graph): Subject[] {
  const subjects = new Map<string, Subject>();
  for (const { name, version, publicRegistry } of graph.occurrences.values()) {
    if (publicRegistry) subjects.set(subjectKey({ name, version }), { name, version });
  }
  return [...subjects.values()];
}

export function severity(score?: number): string {
  if (score === undefined) return 'Unscored';
  if (score >= 9) return 'Critical';
  if (score >= 7) return 'High';
  if (score >= 4) return 'Medium';
  return score > 0 ? 'Low' : 'None';
}

export function analyze(manifest: Manifest, graph: Graph, checks: ReadonlyMap<string, AdvisoryCheck>): DeclarationResult[] {
  const outgoing = new Map<string, Edge[]>();
  const issuesByLocation = new Map<string, Issue[]>();
  for (const edge of graph.edges) {
    const edges = outgoing.get(edge.from) ?? [];
    edges.push(edge);
    outgoing.set(edge.from, edges);
  }
  for (const issue of graph.issues) {
    const issues = issuesByLocation.get(issue.from) ?? [];
    issues.push(issue);
    issuesByLocation.set(issue.from, issues);
  }
  const direct = new Map((outgoing.get(graph.importer) ?? []).map(edge => [edge.name, edge]));
  return manifest.declarations.map(declaration => {
    const issues = (issuesByLocation.get(graph.importer) ?? []).filter(issue => !issue.name || issue.name === declaration.name);
    const result: DeclarationResult = { declaration, findings: [], checked: 0, unchecked: 0, issues };
    const initial = direct.get(declaration.name);
    if (!initial) return result;
    const queue = [initial];
    const predecessors = new Map<string, Edge>([[initial.to, initial]]);
    for (const edge of queue) {
      const occurrence = graph.occurrences.get(edge.to)!;
      const check = occurrence.publicRegistry ? checks.get(subjectKey(occurrence)) : undefined;
      if (check) {
        result.checked++;
        if (check.advisories.length) {
          const path = [edge];
          for (let location = edge.from; location !== graph.importer;) {
            const predecessor = predecessors.get(location)!;
            path.push(predecessor);
            location = predecessor.from;
          }
          path.reverse();
          for (const advisory of check.advisories) result.findings.push({ occurrence, advisory, check, path });
        }
      } else {
        result.unchecked++;
      }
      issues.push(...(issuesByLocation.get(edge.to) ?? []));
      for (const next of outgoing.get(edge.to) ?? []) {
        if (predecessors.has(next.to)) continue;
        predecessors.set(next.to, next);
        queue.push(next);
      }
    }
    result.findings.sort((a, b) => (b.advisory.score ?? -1) - (a.advisory.score ?? -1) || a.path.length - b.path.length || a.advisory.id.localeCompare(b.advisory.id, 'en'));
    return result;
  });
}
