import cytoscape, { type Core } from 'cytoscape';
import type { PathEdge, PathModel, PathNode } from './path-model';
import './path-view.css';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const vscode = acquireVsCodeApi();

const graph = document.querySelector<HTMLElement>('#graph')!;
const projectEl = document.querySelector<HTMLElement>('#project')!;
const statsEl = document.querySelector<HTMLElement>('#stats')!;
const scopeEl = document.querySelector<HTMLElement>('#scope')!;
const issuesListEl = document.querySelector<HTMLElement>('#issues-list')!;
const noticeEl = document.querySelector<HTMLElement>('#notice')!;
const searchInput = document.querySelector<HTMLInputElement>('#search')!;
const outlineListEl = document.querySelector<HTMLElement>('#outline-list')!;
const filterChips = [...document.querySelectorAll<HTMLButtonElement>('.chip')];
const selectionEl = document.querySelector<HTMLElement>('#selection')!;
const badgeEl = document.querySelector<HTMLElement>('#badge')!;
const lockLocationEl = document.querySelector<HTMLElement>('#location')!;
const blastEl = document.querySelector<HTMLElement>('#blast')!;
const overridesEl = document.querySelector<HTMLElement>('#overrides')!;
const cautionsSection = document.querySelector<HTMLElement>('#cautions-section')!;
const cautionsListEl = document.querySelector<HTMLElement>('#cautions-list')!;
const pathsSection = document.querySelector<HTMLElement>('#paths-section')!;
const pathsListEl = document.querySelector<HTMLElement>('#paths-list')!;
const advisoriesSection = document.querySelector<HTMLElement>('#advisories-section')!;
const advisoriesEl = document.querySelector<HTMLElement>('#advisories')!;
const openButton = document.querySelector<HTMLButtonElement>('#open')!;
const branchButton = document.querySelector<HTMLButtonElement>('#branch-btn')!;
const upgradeButton = document.querySelector<HTMLButtonElement>('#upgrade-btn')!;
const checkOsvButton = document.querySelector<HTMLButtonElement>('#check-osv')!;
const enrichThreatButton = document.querySelector<HTMLButtonElement>('#enrich-threat')!;
const modeCautionsBtn = document.querySelector<HTMLButtonElement>('#mode-cautions')!;
const modeFindingsBtn = document.querySelector<HTMLButtonElement>('#mode-findings')!;
const modeBranchBtn = document.querySelector<HTMLButtonElement>('#mode-branch')!;
const modeAllBtn = document.querySelector<HTMLButtonElement>('#mode-all')!;
const zoomOutBtn = document.querySelector<HTMLButtonElement>('#zoom-out')!;
const zoomResetBtn = document.querySelector<HTMLButtonElement>('#zoom-reset')!;
const zoomInBtn = document.querySelector<HTMLButtonElement>('#zoom-in')!;
const focusButton = document.querySelector<HTMLButtonElement>('#focus')!;
const fitButton = document.querySelector<HTMLButtonElement>('#fit')!;

type ViewMode = 'cautions' | 'findings' | 'branch' | 'all';
type OutlineFilter = 'all' | 'caution' | 'finding' | 'script' | 'hub';

let viewport: Core | undefined;
let currentModel: PathModel | undefined;
let nodes = new Map<string, PathNode>();
let selectedId = '';
let viewMode: ViewMode = 'cautions';
let outlineFilter: OutlineFilter = 'all';

function primaryTag(node: PathNode): { text: string; tone: string } | undefined {
  if (node.kind === 'root') return undefined;
  const top = node.cautions[0];
  if (top) return { text: top.badge, tone: top.kind };
  if (node.status === 'clean') return { text: 'Clean', tone: 'clean' };
  return undefined;
}

function nodeClasses(node: PathNode): string {
  const classes: string[] = [node.kind, node.status];
  if (node.hasInstallScript) classes.push('script');
  if (node.deprecated) classes.push('deprecated');
  if (node.isHub) classes.push('hub');
  return classes.join(' ');
}

