import * as vscode from 'vscode';
import { valid } from 'semver';
import { createHash } from 'node:crypto';
import { analyze, parseManifest, publicSubjects, registrySpec, resolveNpm, severity, subjectKey, type AdvisoryCheck, type Subject } from './engine';
import { checkOsv } from './advisories';
import { collectMemberships, publishedVersions } from './registry';
import { candidateVersions, compareEvidence, compareReviewPlans, describeCandidate, parseAccountList, readMembershipSnapshot, reviewInputs, suggestPlans, type CapturedInputs, type MembershipSnapshot, type ReviewProject } from './workflows';

type Services = {
  readInputs(document: vscode.TextDocument): Promise<CapturedInputs>;
  readText(uri: vscode.Uri, limit?: number): Promise<string>;
  checks(): Map<string, AdvisoryCheck>;
  reportUri(title: string, text: string): vscode.Uri;
  isManifest(document?: vscode.TextDocument): document is vscode.TextDocument;
};

const commands = 'maintainerLens.';
const capturedLimit = 32 * 1024 * 1024;

function graphFrom(inputs: CapturedInputs) {
  const manifest = parseManifest(inputs.manifest);
  const graph = resolveNpm(manifest, JSON.parse(inputs.lock), inputs.importer, parseManifest(inputs.root));
  return { manifest, graph };
}

function fingerprints(inputs: CapturedInputs) {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  return { manifest: hash(inputs.manifest), lockfile: hash(inputs.lock), rootManifest: hash(inputs.root) };
}

function assertTrusted(): void {
  if (!vscode.workspace.isTrusted) throw new Error('Online checks require a trusted workspace.');
}

async function progress<T>(title: string, work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  return vscode.window.withProgress({ title, cancellable: true, location: vscode.ProgressLocation.Notification }, async (_, token) => {
    const controller = new AbortController();
    const cancel = token.onCancellationRequested(() => controller.abort());
    if (token.isCancellationRequested) controller.abort();
    try { return await work(controller.signal); } catch (error) {
      if (!controller.signal.aborted) throw error;
      return undefined;
    } finally { cancel.dispose(); }
  });
}

async function showReport(services: Services, title: string, text: string): Promise<void> {
  const report = await vscode.workspace.openTextDocument(services.reportUri(title, text));
  await vscode.window.showTextDocument(report, { viewColumn: vscode.ViewColumn.Beside, preview: true });
}

