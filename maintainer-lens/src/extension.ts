import * as vscode from 'vscode';
import { createHash, randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { findNodeAtLocation, parseTree } from 'jsonc-parser';
import { analyze, parseManifest, publicSubjects, resolveNpm, severity, subjectKey, type AdvisoryCheck, type DeclarationResult, type Graph } from './engine';
import { checkOsv, parseSnapshot, snapshotLimit } from './advisories';
import { buildPathModel } from './path-model';
import { registerWorkflows } from './workflow-ui';
import type { CapturedInputs } from './workflows';
import { cveIds, fetchThreatContext, type ThreatContext } from './threat-context';

type Scan = { documentUri: string; projectTitle?: string; lock: vscode.Uri; graph: Graph; rows: DeclarationResult[]; previous?: Map<string, DeclarationResult>; checks: AdvisoryCheck[]; checksMap: Map<string, AdvisoryCheck>; manifestHash: string; lockHash: string; rootManifestHash: string };
type State = { scan: Scan } | { message: string };
const manifestName = 'package.json';
const lockName = 'package-lock.json';
const fileLimit = 8 * 1024 * 1024;
const cacheAge = 24 * 60 * 60 * 1000;
const snapshotStateKey = 'maintainerLens.offlineSnapshot';
const selector: vscode.DocumentSelector = [
  { scheme: 'file', language: 'json', pattern: '**/package.json' },
  { scheme: 'file', language: 'jsonc', pattern: '**/package.json' },
];

function isManifest(document?: vscode.TextDocument): document is vscode.TextDocument {
  return !!document && document.uri.scheme === 'file' && posix.basename(document.uri.path) === manifestName &&
    !document.uri.path.split('/').includes('node_modules');
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function readText(uri: vscode.Uri, limit = fileLimit): Promise<string> {
  if ((await vscode.workspace.fs.stat(uri)).size > limit) throw new Error(`${posix.basename(uri.path)} is larger than the current size limit.`);
  const bytes = await vscode.workspace.fs.readFile(uri);
  if (bytes.length > limit) throw new Error(`${posix.basename(uri.path)} is larger than the current size limit.`);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch (error) {
    if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') return false;
    throw error;
  }
}

async function projectFor(document: vscode.TextDocument) {
  const folder = vscode.workspace.getWorkspaceFolder(document.uri)?.uri;
  if (!folder) throw new Error('Open the project folder in VS Code to inspect its lockfile.');
  const directory = vscode.Uri.joinPath(document.uri, '..');
  for (let root = directory; ; root = vscode.Uri.joinPath(root, '..')) {
    if (await exists(vscode.Uri.joinPath(root, 'npm-shrinkwrap.json'))) throw new Error('npm-shrinkwrap takes precedence here and is outside the current resolver scope.');
    const lock = vscode.Uri.joinPath(root, lockName);
    if (await exists(lock)) return { root, lock, importer: posix.relative(root.path, directory.path) };
    if (root.path === folder.path || root.path === '/') break;
  }
  throw new Error('No npm package-lock.json was found within this workspace folder.');
}

function rangeFor(document: vscode.TextDocument, row: DeclarationResult): vscode.Range {
  const { offset, length } = row.declaration;
  return new vscode.Range(document.positionAt(offset), document.positionAt(offset + length));
}

function declarationKey(row: DeclarationResult): string {
  return `${row.declaration.group}:${row.declaration.name}`;
}

function advisoryLabel(row: DeclarationResult): string {
  const worst = row.findings[0]?.advisory;
  if (!worst) {
    if (row.unchecked && !row.checked) return `Unchecked (${row.unchecked} pkg${row.unchecked === 1 ? '' : 's'})`;
    if (row.issues.length) {
      const optionalOnly = row.issues.every(issue => issue.reason.startsWith('Optional or peer'));
      if (row.checked && optionalOnly) return `Checked (${row.checked}) · ${row.issues.length} optional/peer skipped`;
      return optionalOnly ? `${row.issues.length} optional/peer skipped` : `Partial path (${row.issues.length} issue${row.issues.length === 1 ? '' : 's'})`;
    }
    return '';
  }
  const count = new Set(row.findings.map(item => item.advisory.id)).size;
  const label = `${severity(worst.score)}${worst.score === undefined ? '' : ` ${worst.score.toFixed(1)}`}`;
  const relation = row.findings.every(item => item.path.length === 1) ? 'direct' : row.findings.some(item => item.path.length === 1) ? 'direct + transitive' : 'transitive';
  const knownExploited = row.findings.some(finding => finding.advisory.threat?.some(signal => signal.context.kev));
  const gap = row.unchecked ? ` · ${row.unchecked} unchecked` : row.issues.length ? ` · ${row.issues.length} skipped` : '';
  return `${label} · ${count} ${relation}${knownExploited ? ' · known exploited' : ''}${gap}`;
}

function rowLines(row: DeclarationResult): string[] {
  const { declaration, checked, unchecked, findings, issues } = row;
  const lines = [`${declaration.name} ${declaration.spec} (${declaration.group})`, `Checked occurrences: ${checked}   Unchecked occurrences: ${unchecked}`];
  for (const { advisory, occurrence, path, check } of findings) {
    const label = `${severity(advisory.score)}${advisory.score === undefined ? '' : ` ${advisory.score.toFixed(1)}`}`;
    lines.push('', `${label}   ${advisory.id}   ${occurrence.name}@${occurrence.version}`);
    if (advisory.summary) lines.push(advisory.summary);
    if (advisory.aliases.length) lines.push(`Aliases: ${advisory.aliases.join(', ')}`);
    if (advisory.vector) lines.push(advisory.vector);
    for (const { cve, context } of advisory.threat ?? []) {
      if (context.kev) lines.push(`${cve} listed by CISA KEV on ${context.kev.dateAdded} (catalog ${context.kev.catalogDate}).`);
      if (context.epss) lines.push(`${cve} FIRST EPSS: ${(context.epss.probability * 100).toFixed(2)}% estimated exploitation activity over 30 days (${context.epss.date}).`);
    }
    lines.push(`Lockfile location: ${occurrence.location}`, `Source: ${check.source}   Observed: ${check.observedAt}`);
    lines.push(`Path: ${path.map(edge => `${edge.name} (${edge.to}${edge.overriddenFrom ? `, override from ${edge.overriddenFrom}` : ''})`).join(' → ')}`);
  }
  if (issues.length) lines.push('', ...issues.map(issue => `${issue.name ? `${issue.name}: ` : ''}${issue.reason}`));
  if (unchecked) lines.push('Unchecked versions may have missing advisory data or an unsupported registry identity.');
  if (!findings.length && checked) lines.push('No known findings among the checked occurrences.');
  return lines;
}

async function openLockOccurrence(scan: Scan, location: string): Promise<void> {
  const document = await vscode.workspace.openTextDocument(scan.lock);
  if (sha256(document.getText()) !== scan.lockHash) throw new Error('The lockfile changed. Open a fresh view before inspecting its evidence.');
  const tree = parseTree(document.getText());
  const entry = tree && findNodeAtLocation(tree, ['packages', location]);
  if (!entry) throw new Error('This occurrence is unavailable in the current lockfile.');
  const point = document.positionAt(entry.offset);
  await vscode.window.showTextDocument(document, { selection: new vscode.Range(point, point), preview: true });
}

function openPathView(
  context: vscode.ExtensionContext,
  initialScan: Scan,
  actions: {
    checkOnline(documentUri: string): Promise<void>;
    enrichThreat(documentUri: string): Promise<void>;
    reviewUpgrade(documentUri: string, introducers?: string[]): Promise<void>;
  },
  panels: Set<{ documentUri: string; update(scan: Scan): Promise<void> }>,
): void {
  const assets = vscode.Uri.joinPath(context.extensionUri, 'dist');
  const panel = vscode.window.createWebviewPanel('maintainerLens.paths', 'Maintainer Lens: Dependency Paths', vscode.ViewColumn.Beside, {
    enableScripts: true, localResourceRoots: [assets], retainContextWhenHidden: false,
  });
  const { webview } = panel;
  const script = webview.asWebviewUri(vscode.Uri.joinPath(assets, 'path-view.js'));
  const css = webview.asWebviewUri(vscode.Uri.joinPath(assets, 'path-view.css'));
  const nonce = randomBytes(24).toString('hex');
  let activeScan = initialScan;
  let model = buildPathModel(activeScan.graph, activeScan.rows, activeScan.checksMap, activeScan.projectTitle);
  let nodeLocations = new Map(model.nodes.flatMap(node => node.location ? [[node.id, node.location] as const] : []));
  const handle = {
    documentUri: initialScan.documentUri,
    async update(nextScan: Scan) {
      activeScan = nextScan;
      model = buildPathModel(activeScan.graph, activeScan.rows, activeScan.checksMap, activeScan.projectTitle);
      nodeLocations = new Map(model.nodes.flatMap(node => node.location ? [[node.id, node.location] as const] : []));
      await webview.postMessage({ type: 'pathModel', model });
    },
  };
  panels.add(handle);
  const subscription = webview.onDidReceiveMessage(async message => {
    if (message?.type === 'ready') {
      await webview.postMessage({ type: 'pathModel', model });
    } else if (message?.type === 'open' && typeof message.id === 'string') {
      const location = nodeLocations.get(message.id);
      if (!location) return;
      try { await openLockOccurrence(activeScan, location); } catch (error) {
        void vscode.window.showInformationMessage(error instanceof Error ? error.message : 'Could not open the lockfile entry.');
      }
    } else if (message?.type === 'checkOnline') {
      try { await actions.checkOnline(activeScan.documentUri); } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Could not complete OSV check.');
      }
    } else if (message?.type === 'enrichThreat') {
      try { await actions.enrichThreat(activeScan.documentUri); } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Could not refresh CVE context.');
      }
    } else if (message?.type === 'reviewUpgrade') {
      const introducers = Array.isArray(message.introducers) ? message.introducers.filter((v: unknown): v is string => typeof v === 'string') : undefined;
      try { await actions.reviewUpgrade(activeScan.documentUri, introducers); } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Could not start upgrade review.');
      }
    }
  });
  panel.onDidDispose(() => {
    panels.delete(handle);
    subscription.dispose();
  });
  webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="${css}">
  <title>Dependency paths</title>
