import type { DeclarationResult, Edge, Graph } from './engine';

export type PathNode = { id: string; label: string; kind: 'root' | 'package' | 'finding'; location?: string; findings: string[] };
export type PathModel = { title: string; scope: string; omitted: number; nodes: PathNode[]; edges: { source: string; target: string; highlighted: boolean }[] };
const nodeLimit = 100;

export function buildPathModel(graph: Graph, rows: DeclarationResult[]): PathModel {
  const idFor = (location: string) => `node:${location}`;
  const findings = new Map<string, Set<string>>();
  for (const row of rows) {
    for (const finding of row.findings) {
      const labels = findings.get(finding.occurrence.location) ?? new Set<string>();
      const { id, score } = finding.advisory;
      labels.add(score === undefined ? `${id} (unscored)` : `${id} (CVSS ${score.toFixed(1)})`);
      findings.set(finding.occurrence.location, labels);
    }
  }

  const title = graph.importer || 'Workspace root';
  const nodes = new Map<string, PathNode>([[graph.importer, { id: idFor(graph.importer), label: title, kind: 'root', findings: [] }]]);
  const highlighted = new Set<string>();
  const edgeKey = (edge: Edge) => JSON.stringify([edge.from, edge.to]);
  function addNode(location: string): boolean {
    if (nodes.has(location)) return true;
    const occurrence = graph.occurrences.get(location);
    if (!occurrence || nodes.size > nodeLimit) return false;
    const labels = [...(findings.get(location) ?? [])];
    nodes.set(location, { id: idFor(location), label: `${occurrence.name}@${occurrence.version}`, kind: labels.length ? 'finding' : 'package', location, findings: labels });
    return true;
  }

  for (const row of rows) {
    for (const { path } of row.findings) {
      // Keep a finding's entire path together when the display budget is reached.
      const newLocations = new Set(path.map(edge => edge.to).filter(location => !nodes.has(location)));
      if (nodes.size + newLocations.size > nodeLimit + 1) continue;
      for (const edge of path) {
        addNode(edge.to);
        highlighted.add(edgeKey(edge));
      }
    }
  }
  // The resolver emits edges in breadth-first traversal order. Retain a connected view.
  for (const edge of graph.edges) if (nodes.has(edge.from)) addNode(edge.to);

  const edges = new Map<string, PathModel['edges'][number]>();
  for (const edge of graph.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    const key = edgeKey(edge);
    edges.set(key, { source: idFor(edge.from), target: idFor(edge.to), highlighted: highlighted.has(key) });
  }
  return {
    title, scope: graph.status,
    omitted: graph.occurrences.size - nodes.size + 1,
    nodes: [...nodes.values()], edges: [...edges.values()],
  };
}
