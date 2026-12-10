import { parseTree, getNodeValue, type ParseError } from 'jsonc-parser';
import { posix } from 'node:path';
import { intersects, satisfies, valid, validRange } from 'semver';
import type { ThreatContext } from './threat-context';

export const groups = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
type Group = typeof groups[number];
export type JsonObject = Record<string, unknown>;
export type Subject = { name: string; version: string };
export type Declaration = { group: Group; name: string; spec: string; offset: number; length: number; valueOffset: number; valueLength: number };
export type Manifest = { value: JsonObject; declarations: Declaration[] };
export type Occurrence = Subject & { location: string; publicRegistry: boolean; hasInstallScript?: boolean; deprecated?: string };
export type Edge = { from: string; to: string; name: string; spec: string; overriddenFrom?: string };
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
    const afterScope = alias.startsWith('@') ? alias.indexOf('/') : 0;
    if (alias.startsWith('@') && afterScope <= 1) return undefined;
    const separator = alias.indexOf('@', afterScope + 1);
    canonical = separator === -1 ? alias : alias.slice(0, separator);
    range = separator === -1 ? '*' : alias.slice(separator + 1);
  }
  return validPackageName(name) && validPackageName(canonical) && range.trim() !== '' && validRange(range)
    ? { name: canonical, range }
    : undefined;
}

type OverrideNode = {
  id: number;
  parent?: OverrideNode;
  name: string;
  key: string;
  keySpec: string;
  value: string;
  children: Map<string, OverrideNode>;
};

function splitOverrideKey(key: string): { name: string; keySpec: string } | undefined {
  const afterScope = key.startsWith('@') ? key.indexOf('/') : 0;
  if (key.startsWith('@') && afterScope <= 1) return undefined;
  const separator = key.indexOf('@', afterScope + 1);
  const name = separator === -1 ? key : key.slice(0, separator);
  const rawSpec = separator === -1 ? '*' : key.slice(separator + 1);
  if (!validPackageName(name)) return undefined;
  const keySpec = rawSpec === '' ? '*' : rawSpec;
  if (keySpec !== '*' && !validRange(keySpec)) return undefined;
  return { name, keySpec };
}

function validOverrideValue(name: string, value: string): boolean {
  if (value === '*') return true;
  if (value.startsWith('$')) return validPackageName(value.slice(1));
  return registrySpec(name, value) !== undefined;
}

function parseOverrides(raw: unknown): { ok: true; root?: OverrideNode } | { ok: false } {
  if (raw === undefined) return { ok: true, root: undefined };
  const object = asObject(raw);
  if (!object) return { ok: false };
  if (!Object.keys(object).length) return { ok: true, root: undefined };
  let nextId = 0;
  function build(entry: unknown, key: string, parent?: OverrideNode): OverrideNode | undefined {
    let parsedKey = { name: '', keySpec: '*' };
    if (parent) {
      const split = splitOverrideKey(key);
      if (!split) return undefined;
      parsedKey = split;
    }
    let value = parsedKey.keySpec;
    let childrenEntries: [string, unknown][] = [];
    if (typeof entry === 'string') {
      if (!parent) return undefined;
      value = entry === '' ? '*' : entry;
    } else {
      const map = asObject(entry);
      if (!map) return undefined;
      if (Object.hasOwn(map, '.')) {
        if (!parent || typeof map['.'] !== 'string') return undefined;
        value = map['.'] === '' ? '*' : map['.'];
      }
      childrenEntries = Object.entries(map).filter(([childKey]) => childKey !== '.');
    }
    if (parent && !validOverrideValue(parsedKey.name, value)) return undefined;
    const node: OverrideNode = { id: nextId++, parent, name: parsedKey.name, key, keySpec: parsedKey.keySpec, value, children: new Map() };
    for (const [childKey, childRaw] of childrenEntries) {
      const child = build(childRaw, childKey, node);
      if (!child) return undefined;
      node.children.set(child.key, child);
    }
    return node;
  }
  const root = build(object, '');
  return root ? { ok: true, root } : { ok: false };
}

function overrideRuleset(node: OverrideNode): Map<string, OverrideNode> {
  const rules = new Map<string, OverrideNode>();
  for (let current: OverrideNode | undefined = node; current; current = current.parent) {
    for (const child of current.children.values()) if (!rules.has(child.key)) rules.set(child.key, child);
    if (current.parent && !rules.has(current.key)) rules.set(current.key, current);
  }
  return rules;
}

function matchOverrideRule(node: OverrideNode, name: string, nominalCoord?: { name: string; range: string }): OverrideNode {
  for (const rule of overrideRuleset(node).values()) {
    if (rule.name !== name) continue;
    if (rule.keySpec === '*') return rule;
    if (nominalCoord && intersects(nominalCoord.range, rule.keySpec)) return rule;
  }
  return node;
}