function nodeDisplayLabel(node: PathNode): string {
  if (node.kind === 'root') return node.label;
  const tag = primaryTag(node);
  if (tag && tag.tone !== 'unchecked' && tag.tone !== 'clean') {
    return `${node.label}\n${tag.text}`;
  }
  return node.label;
}

function statusBadge(node: PathNode): { text: string; tone: string } {
  if (node.status === 'root') return { text: 'Project root', tone: 'root' };
  if (node.status === 'finding') {
    return {
      text: node.maxScore !== undefined ? `CVSS ${node.maxScore.toFixed(1)}` : `${node.findings.length} finding${node.findings.length === 1 ? '' : 's'}`,
      tone: 'finding',
    };
  }
  if (node.hasInstallScript) return { text: 'Install script', tone: 'script' };
  if (node.status === 'clean') return { text: 'Checked · clean', tone: 'clean' };
  if (node.status === 'private') return { text: 'Non-public registry', tone: '' };
  return { text: 'Unchecked', tone: '' };
}

function updateStats(model: PathModel): void {
  const pills: { text: string; tone?: string; filter?: OutlineFilter; mode?: ViewMode }[] = [
    { text: `${model.totalOccurrences} locked` },
    { text: `${model.checkedCount} checked`, tone: model.checkedCount > 0 && model.findingCount === 0 ? 'good' : undefined },
  ];
  if (model.findingCount > 0) pills.push({ text: `${model.findingCount} advisories`, tone: 'alert', filter: 'finding', mode: 'findings' });
  if (model.installScriptCount > 0) pills.push({ text: `${model.installScriptCount} install scripts`, tone: 'script', filter: 'script', mode: 'cautions' });
  if (model.deprecatedCount > 0) pills.push({ text: `${model.deprecatedCount} deprecated`, tone: 'deprecated', filter: 'caution', mode: 'cautions' });
  if (model.sharedHubCount > 0) pills.push({ text: `${model.sharedHubCount} shared hubs`, tone: 'hub', filter: 'hub', mode: 'cautions' });
  if (model.uncheckedCount > 0) pills.push({ text: `${model.uncheckedCount} unchecked` });

  statsEl.replaceChildren(...pills.map(pill => {
    const el = document.createElement(pill.filter ? 'button' : 'span');
    el.className = `stat${pill.tone ? ` ${pill.tone}` : ''}`;
    el.textContent = pill.text;
    if (pill.filter && el instanceof HTMLButtonElement) {
      el.type = 'button';
      el.title = 'Filter outline and graph to these packages';
      el.addEventListener('click', () => {
        setOutlineFilter(pill.filter!);
        if (pill.mode && currentModel) {
          viewMode = pill.mode;
          renderViewport(currentModel);
        }
      });
    }
    return el;
  }));
  checkOsvButton.hidden = model.uncheckedCount === 0;
  enrichThreatButton.hidden = !model.hasCveFindings;
  modeFindingsBtn.hidden = model.findingCount === 0;
}

function matchesOutlineFilter(node: PathNode): boolean {
  if (node.kind === 'root') return false;
  if (outlineFilter === 'finding') return node.kind === 'finding';
  if (outlineFilter === 'script') return node.hasInstallScript;
  if (outlineFilter === 'hub') return node.isHub;
  if (outlineFilter === 'caution') return node.priority >= 300 || node.kind === 'finding';
  return true;
}

