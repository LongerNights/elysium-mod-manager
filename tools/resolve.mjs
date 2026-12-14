// Catalog resolver: catalog.json + releases of each entry -> resolved.json (spec 7.3).
// Node 24, no dependencies.
//   node tools/resolve.mjs [--catalog catalog.json] [--out resolved.json] [--only id,id]
//                          [--offline] [--fixtures dir] [--concurrency 6] [--strict]
// GITHUB_TOKEN (optional) raises the GitHub API limit from 60 to 5000 requests an hour.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, createReadStream, statSync } from 'node:fs';
import { dirname, join, resolve as pathResolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_ASSET_BYTES = 64 * 1024 * 1024;

export class RateLimitError extends Error {}
export class OfflineError extends Error {}

/** Build a predicate for an asset spec: exact name, or "re:<regex>". */
export function assetMatcher(spec) {
  if (spec.startsWith('re:')) {
    const re = new RegExp(spec.slice(3));
    return (name) => re.test(name);
  }
  return (name) => name === spec;
}

/** Choose the asset of a release. Regex specs pick the alphabetically first match. */
export function pickAsset(assets, spec) {
  const test = assetMatcher(spec);
  const hits = (assets ?? []).filter((a) => test(a.name)).sort((a, b) => a.name.localeCompare(b.name));
  return hits[0] ?? null;
}

export function versionOf(release) {
  const tag = String(release.tag_name ?? '');
  const v = tag.replace(/^[vV](?=\d)/, '');
  if (/\d/.test(v)) return v;
  // Rolling tags such as "latest": fall back to the publish date.
  return String(release.published_at ?? '').slice(0, 10).replace(/-/g, '.') || tag;
}

export function assetKey(release, asset) {
  return [release.id, asset.id, asset.size, asset.updated_at ?? asset.created_at ?? ''].join(':');
}

/** Every thing that gets resolved: loader components and mods, in one flat list. */
export function catalogTargets(catalog) {
  const out = [];
  for (const loader of Object.values(catalog.loaders ?? {}))
    for (const c of loader.components) out.push({ id: c.id, repo: c.repo, host: c.host ?? 'github.com', asset: c.asset });
  for (const m of catalog.mods) out.push({ id: m.id, repo: m.repo, host: m.host ?? 'github.com', asset: m.asset });
  return out;
}

/** Retry transient failures (network errors, HTTP 5xx) a few times with a short back-off. */
async function retrying(fn, tries = 3, delayMs = 800) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      const transient = !(e instanceof RateLimitError) && (e.transient || e.name === 'TypeError');
      if (!transient || i >= tries) throw e;
      await new Promise((r) => setTimeout(r, delayMs * i));
    }
  }
}
const httpError = (msg, status) => Object.assign(new Error(msg), { transient: status >= 500 });

/** Network access. GitHub uses its REST API; any other host is treated as Forgejo/Gitea (/api/v1). */
export function makeNetIO({ token = process.env.GITHUB_TOKEN, fetchImpl = globalThis.fetch, userAgent = 'elysium-catalog-resolver' } = {}) {
  let remaining = Infinity;
  return {
    getRelease: (host, repo) => retrying(() => getRelease(host, repo)),
    download: (asset) => retrying(() => download(asset)),
  };
  async function getRelease(host, repo) {
      const gh = host === 'github.com';
      if (gh && remaining <= 1) throw new RateLimitError('GitHub API rate limit exhausted');
      const url = gh ? 'https://api.github.com/repos/' + repo + '/releases/latest' : 'https://' + host + '/api/v1/repos/' + repo + '/releases/latest';
      const headers = { 'user-agent': userAgent, accept: 'application/json' };
      if (gh) { headers.accept = 'application/vnd.github+json'; if (token) headers.authorization = 'Bearer ' + token; }
      const res = await fetchImpl(url, { headers });
      if (gh) {
        const r = res.headers.get('x-ratelimit-remaining');
        if (r !== null) remaining = Number(r);
      }
      if (res.status === 429 || (res.status === 403 && remaining === 0)) throw new RateLimitError(host + ' rate limit');
      if (res.status === 404) throw new Error('no published release (404)');
      if (!res.ok) throw httpError('HTTP ' + res.status + ' from ' + host, res.status);
      return res.json();
  }
  async function download(asset) {
      // The token is never sent with downloads.
      const res = await fetchImpl(asset.browser_download_url, { headers: { 'user-agent': userAgent }, redirect: 'follow' });
      if (!res.ok) throw httpError('download HTTP ' + res.status, res.status);
      const hash = createHash('sha256');
      let size = 0, head = Buffer.alloc(0);
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > MAX_ASSET_BYTES) throw new Error('asset larger than ' + MAX_ASSET_BYTES + ' bytes');
        if (head.length < 2) head = Buffer.concat([head, chunk.subarray(0, 2)]);
        hash.update(chunk);
      }
      return { sha256: hash.digest('hex'), size, head: head.subarray(0, 2).toString('latin1') };
  }
}

