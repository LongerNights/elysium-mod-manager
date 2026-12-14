// Imports mods from a Resonite mod manifest (resonite-modding-group format, as cached by Resolute)
// into catalog.json as "community" entries. No dependencies.
// Usage: node tools/import-resolute.mjs [--manifest <path>] [--catalog catalog.json] [--write] [-v]
// Without --write it only prints what it would do.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const MANIFEST = opt('--manifest', join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'dev.gawdl3y.resolute', 'resonite-mod-manifest.json'));
const CATALOG = resolve(opt('--catalog', join(here, '..', 'catalog.json')));
const WRITE = args.includes('--write');
const VERBOSE = args.includes('-v');

/** Manifest categories that are not in the catalog set. Missing = keep as is. */
const CATEGORY_MAP = { Memes: 'Misc' };
const SKIP_CATEGORIES = new Set(['Template', 'Plugins']);
const SKIP_FLAGS = new Set(['deprecated', 'broken', 'plugin']);
const HOSTS = new Set(['github.com', 'codeberg.org', 'git.unix.dog']);
/** Ids whose latest release has no installable .dll asset (the manifest points elsewhere). Found with the resolver. */
const EXCLUDE_IDS = new Set(['discordnetcore', 'discordnetrest', 'discordnetwebhook', 'alwaysresetlocalhome', 'localstorage', 'specialitemslib', 'simplepicturecapture', '0harmony']);

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));