function populateOutline(model: PathModel): void {
  const query = searchInput.value.trim().toLowerCase();
  const candidates = model.nodes
    .filter(node => matchesOutlineFilter(node))
    .filter(node => {
      if (!query) return true;
      return node.label.toLowerCase().includes(query) ||
        (node.location?.toLowerCase().includes(query) ?? false) ||
        node.cautions.some(c => `${c.badge} ${c.title}`.toLowerCase().includes(query)) ||
        node.findings.some(f => f.toLowerCase().includes(query));
    })
    .sort((a, b) => b.priority - a.priority || a.label.localeCompare(b.label, 'en'));

  if (!candidates.length) {
    const empty = document.createElement('li');
    empty.className = 'muted';
    empty.style.padding = '8px';
    empty.textContent = 'No packages match this filter.';
    outlineListEl.replaceChildren(empty);
    return;
  }

  outlineListEl.replaceChildren(...candidates.map(node => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `outline-item${node.id === selectedId ? ' selected' : ''}`;
    btn.dataset.id = node.id;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'outline-name';
    nameSpan.textContent = node.label;
    btn.append(nameSpan);

    const tag = primaryTag(node);
    if (tag) {
      const tagSpan = document.createElement('span');
      tagSpan.className = `tag ${tag.tone}`;
      tagSpan.textContent = tag.text;
      btn.append(tagSpan);
    }

    btn.addEventListener('click', () => select(node.id, true));
    li.append(btn);
    return li;
  }));
}

function setOutlineFilter(next: OutlineFilter): void {
  outlineFilter = next;
  for (const chip of filterChips) chip.classList.toggle('active', chip.dataset.filter === next);
  if (currentModel) populateOutline(currentModel);
}

function visibleGraphData(model: PathModel): { nodes: PathNode[]; edges: PathEdge[] } {
  const rootId = model.nodes[0].id;
  if (viewMode === 'findings' && model.findingCount > 0) {
    const keepIds = new Set<string>([rootId]);
    for (const edge of model.edges) if (edge.highlighted) { keepIds.add(edge.source); keepIds.add(edge.target); }
    for (const node of model.nodes) if (node.kind === 'finding') {
      keepIds.add(node.id);
      for (const path of node.paths) for (const id of path) keepIds.add(id);
    }
    return {
      nodes: model.nodes.filter(node => keepIds.has(node.id)),
      edges: model.edges.filter(edge => keepIds.has(edge.source) && keepIds.has(edge.target)),
    };
  }
  if (viewMode === 'cautions') {
    const keepIds = new Set<string>([rootId]);
    for (const node of model.nodes) {
      if (node.kind === 'finding' || node.hasInstallScript || node.deprecated || node.isHub) {
        keepIds.add(node.id);
        for (const path of node.paths) for (const id of path) keepIds.add(id);
      }
    }
    if (keepIds.size > 1) {
      return {
        nodes: model.nodes.filter(node => keepIds.has(node.id)),
        edges: model.edges.filter(edge => keepIds.has(edge.source) && keepIds.has(edge.target)),
      };
    }
  }
  if (viewMode === 'branch' && selectedId && nodes.has(selectedId)) {
    const anchor = nodes.get(selectedId)!;
    const keepIds = new Set<string>([rootId, anchor.id]);
    for (const path of anchor.paths) for (const id of path) keepIds.add(id);
    if (anchor.kind !== 'root') {
      const queue = [anchor.id];
      for (let i = 0; i < queue.length; i++) {
        const current = queue[i];
        for (const edge of model.edges) {
          if (edge.source === current && !keepIds.has(edge.target)) {
            keepIds.add(edge.target);
            queue.push(edge.target);
          }
        }
      }
    } else {
      for (const edge of model.edges) if (edge.source === anchor.id) keepIds.add(edge.target);
    }
    return {
      nodes: model.nodes.filter(node => keepIds.has(node.id)),
      edges: model.edges.filter(edge => keepIds.has(edge.source) && keepIds.has(edge.target)),
    };
  }
  return { nodes: model.nodes, edges: model.edges };
}