function isOverrideAncestor(ancestor: OverrideNode, descendant: OverrideNode): boolean {
  for (let current: OverrideNode | undefined = descendant; current; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}

function haveConflictingOverrides(first: OverrideNode, second: OverrideNode): boolean {
  const leftRules = overrideRuleset(first);
  const rightRules = overrideRuleset(second);
  for (const [key, left] of leftRules) {
    const right = rightRules.get(key);
    if (!right || left === right) continue;
    if (left.value === '*' || right.value === '*' || left.value.startsWith('$') || right.value.startsWith('$')) continue;
    const leftSpec = registrySpec(left.name, left.value);
    const rightSpec = registrySpec(right.name, right.value);
    if (leftSpec && rightSpec && (leftSpec.name !== rightSpec.name || !intersects(leftSpec.range, rightSpec.range))) return true;
  }
  return false;
}

function mergeOverrideSet(first: OverrideNode, second: OverrideNode): OverrideNode | undefined {
  if (isOverrideAncestor(first, second)) return second;
  if (isOverrideAncestor(second, first)) return first;
  if (haveConflictingOverrides(first, second)) return undefined;
  const firstAncestors = new Set<OverrideNode>();
  for (let current: OverrideNode | undefined = first; current; current = current.parent) firstAncestors.add(current);
  for (let current: OverrideNode | undefined = second; current; current = current.parent) {
    if (firstAncestors.has(current)) return current;
  }
  return undefined;
}

function resolveOverrideRef(ref: string, rootValue: JsonObject, fromRecord: JsonObject): string | undefined {
  for (const source of [rootValue, fromRecord]) {
    for (const group of ['devDependencies', 'optionalDependencies', 'dependencies', 'peerDependencies'] as const) {
      const map = dependencyMap(source[group]);
      if (map && Object.hasOwn(map, ref)) return map[ref] as string;
    }
  }
  return undefined;
}

function buildOccurrence(name: string, version: string, location: string, target: JsonObject): Occurrence {
  const occurrence: Occurrence = { name, version, location, publicRegistry: publicTarball(name, version, target.resolved) };
  if (target.hasInstallScript === true) occurrence.hasInstallScript = true;
  if (typeof target.deprecated === 'string' && target.deprecated.trim()) occurrence.deprecated = target.deprecated.trim().slice(0, 240);
  return occurrence;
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
  const parsedOverrides = parseOverrides(rootManifest.value.overrides);
  if (!parsedOverrides.ok) return unavailable('Projects with unsupported npm overrides are outside the current resolver scope.');
  if (['name', 'version'].some(key => start[key] !== undefined && manifest.value[key] !== start[key]) ||
      !groups.every(group => sameDeclarations(manifest.value[group], start[group]))) {
    return unavailable('The manifest and lockfile disagree. Findings will refresh when they match.');
  }

  const rootOverrideSet = parsedOverrides.root;
  const edgeByKey = new Map<string, Edge>();
  const edgeIssues = new Map<string, Issue>();
  const generalIssues = new Map<string, Issue>();
  const nodeState = new Map<string, { isProd: boolean; overrideSet?: OverrideNode }>([[importer, { isProd: true, overrideSet: rootOverrideSet }]]);
  const queue: string[] = [importer];
  const queued = new Set<string>(queue);

  function addGeneralIssue(from: string, reason: string, name?: string): void {
    const key = `${from}\0${name ?? ''}\0${reason}`;
    if (!generalIssues.has(key)) generalIssues.set(key, name ? { from, name, reason } : { from, reason });
  }

  for (let index = 0; index < queue.length; index++) {
    const from = queue[index];
    queued.delete(from);
    const { isProd: fromIsProd, overrideSet } = nodeState.get(from)!;
    const record = asObject(packages[from])!;
    const activeGroups = from === importer ? groups : groups.filter(group => group !== 'devDependencies');
    const maps = new Map(activeGroups.map(group => [group, dependencyMap(record[group])]));
    if ([...maps.values()].some(map => !map)) {
      addGeneralIssue(from, 'Invalid dependency declarations in the lockfile.');
      continue;
    }
    const optional = maps.get('optionalDependencies')!;
    const peer = maps.get('peerDependencies')!;
    const dependencies = maps.get('dependencies')!;
    const development = maps.get('devDependencies') ?? {};
    for (const name of new Set([...Object.keys(optional), ...Object.keys(peer)])) {
      addGeneralIssue(from, 'Optional or peer dependency paths are outside the current resolver scope.', name);
    }
    const supported = Object.entries({ ...development, ...dependencies }).sort(([a], [b]) => a.localeCompare(b, 'en'));
    for (const [name, spec] of supported) {
      if (Object.hasOwn(optional, name) || Object.hasOwn(peer, name)) continue;
      const issueKey = `${from}\0${name}`;
      if (Object.hasOwn(development, name) && Object.hasOwn(dependencies, name)) {
        edgeIssues.set(issueKey, { from, name, reason: 'This dependency is declared in both production and development groups.' });
        continue;
      }
      const nominalSpec = spec as string;
      const nominalCoord = registrySpec(name, nominalSpec);
      const location = nominalCoord && resolveLocation(packages, from, name);
      const target = location && asObject(packages[location]);
      if (!nominalCoord || !location || !target) {
        edgeIssues.set(issueKey, { from, name, reason: nominalCoord ? 'No matching lockfile location.' : 'Unsupported dependency specifier.' });
        continue;
      }

      const edgeIsProd = from === importer ? Object.hasOwn(dependencies, name) : fromIsProd;
      const matchedRule = overrideSet ? matchOverrideRule(overrideSet, name, nominalCoord) : undefined;
      const ruleApplies = !!matchedRule && matchedRule.parent !== undefined && matchedRule.name === name && matchedRule.value !== '*' && !target.inBundle;
      let effectiveSpec = nominalSpec;
      let effectiveCoord = nominalCoord;
      if (ruleApplies) {
        const resolvedOverride = matchedRule.value.startsWith('$')
          ? resolveOverrideRef(matchedRule.value.slice(1), rootManifest.value, record)
          : matchedRule.value;
        const parsedOverride = resolvedOverride !== undefined ? registrySpec(name, resolvedOverride) : undefined;
        if (!parsedOverride) {
          edgeIssues.set(issueKey, { from, name, reason: 'Unresolvable or unsupported npm override specifier.' });
          continue;
        }
        if (from === '' && !matchedRule.value.startsWith('$') && resolvedOverride !== nominalSpec) {
          edgeIssues.set(issueKey, { from, name, reason: 'Override conflicts with a direct root dependency.' });
          continue;
        }
        effectiveSpec = resolvedOverride!;
        effectiveCoord = parsedOverride;
      }

      const version = target.version;
      const badScope = target.link || target.inBundle || target.extraneous || target.optional ||
        (edgeIsProd && (target.dev || target.devOptional)) ||
        ['os', 'cpu', 'libc'].some(key => target[key] !== undefined);
      const matchesEffective = typeof version === 'string' && valid(version) &&
        (target.name === undefined || target.name === effectiveCoord.name) &&
        (effectiveCoord.name === name || target.name === effectiveCoord.name) &&
        satisfies(version, effectiveCoord.range);
      const matchesNonOverriddenBranch = ruleApplies && matchedRule.keySpec !== '*' && typeof version === 'string' && valid(version) &&
        (target.name === undefined || target.name === nominalCoord.name) &&
        (nominalCoord.name === name || target.name === nominalCoord.name) &&
        satisfies(version, nominalCoord.range) && !satisfies(version, matchedRule.keySpec);

      if (badScope || typeof version !== 'string' || !valid(version) || (!matchesEffective && !matchesNonOverriddenBranch)) {
        edgeIssues.set(issueKey, { from, name, reason: 'The locked version or dependency placement is unsupported or inconsistent.' });
        continue;
      }

      edgeIssues.delete(issueKey);
      const activeCoord = matchesEffective ? effectiveCoord : nominalCoord;
      const activeSpec = matchesEffective ? effectiveSpec : nominalSpec;
      const edge: Edge = activeSpec !== nominalSpec
        ? { from, to: location, name, spec: activeSpec, overriddenFrom: nominalSpec }
        : { from, to: location, name, spec: activeSpec };
      edgeByKey.set(`${from}\0${location}\0${name}`, edge);

      const nextOverrideSet = matchedRule ?? overrideSet;
      const existing = nodeState.get(location);
      if (!existing) {
        nodeState.set(location, { isProd: edgeIsProd, overrideSet: nextOverrideSet });
        graph.occurrences.set(location, buildOccurrence(activeCoord.name, version, location, target));
        queue.push(location);
        queued.add(location);
      } else {
        if (graph.occurrences.get(location)?.name !== activeCoord.name) {
          graph.occurrences.set(location, buildOccurrence(activeCoord.name, version, location, target));
        }
        let shouldRevisit = false;
        let updatedProd = existing.isProd;
        let updatedOverride = existing.overrideSet;
        if (edgeIsProd && !existing.isProd) {
          updatedProd = true;
          shouldRevisit = true;
        }
        if (existing.overrideSet && nextOverrideSet && existing.overrideSet !== nextOverrideSet) {
          const merged = mergeOverrideSet(existing.overrideSet, nextOverrideSet);
          if (!merged) {
            const targetHasDeps = groups.some(group => {
              const map = dependencyMap(target[group]);
              return map && Object.keys(map).length > 0;
            });
            if (targetHasDeps) {
              addGeneralIssue(location, 'Conflicting npm overrides on shared dependency.');
            }
          } else if (merged !== existing.overrideSet) {
            updatedOverride = merged;
            shouldRevisit = true;
          }
        }
        if (shouldRevisit) {
          nodeState.set(location, { isProd: updatedProd, overrideSet: updatedOverride });
          if (!queued.has(location)) {
            queue.push(location);
            queued.add(location);
          }
        }
      }
    }
  }
  graph.edges = [...edgeByKey.values()];
  graph.issues = [...generalIssues.values(), ...edgeIssues.values()];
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
