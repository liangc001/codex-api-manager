import fs from 'node:fs/promises';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import asar from '@electron/asar';
import YAML from 'yaml';
import { composeDshLayers } from '../dsh-layers.mjs';
import { readDshConnection, parseYaml } from '../dsh-yaml.mjs';
import { fixture } from './fixtures/dsh-profile.mjs';

const archive = process.argv[2];
if (!archive) throw new Error('Pass an installed DSH app.asar path. This check reads static code only.');
const file = asar.listPackage(archive).find(file => file.endsWith('\\cordis-plugin-include\\lib\\index.js'));
const source = asar.extractFile(archive, file.replace(/^[\\/]/, '')).toString();
const start = source.indexOf('function randomId('), end = source.indexOf('/**\n* Route a journal', start);
if (start < 0 || end < start) throw new Error('Installed DSH patch-engine layout changed; review this check.');
// Execute only the installed pure patch composer, never its app/plugin bootstrap.
const applyReference = vm.runInNewContext(source.slice(start, end) + '\napplyPatches;', { structuredClone, Map, Set, Math });
const base = YAML.parse(fixture.patch);
const groupBase = [{ id: 'group', group: true, config: base }];
const cases = [
  [[{ insert: base }], YAML.parse(fixture.patch)],
  [[{ insert: groupBase }], [{ id: 'llm-deepseek', config: { baseURL: 'https://replacement.example/v1' } }]],
  [[{ insert: groupBase }], [{ id: 'group', disabled: true }]],
  [[{ insert: base }], [{ insert: [{ id: 'extra', name: 'fixture', config: {} }] }]],
];
const facts = entries => entries.map(({ id, name, disabled, config }) => ({ id, name, disabled, config: Array.isArray(config) ? facts(config) : config }));
for (const layers of cases) {
  const expectedRoots = applyReference([], layers.flat()).data;
  const flatten = rows => rows.flatMap(row => [row, ...(row.group ? flatten(row.config) : [])]);
  const reference = JSON.parse(JSON.stringify(facts(flatten(expectedRoots))));
  const actual = composeDshLayers(layers);
  assert.deepEqual(JSON.parse(JSON.stringify(facts(actual))), reference);
}
const withoutInheritedRef = readDshConnection({
  baseLayers: [[{ insert: base.map(row => row.id === 'llm-deepseek' ? { ...row, config: { ...row.config, apiKeyEnv: 'CUSTOM_REF' } } : row) }]],
  patchDoc: parseYaml('- id: llm-deepseek\n  config:\n    baseURL: https://replacement.example/v1\n'),
  credentialsDoc: parseYaml('version: 1\nrefs:\n  DEEPSEEK_API_KEY: fake-default\n  CUSTOM_REF: fake-custom\n'),
});
assert.equal(withoutInheritedRef.credentialRef, 'DEEPSEEK_API_KEY');
console.log('PASS: emitted profile layers match the installed DSH pure composer (insert, nested groups, config replacement and disable semantics); no app launched or live configuration changed.');