export function registerWorkflows(context: vscode.ExtensionContext, service: Services): void {
  function command(name: string, handler: (...args: unknown[]) => Promise<void>): void {
    context.subscriptions.push(vscode.commands.registerCommand(commands + name, async (...args: unknown[]) => {
      try { await handler(...args); } catch (error) {
        void vscode.window.showErrorMessage(`Maintainer Lens: ${error instanceof Error ? error.message : 'Could not complete the action.'}`);
      }
    }));
  }

  function manifestDocument(target?: unknown): vscode.TextDocument {
    const document = target instanceof vscode.Uri ? vscode.workspace.textDocuments.find(item => item.uri.toString() === target.toString()) : vscode.window.activeTextEditor?.document;
    if (!service.isManifest(document)) throw new Error('Open a workspace package.json to use this command.');
    return document;
  }

  async function saveFile(title: string, filename: string, data: unknown, limit = capturedLimit) {
    const base = vscode.workspace.workspaceFolders?.[0]?.uri;
    const uri = await vscode.window.showSaveDialog({ title, filters: { JSON: ['json'] }, defaultUri: base && vscode.Uri.joinPath(base, filename) });
    if (!uri) return false;
    const bytes = Buffer.from(`${JSON.stringify(data, null, 2)}\n`);
    if (bytes.length > limit) throw new Error('The export exceeds the current size limit.');
    await vscode.workspace.fs.writeFile(uri, bytes);
    return true;
  }

  async function chooseFile(title: string) {
    return (await vscode.window.showOpenDialog({ title, canSelectMany: false, filters: { JSON: ['json'] } }))?.[0];
  }

  async function onlineChecks(subjects: Subject[]) {
    assertTrusted();
    const unique = [...new Map(subjects.map(subject => [subjectKey(subject), subject])).values()];
    return progress(`Checking ${unique.length} public npm versions with OSV`, signal => checkOsv(unique, signal));
  }

  command('saveBaseline', async target => {
    const { manifest, lock, root, importer } = await service.readInputs(manifestDocument(target));
    const inputs = { manifest, lock, root, importer };
    const { graph } = graphFrom(inputs);
    if (graph.status === 'unavailable') throw new Error(graph.issues[0].reason);
    await saveFile('Save the manifest and lockfile as a comparison baseline', 'maintainer-lens-baseline.json', { schemaVersion: 1, kind: 'npm-baseline', ...inputs });
  });

  command('compareBaseline', async target => {
    const document = manifestDocument(target);
    const file = await chooseFile('Select a Maintainer Lens baseline');
    if (!file) return;
    const baseline = JSON.parse(await service.readText(file, capturedLimit)) as Partial<CapturedInputs> & { schemaVersion?: number; kind?: string };
    if (baseline?.schemaVersion !== 1 || baseline.kind !== 'npm-baseline' || ![baseline.manifest, baseline.lock, baseline.root, baseline.importer].every(item => typeof item === 'string')) {
      throw new Error('Select a baseline saved by Maintainer Lens.');
    }
    const current = await service.readInputs(document);
    if (current.importer !== baseline.importer) throw new Error('The baseline belongs to a different npm importer.');
    const left = graphFrom(baseline as CapturedInputs);
    const right = graphFrom(current);
    if (left.manifest.value.name !== right.manifest.value.name) throw new Error('The baseline belongs to a different package name.');
    const mode = await vscode.window.showQuickPick(['Use loaded and cached evidence', ...(vscode.workspace.isTrusted ? ['Refresh both sides with OSV'] : [])], { placeHolder: 'Choose one advisory evidence set for both lockfiles' });
    if (!mode) return;
    let checks = service.checks();
    let status = 'Current offline and cached evidence';
    if (mode.startsWith('Refresh')) {
      const result = await onlineChecks([...publicSubjects(left.graph), ...publicSubjects(right.graph)]);
      if (!result) return;
      checks = new Map(result.checks.map(check => [subjectKey(check.subject), check]));
      status = `Shared OSV lookup: ${result.checks.length} successful, ${result.failed} failed`;
    }
    const checkedKeys = new Set(checks.keys());
    const comparison = compareEvidence({ graph: left.graph, rows: analyze(left.manifest, left.graph, checks), checkedKeys }, { graph: right.graph, rows: analyze(right.manifest, right.graph, checks), checkedKeys });
    const lines = ['Maintainer Lens · Lockfile comparison', status, '',
      `Baseline coverage: ${comparison.previouslyComplete ? 'complete in scope' : 'partial or unavailable'}`,
      `Current coverage: ${comparison.currentlyComplete ? 'complete in scope' : 'partial or unavailable'}`,
      ...left.graph.issues.slice(0, 10).map(issue => `Baseline gap: ${issue.reason}`),
      ...right.graph.issues.slice(0, 10).map(issue => `Current gap: ${issue.reason}`),
      '', ...comparison.changes.flatMap(row => [ `${row.status} | ${row.name} | ${row.id}`, ...row.before.map(path => `  Before: ${path}`), ...row.after.map(path => `  After:  ${path}`), '' ])];
    if (!comparison.changes.length) lines.push('No advisory differences were documented in the available evidence.');
    await showReport(service, 'Lockfile comparison', lines.join('\n'));
    const paths = 'Compare path lists';
    const save = 'Export comparison';
    const action = await vscode.window.showInformationMessage('Lockfile comparison ready.', paths, save);
    if (action === paths) {
      const inventory = (side: ReturnType<typeof graphFrom>) => side.graph.edges.map(edge => `${edge.from || '(importer)'} → ${edge.to} (${side.graph.occurrences.get(edge.to)?.version ?? '?'})`).sort().join('\n');
      await vscode.commands.executeCommand('vscode.diff', service.reportUri('Baseline dependency paths', inventory(left)), service.reportUri('Current dependency paths', inventory(right)), 'Maintainer Lens · Lockfile paths');
    }
    if (action === save) {
      const keys = new Set([...publicSubjects(left.graph), ...publicSubjects(right.graph)].map(subjectKey));
      await saveFile('Export the advisory comparison', 'maintainer-lens-comparison.json', {
        schemaVersion: 1, kind: 'lockfile-comparison', extensionVersion: context.extension.packageJSON.version,
        baseline: fingerprints(baseline as CapturedInputs), current: fingerprints(current),
        coverageIssues: { before: left.graph.issues, after: right.graph.issues },
        checks: [...checks].filter(([key]) => keys.has(key)).map(([, check]) => check), ...comparison,
      });
    }
  });

  command('reviewUpgrade', async (target, preferredNames?: unknown) => {
    assertTrusted();
    const document = manifestDocument(target);
    const original = document.getText();
    const documentVersion = document.version;
    const { manifest, graph } = graphFrom(await service.readInputs(document));
    if (graph.status === 'unavailable') throw new Error(graph.issues[0].reason);
    const preferred = Array.isArray(preferredNames) ? new Set(preferredNames.filter((item): item is string => typeof item === 'string')) : undefined;
    const allEligible = manifest.declarations.flatMap(declaration => {
      const edge = graph.edges.find(item => item.from === graph.importer && item.name === declaration.name);
      const occurrence = edge && graph.occurrences.get(edge.to);
      return occurrence?.publicRegistry ? [{ label: declaration.name, description: `Locked ${occurrence.version}`, declaration, occurrence }] : [];
    });
    const eligible = preferred?.size ? allEligible.filter(item => preferred.has(item.label)) : allEligible;
    if (!eligible.length) throw new Error('No direct public npm dependencies are available to review.');
    const picked = eligible.length === 1 && preferred?.size
      ? eligible[0]
      : await vscode.window.showQuickPick(eligible, { placeHolder: 'Choose a direct public dependency to check with npm and OSV' });
    if (!picked) return;
    const { declaration, occurrence } = picked;
    const spec = registrySpec(declaration.name, declaration.spec);
    if (!spec) throw new Error('The selected dependency uses an unsupported specifier.');
    const versions = await progress(`Looking up public versions of ${spec.name}`, signal => publishedVersions(spec.name, signal));
    if (!versions) return;
    const candidates = candidateVersions(versions, occurrence.version, spec.range);
    if (!candidates.length) throw new Error('No newer published stable candidate was found.');
    const result = await onlineChecks(candidates.map(version => ({ name: spec.name, version })));
    if (!result) return;
    const checked = new Map(result.checks.map(row => [row.subject.version, row]));
    const available = candidates.map(version => {
      const row = checked.get(version);
      const advisories = row?.advisories;
      const status = !advisories ? 'Unchecked' : advisories.length ? `${advisories.length} direct findings` : 'No known direct matches';
      return { label: version, description: status, detail: describeCandidate(version, occurrence.version, spec.range), row };
    });
    const candidate = await vscode.window.showQuickPick(available, { placeHolder: 'Select a candidate to preview an exact version pin' });
    if (!candidate) return;
    const range = new vscode.Range(document.positionAt(declaration.valueOffset), document.positionAt(declaration.valueOffset + declaration.valueLength));
    const pin = declaration.spec.startsWith('npm:') ? `npm:${spec.name}@${candidate.label}` : candidate.label;
    const replacement = JSON.stringify(pin);
    const modified = original.slice(0, declaration.valueOffset) + replacement + original.slice(declaration.valueOffset + declaration.valueLength);
    await vscode.commands.executeCommand('vscode.diff', service.reportUri('Current package.json', original), service.reportUri('Proposed package.json', modified), `Maintainer Lens · ${declaration.name} ${candidate.label}`);
    const apply = 'Apply manifest pin';
    const choices = candidate.row?.advisories.length === 0 ? [apply] : [];
    const choice = await vscode.window.showInformationMessage(`${candidate.description}. Dependency paths still need an updated lockfile.`, ...choices);
    if (choice !== apply) return;
    if (document.isClosed || document.version !== documentVersion || document.getText() !== original) throw new Error('The manifest changed during review. Open a fresh preview.');
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, range, replacement);
    if (!await vscode.workspace.applyEdit(edit)) throw new Error('VS Code could not apply the manifest edit.');
    void vscode.window.showInformationMessage('Manifest updated. Update the lockfile with your package manager, then run Compare With Saved Baseline.');
  });

  command('checkProposed', async target => {
    assertTrusted();
    const manifest = parseManifest(manifestDocument(target).getText());
    const declarations = manifest.declarations.flatMap(declaration => {
      const spec = registrySpec(declaration.name, declaration.spec);
      return spec ? [{ label: declaration.name, description: declaration.spec, spec }] : [];
    });
    if (!declarations.length) throw new Error('No supported dependency declarations were found in this manifest.');
    const pick = await vscode.window.showQuickPick(declarations, { placeHolder: 'Choose a declaration to check against the public npm registry and OSV' });
    if (!pick) return;
    const versions = await progress(`Checking published versions of ${pick.spec.name}`, signal => publishedVersions(pick.spec.name, signal, { includeDeprecated: true }));
    if (!versions) return;
    const exact = valid(pick.spec.range);
    const candidates = exact ? versions.filter(version => version === exact) : candidateVersions(versions, '0.0.0', pick.spec.range, 12, true);
    if (!candidates.length) throw new Error('No eligible published version matched that requested specifier.');
    const result = await onlineChecks(candidates.map(version => ({ name: pick.spec.name, version })));
    if (!result) return;
    const checks = new Map(result.checks.map(check => [check.subject.version, check]));
    await showReport(service, 'Proposed dependency check', [`${pick.spec.name} ${pick.spec.range}`, 'Published candidates checked for direct advisory matches. A resolved dependency graph requires a matching lockfile.', '', ...candidates.flatMap(version => {
      const check = checks.get(version);
      return [`${version} · ${!check ? 'Unchecked' : check.advisories.length ? 'Known matches' : 'No known direct matches'}`, ...(check?.advisories ?? []).map(item => `  ${item.id} · ${severity(item.score)}${item.score === undefined ? '' : ` ${item.score}`}`)];
    })].join('\n'));
  });

  let membership: MembershipSnapshot | undefined;
  async function chooseProjects(): Promise<ReviewProject[] | undefined> {
    const files = await vscode.workspace.findFiles('**/package.json', '**/{node_modules,.git,dist,build,vendor}/**', 250);
    const picks = await vscode.window.showQuickPick(files.filter(uri => uri.scheme === 'file').map(uri => ({ label: vscode.workspace.asRelativePath(uri, true), uri })).sort((a, b) => a.label.localeCompare(b.label)), { canPickMany: true, placeHolder: 'Select npm applications and workspace importers to compare' });
    if (!picks?.length) return undefined;
    if (picks.length > 30) throw new Error('Select at most 30 applications per comparison.');
    const result: ReviewProject[] = [];
    for (const pick of picks) {
      try {
        const document = await vscode.workspace.openTextDocument(pick.uri);
        const inputs = await service.readInputs(document);
        result.push({ label: pick.label, graph: graphFrom(inputs).graph, fingerprints: fingerprints(inputs) });
      } catch {
        result.push({ label: pick.label });
      }
    }
    return result;
  }

  command('reviewPlans', async () => {
    const projects = await chooseProjects();
    if (!projects) return;
    const sources = [...(membership ? ['Use current maintainer snapshot'] : []), 'Load maintainer snapshot JSON', ...(vscode.workspace.isTrusted ? ['Collect public npm maintainer observations'] : [])];
    const source = await vscode.window.showQuickPick(sources, { placeHolder: 'Choose dated exact-version maintainer evidence' });
    if (!source) return;
    if (source.startsWith('Load')) {
      const file = await chooseFile('Open an npm maintainer snapshot');
      if (!file) return;
      membership = readMembershipSnapshot(JSON.parse(await service.readText(file)));
    } else if (source.startsWith('Collect')) {
      assertTrusted();
      const subjects = projects.flatMap(project => project.graph ? publicSubjects(project.graph) : []);
      const gathered = await progress('Collecting public npm maintainer metadata', signal => collectMemberships(subjects, signal));
      if (!gathered) return;
      membership = gathered.snapshot;
      if (gathered.failed) void vscode.window.showInformationMessage(`${gathered.failed} exact versions did not return usable maintainer records.`);
    }
    if (!membership) return;
    const input = reviewInputs(projects, membership);
    const planMode = await vscode.window.showQuickPick(['Enter two review plans', 'Compare most connected with greedy coverage'], { placeHolder: 'Compare equal-budget maintainer review plans' });
    if (!planMode) return;
    let left: string[];
    let right: string[];
    if (planMode.startsWith('Enter')) {
      const a = await vscode.window.showInputBox({ prompt: 'Plan A account names, separated by commas' });
      if (a === undefined) return;
      left = parseAccountList(a);
      const b = await vscode.window.showInputBox({ prompt: `Plan B account names, using the same ${left.length} review slots` });
      if (b === undefined) return;
      right = parseAccountList(b);
    } else {
      const budget = await vscode.window.showInputBox({ prompt: 'Number of review slots in each plan', value: '5', validateInput: value => /^[1-9][0-9]{0,2}$/.test(value) ? undefined : 'Enter a positive whole number.' });
      if (budget === undefined) return;
      const plans = suggestPlans(input, Number(budget));
      left = plans.baseline;
      right = plans.greedy;
    }
    const { rows, turnover, net } = compareReviewPlans(input, left, right);
    const percent = (values: number[]) => values.map(value => `${(value * 100).toFixed(1)}%`).join(' to ');
    const cell = (hits: { account: string; subject: string; path: string[] }[], possible: number[]) => hits.length ? 'Documented hit' : possible.every(value => value === 0) ? 'Documented absence' : 'Unresolved';
    const lines = ['Maintainer Lens · Review coverage', `Registry observations: ${membership.observedAt}`,
      'Coverage describes documented registry associations along lockfile paths. It does not establish publishing authority.',
      `Budget: ${left.length} per plan`, `Plan A: ${left.join(', ')}`, `Plan B: ${right.join(', ')}`,
      `Applications switching coverage: ${percent(turnover)}`, `Net coverage change (B minus A): ${percent(net)}`, '',
      ...rows.flatMap(row => [`${row.label} | A: ${cell(row.left, row.feasible.map(pair => pair[0]))} | B: ${cell(row.right, row.feasible.map(pair => pair[1]))}`,
        ...row.left.map(hit => `  A: ${hit.account} → ${hit.subject}\n     ${hit.path.join(' → ')}`), ...row.right.map(hit => `  B: ${hit.account} → ${hit.subject}\n     ${hit.path.join(' → ')}`),
        ...(row.missing ? [`  Occurrences without usable maintainer evidence: ${row.missing}`] : []), ''])];
    await showReport(service, 'Review coverage', lines.join('\n'));
    const save = 'Export review comparison';
    if (await vscode.window.showInformationMessage('Review coverage comparison ready.', save) === save) {
      await saveFile('Export the review coverage comparison', 'maintainer-lens-review.json', {
        schemaVersion: 1, kind: 'maintainer-review-comparison', extensionVersion: context.extension.packageJSON.version,
        observedAt: membership.observedAt, planA: left, planB: right, rows, turnover, net,
      });
    }
  });

  command('exportMaintainers', async () => {
    if (!membership) throw new Error('Compare review plans first to load or collect maintainer observations.');
    await saveFile('Export exact-version maintainer observations', 'maintainer-lens-memberships.json', { schemaVersion: 1, observedAt: membership.observedAt, memberships: [...membership.records.values()].map(record => ({ ...record.subject, accounts: record.accounts })) }, 8 * 1024 * 1024);
  });

  command('workspaceFindings', async () => {
    const discovered = await vscode.workspace.findFiles('**/package.json', '**/{node_modules,.git,dist,build,vendor}/**', 251);
    const files = discovered.filter(uri => uri.scheme === 'file').slice(0, 250);
    if (!files.length) throw new Error('Open a workspace containing an npm manifest.');
    const checks = service.checks();
    const lines = ['Maintainer Lens · Workspace findings', 'Uses loaded and cached evidence. Check a manifest with OSV to refresh it.', '', ...(discovered.length > 250 ? ['The workspace listing is limited to 250 manifests.', ''] : [])];
    const projects = await progress('Inspecting npm workspace manifests', async signal => {
      const summaries: string[] = [];
      for (const uri of files) {
        signal.throwIfAborted();
        const label = vscode.workspace.asRelativePath(uri, true);
        try {
          const document = await vscode.workspace.openTextDocument(uri);
          const { manifest, graph } = graphFrom(await service.readInputs(document));
          const rows = analyze(manifest, graph, checks);
          const subjects = publicSubjects(graph);
          const checked = subjects.filter(subject => checks.has(subjectKey(subject))).length;
          summaries.push(`${label} · ${graph.status} paths · ${checked}/${subjects.length} public versions checked`);
          for (const row of rows) {
            const ids = [...new Set(row.findings.map(item => item.advisory.id))];
            if (ids.length) summaries.push(`  ${row.declaration.name} · ${severity(row.findings[0].advisory.score)} · ${ids.join(', ')}`);
          }
          summaries.push(...graph.issues.slice(0, 3).map(issue => `  ${issue.name ? `${issue.name}: ` : ''}${issue.reason}`), '');
        } catch (error) { summaries.push(`${label} · unavailable`, `  ${error instanceof Error ? error.message : 'Could not read npm inputs.'}`, ''); }
      }
      return summaries;
    });
    if (projects) await showReport(service, 'Workspace findings', [...lines, ...projects].join('\n'));
  });

  command('exportAdvisorySnapshot', async target => {
    const { graph } = graphFrom(await service.readInputs(manifestDocument(target)));
    if (graph.status === 'unavailable') throw new Error(graph.issues[0].reason);
    const available = service.checks();
    const checks = publicSubjects(graph).flatMap(subject => {
      const check = available.get(subjectKey(subject));
      if (!check) return [];
      const advisories = check.advisories.map(({ id, aliases, summary, score, vector }) => ({ id, aliases, summary, score, vector }));
      return [{ ...subject, advisories, observedAt: check.observedAt }];
    });
    if (!checks.length) throw new Error('Check public package versions or load a snapshot first.');
    await saveFile('Save reproducible offline advisory evidence', 'maintainer-lens-advisory-snapshot.json', { schemaVersion: 1, observedAt: new Date().toISOString(), checks }, 8 * 1024 * 1024);
  });
}
