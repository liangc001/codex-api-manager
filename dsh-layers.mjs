import fs from 'node:fs/promises';
import path from 'node:path';
import { parseYaml } from './dsh-yaml.mjs';

export function patchRows(doc) {
  if (!doc || doc.contents === null) return [];
  const rows = doc.toJS({ maxAliasCount: 50 });
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('DSH 配置必须是条目补丁列表。');
  return rows;
}

// DSH's profile bundles insert entries; later patches replace entire config
// objects (they do not deep-merge them). Groups share the same global id index.
export function composeDshLayers(layers) {
  const entries = new Map(), roots = [];
  const mount = (rows, parentDisabled = false) => {
    if (!Array.isArray(rows)) throw new Error('DSH 插入条目格式无效。');
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || entries.has(row.id)) throw new Error('DSH 条目 ID 缺失或重复，无法确定连接。');
      entries.set(row.id, row);
      row.parentDisabled = parentDisabled;
      if (row.group) mount(row.config ?? [], parentDisabled || row.disabled === true);
    }
  };
  const unmount = rows => { for (const row of rows ?? []) { entries.delete(row.id); if (row.group) unmount(row.config); } };
  for (const layer of layers) for (const source of layer) {
    const patch = structuredClone(source), target = entries.get(patch.id);
    if (patch.insert !== undefined) {
      if (patch.id && !target) throw new Error('DSH 插入补丁的目标不存在。');
      if (target && !target.group) throw new Error('DSH 插入补丁的目标不是分组。');
      if (target) { target.config ??= []; target.config.push(...patch.insert); }
      else roots.push(...patch.insert);
      mount(patch.insert, target?.disabled === true || target?.parentDisabled === true);
      continue;
    }
    if (!target) throw new Error('DSH 补丁引用的条目不存在，请检查已安装的配置包。');
    if (patch.name && patch.name !== target.name) throw new Error('DSH 补丁的插件名称不一致。');
    const { id, name, ...overrides } = patch;
    if (Object.hasOwn(overrides, 'config') && target.group) unmount(target.config);
    Object.assign(target, overrides);
    if (Object.hasOwn(overrides, 'config') && target.group) mount(target.config, target.parentDisabled || target.disabled === true);
  }
  // A later patch may disable a parent after its children were mounted.
  const flatten = (rows, disabled = false) => rows.flatMap(row => {
    row.parentDisabled = disabled;
    return [row, ...(row.group ? flatten(row.config ?? [], disabled || row.disabled === true) : [])];
  });
  return flatten(roots);
}

const read = file => fs.readFile(file, 'utf8').catch(e => { if (e.code === 'ENOENT') return null; throw e; });
export async function loadDshLayers(profileDir, home, bundleRoots = []) {
  const guarded = [], layers = [];
  const readGuarded = async file => { const text = await read(file); guarded.push({ file, text }); return text; };
  const manifestRaw = await readGuarded(path.join(profileDir, 'package.json'));
  let manifest;
  try { manifest = manifestRaw ? JSON.parse(manifestRaw) : {}; } catch { throw new Error('DSH profile 清单格式错误。'); }
  const bundles = manifest.dsh?.profile?.bundles ?? [];
  if (!Array.isArray(bundles) || bundles.some(name => typeof name !== 'string' || !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name))) throw new Error('DSH 配置包清单无效。');
  for (const name of bundles) {
    let dir, meta;
    for (const root of [path.join(profileDir, 'node_modules'), ...bundleRoots]) {
      const candidate = path.join(root, name), raw = await readGuarded(path.join(candidate, 'package.json'));
      if (raw !== null) {
        try { meta = JSON.parse(raw); } catch { throw new Error('DSH 配置包清单格式错误。'); }
        dir = candidate; break;
      }
    }
    if (!dir) throw new Error('无法读取 DSH 基础配置包，请先打开 DSH，或设置 DSH_INSTALL_DIR 后重启管理工具。');
    const bundle = meta.dsh?.bundle;
    if (!bundle) throw new Error('DSH 配置包缺少补丁声明。');
    if (bundle.platforms && !bundle.platforms.includes(process.platform)) continue;
    const files = Array.isArray(bundle.patch) ? bundle.patch : [bundle.patch];
    for (const file of files) {
      if (typeof file !== 'string') throw new Error('DSH 配置包补丁路径无效。');
      const resolved = path.resolve(dir, file), relative = path.relative(dir, resolved);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('DSH 配置包补丁路径越界。');
      const text = await readGuarded(resolved);
      if (text === null) throw new Error('DSH 配置包补丁文件缺失。');
      layers.push(patchRows(parseYaml(text)));
    }
  }
  const homePath = path.join(home, 'cordis.patch.yml');
  const homeRaw = await readGuarded(homePath);
  return { layers, homeRows: patchRows(parseYaml(homeRaw)), guarded };
}
