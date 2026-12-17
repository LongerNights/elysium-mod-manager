// Minimal JSON Schema (subset) validator plus catalog semantic checks. No dependencies.
// Usage: node tools/validate.mjs [catalog.json] [--resolved resolved.json]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const root = resolve(here, '..');

const typeOk = (t, v) =>
  t === 'object' ? v !== null && typeof v === 'object' && !Array.isArray(v)
  : t === 'array' ? Array.isArray(v)
  : t === 'string' ? typeof v === 'string'
  : t === 'boolean' ? typeof v === 'boolean'
  : t === 'integer' ? Number.isInteger(v)
  : t === 'number' ? typeof v === 'number'
  : t === 'null' ? v === null : false;

/** Returns a list of error strings (empty when valid). */
export function validateSchema(schema, data) {
  const errors = [];
  const deref = (ref) => ref.slice(2).split('/').reduce((n, k) => n[k], schema);
  const walk = (s, v, path) => {
    if (s.$ref) return walk(deref(s.$ref), v, path);
    if ('const' in s && v !== s.const) errors.push(path + ': must be ' + JSON.stringify(s.const));
    if (s.enum && !s.enum.includes(v)) errors.push(path + ': must be one of ' + s.enum.join(', '));
    if (s.type && !typeOk(s.type, v)) { errors.push(path + ': expected ' + s.type); return; }
    if (typeof v === 'string') {
      if (s.minLength !== undefined && v.length < s.minLength) errors.push(path + ': too short');
      if (s.maxLength !== undefined && v.length > s.maxLength) errors.push(path + ': too long (' + v.length + ' > ' + s.maxLength + ')');
      if (s.pattern && !new RegExp(s.pattern).test(v)) errors.push(path + ': does not match ' + s.pattern);
    }
    if (typeof v === 'number') {
      if (s.minimum !== undefined && v < s.minimum) errors.push(path + ': below minimum');
    }
    if (Array.isArray(v)) {
      if (s.minItems !== undefined && v.length < s.minItems) errors.push(path + ': too few items');
      if (s.uniqueItems && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) errors.push(path + ': items must be unique');
      if (s.items) v.forEach((x, i) => walk(s.items, x, path + '[' + i + ']'));
    }
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (s.minProperties !== undefined && keys.length < s.minProperties) errors.push(path + ': too few properties');
      for (const r of s.required ?? []) if (!(r in v)) errors.push(path + ': missing "' + r + '"');
      for (const k of keys) {
        if (s.properties && k in s.properties) walk(s.properties[k], v[k], path + '.' + k);
        else if (s.additionalProperties === false) errors.push(path + ': unknown property "' + k + '"');
        else if (s.additionalProperties && typeof s.additionalProperties === 'object') walk(s.additionalProperties, v[k], path + '.' + k);
      }
    }
  };
  walk(schema, data, '$');
  return errors;
}

/** Cross-reference checks the schema cannot express. */
export function checkCatalog(cat) {
  const errors = [];
  const ids = new Set();
  const files = new Set();
  for (const m of cat.mods ?? []) {
    if (ids.has(m.id)) errors.push('duplicate mod id ' + m.id);
    ids.add(m.id);
    const f = String(m.file).toLowerCase();
    if (files.has(f)) errors.push('duplicate file name ' + m.file);
    files.add(f);
    if (!cat.categories.includes(m.category)) errors.push(m.id + ': unknown category ' + m.category);
    if (m.group && m.section !== 'endorsed') errors.push(m.id + ': only endorsed mods have a group');
    if (m.asset.startsWith('re:')) {
      try { new RegExp(m.asset.slice(3)); } catch { errors.push(m.id + ': bad asset regex'); }
    }
  }
  for (const m of cat.mods ?? []) {
    for (const d of m.dependencies ?? []) if (!ids.has(d)) errors.push(m.id + ': unknown dependency ' + d);
    for (const d of m.conflicts ?? []) if (!ids.has(d)) errors.push(m.id + ': unknown conflict ' + d);
  }
  let defaults = 0;
  for (const p of cat.presets ?? []) {
    if (p.default) defaults++;
    for (const i of p.mods) if (!ids.has(i)) errors.push('preset ' + p.id + ': unknown mod ' + i);
  }
  if (defaults > 1) errors.push('more than one default preset');
  const comp = new Set();
  for (const l of Object.values(cat.loaders ?? {})) for (const c of l.components) {
    if (comp.has(c.id) || ids.has(c.id)) errors.push('component id clashes: ' + c.id);
    comp.add(c.id);
  }
  return errors;
}

export const loadJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
export const catalogSchema = () => loadJson(join(root, 'schema', 'catalog.schema.json'));
export const resolvedSchema = () => loadJson(join(root, 'schema', 'resolved.schema.json'));

export function validateCatalogFile(path) {
  const cat = loadJson(path);
  const errors = validateSchema(catalogSchema(), cat);
  return errors.length ? errors : checkCatalog(cat);
}

export function validateResolvedFile(path, catalogPath) {
  const res = loadJson(path);
  const errors = validateSchema(resolvedSchema(), res);
  if (catalogPath) {
    const cat = loadJson(catalogPath);
    const known = new Set([...cat.mods.map((m) => m.id), ...Object.values(cat.loaders).flatMap((l) => l.components.map((c) => c.id))]);
    for (const k of Object.keys(res.entries ?? {})) if (!known.has(k)) errors.push('resolved entry not in catalog: ' + k);
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const ri = args.indexOf('--resolved');
  const resolvedPath = ri >= 0 ? args.splice(ri, 2)[1] : null;
  const catalogPath = args[0] ?? join(root, 'catalog.json');
  const errs = [];
  errs.push(...validateCatalogFile(catalogPath).map((e) => 'catalog: ' + e));
  if (resolvedPath) errs.push(...validateResolvedFile(resolvedPath, catalogPath).map((e) => 'resolved: ' + e));
  if (errs.length) { console.error(errs.join('\n')); process.exit(1); }
  console.log('valid');
}