function computeLayeredPositions(subsetNodes: PathNode[], subsetEdges: PathEdge[]): Map<string, { x: number; y: number }> {
  const byDepth = new Map<number, PathNode[]>();
  const firstParentOrder = new Map<string, number>();
  const subsetIds = new Set(subsetNodes.map(node => node.id));
  const incoming = new Map<string, string[]>();
  for (const edge of subsetEdges) {
    if (!subsetIds.has(edge.source) || !subsetIds.has(edge.target)) continue;
    const list = incoming.get(edge.target) ?? [];
    list.push(edge.source);
    incoming.set(edge.target, list);
  }
  for (const node of subsetNodes) {
    const group = byDepth.get(node.depth) ?? [];
    group.push(node);
    byDepth.set(node.depth, group);
  }
  const positions = new Map<string, { x: number; y: number }>();
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  const colGap = 320;
  const rowGap = 78;
  for (const depth of depths) {
    const list = byDepth.get(depth)!;
    list.sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      const aParent = Math.min(...(incoming.get(a.id) ?? []).map(id => firstParentOrder.get(id) ?? 99999), 99999);
      const bParent = Math.min(...(incoming.get(b.id) ?? []).map(id => firstParentOrder.get(id) ?? 99999), 99999);
      if (aParent !== bParent) return aParent - bParent;
      return a.label.localeCompare(b.label, 'en');
    });
    const totalHeight = (list.length - 1) * rowGap;
    const startY = -totalHeight / 2;
    list.forEach((node, index) => {
      firstParentOrder.set(node.id, index);
      positions.set(node.id, { x: depth * colGap, y: startY + index * rowGap });
    });
  }
  return positions;
}

function focusReadable(ids?: string[]): void {
  if (!viewport) return;
  const wanted = ids?.length ? new Set(ids) : undefined;
  const target = wanted ? viewport.nodes().filter(node => wanted.has(node.id())) : viewport.elements();
  if (target.empty()) return;
  const box = target.boundingBox();
  const width = graph.clientWidth || 640;
  const height = graph.clientHeight || 420;
  const pad = 44;
  const fitZoom = Math.min((width - pad * 2) / Math.max(box.w, 1), (height - pad * 2) / Math.max(box.h, 1));
  if (fitZoom >= 0.72) {
    viewport.zoom(Math.min(fitZoom, 1.05));
    viewport.center(target);
    return;
  }
  viewport.zoom(0.92);
  const anchor = (ids?.length ? viewport.getElementById(ids[ids.length - 1]) : undefined) ?? viewport.nodes()[0];
  if (anchor?.nonempty()) viewport.center(anchor);
}

function highlightActivePath(node: PathNode): void {
  if (!viewport) return;
  viewport.elements().removeClass('active-node active-edge dimmed');
  if (node.kind === 'root') return;
  const activeNodes = new Set<string>([node.id]);
  const activeEdges = new Set<string>();
  for (const chain of node.paths) {
    for (let i = 0; i < chain.length; i++) {
      activeNodes.add(chain[i]);
      if (i > 0) activeEdges.add(`${chain[i - 1]}\0${chain[i]}`);
    }
  }
  viewport.nodes().forEach(element => {
    element.addClass(activeNodes.has(element.id()) ? 'active-node' : 'dimmed');
  });
  viewport.edges().forEach(element => {
    const key = `${element.data('source')}\0${element.data('target')}`;
    element.addClass(activeEdges.has(key) ? 'active-edge' : 'dimmed');
  });
}

