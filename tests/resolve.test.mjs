import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RateLimitError, assetMatcher, main, makeFixtureIO, makeNetIO, pickAsset, resolveCatalog, versionOf } from '../tools/resolve.mjs';
import { validateResolvedFile } from '../tools/validate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const catalog = JSON.parse(readFileSync(join(here, 'fixtures', 'catalog.json'), 'utf8'));
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const MZ = Buffer.from('MZ\x90\x00', 'latin1');

/** A temp fixture tree: release JSON from tests/fixtures plus tiny "PE" assets. */
function makeTree() {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-test-'));
  const put = (host, ownerRepo, name, bytes) => {
    mkdirSync(join(dir, host, ownerRepo), { recursive: true });
    writeFileSync(join(dir, host, ownerRepo, name), bytes);
  };
  for (const f of ['github.com__own__alpha', 'codeberg.org__own__beta', 'github.com__org__Loader']) {
    const [host, a, b] = f.split('__');
    mkdirSync(join(dir, host), { recursive: true });
    cpSync(join(here, 'fixtures', f + '.json'), join(dir, host, a + '__' + b + '.json'));
  }
  put('github.com', 'own__alpha', 'Alpha.dll', MZ);
  put('codeberg.org', 'own__beta', 'Beta.dll', MZ);
  put('github.com', 'org__Loader', 'ResoniteModLoader.dll', MZ);
  put('github.com', 'org__Loader', '0Harmony.dll', Buffer.from('MZ\x01\x02', 'latin1'));
  return dir;
}
const counting = (io) => { const c = { releases: 0, downloads: 0 }; return { c, io: { getRelease: (...a) => { c.releases++; return io.getRelease(...a); }, download: (...a) => { c.downloads++; return io.download(...a); } } }; };
const NOW = () => '2026-12-13T00:00:00.000Z';

test('assetMatcher and pickAsset: exact, regex, none', () => {
  const assets = [{ name: 'B.zip' }, { name: 'A-2.dll' }, { name: 'A-1.dll' }];
  assert.equal(pickAsset(assets, 'B.zip').name, 'B.zip');
  assert.equal(pickAsset(assets, 're:^A-.*\\.dll$').name, 'A-1.dll'); // alphabetical first
  assert.equal(pickAsset(assets, 'C.dll'), null);
  assert.equal(pickAsset(undefined, 'C.dll'), null);
  assert.ok(assetMatcher('re:^x')('xyz'));
  assert.ok(!assetMatcher('x')('xyz'));
});

test('versionOf strips v and falls back to the date for rolling tags', () => {
  assert.equal(versionOf({ tag_name: 'v1.4.0' }), '1.4.0');
  assert.equal(versionOf({ tag_name: 'V3.0.0' }), '3.0.0');
  assert.equal(versionOf({ tag_name: '1.0.0-resonite' }), '1.0.0-resonite');
  assert.equal(versionOf({ tag_name: 'latest', published_at: '2026-08-03T22:48:41+02:00' }), '2026.08.03');
});