/** Offline test double. Layout: <dir>/<host>/<owner>__<repo>.json, assets in <dir>/<host>/<owner>__<repo>/<name>. */
export function makeFixtureIO(dir) {
  const stem = (host, repo) => join(dir, host, repo.replace('/', '__'));
  return {
    async getRelease(host, repo) {
      const p = stem(host, repo) + '.json';
      if (!existsSync(p)) throw new Error('no published release (404)');
      return JSON.parse(readFileSync(p, 'utf8'));
    },
    async download(asset, ctx) {
      const p = join(stem(ctx.host, ctx.repo), asset.name);
      if (!existsSync(p)) throw new Error('download HTTP 404');
      const hash = createHash('sha256');
      let head = '';
      for await (const chunk of createReadStream(p)) { if (head.length < 2) head += chunk.subarray(0, 2).toString('latin1'); hash.update(chunk); }
      return { sha256: hash.digest('hex'), size: statSync(p).size, head: head.slice(0, 2) };
    },
  };
}

export const offlineIO = {
  async getRelease() { throw new OfflineError('offline'); },
  async download() { throw new OfflineError('offline'); },
};

const sameEntries = (a, b) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

/**
 * Resolve every catalog target. Never throws for a single bad entry: it keeps the previous
 * resolved entry (stale) if there is one, otherwise leaves the entry out, and reports it in errors.
 * Returns { resolved, errors, stats }.
 */