function select(id: string, center = false): void {
  const node = nodes.get(id);
  if (!node) return;
  selectedId = id;
  for (const btn of outlineListEl.querySelectorAll<HTMLButtonElement>('.outline-item')) {
    btn.classList.toggle('selected', btn.dataset.id === id);
  }

  selectionEl.textContent = node.label;
  const badge = statusBadge(node);
  badgeEl.textContent = badge.text;
  badgeEl.className = `badge${badge.tone ? ` ${badge.tone}` : ''}`;
  lockLocationEl.textContent = node.location ? `Lockfile: ${node.location}` : 'Manifest root importer';
  blastEl.textContent = node.kind === 'root'
    ? `Root project · ${node.downstreamCount} total locked occurrences`
    : `Depth ${node.depth} · ${node.introducers.length} direct introducer${node.introducers.length === 1 ? '' : 's'} · ${node.inDegree} parent link${node.inDegree === 1 ? '' : 's'}${node.downstreamCount ? ` · pulls ${node.downstreamCount} transitive` : ''}`;

  if (node.overriddenFrom?.length) {
    overridesEl.hidden = false;
    overridesEl.textContent = `Active npm override: ${node.overriddenFrom.join('; ')}`;
  } else {
    overridesEl.hidden = true;
    overridesEl.textContent = '';
  }

  cautionsSection.hidden = node.cautions.length === 0;
  cautionsListEl.replaceChildren(...node.cautions.map(caution => {
    const li = document.createElement('li');
    li.className = `caution-card ${caution.kind}`;
    const title = document.createElement('div');
    title.className = 'caution-title';
    title.textContent = caution.title;
    const guidance = document.createElement('div');
    guidance.className = 'caution-guidance';
    guidance.textContent = caution.guidance;
    li.append(title, guidance);
    return li;
  }));

  if (node.paths.length) {
    pathsSection.hidden = false;
    pathsListEl.replaceChildren(...node.paths.map(chain => {
      const li = document.createElement('li');
      chain.forEach((stepId, index) => {
        if (index > 0) li.append(' → ');
        const stepNode = nodes.get(stepId);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'path-link';
        btn.textContent = stepNode?.label ?? stepId.replace(/^node:/, '');
        btn.addEventListener('click', () => select(stepId, true));
        li.append(btn);
      });
      return li;
    }));
  } else {
    pathsSection.hidden = true;
    pathsListEl.replaceChildren();
  }

  advisoriesSection.hidden = node.findings.length === 0;
  advisoriesEl.replaceChildren(...node.findings.map(finding => {
    const item = document.createElement('li');
    item.textContent = finding;
    return item;
  }));

  openButton.disabled = !node.location;
  branchButton.disabled = !currentModel || node.kind === 'root';
  upgradeButton.disabled = !currentModel || node.kind === 'root' || !node.introducers.length;

  if (viewport) {
    viewport.$(':selected').unselect();
    const target = viewport.getElementById(id);
    if (target.nonempty()) {
      target.select();
      highlightActivePath(node);
      if (center) focusReadable(node.paths[0]?.length ? node.paths[0] : [id]);
    } else if (center && currentModel) {
      viewMode = 'branch';
      renderViewport(currentModel);
    }
  }
}

function updateModeButtons(): void {
  modeCautionsBtn.classList.toggle('active', viewMode === 'cautions');
  modeFindingsBtn.classList.toggle('active', viewMode === 'findings');
  modeBranchBtn.classList.toggle('active', viewMode === 'branch');
  modeAllBtn.classList.toggle('active', viewMode === 'all');
}

