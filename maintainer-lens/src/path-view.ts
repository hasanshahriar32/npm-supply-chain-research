import cytoscape, { type Core } from 'cytoscape';
import type { PathModel, PathNode } from './path-model';
import './path-view.css';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const vscode = acquireVsCodeApi();
const graph = document.querySelector<HTMLElement>('#graph')!;
const title = document.querySelector<HTMLElement>('#project')!;
const scope = document.querySelector<HTMLElement>('#scope')!;
const notice = document.querySelector<HTMLElement>('#notice')!;
const picker = document.querySelector<HTMLSelectElement>('#occurrences')!;
const selection = document.querySelector<HTMLElement>('#selection')!;
const lockLocation = document.querySelector<HTMLElement>('#location')!;
const advisories = document.querySelector<HTMLElement>('#advisories')!;
const openButton = document.querySelector<HTMLButtonElement>('#open')!;
const fitButton = document.querySelector<HTMLButtonElement>('#fit')!;
let viewport: Core | undefined;
let nodes = new Map<string, PathNode>();

function select(id: string, center = false): void {
  const node = nodes.get(id);
  if (!node) return;
  selection.textContent = node.label;
  lockLocation.textContent = node.location ?? 'Manifest importer';
  picker.value = id;
  advisories.replaceChildren(...node.findings.map(finding => {
    const item = document.createElement('li');
    item.textContent = finding;
    return item;
  }));
  openButton.disabled = !node.location;
  viewport?.$(':selected').unselect();
  const target = viewport?.getElementById(id);
  target?.select();
  if (center && target?.nonempty()) viewport?.center(target);
}

function render(model: PathModel): void {
  title.textContent = model.title;
  scope.textContent = `Lockfile evidence: ${model.scope}`;
  const count = model.nodes.length - 1;
  notice.textContent = model.omitted ? `${count} package occurrences shown. ${model.omitted} are outside this view.` : `${count} package occurrences shown.`;
  nodes = new Map(model.nodes.map(node => [node.id, node]));
  picker.replaceChildren(...model.nodes.map(node => new Option(node.label, node.id)));
  viewport?.destroy();
  const styles = getComputedStyle(document.body);
  const color = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  const background = color('--vscode-editor-background', '#111927');
  const panel = color('--vscode-editorWidget-background', '#1b283a');
  const foreground = color('--vscode-editor-foreground', '#e8eef8');
  const muted = color('--vscode-descriptionForeground', '#8194af');
  const focus = color('--vscode-focusBorder', '#79b8ee');
  const warning = color('--vscode-editorWarning-foreground', '#f3b35a');
  const layout: cytoscape.LayoutOptions = {
    name: 'breadthfirst', directed: true, circle: false, padding: 30,
    roots: [model.nodes[0].id], spacingFactor: 1.45,
    transform: (_node, position) => ({ x: position.y * 1.28, y: position.x * 0.74 }),
  };
  viewport = cytoscape({
    container: graph,
    elements: [
      ...model.nodes.map(node => ({ data: { id: node.id, label: node.label }, classes: node.kind })),
      ...model.edges.map((edge, index) => ({ data: { id: `edge:${index}`, source: edge.source, target: edge.target }, classes: edge.highlighted ? 'route' : '' })),
    ],
    layout, autoungrabify: true, boxSelectionEnabled: false, minZoom: 0.1, maxZoom: 2.5,
    style: [
      { selector: 'node', style: {
        label: 'data(label)', shape: 'round-rectangle', width: 154, height: 40,
        'text-valign': 'center', 'text-halign': 'center', 'text-wrap': 'ellipsis', 'text-max-width': '140px',
        'font-size': 12, 'font-family': color('--vscode-editor-font-family', 'monospace'), color: foreground,
        'background-color': panel, 'border-color': muted, 'border-width': 1.2,
      } },
      { selector: 'node.root', style: { 'border-color': focus, 'border-width': 2.3 } },
      { selector: 'node.finding', style: { 'border-color': warning, 'border-width': 2.8, 'border-style': 'double' } },
      { selector: 'node:selected', style: { 'outline-color': focus, 'outline-width': 2, 'outline-offset': 4, 'overlay-opacity': 0 } },
      { selector: 'edge', style: { width: 1.2, 'curve-style': 'bezier', 'line-color': muted, 'target-arrow-color': muted, 'target-arrow-shape': 'triangle', opacity: 0.55 } },
      { selector: 'edge.route', style: { width: 2.7, 'line-color': warning, 'target-arrow-color': warning, opacity: 0.95 } },
    ],
  });
  graph.style.backgroundColor = background;
  viewport.on('tap', 'node', event => select(event.target.id()));
  select(model.nodes.find(node => node.kind === 'finding')?.id ?? model.nodes[0].id);
}

picker.addEventListener('change', () => select(picker.value, true));
openButton.addEventListener('click', () => vscode.postMessage({ type: 'open', id: picker.value }));
fitButton.addEventListener('click', () => viewport?.fit(undefined, 30));
window.addEventListener('message', event => {
  if (event.data?.type === 'pathModel') render(event.data.model as PathModel);
});
window.addEventListener('resize', () => viewport?.resize());
vscode.postMessage({ type: 'ready' });