export async function resolveCatalog({ catalog, previous = null, io, only = null, concurrency = 6, now = () => new Date().toISOString(), log = () => {} }) {
  const prevEntries = previous?.entries ?? {};
  const targets = catalogTargets(catalog).filter((t) => !only || only.includes(t.id));
  const entries = {};
  const errors = [];
  const stats = { resolved: 0, cached: 0, downloaded: 0, stale: 0, failed: 0 };
  // Entries outside "only" keep their previous value.
  for (const t of catalogTargets(catalog)) if (only && !only.includes(t.id) && prevEntries[t.id]) entries[t.id] = prevEntries[t.id];

  const releases = new Map(); // one API call per repo, even if several entries share it
  let rateLimited = false;
  const getRelease = (t) => {
    const k = t.host + '/' + t.repo;
    if (!releases.has(k)) releases.set(k, io.getRelease(t.host, t.repo));
    return releases.get(k);
  };
  const keepStale = (t, why) => {
    errors.push({ id: t.id, error: why });
    if (prevEntries[t.id]) { entries[t.id] = prevEntries[t.id]; stats.stale++; } else stats.failed++;
  };

  const work = async (t) => {
    if (rateLimited) return keepStale(t, 'skipped: rate limit reached');
    try {
      const rel = await getRelease(t);
      if (rel.draft || rel.prerelease) throw new Error('latest release is a draft or prerelease');
      const asset = pickAsset(rel.assets, t.asset);
      if (!asset) throw new Error('no asset matches "' + t.asset + '" in ' + rel.tag_name + ' (has: ' + (rel.assets ?? []).map((a) => a.name).join(', ') + ')');
      const url = new URL(asset.browser_download_url);
      if (url.protocol !== 'https:' || url.hostname !== t.host) throw new Error('asset URL host ' + url.hostname + ' is not ' + t.host);
      const key = assetKey(rel, asset);
      const prev = prevEntries[t.id];
      let sha256, size;
      if (prev && prev.assetKey === key && prev.sha256 && prev.url === asset.browser_download_url) {
        ({ sha256, size } = prev); stats.cached++;
      } else {
        const d = await io.download(asset, { host: t.host, repo: t.repo });
        if (t.asset.endsWith('.dll') || asset.name.endsWith('.dll')) {
          if (d.head !== 'MZ') throw new Error(asset.name + ' is not a PE file');
        }
        if (d.size === 0) throw new Error('empty asset');
        if (asset.size && asset.size !== d.size) log(t.id + ': API size ' + asset.size + ' differs from downloaded ' + d.size);
        ({ sha256, size } = d); stats.downloaded++;
      }
      entries[t.id] = {
        version: versionOf(rel), tag: String(rel.tag_name), url: asset.browser_download_url, size, sha256,
        publishedAt: rel.published_at ?? rel.created_at ?? '', changelog: String(rel.body ?? '').replace(/\r\n/g, '\n').trim().slice(0, 500),
        releaseId: rel.id, assetKey: key,
      };
      stats.resolved++;
    } catch (e) {
      if (e instanceof RateLimitError) rateLimited = true;
      if (e instanceof OfflineError) { keepStale(t, 'offline'); return; }
      keepStale(t, e.message);
    }
  };

  const queue = [...targets];
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
    for (let t = queue.shift(); t; t = queue.shift()) await work(t);
  }));

  const ordered = Object.fromEntries(Object.keys(entries).sort().map((k) => [k, entries[k]]));
  const generated = sameEntries(ordered, prevEntries) && previous?.generated ? previous.generated : now();
  return { resolved: { generated, entries: ordered }, errors, stats };
}

function parseArgs(argv) {
  const o = { concurrency: 6 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--offline') o.offline = true;
    else if (a === '--strict') o.strict = true;
    else if (a === '--catalog') o.catalog = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--fixtures') o.fixtures = argv[++i];
    else if (a === '--only') o.only = argv[++i].split(',').filter(Boolean);
    else if (a === '--concurrency') o.concurrency = Number(argv[++i]);
    else throw new Error('unknown argument ' + a);
  }
  return o;
}

export async function main(argv) {
  const root = pathResolve(dirname(fileURLToPath(import.meta.url)), '..');
  const o = parseArgs(argv);
  const catalogPath = pathResolve(o.catalog ?? join(root, 'catalog.json'));
  const out = pathResolve(o.out ?? join(dirname(catalogPath), 'resolved.json'));
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const previous = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
  const io = o.fixtures ? makeFixtureIO(pathResolve(o.fixtures)) : o.offline ? offlineIO : makeNetIO();
  const { resolved, errors, stats } = await resolveCatalog({ catalog, previous, io, only: o.only, concurrency: o.concurrency, log: (m) => console.error(m) });
  const text = JSON.stringify(resolved, null, 2) + '\n';
  if (!existsSync(out) || readFileSync(out, 'utf8') !== text) writeFileSync(out, text);
  for (const e of errors) console.error('warn  ' + e.id + ': ' + e.error);
  const total = catalogTargets(catalog).length;
  console.log('resolved ' + Object.keys(resolved.entries).length + '/' + total + ' (fresh ' + stats.resolved + ', cached ' + stats.cached + ', downloaded ' + stats.downloaded + ', stale ' + stats.stale + ', failed ' + stats.failed + ')');
  return o.strict && stats.failed > 0 ? 1 : 0;
}

if (process.argv[1] && pathResolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 2; });
}