function renderViewport(model: PathModel): void {
  updateModeButtons();
  const subset = visibleGraphData(model);
  const positions = computeLayeredPositions(subset.nodes, subset.edges);
  viewport?.destroy();
  const styles = getComputedStyle(document.body);
  const color = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  const background = color('--vscode-editor-background', '#111927');
  const panel = color('--vscode-editorWidget-background', '#1b283a');
  const foreground = color('--vscode-editor-foreground', '#e8eef8');
  const muted = color('--vscode-descriptionForeground', '#8ea2be');
  const focus = color('--vscode-focusBorder', '#79b8ee');
  const warning = color('--vscode-editorWarning-foreground', '#f3b35a');

  viewport = cytoscape({
    container: graph,
    elements: [
      ...subset.nodes.map(node => ({
        data: { id: node.id, label: nodeDisplayLabel(node) },
        classes: nodeClasses(node),
        position: positions.get(node.id) ?? { x: 0, y: 0 },
      })),
      ...subset.edges.map((edge, index) => ({
        data: { id: `edge:${index}`, source: edge.source, target: edge.target, label: edge.label },
        classes: edge.highlighted ? 'route' : '',
      })),
    ],
    layout: { name: 'preset', fit: false },
    autoungrabify: true,
    boxSelectionEnabled: false,
    minZoom: 0.15,
    maxZoom: 2.2,
    style: [
      {
        selector: 'node',
        style: {
          label: 'data(label)',
          shape: 'round-rectangle',
          width: 230,
          height: 50,
          'text-valign': 'center',
          'text-halign': 'center',
          'text-wrap': 'wrap',
          'text-max-width': '210px',
          'font-size': 13,
          'font-family': color('--vscode-editor-font-family', 'monospace'),
          color: foreground,
          'background-color': panel,
          'border-color': muted,
          'border-width': 1.4,
        },
      },
      { selector: 'node.unchecked', style: { 'border-style': 'dashed' } },
      { selector: 'node.clean', style: { 'border-color': '#4ea87c', 'border-width': 1.8 } },
      { selector: 'node.hub', style: { 'border-color': '#9e87e8', 'border-width': 2.2 } },
      { selector: 'node.deprecated', style: { 'border-color': '#d4b94e', 'border-width': 2.3 } },
      { selector: 'node.script', style: { 'border-color': '#e68a45', 'border-width': 2.6, 'background-color': '#261e19' } },
      { selector: 'node.root', style: { 'border-color': focus, 'border-width': 2.6 } },
      { selector: 'node.finding', style: { height: 56, 'border-color': warning, 'border-width': 3, 'border-style': 'double', 'background-color': '#2b241d' } },
      { selector: 'node.active-node', style: { 'border-color': focus, 'border-width': 2.6, opacity: 1 } },
      { selector: 'node.dimmed', style: { opacity: 0.24 } },
      { selector: 'node:selected', style: { 'outline-color': focus, 'outline-width': 2.5, 'outline-offset': 4, 'overlay-opacity': 0 } },
      { selector: 'edge', style: { width: 1.5, 'curve-style': 'bezier', 'line-color': muted, 'target-arrow-color': muted, 'target-arrow-shape': 'triangle', opacity: 0.6 } },
      { selector: 'edge.route', style: { width: 2.8, 'line-color': warning, 'target-arrow-color': warning, opacity: 0.95, label: 'data(label)', 'font-size': 10.5, color: foreground, 'text-background-color': background, 'text-background-opacity': 0.85, 'text-background-padding': '2px' } },
      { selector: 'edge.active-edge', style: { width: 2.8, 'line-color': focus, 'target-arrow-color': focus, opacity: 1, label: 'data(label)', 'font-size': 10.5, color: foreground, 'text-background-color': background, 'text-background-opacity': 0.85, 'text-background-padding': '2px' } },
      { selector: 'edge.dimmed', style: { opacity: 0.14 } },
    ],
  });
  graph.style.backgroundColor = background;
  viewport.on('tap', 'node', event => select(event.target.id(), false));

  const visibleCount = Math.max(subset.nodes.length - 1, 0);
  noticeEl.textContent = viewMode === 'findings'
    ? `Showing ${visibleCount} occurrences on advisory finding paths.`
    : viewMode === 'cautions'
      ? `Showing ${visibleCount} occurrences on caution paths (advisories, install scripts, deprecated packages, and shared hubs).`
      : viewMode === 'branch'
        ? `Isolated branch (${visibleCount} related occurrences).`
        : model.omitted
          ? `Showing ${visibleCount} prioritized of ${model.totalOccurrences} total occurrences (${model.omitted} outside overview).`
          : `Showing all ${visibleCount} locked package occurrences.`;

  const initialFocus = selectedId && subset.nodes.some(node => node.id === selectedId)
    ? selectedId
    : subset.nodes.find(node => node.kind === 'finding')?.id ??
      subset.nodes.find(node => node.hasInstallScript || node.deprecated)?.id ??
      subset.nodes[0]?.id;
  if (initialFocus) {
    const initialNode = nodes.get(initialFocus);
    select(initialFocus, false);
    if (viewMode !== 'all' || subset.nodes.length <= 16) {
      focusReadable(initialNode?.paths[0]?.length ? initialNode.paths[0] : undefined);
    } else {
      viewport.zoom(0.95);
      const rootPos = positions.get(subset.nodes[0].id) ?? { x: 0, y: 0 };
      viewport.pan({
        x: Math.max(48, (graph.clientWidth || 640) * 0.14 - rootPos.x * 0.95),
        y: (graph.clientHeight || 420) * 0.5 - rootPos.y * 0.95,
      });
    }
  }
}