test('resolves GitHub, Forgejo and loader components from fixtures', async () => {
  const dir = makeTree();
  try {
    const { c, io } = counting(makeFixtureIO(dir));
    const { resolved, errors, stats } = await resolveCatalog({ catalog, io, now: NOW });
    assert.deepEqual(errors, []);
    assert.deepEqual(Object.keys(resolved.entries), ['alpha', 'beta', 'harmony', 'rml']);
    const a = resolved.entries.alpha;
    assert.equal(a.version, '1.2.0');
    assert.equal(a.tag, 'v1.2.0');
    assert.equal(a.sha256, sha(MZ));
    assert.equal(a.size, 4);
    assert.equal(a.url, 'https://github.com/own/alpha/releases/download/v1.2.0/Alpha.dll');
    assert.equal(a.changelog.length, 500);
    assert.ok(!a.changelog.includes('\r'));
    assert.equal(resolved.entries.beta.version, '2026.08.03');
    assert.equal(resolved.entries.harmony.sha256, sha(Buffer.from('MZ\x01\x02', 'latin1')));
    assert.equal(resolved.generated, '2026-12-13T00:00:00.000Z');
    assert.equal(stats.downloaded, 4);
    assert.equal(c.releases, 3, 'rml and harmony share one release request');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unchanged releases are not downloaded again, and generated stays put', async () => {
  const dir = makeTree();
  try {
    const first = await resolveCatalog({ catalog, io: makeFixtureIO(dir), now: NOW });
    const { c, io } = counting(makeFixtureIO(dir));
    const second = await resolveCatalog({ catalog, previous: first.resolved, io, now: () => '2099-01-01T00:00:00.000Z' });
    assert.equal(c.downloads, 0);
    assert.equal(second.stats.cached, 4);
    assert.deepEqual(second.resolved, first.resolved);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a replaced asset (same tag, new asset timestamp) is downloaded again', async () => {
  const dir = makeTree();
  try {
    const first = await resolveCatalog({ catalog, io: makeFixtureIO(dir), now: NOW });
    const relPath = join(dir, 'codeberg.org', 'own__beta.json');
    const rel = JSON.parse(readFileSync(relPath, 'utf8'));
    rel.assets[0].created_at = '2026-09-09T00:00:00+02:00';
    writeFileSync(relPath, JSON.stringify(rel));
    const newBytes = Buffer.from('MZ\x09\x09', 'latin1');
    writeFileSync(join(dir, 'codeberg.org', 'own__beta', 'Beta.dll'), newBytes);
    const { c, io } = counting(makeFixtureIO(dir));
    const second = await resolveCatalog({ catalog, previous: first.resolved, io, now: () => '2027-01-01T00:00:00.000Z' });
    assert.equal(c.downloads, 1);
    assert.equal(second.resolved.entries.beta.sha256, sha(newBytes));
    assert.equal(second.resolved.entries.alpha.sha256, first.resolved.entries.alpha.sha256);
    assert.equal(second.resolved.generated, '2027-01-01T00:00:00.000Z');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('failures keep the previous entry (stale) or leave the entry out, and never throw', async () => {
  const dir = makeTree();
  try {
    const first = await resolveCatalog({ catalog, io: makeFixtureIO(dir), now: NOW });
    rmSync(join(dir, 'github.com', 'own__alpha.json'));
    rmSync(join(dir, 'codeberg.org', 'own__beta.json'));
    const withPrev = await resolveCatalog({ catalog, previous: { generated: 'g', entries: { alpha: first.resolved.entries.alpha } }, io: makeFixtureIO(dir), now: NOW });
    assert.equal(withPrev.resolved.entries.alpha.sha256, first.resolved.entries.alpha.sha256);
    assert.ok(!('beta' in withPrev.resolved.entries));
    assert.equal(withPrev.stats.stale, 1);
    assert.equal(withPrev.stats.failed, 1);
    assert.deepEqual(withPrev.errors.map((e) => e.id).sort(), ['alpha', 'beta']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects non-PE downloads, missing assets, drafts and foreign hosts', async () => {
  const dir = makeTree();
  try {
    writeFileSync(join(dir, 'github.com', 'own__alpha', 'Alpha.dll'), 'not a dll');
    const rb = join(dir, 'codeberg.org', 'own__beta.json');
    const rel = JSON.parse(readFileSync(rb, 'utf8'));
    rel.assets[0].browser_download_url = 'https://evil.example/Beta.dll';
    writeFileSync(rb, JSON.stringify(rel));
    const r1 = await resolveCatalog({ catalog, io: makeFixtureIO(dir), now: NOW });
    assert.match(r1.errors.find((e) => e.id === 'alpha').error, /not a PE/);
    assert.match(r1.errors.find((e) => e.id === 'beta').error, /is not codeberg\.org/);

    const ra = join(dir, 'github.com', 'own__alpha.json');
    const a = JSON.parse(readFileSync(ra, 'utf8'));
    a.assets = a.assets.filter((x) => x.name.endsWith('.zip'));
    writeFileSync(ra, JSON.stringify(a));
    const r2 = await resolveCatalog({ catalog, io: makeFixtureIO(dir), now: NOW, only: ['alpha'] });
    assert.match(r2.errors[0].error, /no asset matches/);
    a.draft = true;
    writeFileSync(ra, JSON.stringify(a));
    const r3 = await resolveCatalog({ catalog, io: makeFixtureIO(dir), now: NOW, only: ['alpha'] });
    assert.match(r3.errors[0].error, /draft/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a rate limit stops further API calls and keeps what we had', async () => {
  const dir = makeTree();
  try {
    const first = await resolveCatalog({ catalog, io: makeFixtureIO(dir), now: NOW });
    let calls = 0;
    const io = { getRelease: async () => { calls++; throw new RateLimitError('limit'); }, download: async () => { throw new Error('unreachable'); } };
    const r = await resolveCatalog({ catalog, previous: first.resolved, io, concurrency: 1, now: NOW });
    assert.equal(calls, 1);
    assert.deepEqual(r.resolved.entries, first.resolved.entries);
    assert.equal(r.stats.stale, 4);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only: refreshes the named entries and keeps the others as they were', async () => {
  const dir = makeTree();
  try {
    const first = await resolveCatalog({ catalog, io: makeFixtureIO(dir), now: NOW });
    const { c, io } = counting(makeFixtureIO(dir));
    const r = await resolveCatalog({ catalog, previous: first.resolved, io, only: ['beta'], now: NOW });
    assert.equal(c.releases, 1);
    assert.deepEqual(Object.keys(r.resolved.entries), ['alpha', 'beta', 'harmony', 'rml']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('network IO: right URLs, token only on the GitHub API, retries 5xx, 404 and 429 handled', async () => {
  const seen = [];
  const rel = JSON.parse(readFileSync(join(here, 'fixtures', 'github.com__own__alpha.json'), 'utf8'));
  let flaky = 0;
  const fetchImpl = async (url, opts = {}) => {
    seen.push({ url, auth: opts.headers?.authorization });
    const u = new URL(url);
    const hdr = (extra = {}) => ({ get: (k) => ({ 'x-ratelimit-remaining': '42', ...extra })[k.toLowerCase()] ?? null });
    if (u.hostname === 'api.github.com' && u.pathname.includes('/missing/')) return { ok: false, status: 404, headers: hdr() };
    if (u.hostname === 'api.github.com' && u.pathname.includes('/limited/')) return { ok: false, status: 429, headers: hdr() };
    if (u.hostname === 'api.github.com') return { ok: true, status: 200, headers: hdr(), json: async () => rel };
    if (u.hostname === 'codeberg.org') return { ok: true, status: 200, headers: hdr(), json: async () => rel };
    if (u.pathname.endsWith('Alpha.dll')) {
      if (flaky++ < 1) return { ok: false, status: 503, headers: hdr() };
      return { ok: true, status: 200, headers: hdr(), body: (async function* () { yield MZ.subarray(0, 1); yield MZ.subarray(1); })() };
    }
    return { ok: false, status: 500, headers: hdr() };
  };
  const io = makeNetIO({ token: 'secret', fetchImpl });
  await io.getRelease('github.com', 'own/alpha');
  await io.getRelease('codeberg.org', 'own/beta');
  assert.equal(seen[0].url, 'https://api.github.com/repos/own/alpha/releases/latest');
  assert.equal(seen[0].auth, 'Bearer secret');
  assert.equal(seen[1].url, 'https://codeberg.org/api/v1/repos/own/beta/releases/latest');
  assert.equal(seen[1].auth, undefined);
  await assert.rejects(io.getRelease('github.com', 'x/missing/y'), /404/);
  await assert.rejects(io.getRelease('github.com', 'x/limited/y'), RateLimitError);
  const d = await io.download(rel.assets[0]);
  assert.equal(d.sha256, sha(MZ));
  assert.equal(d.head, 'MZ');
  assert.equal(seen.filter((s) => s.url.endsWith('Alpha.dll')).length, 2, 'one retry after the 503');
  assert.ok(seen.filter((s) => s.url.endsWith('Alpha.dll')).every((s) => s.auth === undefined), 'token never sent with downloads');
});

test('network IO: stops calling GitHub once the budget is spent', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, headers: { get: (k) => (k.toLowerCase() === 'x-ratelimit-remaining' ? '1' : null) }, json: async () => ({}) });
  const io = makeNetIO({ token: '', fetchImpl });
  await io.getRelease('github.com', 'a/b');
  await assert.rejects(io.getRelease('github.com', 'a/c'), RateLimitError);
});

test('CLI with --fixtures writes a schema-valid resolved.json, then is a no-op', async () => {
  const dir = makeTree();
  try {
    const out = join(dir, 'resolved.json');
    const catPath = join(here, 'fixtures', 'catalog.json');
    const quiet = console.log; console.log = () => {};
    try {
      assert.equal(await main(['--catalog', catPath, '--out', out, '--fixtures', dir, '--strict']), 0);
      const before = readFileSync(out, 'utf8');
      assert.equal(await main(['--catalog', catPath, '--out', out, '--fixtures', dir, '--strict']), 0);
      assert.equal(readFileSync(out, 'utf8'), before, 'second run changes nothing');
      assert.equal(await main(['--catalog', catPath, '--out', out, '--offline']), 0);
      assert.equal(readFileSync(out, 'utf8'), before, 'offline keeps the cache');
    } finally { console.log = quiet; }
    assert.deepEqual(validateResolvedFile(out, catPath), []);
    assert.ok(existsSync(out));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