</head>
<body>
  <header>
    <div class="title-block">
      <h1>Dependency Safety Graph</h1>
      <p id="project"></p>
      <div id="stats" class="stats" aria-live="polite"></div>
    </div>
    <div class="toolbar">
      <div class="mode-group" role="group" aria-label="Graph scope">
        <button id="mode-cautions" class="mode">Caution paths</button>
        <button id="mode-findings" class="mode" hidden>Findings only</button>
        <button id="mode-branch" class="mode">Selected branch</button>
        <button id="mode-all" class="mode">Overview</button>
      </div>
      <div class="zoom-group" role="group" aria-label="Zoom controls">
        <button id="zoom-out" title="Zoom out">−</button>
        <button id="zoom-reset" title="Reset to readable 100% zoom">100%</button>
        <button id="zoom-in" title="Zoom in">+</button>
        <button id="focus" title="Focus on selected node and its path">Focus path</button>
        <button id="fit" title="Fit visible graph">Fit all</button>
      </div>
      <button id="check-osv" class="primary" hidden>Check with OSV</button>
      <button id="enrich-threat" hidden>Refresh KEV &amp; EPSS</button>
    </div>
  </header>
  <main>
    <aside class="outline" aria-label="Security outline">
      <div class="outline-head">
        <h2>Security Outline</h2>
        <input id="search" type="search" placeholder="Filter package or risk…" autocomplete="off">
        <div class="chips" role="group" aria-label="Outline filter">
          <button class="chip active" data-filter="all">All</button>
          <button class="chip" data-filter="caution">Cautions</button>
          <button class="chip" data-filter="finding">Findings</button>
          <button class="chip" data-filter="script">Scripts</button>
          <button class="chip" data-filter="hub">Hubs</button>
        </div>
      </div>
      <ul id="outline-list" class="outline-list"></ul>
    </aside>
    <section class="canvas" aria-label="Dependency graph">
      <div class="legend">
        <span class="key root">Project root</span>
        <span class="key finding">Advisory match</span>
        <span class="key script">Install script</span>
        <span class="key deprecated">Deprecated</span>
        <span class="key hub">Shared hub</span>
        <span class="key clean">Checked · clean</span>
        <span class="key unchecked">Unchecked</span>
        <span class="key route">Active path</span>
      </div>
      <div id="graph" aria-hidden="true"></div>
      <p id="notice" class="muted" aria-live="polite">Loading lockfile paths…</p>
    </section>
    <aside class="inspector" aria-label="Package caution and evidence">
      <div class="card">
        <div class="card-head">
          <h2 id="selection"></h2>
          <span id="badge" class="badge"></span>
        </div>
        <div id="location" class="mono muted"></div>
        <div id="blast" class="muted"></div>
        <div id="overrides" class="override-note" hidden></div>
      </div>
      <div id="cautions-section" class="section" hidden>
        <h3>Why to be cautious &amp; future safety</h3>
        <ul id="cautions-list" class="cautions-list"></ul>
      </div>
      <div id="paths-section" class="section" hidden>
        <h3>Introduced via</h3>
        <ul id="paths-list"></ul>
      </div>
      <div id="advisories-section" class="section" hidden>
        <h3>Advisories</h3>
        <ul id="advisories"></ul>
      </div>
      <div id="scope-section" class="section">
        <h3>Lockfile coverage</h3>
        <div id="scope" class="muted"></div>
        <ul id="issues-list" class="muted"></ul>
      </div>
      <div class="actions">
        <button id="branch-btn" disabled>Isolate branch</button>
        <button id="upgrade-btn" disabled>Review upgrade</button>
        <button id="open" disabled>Open lockfile entry</button>
      </div>
    </aside>
  </main>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const diagnostics = vscode.languages.createDiagnosticCollection('maintainer-lens');
  const hintEvents = new vscode.EventEmitter<void>();
  const reports = new Map<string, string>();
  const scans = new Map<string, { version: number; createdAt: number; promise: Promise<State> }>();
  const previousScans = new Map<string, Scan>();
  const live = new Map<string, AdvisoryCheck>();
  const threatSignals = new Map<string, ThreatContext>();
  const pathPanels = new Set<{ documentUri: string; update(scan: Scan): Promise<void> }>();
  let snapshot = new Map<string, AdvisoryCheck>();
  let reportId = 0;
  let generation = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let onlineController: AbortController | undefined;

  function currentChecks(): Map<string, AdvisoryCheck> {
    const checks = new Map(snapshot);
    for (const [key, fresh] of live) {
      const saved = checks.get(key);
      if (Date.now() - Date.parse(fresh.observedAt) <= cacheAge && (!saved || Date.parse(fresh.observedAt) >= Date.parse(saved.observedAt))) checks.set(key, fresh);
    }
    if (threatSignals.size) for (const [key, check] of checks) {
      checks.set(key, { ...check, advisories: check.advisories.map(advisory => ({ ...advisory, threat: cveIds([advisory.id, ...advisory.aliases]).flatMap(cve => {
        const context = threatSignals.get(cve);
        return context ? [{ cve, context }] : [];
      }) })) });
    }
    return checks;
  }

  async function readInputs(document: vscode.TextDocument): Promise<CapturedInputs & { lockUri: vscode.Uri }> {
    const manifest = document.getText();
    if (Buffer.byteLength(manifest) > fileLimit) throw new Error('The manifest is larger than the current size limit.');
    const { root, lock: lockUri, importer } = await projectFor(document);
    const rootUri = vscode.Uri.joinPath(root, manifestName);
    const openRoot = vscode.workspace.textDocuments.find(item => item.uri.toString() === rootUri.toString());
    const [lock, rootText] = await Promise.all([readText(lockUri), importer ? openRoot?.getText() ?? readText(rootUri) : manifest]);
    if (Buffer.byteLength(rootText) > fileLimit) throw new Error('The root manifest is larger than the current size limit.');
    return { manifest, lock, root: rootText, importer, lockUri };
  }

  function reportUri(title: string, text: string): vscode.Uri {
    const extension = title.endsWith('.json') ? '' : '.txt';
    const uri = vscode.Uri.from({ scheme: 'maintainer-lens', path: `/${++reportId}/${title}${extension}` });
    reports.set(uri.toString(), text);
    if (reports.size > 30) reports.delete(reports.keys().next().value!);
    return uri;
  }

  async function scanDocument(document: vscode.TextDocument): Promise<State> {
    try {
      const version = document.version;
      const scanGeneration = generation;
      const { manifest: text, lock: lockText, root: rootText, importer, lockUri: lock } = await readInputs(document);
      const manifest = parseManifest(text);
      const graph = resolveNpm(manifest, JSON.parse(lockText), importer, importer ? parseManifest(rootText) : manifest);
      const keys = new Set(publicSubjects(graph).map(subjectKey));
      const checks = new Map([...currentChecks()].filter(([key]) => keys.has(key)));
      const key = document.uri.toString();
      const rawName = typeof manifest.value.name === 'string' ? manifest.value.name : undefined;
      const rawVersion = typeof manifest.value.version === 'string' ? manifest.value.version : undefined;
      const projectTitle = rawName ? `${rawName}${rawVersion ? `@${rawVersion}` : ''}${importer ? ` (${importer})` : ''}` : importer || 'Workspace root';
      const scan: Scan = { documentUri: key, projectTitle, lock, graph, rows: analyze(manifest, graph, checks), checks: [...checks.values()], checksMap: checks, manifestHash: sha256(text), lockHash: sha256(lockText), rootManifestHash: sha256(rootText) };
      const prior = previousScans.get(key);
      if (graph.status === 'unavailable' && prior?.lockHash === scan.lockHash && prior.lock.toString() === lock.toString()) {
        scan.previous = new Map(prior.rows.filter(row => row.findings.length).map(row => [declarationKey(row), row]));
      }
      if (graph.status !== 'unavailable' && version === document.version && scanGeneration === generation && !document.isClosed) previousScans.set(key, scan);
      return { scan };
    } catch (error) {
      return { message: error instanceof SyntaxError ? 'The lockfile has invalid JSON.' : error instanceof Error ? error.message : 'Could not inspect the manifest.' };
    }
  }

  function stateFor(document: vscode.TextDocument): Promise<State> {
    const key = document.uri.toString();
    const previous = scans.get(key);
    if (previous?.version === document.version && Date.now() - previous.createdAt < 60_000) return previous.promise;
    const promise = scanDocument(document);
    scans.set(key, { version: document.version, createdAt: Date.now(), promise });
    return promise;
  }

  function refresh(): void {
    generation++;
    scans.clear();
    if (refreshTimer) clearTimeout(refreshTimer);
    const requestedGeneration = generation;
    refreshTimer = setTimeout(() => {
      hintEvents.fire();
      for (const document of vscode.workspace.textDocuments.filter(isManifest)) {
        const version = document.version;
        void stateFor(document).then(state => {
          if (document.isClosed || document.version !== version || generation !== requestedGeneration) return;
          const items: vscode.Diagnostic[] = [];
          if ('scan' in state) {
            const threshold = vscode.workspace.getConfiguration('maintainerLens', document.uri).get<number>('diagnosticMinScore', 7);
            for (const row of state.scan.rows) {
              const top = row.findings[0];
              if (!top || top.advisory.score === undefined || top.advisory.score < threshold) continue;
              const item = new vscode.Diagnostic(rangeFor(document, row), `${advisoryLabel(row)}: ${top.occurrence.name}@${top.occurrence.version} (${top.advisory.id})`, vscode.DiagnosticSeverity.Warning);
              item.source = 'Maintainer Lens';
              item.code = top.advisory.id;
              items.push(item);
            }
          }
          diagnostics.set(document.uri, items);
          if ('scan' in state && state.scan.graph.status !== 'unavailable') {
            for (const panel of pathPanels) {
              if (panel.documentUri === document.uri.toString()) void panel.update(state.scan);
            }
          }
        });
      }
    }, 180);
  }

  async function openReport(document: vscode.TextDocument, offset?: number): Promise<void> {
    const state = await stateFor(document);
    if ('message' in state) {
      void vscode.window.showInformationMessage(state.message);
      return;
    }
    const { graph, rows } = state.scan;
    const selected = offset === undefined ? rows : rows.filter(row => row.declaration.offset === offset);
    const lines = [
      'Maintainer Lens',
      `npm importer: ${graph.importer || '(root)'}   Lockfile path evidence: ${graph.status}`,
      'Scope: regular npm root dependency declarations and supported transitive paths.',
      'Scores describe known advisories on documented lockfile paths. Runtime use requires separate evidence.',
      '',
      ...graph.issues.filter(issue => !issue.name && issue.from === graph.importer).map(issue => issue.reason),
    ];
    if (!selected.length) lines.push('No dependency declarations in this selection.');
    for (const row of selected) {
      lines.push('', ...rowLines(row), '');
      const prior = state.scan.previous?.get(declarationKey(row));
      if (prior) lines.push('Previous matching manifest and lockfile', ...rowLines(prior), '');
    }
    const uri = reportUri('Dependency evidence', lines.join('\n'));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { viewColumn: vscode.ViewColumn.Beside, preview: true });
  }

  function withManifest(action: (document: vscode.TextDocument) => Promise<void>) {
    return async () => {
      const document = vscode.window.activeTextEditor?.document;
      if (!isManifest(document)) {
        void vscode.window.showInformationMessage('Open a workspace package.json to use Maintainer Lens.');
        return;
      }
      try { await action(document); } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Maintainer Lens could not complete the action.');
      }
    };
  }

  async function loadSnapshot(uri: vscode.Uri): Promise<void> {
    if (uri.scheme !== 'file') throw new Error('Select a local JSON advisory snapshot.');
    snapshot = parseSnapshot(await readText(uri, snapshotLimit));
  }

  async function runOsvCheck(document: vscode.TextDocument): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Online advisory checks require a trusted workspace.');
    if (onlineController) throw new Error('An online check is already in progress.');
    const state = await stateFor(document);
    if ('message' in state) throw new Error(state.message);
    const subjects = publicSubjects(state.scan.graph);
    if (!subjects.length) throw new Error(state.scan.graph.issues[0]?.reason ?? 'No exact versions with explicit public npm tarball evidence were found.');
    const controller = new AbortController();
    onlineController = controller;
    try {
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Checking ${subjects.length} public npm versions with OSV`, cancellable: true }, async (_, token) => {
        const subscription = token.onCancellationRequested(() => controller.abort());
        if (token.isCancellationRequested) controller.abort();
        try { return await checkOsv(subjects, controller.signal); } finally { subscription.dispose(); }
      });
      for (const subject of subjects) live.delete(subjectKey(subject));
      for (const record of result.checks) live.set(subjectKey(record.subject), record);
      while (live.size > 10_000) live.delete(live.keys().next().value!);
      refresh();
      void vscode.window.showInformationMessage(`Maintainer Lens checked ${result.checks.length} public npm versions.${result.failed ? ` ${result.failed} online lookups failed.` : ''}`);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      onlineController = undefined;
    }
  }

  async function runThreatEnrich(document: vscode.TextDocument): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Online threat context requires a trusted workspace.');
    const state = await stateFor(document);
    if ('message' in state) throw new Error(state.message);
    const ids = cveIds(state.scan.checks.flatMap(check => check.advisories.flatMap(advisory => [advisory.id, ...advisory.aliases])));
    if (!ids.length) throw new Error('Check dependencies for advisories with CVE identifiers first.');
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking public CVE context with CISA and FIRST', cancellable: true }, async (_, token) => {
      const controller = new AbortController();
      const stop = token.onCancellationRequested(() => controller.abort());
      if (token.isCancellationRequested) controller.abort();
      try { return await fetchThreatContext(ids, controller.signal); } catch (error) {
        if (!controller.signal.aborted) throw error;
        return undefined;
      } finally { stop.dispose(); }
    });
    if (!result) return;
    for (const [id, signals] of result.context) threatSignals.set(id, signals);
    while (threatSignals.size > 5000) threatSignals.delete(threatSignals.keys().next().value!);
    refresh();
    void vscode.window.showInformationMessage(`Checked context for ${result.checked} CVEs${result.checked < ids.length ? ` of ${ids.length}` : ''}.${result.unavailable.length ? ` Unavailable: ${result.unavailable.join(', ')}.` : ''}`);
  }

  const watch = vscode.workspace.createFileSystemWatcher('**/{package.json,package-lock.json,npm-shrinkwrap.json}');
  const onWorkspaceFile = (uri: vscode.Uri) => { if (!uri.path.split('/').includes('node_modules')) refresh(); };
  context.subscriptions.push(
    diagnostics, hintEvents, watch, watch.onDidChange(onWorkspaceFile), watch.onDidCreate(onWorkspaceFile), watch.onDidDelete(onWorkspaceFile),
    vscode.workspace.onDidOpenTextDocument(document => { if (isManifest(document)) refresh(); }),
    vscode.workspace.onDidChangeTextDocument(event => {
      if (!isManifest(event.document) || !event.contentChanges.length) return;
      diagnostics.delete(event.document.uri);
      refresh();
    }),
    vscode.workspace.onDidCloseTextDocument(document => {
      if (!isManifest(document)) return;
      scans.delete(document.uri.toString());
      previousScans.delete(document.uri.toString());
      diagnostics.delete(document.uri);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh),
    vscode.workspace.onDidChangeConfiguration(event => { if (event.affectsConfiguration('maintainerLens')) refresh(); }),
    { dispose: () => { clearTimeout(refreshTimer); onlineController?.abort(); } },
    vscode.workspace.registerTextDocumentContentProvider('maintainer-lens', { provideTextDocumentContent: uri => reports.get(uri.toString()) ?? '' }),
    vscode.languages.registerInlayHintsProvider(selector, {
      onDidChangeInlayHints: hintEvents.event,
      async provideInlayHints(document, range, token) {
        if (!isManifest(document)) return [];
        const version = document.version;
        const requestedGeneration = generation;
        const state = await stateFor(document);
        if (token.isCancellationRequested || document.version !== version || generation !== requestedGeneration || 'message' in state) return [];
        return state.scan.rows.flatMap(row => {
          const end = rangeFor(document, row).end;
          const position = document.lineAt(end.line).range.end;
          const prior = state.scan.previous?.get(declarationKey(row));
          const label = prior ? `Previous lockfile: ${advisoryLabel(prior)} · update pending` : advisoryLabel(row);
          const showUnchecked = vscode.workspace.getConfiguration('maintainerLens', document.uri).get<boolean>('showUncheckedHints', true);
          if (!showUnchecked && !prior && !row.findings.length) return [];
          if (!label || !range.contains(position)) return [];
          const part = new vscode.InlayHintLabelPart(label);
          part.command = { command: 'maintainerLens.showDeclaration', title: 'Open lockfile evidence', arguments: [document.uri, version, row.declaration.offset] };
          const hint = new vscode.InlayHint(position, [part]);
          hint.paddingLeft = true;
          return [hint];
        });
      },
    }),
    vscode.languages.registerHoverProvider(selector, {
      async provideHover(document, position, token) {
        if (!isManifest(document)) return undefined;
        const version = document.version;
        const requestedGeneration = generation;
        const state = await stateFor(document);
        if (token.isCancellationRequested || document.version !== version || generation !== requestedGeneration || 'message' in state) return undefined;
        const row = state.scan.rows.find(item => rangeFor(document, item).contains(position));
        if (!row) return undefined;
        const markdown = new vscode.MarkdownString('**Maintainer Lens**\n\n');
        markdown.appendText(rowLines(row).slice(0, 36).join('\n'));
        const prior = state.scan.previous?.get(declarationKey(row));
        if (prior) markdown.appendText(`\n\nPrevious matching manifest and lockfile\n${rowLines(prior).slice(0, 30).join('\n')}`);
        return new vscode.Hover(markdown, rangeFor(document, row));
      },
    }),
    vscode.languages.registerCodeActionsProvider(selector, {
      provideCodeActions(document, selection) {
        if (!isManifest(document)) return [];
        try {
          const offset = document.offsetAt(selection.start);
          const declaration = parseManifest(document.getText()).declarations.find(item => offset >= item.offset && offset <= item.valueOffset + item.valueLength);
          if (!declaration) return [];
          const actions = [new vscode.CodeAction('Maintainer Lens: Inspect dependency evidence')];
          actions[0].command = { command: 'maintainerLens.showDeclaration', title: actions[0].title, arguments: [document.uri, document.version, declaration.offset] };
          if (vscode.workspace.isTrusted) {
            const upgrade = new vscode.CodeAction('Maintainer Lens: Review available upgrade');
            upgrade.command = { command: 'maintainerLens.reviewUpgrade', title: upgrade.title, arguments: [document.uri] };
            actions.push(upgrade);
          }
          return actions;
        } catch { return []; }
      },
    }),
    vscode.commands.registerCommand('maintainerLens.inspect', withManifest(openReport)),
    vscode.commands.registerCommand('maintainerLens.openPaths', withManifest(async document => {
      const state = await stateFor(document);
      if ('message' in state) throw new Error(state.message);
      if (state.scan.graph.status === 'unavailable') throw new Error(state.scan.graph.issues[0]?.reason ?? 'Lockfile evidence is unavailable.');
      const resolveDoc = async (documentUri: string) => {
        const target = vscode.workspace.textDocuments.find(item => item.uri.toString() === documentUri)
          ?? await vscode.workspace.openTextDocument(vscode.Uri.parse(documentUri));
        if (!isManifest(target)) throw new Error('The manifest is no longer open.');
        return target;
      };
      openPathView(context, state.scan, {
        checkOnline: async documentUri => runOsvCheck(await resolveDoc(documentUri)),
        enrichThreat: async documentUri => runThreatEnrich(await resolveDoc(documentUri)),
        reviewUpgrade: async (documentUri, introducers) => {
          await vscode.commands.executeCommand('maintainerLens.reviewUpgrade', vscode.Uri.parse(documentUri), introducers);
        },
      }, pathPanels);
    })),
    vscode.commands.registerCommand('maintainerLens.showDeclaration', async (uri: vscode.Uri, version: number, offset: number) => {
      const document = uri && vscode.workspace.textDocuments.find(item => item.uri.toString() === uri.toString());
      if (isManifest(document)) await openReport(document, document.version === version ? offset : undefined);
    }),
    vscode.commands.registerCommand('maintainerLens.openLockEntry', withManifest(async document => {
      const state = await stateFor(document);
      if ('message' in state) throw new Error(state.message);
      const scan = state.scan;
      const hits = new Map(scan.rows.flatMap(row => row.findings.map(item => [item.occurrence.location, item.occurrence] as const)));
      if (!hits.size) throw new Error('No checked findings have a lockfile location to open.');
      const pick = await vscode.window.showQuickPick([...hits.values()].map(node => ({ label: `${node.name}@${node.version}`, description: node.location })), { placeHolder: 'Select an affected locked occurrence' });
      if (!pick) return;
      await openLockOccurrence(scan, pick.description);
    })),
    vscode.commands.registerCommand('maintainerLens.checkOnline', withManifest(runOsvCheck)),
    vscode.commands.registerCommand('maintainerLens.enrichThreatContext', withManifest(runThreatEnrich)),
    vscode.commands.registerCommand('maintainerLens.exportEvidence', withManifest(async document => {
      const state = await stateFor(document);
      if ('message' in state) throw new Error(state.message);
      const uri = await vscode.window.showSaveDialog({ filters: { JSON: ['json'] }, defaultUri: vscode.Uri.joinPath(document.uri, '..', 'maintainer-lens-evidence.json') });
      if (!uri) return;
      const { graph, rows, checks, manifestHash, lockHash, rootManifestHash } = state.scan;
      const payload = {
        schemaVersion: 1, extensionVersion: context.extension.packageJSON.version,
        inputs: { manifestSha256: manifestHash, rootManifestSha256: rootManifestHash, lockfileSha256: lockHash },
        graph: { ...graph, occurrences: [...graph.occurrences.values()] }, declarations: rows, advisoryChecks: checks,
      };
      await vscode.workspace.fs.writeFile(uri, Buffer.from(`${JSON.stringify(payload, null, 2)}\n`));
      void vscode.window.showInformationMessage('Maintainer Lens evidence exported.');
    })),
    vscode.commands.registerCommand('maintainerLens.loadSnapshot', async () => {
      const [uri] = await vscode.window.showOpenDialog({ filters: { JSON: ['json'] }, canSelectMany: false }) ?? [];
      if (!uri) return;
      try {
        await loadSnapshot(uri);
        await context.workspaceState.update(snapshotStateKey, uri.toString());
        refresh();
        void vscode.window.showInformationMessage(`Loaded advisory evidence for ${snapshot.size} exact npm versions.`);
      } catch (error) {
        void vscode.window.showErrorMessage(`Could not load the snapshot: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }),
    vscode.commands.registerCommand('maintainerLens.clearSnapshot', async () => {
      snapshot.clear();
      await context.workspaceState.update(snapshotStateKey, undefined);
      refresh();
    }),
  );

  registerWorkflows(context, { readInputs, readText, checks: currentChecks, reportUri, isManifest });

  const saved = context.workspaceState.get<string>(snapshotStateKey);
  if (saved) {
    try { await loadSnapshot(vscode.Uri.parse(saved)); } catch {
      void vscode.window.showWarningMessage('Maintainer Lens could not reopen the offline snapshot. Use Load Offline Advisory Snapshot to select it again.');
    }
  }
  refresh();
}
