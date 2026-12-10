const assert = require('node:assert/strict');
const test = require('node:test');
const { analyze, parseManifest, publicSubjects, resolveNpm } = require('../dist/engine.cjs');
const { parseSnapshot } = require('../dist/advisories.cjs');
const { buildPathModel } = require('../dist/path-model.cjs');

const published = (name, version = '1.0.0', fields = {}) => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`,
  ...fields,
});
const document = value => parseManifest(JSON.stringify(value));
const locked = (root, records) => ({ lockfileVersion: 3, packages: { '': root, ...records } });
const observedAt = '2026-12-10T09:00:00Z';
const snapshot = checks => parseSnapshot(JSON.stringify({ schemaVersion: 1, observedAt, checks }));

test('retains two paths converging on the same occurrence and attributes it to both direct introducers', () => {
  const root = { name: 'app', dependencies: { alpha: '^1.0.0', beta: '^1.0.0' } };
  const lock = locked(root, {
    'node_modules/alpha': published('alpha', '1.0.0', { dependencies: { common: '^1.0.0' } }),
    'node_modules/beta': published('beta', '1.0.0', { dependencies: { common: '^1.0.0' } }),
    'node_modules/common': published('common'),
  });
  const manifest = document(root);
  const graph = resolveNpm(manifest, lock);
  const checks = snapshot([{ name: 'common', version: '1.0.0', advisories: [{ id: 'EXAMPLE-1', score: 8.1 }] }]);
  const rows = analyze(manifest, graph, checks);
  assert.equal(graph.status, 'complete');
  assert.equal(graph.edges.length, 4);
  assert.equal(publicSubjects(graph).length, 3);
  assert.deepEqual(rows.map(row => row.findings[0].path.map(edge => edge.name)), [['alpha', 'common'], ['beta', 'common']]);
  assert.deepEqual(rows.map(row => [row.checked, row.unchecked]), [[1, 1], [1, 1]]);
  const view = buildPathModel(graph, rows, checks, 'app@1.0.0');
  assert.equal(view.omitted, 0);
  assert.equal(view.totalOccurrences, 3);
  assert.equal(view.checkedCount, 1);
  assert.equal(view.uncheckedCount, 2);
  assert.equal(view.findingCount, 1);
  assert.equal(view.edges.filter(edge => edge.highlighted).length, 4);
  const findingNode = view.nodes.find(node => node.kind === 'finding');
  assert.equal(findingNode.label, 'common@1.0.0');
  assert.deepEqual(findingNode.introducers, ['alpha', 'beta']);
  assert.equal(findingNode.paths.length, 2);
  assert.equal(findingNode.isHub, true);
  assert.ok(findingNode.cautions.some(caution => caution.kind === 'advisory'));
  assert.ok(findingNode.cautions.some(caution => caution.kind === 'hub'));
});

test('captures install script, deprecated, and hub caution signals in path model', () => {
  const root = { name: 'app', dependencies: { alpha: '^1.0.0', beta: '^1.0.0' } };
  const lock = locked(root, {
    'node_modules/alpha': published('alpha', '1.0.0', { dependencies: { nativeTool: '1.0.0', legacy: '1.0.0' } }),
    'node_modules/beta': published('beta', '1.0.0', { dependencies: { legacy: '1.0.0' } }),
    'node_modules/nativeTool': published('nativeTool', '1.0.0', { hasInstallScript: true }),
    'node_modules/legacy': published('legacy', '1.0.0', { deprecated: 'Use replacement-pkg instead' }),
  });
  const manifest = document(root);
  const graph = resolveNpm(manifest, lock);
  const view = buildPathModel(graph, analyze(manifest, graph, new Map()), new Map(), 'app@1.0.0');
  assert.equal(view.installScriptCount, 1);
  assert.equal(view.deprecatedCount, 1);
  assert.equal(view.sharedHubCount, 1);
  const scriptNode = view.nodes.find(node => node.name === 'nativeTool');
  assert.equal(scriptNode.hasInstallScript, true);
  assert.ok(scriptNode.cautions.some(caution => caution.kind === 'script'));
  const legacyNode = view.nodes.find(node => node.name === 'legacy');
  assert.equal(legacyNode.deprecated, 'Use replacement-pkg instead');
  assert.equal(legacyNode.isHub, true);
  assert.ok(legacyNode.cautions.some(caution => caution.kind === 'deprecated'));
  assert.ok(legacyNode.cautions.some(caution => caution.kind === 'hub'));
});

test('uses the closest locked version and keeps a different hoisted version distinct', () => {
  const root = { dependencies: { alpha: '1.0.0', beta: '1.0.0' } };
  const manifest = document(root);
  const graph = resolveNpm(manifest, locked(root, {
    'node_modules/alpha': published('alpha', '1.0.0', { dependencies: { common: '1.0.0' } }),
    'node_modules/alpha/node_modules/common': published('common'),
    'node_modules/beta': published('beta', '1.0.0', { dependencies: { common: '2.0.0' } }),
    'node_modules/common': published('common', '2.0.0'),
  }));
  assert.equal(graph.status, 'complete');
  const rows = analyze(manifest, graph, snapshot([
    { name: 'common', version: '1.0.0', advisories: [{ id: 'EXAMPLE-1' }] },
    { name: 'common', version: '2.0.0', advisories: [] },
  ]));
  assert.equal(rows[0].findings[0].occurrence.location, 'node_modules/alpha/node_modules/common');
  assert.equal(rows[1].findings.length, 0);
  assert.equal(rows[1].checked, 1);
});

test('checks eligible aliases and omits non-public registry coordinates from the advisory request', () => {
  const root = { devDependencies: { localAlias: 'npm:@example/public@^1.0.0', privatePackage: '^1.0.0' } };
  const graph = resolveNpm(document(root), locked(root, {
    'node_modules/localAlias': published('@example/public', '1.0.0', { name: '@example/public', dev: true }),
    'node_modules/privatePackage': { version: '1.0.0', resolved: 'https://internal.example/package/-/package-1.0.0.tgz', dev: true },
  }));
  assert.equal(graph.status, 'complete');
  assert.deepEqual(publicSubjects(graph), [{ name: '@example/public', version: '1.0.0' }]);
});

test('requires the root workspace pattern and validates the requested declarations', () => {
  const root = { name: 'workspace', workspaces: ['packages/*'] };
  const child = { name: 'service', dependencies: { pkg: '^1.0.0' } };
  const lock = locked(root, { 'packages/service': child, 'node_modules/pkg': published('pkg') });
  const inspect = (manifest, rootManifest) => resolveNpm(document(manifest), lock, 'packages/service', document(rootManifest));
  assert.equal(inspect(child, root).status, 'complete');
  assert.equal(inspect({ ...child, dependencies: { pkg: '^2.0.0' } }, root).status, 'unavailable');
  assert.equal(inspect(child, { ...root, workspaces: ['elsewhere/*'] }).status, 'unavailable');
});

test('preserves optional and peer gaps, including a dependency listed as optional', () => {
  const root = { dependencies: { opt: '1.0.0' }, optionalDependencies: { opt: '1.0.0' }, peerDependencies: { peer: '1.0.0' } };
  const graph = resolveNpm(document(root), locked(root, { 'node_modules/opt': published('opt'), 'node_modules/peer': published('peer') }));
  assert.equal(graph.status, 'partial');
  assert.equal(graph.edges.length, 0);
  assert.deepEqual(graph.issues.map(issue => issue.name), ['opt', 'peer']);
});

test('rejects duplicate declarations and preserves the editor location of a scoped name', () => {
  assert.throws(() => parseManifest('{"dependencies":{"a":"1","a":"2"}}'), /duplicate/);
  assert.throws(() => parseManifest('{"dependencies":{},"dependencies":{}}'), /ambiguous/);
  const source = '{\n  "dependencies": {"@example/pkg": "^1.0.0"}\n}';
  const { offset, length } = parseManifest(source).declarations[0];
  assert.equal(source.slice(offset, offset + length), '"@example/pkg"');
});

test('offline snapshots distinguish missing subjects from an explicit empty check and merge advisory aliases', () => {
  const checks = snapshot([{ name: 'pkg', version: '1.0.0', advisories: [] }, {
    name: 'other', version: '1.0.0', advisories: [
      { id: 'GHSA-EXAMPLE', aliases: ['CVE-EXAMPLE'], score: 7.5 },
      { id: 'CVE-EXAMPLE', score: 8.1 },
    ],
  }]);
  assert.deepEqual(checks.get('pkg@1.0.0').advisories, []);
  assert.equal(checks.has('pkg@2.0.0'), false);
  assert.deepEqual(checks.get('other@1.0.0').advisories.map(item => [item.id, item.score]), [['CVE-EXAMPLE', 8.1]]);
  assert.throws(() => snapshot([{ name: 'pkg', version: '^1.0.0', advisories: [] }]), /invalid package coordinate/);
});

test('resolves npm overrides across simple, version-scoped, nested, $reference, and alias rules', () => {
  const root = {
    name: 'app',
    dependencies: { express: '^4.18.0', parent: '^1.0.0', compat: '^1.0.0', glob: '^10.0.0' },
    overrides: {
      'qs@^6.11.0': '6.16.0',
      parent: { '.': '^1.0.0', leaf: '$glob', aliasTarget: 'npm:@example/replacement' },
      compat: { sub: '2.0.0' },
    },
  };
  const lock = locked(root, {
    'node_modules/express': published('express', '4.19.0', { dependencies: { qs: '^6.11.0', 'old-qs': '^1.0.0' } }),
    'node_modules/qs': published('qs', '6.16.0'),
    'node_modules/old-qs': published('old-qs', '1.0.0', { dependencies: { qs: '^6.10.0' } }),
    'node_modules/old-qs/node_modules/qs': published('qs', '6.10.3'),
    'node_modules/parent': published('parent', '1.2.0', { dependencies: { leaf: '^8.0.0', aliasTarget: '^1.0.0' } }),
    'node_modules/leaf': published('leaf', '10.3.0'),
    'node_modules/aliasTarget': published('@example/replacement', '3.0.0', { name: '@example/replacement' }),
    'node_modules/compat': published('compat', '1.0.0', { dependencies: { sub: '^1.0.0' } }),
    'node_modules/sub': published('sub', '2.0.0'),
    'node_modules/glob': published('glob', '10.4.0'),
  });
  const graph = resolveNpm(document(root), lock);
  assert.equal(graph.status, 'complete');
  assert.equal(graph.occurrences.get('node_modules/qs').version, '6.16.0');
  assert.equal(graph.occurrences.get('node_modules/old-qs/node_modules/qs').version, '6.10.3');
  assert.equal(graph.occurrences.get('node_modules/leaf').version, '10.3.0');
  assert.equal(graph.occurrences.get('node_modules/aliasTarget').name, '@example/replacement');
  assert.equal(graph.occurrences.get('node_modules/sub').version, '2.0.0');
  const qsEdge = graph.edges.find(edge => edge.from === 'node_modules/express' && edge.name === 'qs');
  assert.equal(qsEdge.spec, '6.16.0');
  assert.equal(qsEdge.overriddenFrom, '^6.11.0');
});

test('propagates narrowed override context across converging paths and flags stale or conflicting overrides', () => {
  const root = {
    name: 'app',
    dependencies: { shared: '^1.0.0', wrapper: '^1.0.0' },
    overrides: { wrapper: { shared: { leaf: '2.0.0' } } },
  };
  const lock = locked(root, {
    'node_modules/wrapper': published('wrapper', '1.0.0', { dependencies: { shared: '^1.0.0' } }),
    'node_modules/shared': published('shared', '1.0.0', { dependencies: { leaf: '^1.0.0' } }),
    'node_modules/leaf': published('leaf', '2.0.0'),
  });
  const graph = resolveNpm(document(root), lock);
  assert.equal(graph.status, 'complete');
  assert.equal(graph.occurrences.get('node_modules/leaf').version, '2.0.0');

  const stale = resolveNpm(document({ ...root, overrides: { wrapper: { shared: { leaf: '3.0.0' } } } }), lock);
  assert.equal(stale.status, 'partial');
  assert.equal(stale.issues.length, 1);

  const conflictRoot = {
    name: 'app',
    dependencies: { a: '^1.0.0', b: '^1.0.0' },
    overrides: { a: { shared: { leaf: '1.0.0' } }, b: { shared: { leaf: '2.0.0' } } },
  };
  const conflictLock = locked(conflictRoot, {
    'node_modules/a': published('a', '1.0.0', { dependencies: { shared: '^1.0.0' } }),
    'node_modules/b': published('b', '1.0.0', { dependencies: { shared: '^1.0.0' } }),
    'node_modules/shared': published('shared', '1.0.0', { dependencies: { leaf: '^1.0.0' } }),
    'node_modules/leaf': published('leaf', '1.0.0'),
  });
  const conflictGraph = resolveNpm(document(conflictRoot), conflictLock);
  assert.equal(conflictGraph.status, 'partial');
  assert.ok(conflictGraph.issues.some(issue => issue.reason.includes('Conflicting npm overrides')));
});

test('allows devOptional occurrences on dev paths while rejecting them on prod paths', () => {
  const root = {
    name: 'app',
    dependencies: { prodPkg: '^1.0.0' },
    devDependencies: { devPkg: '^1.0.0' },
  };
  const lock = locked(root, {
    'node_modules/prodPkg': published('prodPkg', '1.0.0'),
    'node_modules/devPkg': published('devPkg', '1.0.0', { dev: true, dependencies: { sharedDevOpt: '^1.0.0' } }),
    'node_modules/sharedDevOpt': published('sharedDevOpt', '1.0.0', { devOptional: true }),
  });
  assert.equal(resolveNpm(document(root), lock).status, 'complete');

  const prodBad = locked(root, {
    'node_modules/prodPkg': published('prodPkg', '1.0.0', { dependencies: { sharedDevOpt: '^1.0.0' } }),
    'node_modules/devPkg': published('devPkg', '1.0.0', { dev: true }),
    'node_modules/sharedDevOpt': published('sharedDevOpt', '1.0.0', { devOptional: true }),
  });
  assert.equal(resolveNpm(document(root), prodBad).status, 'partial');
});
