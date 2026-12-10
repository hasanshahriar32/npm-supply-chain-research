const assert = require('node:assert/strict');
const test = require('node:test');
const { checkOsv } = require('../dist/advisories.cjs');

test('OSV keeps checked negatives separate from failed subjects and computes an advisory base score', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/querybatch')) {
      const payload = JSON.parse(options.body);
      assert.deepEqual(payload.queries.map(query => query.package.name), ['matched', 'empty', 'failed']);
      assert.ok(payload.queries.every(query => query.package.ecosystem === 'npm' && query.version === '1.0.0'));
      return Response.json({ results: [{ vulns: [{ id: 'GHSA-MATCHED' }, { id: 'GHSA-WITHDRAWN' }] }, {}, { vulns: [{ id: 'GHSA-FAILED' }] }] });
    }
    if (url.endsWith('/GHSA-WITHDRAWN')) return Response.json({ id: 'GHSA-WITHDRAWN', withdrawn: '2026-01-01T00:00:00Z' });
    if (url.endsWith('/GHSA-FAILED')) return new Response(null, { status: 503 });
    assert.ok(url.endsWith('/GHSA-MATCHED'));
    return Response.json({
      id: 'GHSA-MATCHED', aliases: ['CVE-EXAMPLE'],
      severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H/E:U' }],
    });
  });
  const result = await checkOsv(['matched', 'empty', 'failed'].map(name => ({ name, version: '1.0.0' })), new AbortController().signal);
  assert.equal(result.failed, 1);
  assert.equal(result.checks.length, 2);
  assert.deepEqual(result.checks[0].advisories.map(item => [item.id, item.score]), [['GHSA-MATCHED', 9.8]]);
  assert.deepEqual(result.checks[1].advisories, []);
});

test('a second OSV result page keeps a matched subject from looking clear', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/querybatch')) return Response.json({ results: [{ next_page_token: 'next' }] });
    if (url.endsWith('/query')) {
      assert.equal(JSON.parse(options.body).page_token, 'next');
      return Response.json({ vulns: [{ id: 'GHSA-PAGINATED' }] });
    }
    return Response.json({ id: 'GHSA-PAGINATED' });
  });
  const result = await checkOsv([{ name: 'pkg', version: '1.0.0' }], new AbortController().signal);
  assert.equal(result.failed, 0);
  assert.equal(result.checks[0].advisories[0].id, 'GHSA-PAGINATED');
});
