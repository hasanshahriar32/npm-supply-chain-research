import { severity, subjectKey, type AdvisoryCheck, type DeclarationResult, type Edge, type Graph, type Occurrence } from './engine';

export type CautionKind = 'kev' | 'advisory' | 'script' | 'deprecated' | 'hub' | 'override' | 'deep' | 'private' | 'unchecked';

export type NodeCaution = {
  kind: CautionKind;
  badge: string;
  title: string;
  guidance: string;
};

export type PathNode = {
  id: string;
  label: string;
  name: string;
  version?: string;
  kind: 'root' | 'package' | 'finding';
  status: 'root' | 'finding' | 'clean' | 'unchecked' | 'private';
  depth: number;
  maxScore?: number;
  inDegree: number;
  downstreamCount: number;
  hasInstallScript: boolean;
  deprecated?: string;
  isHub: boolean;
  priority: number;
  location?: string;
  findings: string[];
  introducers: string[];
  paths: string[][];
  overriddenFrom?: string[];
  cautions: NodeCaution[];
};

export type PathEdge = {
  source: string;
  target: string;
  label: string;
  highlighted: boolean;
  overridden?: boolean;
};

export type PathModel = {
  title: string;
  scope: string;
  totalOccurrences: number;
  checkedCount: number;
  uncheckedCount: number;
  findingCount: number;
  hasCveFindings: boolean;
  installScriptCount: number;
  deprecatedCount: number;
  sharedHubCount: number;
  issueSummary: string[];
  omitted: number;
  nodes: PathNode[];
  edges: PathEdge[];
};

const nodeLimit = 140;

function summarizeIssues(graph: Graph): string[] {
  const counts = new Map<string, number>();
  for (const issue of graph.issues) counts.set(issue.reason, (counts.get(issue.reason) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'en'))
    .map(([reason, count]) => `${count}× ${reason}`);
}

function buildCautions(
  occurrence: Occurrence,
  depth: number,
  introducers: string[],
  inDegree: number,
  downstreamCount: number,
  findingLabels: string[],
  maxScore: number | undefined,
  hasKev: boolean,
  maxEpss: number | undefined,
  overriddenFrom: string[] | undefined,
  check: AdvisoryCheck | undefined,
): NodeCaution[] {
  const cautions: NodeCaution[] = [];
  if (hasKev) {
    cautions.push({
      kind: 'kev',
      badge: 'CISA KEV',
      title: 'Actively exploited vulnerability in CISA KEV',
      guidance: introducers.length > 1
        ? `Prioritize upgrading immediately. Reached through ${introducers.length} direct dependencies (${introducers.join(', ')}), so updating only one may leave it in your lockfile.`
        : 'Prioritize upgrading immediately and verify with your updated lockfile.',
    });
  }
  if (findingLabels.length) {
    const scoreText = maxScore !== undefined ? `${severity(maxScore)} ${maxScore.toFixed(1)}` : 'Unscored advisory';
    const epssNote = maxEpss !== undefined ? ` Peak 30-day EPSS estimate: ${(maxEpss * 100).toFixed(1)}%.` : '';
    cautions.push({
      kind: 'advisory',
      badge: scoreText,
      title: `${findingLabels.length} known advisor${findingLabels.length === 1 ? 'y' : 'ies'} matched this locked version`,
      guidance: `${introducers.length > 1 ? `Shared by ${introducers.length} direct dependencies — verify every route clears after upgrading.` : 'Use Review Dependency Upgrade to inspect fixed versions and verify the updated lockfile.'}${epssNote}`,
    });
  }
  if (occurrence.hasInstallScript) {
    cautions.push({
      kind: 'script',
      badge: 'Install script',
      title: 'Executes lifecycle scripts during npm install',
      guidance: 'Runs preinstall/install/postinstall code on developer and CI machines. Pin exact versions, inspect lockfile changes on every update, and run CI with --ignore-scripts where possible.',
    });
  }
  if (occurrence.deprecated) {
    cautions.push({
      kind: 'deprecated',
      badge: 'Deprecated',
      title: `Deprecated upstream: ${occurrence.deprecated}`,
      guidance: 'Deprecated packages rarely receive security patches. Plan migration to an actively maintained replacement before future advisories go unfixed.',
    });
  }
  if (introducers.length >= 2) {
    cautions.push({
      kind: 'hub',
      badge: `Hub ×${introducers.length}`,
      title: `Shared dependency bottleneck (${introducers.length} direct dependencies, ${inDegree} incoming edges)`,
      guidance: `A future compromise or vulnerability here ripples across ${introducers.length} independent manifest branches (${introducers.slice(0, 4).join(', ')}${introducers.length > 4 ? ', …' : ''}). Removing one parent does not remove this package.`,
    });
  }
  if (overriddenFrom?.length) {
    cautions.push({
      kind: 'override',
      badge: 'Override',
      title: `Version governed by npm override (${overriddenFrom.join('; ')})`,
      guidance: 'Future upstream updates will stay pinned to your override rule until you remove or update it in root package.json.',
    });
  }
  if (depth >= 3) {
    cautions.push({
      kind: 'deep',
      badge: `Depth ${depth}`,
      title: `Deep transitive dependency (depth ${depth}${downstreamCount ? `, pulls in ${downstreamCount} transitive packages` : ''})`,
      guidance: 'Hidden outside your direct package.json view. Monitor lockfile diffs when updating parent dependencies.',
    });
  }
  if (!occurrence.publicRegistry) {
    cautions.push({
      kind: 'private',
      badge: 'Non-public',
      title: 'Non-public or custom tarball URL',
      guidance: 'Omitted from public OSV lookups. Verify provenance and updates internally.',
    });
  } else if (!check) {
    cautions.push({
      kind: 'unchecked',
      badge: 'Unchecked',
      title: 'Not yet checked against OSV advisories',
      guidance: 'Run Check with OSV to verify whether this exact locked version has known vulnerabilities.',
    });
  }
  return cautions;
}

