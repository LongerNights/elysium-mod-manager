import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { catalogSchema, checkCatalog, loadJson, root, validateCatalogFile, validateResolvedFile, validateSchema } from '../tools/validate.mjs';

const catalogPath = join(root, 'catalog.json');
const clone = (o) => structuredClone(o);

test('catalog.json is valid', () => {
  assert.deepEqual(validateCatalogFile(catalogPath), []);
});

test('catalog has the spec shape: loaders, default performance preset, both sections', () => {
  const cat = loadJson(catalogPath);
  const ids = cat.loaders.rml.components.map((c) => c.id);
  assert.deepEqual(ids, ['rml', 'harmony']);
  const perf = cat.presets.find((p) => p.id === 'performance');
  assert.ok(perf.default);
  for (const id of ['ikculling', 'contactsnolaggy', 'speedyimpulsevalidation', 'fasterfirstcasts', 'hostcrashguard']) assert.ok(perf.mods.includes(id), id);
  assert.ok(cat.mods.some((m) => m.section === 'endorsed'));
  assert.ok(cat.mods.some((m) => m.section === 'community'));
  assert.ok(cat.mods.some((m) => m.kind === 'library' && m.id === 'contextmenuhooklib'));
});

test('schema rejects broken entries', () => {
  const schema = catalogSchema();
  const good = loadJson(catalogPath);
  const bad = (mutate) => { const c = clone(good); mutate(c); return validateSchema(schema, c); };
  assert.ok(bad((c) => { c.mods[0].section = 'official'; }).length);
  assert.ok(bad((c) => { c.mods[0].summary = 'x'.repeat(91); }).length);
  assert.ok(bad((c) => { delete c.mods[0].repo; }).length);
  assert.ok(bad((c) => { c.mods[0].id = 'Bad Id'; }).length);
  assert.ok(bad((c) => { c.mods[0].surprise = 1; }).length);
  assert.ok(bad((c) => { c.schema = 2; }).length);
  assert.ok(bad((c) => { c.mods[0].file = 'x.exe'; }).length);
});

test('semantic checks catch duplicates and dangling references', () => {
  const good = loadJson(catalogPath);
  const dup = clone(good); dup.mods.push(clone(dup.mods[0]));
  assert.ok(checkCatalog(dup).some((e) => e.includes('duplicate mod id')));
  const dep = clone(good); dep.mods[0].dependencies = ['nope'];
  assert.ok(checkCatalog(dep).some((e) => e.includes('unknown dependency')));
  const pre = clone(good); pre.presets[0].mods.push('nope');
  assert.ok(checkCatalog(pre).some((e) => e.includes('unknown mod')));
  const cat = clone(good); cat.mods[0].category = 'Nope';
  assert.ok(checkCatalog(cat).some((e) => e.includes('unknown category')));
});

test('resolved.json, when present, is valid and refers to catalog entries', () => {
  const p = join(root, 'resolved.json');
  if (!existsSync(p)) return;
  assert.deepEqual(validateResolvedFile(p, catalogPath), []);
});