const norm = (s) => String(s ?? '').toLowerCase().replace(/\.dll$/, '').replace(/[^a-z0-9]/g, '');
const cmpVer = (a, b) => {
  const pa = a.replace(/^v/i, '').split(/[.+-]/), pb = b.replace(/^v/i, '').split(/[.+-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0', y = pb[i] ?? '0';
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { if (+x !== +y) return +x - +y; } else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};

function summarize(text) {
  let s = String(text ?? '').replace(/\r?\n+/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim();
  const dot = s.search(/[.!?](\s|$)/);
  if (dot > 10) s = s.slice(0, dot + 1);
  if (s.length > 90) { s = s.slice(0, 87); s = s.replace(/\s+\S*$/, '') + '...'; }
  return s.replace(/\.$/, '') || 'No description provided.';
}

/** Reduce an asset file name to its stable part when it carries a version. */
function assetSpec(name, tag, version) {
  const stem = name.replace(/\.dll$/i, '');
  const vs = [tag, version].filter(Boolean).map((v) => v.replace(/^v/i, ''));
  let cut = stem;
  for (const v of vs) if (v && cut.includes(v)) { cut = cut.slice(0, cut.indexOf(v)); break; }
  if (cut === stem) {
    const m = stem.match(/^(.*?)[-_ .]?v?\d+(\.\d+)+.*$/);
    if (m) cut = m[1];
  }
  if (cut === stem) return { asset: name, file: name };
  cut = cut.replace(/[-_ .v]+$/i, (x) => (x === 'v' ? x : '')).replace(/[-_ .]+$/, '');
  const esc = cut.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { asset: 're:^' + esc + '.*\\.dll$', file: cut + '.dll' };
}

// ---- existing catalog indexes
const existing = catalog.mods;
const byRepo = new Map(existing.map((m) => [(m.host ?? 'github.com') + '/' + m.repo.toLowerCase(), m]));
const byFile = new Set(existing.map((m) => norm(m.file)));
const byName = new Set(existing.map((m) => norm(m.name)));
const usedIds = new Set(existing.map((m) => m.id));

const skipped = {};
const skip = (why, what) => { (skipped[why] ??= []).push(what); };
const cands = [];
const manifestToCatalog = new Map(); // manifest id -> catalog id (existing or new)

for (const [authorKey, obj] of Object.entries(manifest.objects)) {
  for (const [mid, e] of Object.entries(obj.entries ?? {})) {
    const label = e.name ?? mid;
    let u;
    try { u = new URL(e.sourceLocation); } catch { skip('no source repo', label); continue; }
    const parts = u.pathname.replace(/^\/|\/$|\.git$/g, '').split('/');
    const repoKey = u.host + '/' + parts.slice(0, 2).join('/').toLowerCase();
    const have = byRepo.get(repoKey);
    if (have && !(e.versions && 0)) { manifestToCatalog.set(mid, have.id); }
    if ((e.flags ?? []).some((f) => SKIP_FLAGS.has(f))) { skip('flagged deprecated/broken/plugin', label); continue; }
    if (SKIP_CATEGORIES.has(e.category)) { skip('category ' + e.category, label); continue; }
    if (!HOSTS.has(u.host)) { skip('unsupported host', label + ' (' + u.host + ')'); continue; }
    if (parts.length < 2) { skip('no source repo', label); continue; }
    const vers = Object.keys(e.versions ?? {}).sort(cmpVer);
    if (!vers.length) { skip('no versions', label); continue; }
    const ver = vers[vers.length - 1], v = e.versions[ver];
    const arts = v.artifacts ?? [];
    const nameOf = (a) => a.filename ?? decodeURIComponent(a.url.split('/').pop());
    if (!arts.length || arts.some((a) => !/\.dll$/i.test(nameOf(a)))) { skip('latest artifact not a .dll (zip/other)', label); continue; }
    const loc = (a) => a.installLocation ?? '/rml_mods';
    if (arts.some((a) => !['/rml_mods', '/rml_libs'].includes(loc(a)))) { skip('install location outside rml_mods/rml_libs', label); continue; }
    if (arts.length > 1) { skip('multiple artifacts', label); continue; }
    if (have) { skip('already in catalog (repo)', label); continue; }
    const art = arts[0], aname = nameOf(art);
    const tag = (art.url.match(/\/releases\/download\/([^/]+)\//) ?? [])[1];
    let { asset, file } = assetSpec(aname, tag, ver);
    // A leading "!" is a load-order prefix the manifest adds on install; the release asset has no such prefix.
    if (asset.startsWith('!')) asset = asset.slice(1);
    if (byFile.has(norm(file)) ) { skip('already in catalog (dll)', label); continue; }
    if (byName.has(norm(e.name))) { skip('already in catalog (name)', label); continue; }
    const author = Object.keys(obj.author ?? {})[0] ?? authorKey;
    let id = norm(file).slice(0, 60) || norm(e.name);
    if (usedIds.has(id)) id = (id + norm(author)).slice(0, 64);
    if (usedIds.has(id)) { skip('id collision', label); continue; }
    if (EXCLUDE_IDS.has(id)) { skip('known unresolvable release', label); continue; }
    usedIds.add(id);
    const stem = file.replace(/\.dll$/i, '');
    const mod = {
      id, name: e.name, section: 'community',
      category: CATEGORY_MAP[e.category] ?? e.category, author,
      summary: summarize(e.description), description: String(e.description ?? '').trim(),
      repo: parts.slice(0, 2).join('/'),
      ...(u.host !== 'github.com' ? { host: u.host } : {}),
      asset, file, rmlName: stem, assembly: stem,
      kind: loc(art) === '/rml_libs' ? 'library' : 'mod',
    };
    const tags = (e.tags ?? []).map((t) => String(t).toLowerCase());
    if (tags.length) mod.tags = tags;
    if (!mod.description) delete mod.description;
    cands.push({ mid, mod, deps: Object.keys(v.dependencies ?? {}) });
    manifestToCatalog.set(mid, id);
  }
}

// ---- dependencies: drop candidates whose dependency can not be mapped (repeat until stable)
let changed = true;
while (changed) {
  changed = false;
  for (let i = cands.length - 1; i >= 0; i--) {
    const c = cands[i];
    const missing = c.deps.filter((d) => !manifestToCatalog.has(d));
    if (missing.length) {
      skip('required dependency not available', c.mod.name + ' -> ' + missing.join(','));
      manifestToCatalog.delete(c.mid);
      cands.splice(i, 1);
      changed = true;
    }
  }
}
for (const c of cands) {
  const deps = [...new Set(c.deps.map((d) => manifestToCatalog.get(d)))].filter((d) => d !== c.mod.id);
  if (deps.length) c.mod.dependencies = deps;
}

const known = new Set(catalog.categories);
for (const c of cands) if (!known.has(c.mod.category)) console.log('! category not in catalog.categories: ' + c.mod.category + ' (' + c.mod.name + ')');

console.log('manifest entries: ' + Object.values(manifest.objects).reduce((n, o) => n + Object.keys(o.entries ?? {}).length, 0));
console.log('importable: ' + cands.length);
for (const [why, list] of Object.entries(skipped)) {
  console.log('skipped (' + why + '): ' + list.length + (VERBOSE ? '\n   ' + list.join('\n   ') : ''));
}
if (VERBOSE) for (const c of cands) console.log('+ ' + c.mod.id + ' [' + c.mod.category + '] ' + c.mod.asset);

if (WRITE) {
  catalog.mods.push(...cands.map((c) => c.mod));
  writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + '\n');
  console.log('wrote ' + cands.length + ' mods to ' + CATALOG);
} else console.log('(dry run, pass --write to update ' + CATALOG + ')');