function render(model: PathModel): void {
  currentModel = model;
  nodes = new Map(model.nodes.map(node => [node.id, node]));
  projectEl.textContent = model.title;
  updateStats(model);

  scopeEl.textContent = model.scope === 'complete'
    ? 'Complete within supported npm scope.'
    : model.scope === 'partial'
      ? 'Partial coverage (some paths excluded below):'
      : 'Lockfile unavailable.';
  issuesListEl.replaceChildren(...model.issueSummary.map(text => {
    const li = document.createElement('li');
    li.textContent = text;
    return li;
  }));

  const hasCautions = model.installScriptCount > 0 || model.deprecatedCount > 0 || model.sharedHubCount > 0;
  viewMode = model.findingCount > 0 ? 'findings' : hasCautions ? 'cautions' : 'all';

  if (!selectedId || !nodes.has(selectedId)) {
    selectedId = model.nodes.find(node => node.kind === 'finding')?.id ??
      model.nodes.find(node => node.hasInstallScript || node.deprecated)?.id ??
      model.nodes.find(node => node.isHub)?.id ??
      model.nodes[0].id;
  }
  populateOutline(model);
  renderViewport(model);
}

searchInput.addEventListener('input', () => {
  if (currentModel) populateOutline(currentModel);
});
for (const chip of filterChips) {
  chip.addEventListener('click', () => setOutlineFilter((chip.dataset.filter as OutlineFilter) || 'all'));
}
openButton.addEventListener('click', () => vscode.postMessage({ type: 'open', id: selectedId }));
branchButton.addEventListener('click', () => {
  if (!currentModel || !selectedId || nodes.get(selectedId)?.kind === 'root') return;
  viewMode = 'branch';
  renderViewport(currentModel);
});
upgradeButton.addEventListener('click', () => {
  const node = nodes.get(selectedId);
  if (!node || !node.introducers.length) return;
  vscode.postMessage({ type: 'reviewUpgrade', introducers: node.introducers });
});
checkOsvButton.addEventListener('click', () => vscode.postMessage({ type: 'checkOnline' }));
enrichThreatButton.addEventListener('click', () => vscode.postMessage({ type: 'enrichThreat' }));
modeCautionsBtn.addEventListener('click', () => {
  if (!currentModel) return;
  viewMode = 'cautions';
  renderViewport(currentModel);
});
modeFindingsBtn.addEventListener('click', () => {
  if (!currentModel) return;
  viewMode = 'findings';
  renderViewport(currentModel);
});
modeBranchBtn.addEventListener('click', () => {
  if (!currentModel) return;
  viewMode = 'branch';
  renderViewport(currentModel);
});
modeAllBtn.addEventListener('click', () => {
  if (!currentModel) return;
  viewMode = 'all';
  renderViewport(currentModel);
});
zoomInBtn.addEventListener('click', () => viewport?.zoom({ level: Math.min(viewport.zoom() * 1.25, 2.2), renderedPosition: { x: graph.clientWidth / 2, y: graph.clientHeight / 2 } }));
zoomOutBtn.addEventListener('click', () => viewport?.zoom({ level: Math.max(viewport.zoom() * 0.8, 0.15), renderedPosition: { x: graph.clientWidth / 2, y: graph.clientHeight / 2 } }));
zoomResetBtn.addEventListener('click', () => {
  if (!viewport) return;
  viewport.zoom(1);
  const target = viewport.getElementById(selectedId || currentModel?.nodes[0]?.id || '');
  if (target.nonempty()) viewport.center(target);
});
focusButton.addEventListener('click', () => {
  const node = nodes.get(selectedId);
  focusReadable(node?.paths[0]?.length ? node.paths[0] : selectedId ? [selectedId] : undefined);
});
fitButton.addEventListener('click', () => viewport?.fit(undefined, 36));
window.addEventListener('message', event => {
  if (event.data?.type === 'pathModel') render(event.data.model as PathModel);
});
window.addEventListener('resize', () => viewport?.resize());
vscode.postMessage({ type: 'ready' });
