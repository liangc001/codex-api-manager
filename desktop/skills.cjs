const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

async function compareManifests(homes, skills) {
  const groups = new Map();
  for (const skill of skills) {
    const key = skill.name.toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(skill);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const hashes = new Set();
    let status = 'unknown';
    try {
      for (const { client, name } of group) {
        const file = path.join(homes[client], 'skills', name, 'SKILL.md');
        const info = await fs.lstat(file);
        if (!info.isFile() || info.size > 1024 * 1024) { status = 'unknown'; break; }
        const text = await fs.readFile(file, 'utf8');
        hashes.add(createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex'));
        status = hashes.size > 1 ? 'different' : 'same';
      }
    } catch { status = 'unknown'; }
    for (const skill of group) skill.comparison = status;
  }
}

async function scanSkills(homes, compare = true) {
  const skills = [], unavailable = [];
  for (const [client, home] of Object.entries(homes)) {
    const root = path.join(home, 'skills');
    try {
      if (!(await fs.lstat(root)).isDirectory()) continue;
      for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const manifest = path.join(root, entry.name, 'SKILL.md');
        const stat = await fs.lstat(manifest).catch(() => null);
        if (stat?.isFile()) skills.push({ client, name: entry.name });
      }
    } catch (e) {
      if (e.code !== 'ENOENT') unavailable.push(client);
    }
  }
  if (compare) await compareManifests(homes, skills);
  return { skills, unavailable };
}

async function openSkill(homes, input, shell) {
  const { skills } = await scanSkills(homes, false);
  const item = skills.find(s => s.client === input.client && s.name === input.name);
  if (!item || await shell.openPath(path.join(homes[item.client], 'skills', item.name)))
    throw new Error('无法打开技能目录，请刷新列表。');
}
async function copySkill(homes, { client, name, target }) {
  const { skills } = await scanSkills(homes, false);
  if (!Object.hasOwn(homes, target) || target === client ||
      !skills.some(s => s.client === client && s.name === name)) throw new Error('技能或目标无效，请重新扫描。');
  const source = path.join(homes[client], 'skills', name);
  const root = path.join(homes[target], 'skills');
  const dest = path.join(root, name);
  let count = 0, size = 0;
  async function copyTree(from, to) {
    for (const entry of await fs.readdir(from, { withFileTypes: true })) {
      const file = path.join(from, entry.name), out = path.join(to, entry.name);
      const info = await fs.lstat(file);
      if (++count > 2000 || (size += info.size) > 64 * 1024 * 1024)
        throw new Error('技能超过 2000 项或 64 MB，已取消复制。');
      if (info.isDirectory()) {
        await fs.mkdir(out);
        await copyTree(file, out);
      } else if (info.isFile() && info.nlink === 1) {
        await fs.copyFile(file, out, fs.constants.COPYFILE_EXCL);
      } else throw new Error('技能包含链接或特殊文件，已取消复制。');
    }
  }
  let stage;
  try {
    if (!(await fs.lstat(homes[target])).isDirectory() || !(await fs.lstat(source)).isDirectory())
      throw new Error('客户端目录不可用。');
    await fs.mkdir(root, { recursive: true });
    if (!(await fs.lstat(root)).isDirectory()) throw new Error('目标技能目录不可用。');
    const exists = () => fs.lstat(dest).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (await exists()) throw new Error('已有同名技能，未覆盖。');
    stage = await fs.mkdtemp(path.join(root, '.copy-'));
    await copyTree(source, stage);
    if (!(await fs.lstat(path.join(stage, 'SKILL.md'))).isFile()) throw new Error('请重新扫描技能。');
    if (await exists()) throw new Error('已有同名技能，未覆盖。');
    await fs.rename(stage, dest);
    stage = null;
  } catch (e) {
    if (e.code) throw new Error('复制失败，请检查目标客户端目录与写入权限。');
    throw e;
  } finally { if (stage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {}); }
}
module.exports = { scanSkills, openSkill, copySkill };