function cautionPriority(
  findingLabels: string[],
  maxScore: number | undefined,
  hasKev: boolean,
  occurrence: Occurrence,
  introducers: string[],
  depth: number,
  check: AdvisoryCheck | undefined,
): number {
  let score = 0;
  if (hasKev) score += 10_000;
  if (findingLabels.length) score += 4_000 + Math.round((maxScore ?? 5) * 100);
  if (occurrence.hasInstallScript) score += 1_500;
  if (occurrence.deprecated) score += 900;
  if (introducers.length >= 2) score += 300 + introducers.length * 40;
  if (!occurrence.publicRegistry) score += 120;
  if (depth >= 3) score += 60 + depth * 10;
  if (!check) score += 25;
  return score;
}

export function buildPathModel(
  graph: Graph,
  rows: DeclarationResult[],
  checks: ReadonlyMap<string, AdvisoryCheck> = new Map(),
  projectTitle?: string,
): PathModel {
  const idFor = (location: string) => `node:${location}`;
  const findings = new Map<string, Set<string>>();
  const maxScores = new Map<string, number>();
  const kevSet = new Set<string>();
  const maxEpssMap = new Map<string, number>();
  const introducersByLocation = new Map<string, Set<string>>();
  const pathsByLocation = new Map<string, string[][]>();
  let hasCveFindings = false;

  for (const row of rows) {
    for (const finding of row.findings) {
      const loc = finding.occurrence.location;
      const labels = findings.get(loc) ?? new Set<string>();
      const { id, score, aliases, threat } = finding.advisory;
      if ([id, ...aliases].some(value => /^CVE-\d{4}-\d{4,12}$/.test(value))) hasCveFindings = true;
      labels.add(score === undefined ? `${id} (unscored)` : `${id} (${severity(score)} ${score.toFixed(1)})`);
      findings.set(loc, labels);
      if (score !== undefined) maxScores.set(loc, Math.max(maxScores.get(loc) ?? -1, score));
      for (const signal of threat ?? []) {
        if (signal.context.kev) kevSet.add(loc);
        if (signal.context.epss) maxEpssMap.set(loc, Math.max(maxEpssMap.get(loc) ?? 0, signal.context.epss.probability));
      }

      const introducers = introducersByLocation.get(loc) ?? new Set<string>();
      introducers.add(row.declaration.name);
      introducersByLocation.set(loc, introducers);

      const nodePath = [idFor(graph.importer), ...finding.path.map(edge => idFor(edge.to))];
      const savedPaths = pathsByLocation.get(loc) ?? [];
      if (savedPaths.length < 6 && !savedPaths.some(existing => existing.join('\0') === nodePath.join('\0'))) {
        savedPaths.push(nodePath);
        pathsByLocation.set(loc, savedPaths);
      }
    }
  }

  // Compute BFS depth, incoming edges, direct introducers, and shortest paths across the entire graph.
  const depthByLocation = new Map<string, number>([[graph.importer, 0]]);
  const parentEdge = new Map<string, Edge>();
  const directOf = new Map<string, Set<string>>();
  const inDegreeMap = new Map<string, number>();
  const overriddenByLocation = new Map<string, Set<string>>();
  const outgoing = new Map<string, Edge[]>();

  for (const edge of graph.edges) {
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
    inDegreeMap.set(edge.to, (inDegreeMap.get(edge.to) ?? 0) + 1);
    if (edge.overriddenFrom) {
      const overrides = overriddenByLocation.get(edge.to) ?? new Set<string>();
      overrides.add(`${edge.name}: ${edge.overriddenFrom} → ${edge.spec}`);
      overriddenByLocation.set(edge.to, overrides);
    }
  }

  const bfs: string[] = [graph.importer];
  for (let i = 0; i < bfs.length; i++) {
    const current = bfs[i];
    const currentDepth = depthByLocation.get(current)!;
    for (const edge of outgoing.get(current) ?? []) {
      const rootDirect = current === graph.importer ? [edge.name] : [...(directOf.get(current) ?? [])];
      const set = directOf.get(edge.to) ?? new Set<string>();
      for (const name of rootDirect) set.add(name);
      directOf.set(edge.to, set);
      if (!depthByLocation.has(edge.to)) {
        depthByLocation.set(edge.to, currentDepth + 1);
        parentEdge.set(edge.to, edge);
        bfs.push(edge.to);
      }
    }
  }

  function countDownstream(start: string): number {
    const visited = new Set<string>([start]);
    const queue = [start];
    for (let i = 0; i < queue.length; i++) {
      for (const edge of outgoing.get(queue[i]) ?? []) {
        if (!visited.has(edge.to)) {
          visited.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    return visited.size - 1;
  }

  function shortestPathLocations(location: string): string[] {
    const chain: string[] = [location];
    const visited = new Set<string>([location]);
    let cursor = location;
    while (cursor !== graph.importer) {
      const edge = parentEdge.get(cursor);
      if (!edge || visited.has(edge.from)) break;
      visited.add(edge.from);
      chain.push(edge.from);
      cursor = edge.from;
    }
    return chain.reverse();
  }

  // Score all occurrences across the whole graph so priority items are never hidden behind alphabetical direct deps.
  let checkedCount = 0;
  let uncheckedCount = 0;
  let installScriptCount = 0;
  let deprecatedCount = 0;
  let sharedHubCount = 0;
  const distinctFindings = new Set<string>();

  type ComputedOccurrence = {
    location: string;
    occurrence: Occurrence;
    depth: number;
    inDegree: number;
    downstreamCount: number;
    introducers: string[];
    findingLabels: string[];
    maxScore?: number;
    cautions: NodeCaution[];
    priority: number;
    check?: AdvisoryCheck;
    overriddenFrom?: string[];
  };

  const computed = new Map<string, ComputedOccurrence>();
  for (const [location, occurrence] of graph.occurrences) {
    const check = occurrence.publicRegistry ? checks.get(subjectKey(occurrence)) : undefined;
    if (check) {
      checkedCount++;
      for (const advisory of check.advisories) distinctFindings.add(`${location}:${advisory.id}`);
    } else {
      uncheckedCount++;
    }
    if (occurrence.hasInstallScript) installScriptCount++;
    if (occurrence.deprecated) deprecatedCount++;

    const depth = depthByLocation.get(location) ?? 1;
    const inDegree = inDegreeMap.get(location) ?? 1;
    const introducers = [...(introducersByLocation.get(location) ?? directOf.get(location) ?? [])].sort();
    if (introducers.length >= 2) sharedHubCount++;
    const downstreamCount = (outgoing.get(location)?.length ?? 0) > 0 ? countDownstream(location) : 0;
    const findingLabels = [...(findings.get(location) ?? [])];
    const maxScore = maxScores.get(location);
    const hasKev = kevSet.has(location);
    const maxEpss = maxEpssMap.get(location);
    const overriddenFrom = overriddenByLocation.has(location) ? [...overriddenByLocation.get(location)!].sort() : undefined;
    const cautions = buildCautions(
      occurrence,
      depth,
      introducers,
      inDegree,
      downstreamCount,
      findingLabels,
      maxScore,
      hasKev,
      maxEpss,
      overriddenFrom,
      check,
    );
    const priority = cautionPriority(findingLabels, maxScore, hasKev, occurrence, introducers, depth, check);
    computed.set(location, {
      location,
      occurrence,
      depth,
      inDegree,
      downstreamCount,
      introducers,
      findingLabels,
      maxScore,
      cautions,
      priority,
      check,
      overriddenFrom,
    });
  }

  const title = projectTitle || graph.importer || 'Workspace root';
  const nodes = new Map<string, PathNode>([[graph.importer, {
    id: idFor(graph.importer),
    label: title,
    name: title,
    kind: 'root',
    status: 'root',
    depth: 0,
    inDegree: 0,
    downstreamCount: graph.occurrences.size,
    hasInstallScript: false,
    isHub: false,
    priority: 99_999,
    findings: [],
    introducers: [],
    paths: [],
    cautions: [],
  }]]);
  const highlighted = new Set<string>();
  const edgeKey = (edge: Edge) => JSON.stringify([edge.from, edge.to]);

  function addNode(location: string): boolean {
    if (nodes.has(location)) return true;
    const info = computed.get(location);
    if (!info || nodes.size > nodeLimit) return false;
    const { occurrence, depth, inDegree, downstreamCount, introducers, findingLabels, maxScore, cautions, priority, check, overriddenFrom } = info;
    const hasFindings = findingLabels.length > 0;
    const status: PathNode['status'] = hasFindings
      ? 'finding'
      : !occurrence.publicRegistry
        ? 'private'
        : check
          ? 'clean'
          : 'unchecked';
    const paths = pathsByLocation.get(location) ?? [shortestPathLocations(location).map(idFor)];
    nodes.set(location, {
      id: idFor(location),
      label: `${occurrence.name}@${occurrence.version}`,
      name: occurrence.name,
      version: occurrence.version,
      kind: hasFindings ? 'finding' : 'package',
      status,
      depth,
      maxScore,
      inDegree,
      downstreamCount,
      hasInstallScript: !!occurrence.hasInstallScript,
      deprecated: occurrence.deprecated,
      isHub: introducers.length >= 2,
      priority,
      location,
      findings: findingLabels,
      introducers,
      paths,
      overriddenFrom,
      cautions,
    });
    return true;
  }

  function addChain(locations: string[]): boolean {
    const newLocations = locations.filter(loc => loc !== graph.importer && !nodes.has(loc));
    if (nodes.size + newLocations.length > nodeLimit + 1) return false;
    for (const loc of locations) if (loc !== graph.importer) addNode(loc);
    return true;
  }

  for (const row of rows) {
    for (const { path } of row.findings) {
      if (!addChain(path.map(edge => edge.to))) continue;
      for (const edge of path) highlighted.add(edgeKey(edge));
    }
  }

  // Prioritize install scripts, deprecated packages, and shared multi-introducer hubs with their root paths.
  const prioritized = [...computed.values()]
    .filter(item => item.priority >= 300)
    .sort((a, b) => b.priority - a.priority || a.location.localeCompare(b.location, 'en'));
  for (const item of prioritized) {
    if (nodes.size > nodeLimit) break;
    addChain(shortestPathLocations(item.location));
  }

  // Fill remaining budget in breadth-first order from root so connected context is shown.
  for (const edge of graph.edges) if (nodes.has(edge.from)) addNode(edge.to);

  const edges = new Map<string, PathEdge>();
  for (const edge of graph.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    const key = edgeKey(edge);
    edges.set(key, {
      source: idFor(edge.from),
      target: idFor(edge.to),
      label: edge.overriddenFrom ? `${edge.spec} (override)` : edge.spec,
      highlighted: highlighted.has(key),
      overridden: !!edge.overriddenFrom,
    });
  }

  return {
    title,
    scope: graph.status,
    totalOccurrences: graph.occurrences.size,
    checkedCount,
    uncheckedCount,
    findingCount: distinctFindings.size,
    hasCveFindings,
    installScriptCount,
    deprecatedCount,
    sharedHubCount,
    issueSummary: summarizeIssues(graph),
    omitted: graph.occurrences.size - nodes.size + 1,
    nodes: [...nodes.values()],
    edges: [...edges.values()],
  };
}
