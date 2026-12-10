const assert = require('node:assert/strict');
const test = require('node:test');
const { analyze, parseManifest, resolveNpm } = require('../dist/engine.cjs');
const { candidateVersions, compareEvidence, compareReviewPlans, parseAccountList, readMembershipSnapshot, reviewInputs, suggestPlans } = require('../dist/workflows.cjs');

const observedAt = '2026-12-10T00:00:00Z';
function locked(dependencies, records) {
  const root = { name: 'example-app', dependencies };
  const manifest = parseManifest(JSON.stringify(root));
  const packages = { '': root };
  for (const [location, [name, version, declared]] of Object.entries(records)) {
    packages[location] = { name, version, dependencies: declared, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz` };
  }
  const graph = resolveNpm(manifest, { lockfileVersion: 3, packages });
  return { manifest, graph };
}

const a = ['alpha', '1.0.0', { shared: '1.0.0' }];
const b = ['beta', '1.0.0', { shared: '1.0.0' }];
const shared = ['shared', '1.0.0'];
const clean = ['beta', '2.0.0'];
const both = locked({ alpha: '1.0.0', beta: '1.0.0' }, { 'node_modules/alpha': a, 'node_modules/beta': b, 'node_modules/shared': shared });
const one = locked({ beta: '1.0.0' }, { 'node_modules/beta': b, 'node_modules/shared': shared });
const none = locked({ beta: '2.0.0' }, { 'node_modules/beta': clean });
const checks = new Map([a, b, shared, clean].map(([name, version]) => [`${name}@${version}`, {
  subject: { name, version }, observedAt, source: 'snapshot', advisories: name === 'shared' ? [{ id: 'GHSA-TEST', aliases: ['CVE-2026-10000'], score: 8.1 }] : [],
}]));

function evidence(project, map = checks) {
  return { graph: project.graph, rows: analyze(project.manifest, project.graph, map), checkedKeys: new Set(map.keys()) };
}

test('comparison retains a shared finding until every documented route is removed', () => {
  const survives = compareEvidence(evidence(both), evidence(one));
  assert.equal(survives.changes[0].status, 'Persists');
  assert.equal(survives.changes[0].before.length, 2);
  assert.equal(survives.changes[0].after.length, 1);
  assert.match(survives.changes[0].after[0], /node_modules\/beta/);
  assert.equal(compareEvidence(evidence(one), evidence(none)).changes[0].status, 'Cleared in checked scope');
});

test('unchecked versions cannot clear a finding or establish a formerly clean baseline', () => {
  const partial = new Map(checks);
  partial.delete('beta@2.0.0');
  assert.equal(compareEvidence(evidence(one), evidence(none, partial)).changes[0].status, 'Unresolved after change');
  assert.equal(compareEvidence(evidence(none, partial), evidence(one)).changes[0].status, 'Newly documented');
});

test('candidate review prefers in-range and nearby published stable versions without implying a lockfile change', () => {
  const versions = ['2.0.0', '0.9.0', '1.0.0', '1.1.0', '1.2.0-beta.1', 'bad'];
  assert.deepEqual(candidateVersions(versions, '1.0.0', '^1.0.0'), ['1.1.0', '2.0.0']);
  assert.deepEqual(candidateVersions(versions, '0.0.0', '^1.0.0', 12, true), ['1.1.0', '1.0.0']);
});

test('review planner witnesses use the locked path and unresolved projects remain in aggregate bounds', () => {
  const snapshot = readMembershipSnapshot({ schemaVersion: 1, observedAt, memberships: [
    { name: 'shared', version: '1.0.0', accounts: ['maintainer-a'] },
    { name: 'alpha', version: '1.0.0', accounts: [] },
    { name: 'beta', version: '1.0.0', accounts: [] },
    { name: 'beta', version: '2.0.0', accounts: ['maintainer-b'] },
  ] });
  const projects = reviewInputs([{ label: 'A', graph: one.graph }, { label: 'B', graph: none.graph }, { label: 'Unresolved' }], snapshot);
  const out = compareReviewPlans(projects, ['maintainer-a'], ['maintainer-b']);
  assert.deepEqual(out.rows[0].left[0].path, ['node_modules/beta', 'node_modules/shared']);
  assert.deepEqual(out.turnover, [2 / 3, 1]);
  assert.deepEqual(out.net, [-1 / 3, 1 / 3]);
  assert.deepEqual(compareReviewPlans(projects, ['maintainer-a'], ['maintainer-a']).turnover, [0, 0]);
  assert.deepEqual(suggestPlans(projects, 1), { baseline: ['maintainer-a'], greedy: ['maintainer-a'] });
  assert.throws(() => parseAccountList('same, same'), /only once/);
});

test('greedy selection prioritizes additional projects over overlapping individual coverage', () => {
  const rows = [['a','b'], ['a','b'], ['a'], ['c']].map((accounts, index) => ({ label: `${index}`, witnesses: new Map(accounts.map(account => [account, {}])), complete: true, missing: 0 }));
  assert.deepEqual(suggestPlans(rows, 2), { baseline: ['a', 'b'], greedy: ['a', 'c'] });
});
