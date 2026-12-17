import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {DshManager} from '../dsh.mjs';
import {portableCodec} from '../portable.mjs';
import {fixture} from './fixtures/dsh-profile.mjs';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-layers-'));
  t.after(async () => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    await fs.rm(root, {recursive:true, force:true});
  });
  const dataDir = path.join(root,'data'), home = path.join(root,'dsh');
  const manager = new DshManager({dataDir,dshHome:home,profile:'desktop',codec:await portableCodec(dataDir)});
  const dir = path.dirname(manager.configPath), bundle = path.join(dir,'node_modules/@fixture/base');
  await fs.mkdir(bundle,{recursive:true});
  await fs.writeFile(path.join(dir,'package.json'),JSON.stringify({dsh:{profile:{bundles:['@fixture/base']}}}));
  await fs.writeFile(path.join(bundle,'package.json'),JSON.stringify({dsh:{bundle:{patch:'./cordis.patch.yml'}}}));
  const entries = YAML.parse(fixture.patch);
  await fs.writeFile(path.join(bundle,'cordis.patch.yml'),YAML.stringify([{insert:[{id:'group',group:true,config:entries}]}]));
  await fs.writeFile(manager.configPath,fixture.patch);
  await fs.writeFile(manager.credentialsPath,fixture.credentials);
  await manager.init();
  await manager.save({name:'Fixture',url:'https://new.example/v1',model:'new-model',key:'fake-new-key'});
  return {manager,home,bundle};
}

test('nested bundled groups are patched by global ID and preserve group membership',async t=>{
  const {manager,bundle}=await setup(t),original=await fs.readFile(path.join(bundle,'cordis.patch.yml'),'utf8');
  await manager.switchTo(manager.store.profiles[0].id);
  assert.equal((await manager.readDocs()).connection.key,'fake-new-key');
  assert.equal(await fs.readFile(path.join(bundle,'cordis.patch.yml'),'utf8'),original);
});

test('global overrides are reflected in current state but cannot be silently overwritten from a lower layer',async t=>{
  const {manager,home}=await setup(t);
  await fs.writeFile(path.join(home,'cordis.patch.yml'),YAML.stringify([{id:'llm-deepseek',config:{baseURL:'https://global.example/v1'}}]));
  assert.equal((await manager.readDocs()).connection.baseURL,'https://global.example/v1');
  const before=await manager.transaction.snapshot();
  await assert.rejects(manager.switchTo(manager.store.profiles[0].id),/全局覆盖/);
  assert.deepEqual(await manager.transaction.snapshot(),before);
});

test('bundle edits during switching block unsafe rollback and can be retried after external reconciliation',async t=>{
  const {manager,bundle}=await setup(t),before=await manager.transaction.snapshot();
  const file=path.join(bundle,'cordis.patch.yml'),original=await fs.readFile(file,'utf8');
  const write=manager.transaction.writeFile.bind(manager.transaction);
  let changed=false;
  manager.transaction.writeFile=async(index,text)=>{
    await write(index,text);
    if(!changed&&index===0){changed=true;await fs.appendFile(file,'# external\n');}
  };
  await assert.rejects(manager.switchTo(manager.store.profiles[0].id),/恢复/);
  assert.equal(manager.transaction.status.resolved,false);
  await fs.writeFile(file,original);
  await manager.retryRecovery();
  assert.deepEqual(await manager.transaction.snapshot(),before);
});

test('DSH custom credential-store paths are rejected instead of writing an unused default file',async t=>{
  const {manager}=await setup(t);
  await fs.appendFile(manager.configPath,"- insert:\n    - id: credentials\n      name: '@deepseek-ai/dsh-credentials-local'\n      config:\n        path: /fixture/another-store.yaml\n");
  assert.match((await manager.state()).configError,/自定义凭据/);
  const before=await manager.transaction.snapshot();
  await assert.rejects(manager.switchTo(manager.store.profiles[0].id),/自定义凭据/);
  assert.deepEqual(await manager.transaction.snapshot(),before);
});
