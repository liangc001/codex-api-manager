const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

async function digest(file) {
  const hash = createHash('sha256');
  try {
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function brokerError(error) {
  const code = error?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return '找不到 VPN 组件。请从托盘退出并重新打开软件，若仍失败，请检查 Windows 安全中心的保护历史记录或重新下载完整包。[' + code + ']';
  if (['EACCES', 'EPERM'].includes(code)) return 'Windows 拒绝启动 VPN 组件。请检查运行权限和安全中心的保护历史记录。[' + code + ']';
  if (code === 'EBUSY' || code === 'ETXTBSY') return 'VPN 组件正被占用，请稍后重试。[' + code + ']';
  if (code === 'ENOEXEC' || code === 'EINVAL') return 'VPN 组件无法执行，请核对 Windows x64 兼容性和安装包完整性。[' + code + ']';
  if (code === 'INTEGRITY') return 'VPN 组件校验失败，已停止启动。请重新下载完整包。';
  return 'VPN 组件启动失败，请检查 Windows 应用程序日志。[' + (/^E[A-Z]{2,15}$/.test(code) ? code : 'UNKNOWN') + ']';
}

// The portable launcher extracts into TEMP. Keep a verified copy across
// tray sessions and recheck it before every new broker process.
function brokerRuntime(source, cache, expected, dest = path.join(cache, expected, 'Switchboard.Vpn.exe')) {
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('VPN 组件校验信息缺失。');
  let pending;
  async function prepare() {
    if (await digest(dest) === expected) return dest;
    const actual = await digest(source);
    if (actual !== expected) throw Object.assign(new Error(), { code: actual ? 'INTEGRITY' : 'ENOENT' });
    const tmp = dest + '.' + randomUUID() + '.tmp';
    try {
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.copyFile(source, tmp, fs.constants.COPYFILE_EXCL);
      if (await digest(tmp) !== expected) throw Object.assign(new Error(), { code: 'INTEGRITY' });
      await fs.promises.rename(tmp, dest);
      return dest;
    } catch (e) {
      if (['ENOSPC','EROFS','EBUSY'].includes(e.code)) return source;
      throw e;
    } finally { await fs.promises.unlink(tmp).catch(() => {}); }
  }
  return () => pending ??= prepare().finally(() => { pending = null; });
}

const managedFiles = ['Switchboard.Vpn.dll', 'Switchboard.Vpn.deps.json', 'Switchboard.Vpn.runtimeconfig.json', 'YamlDotNet.dll'];

function installedRuntime(root = process.env.ProgramFiles) {
  if (!root || !path.isAbsolute(root)) return null;
  const host = path.join(root, 'dotnet', 'dotnet.exe');
  const versions = path.join(root, 'dotnet', 'shared', 'Microsoft.NETCore.App');
  try {
    const fxr = path.join(root, 'dotnet', 'host', 'fxr');
    if (!fs.existsSync(host) || !fs.readdirSync(fxr).some(v =>
      Number(v.split('.')[0]) >= 8 && fs.existsSync(path.join(fxr, v, 'hostfxr.dll')))) return null;
    const runtime = fs.readdirSync(versions).filter(v => /^8\.0\.\d+$/.test(v))
      .sort((a, b) => Number(b.slice(4)) - Number(a.slice(4)))[0];
    return runtime && ['coreclr.dll', 'hostpolicy.dll', 'System.Private.CoreLib.dll', 'Microsoft.NETCore.App.deps.json']
      .every(file => fs.existsSync(path.join(versions, runtime, file))) ? host : null;
  } catch { return null; }
}

function brokerLaunch(source, cache, hashes, standalone, host = installedRuntime()) {
  if (!host) return standalone;
  const id = createHash('sha256').update(JSON.stringify(hashes)).digest('hex');
  const dir = path.join(cache, id);
  const files = managedFiles.map(name => brokerRuntime(path.join(source, name), cache, hashes[name], path.join(dir, name)));
  return async () => {
    const paths = await Promise.all(files.map(resolve => resolve()));
    // If caching was unavailable, use one complete verified set from the portable package.
    if (paths.some(file => path.dirname(file) !== dir)) {
      for (const name of managedFiles)
        if (await digest(path.join(source, name)) !== hashes[name]) throw Object.assign(new Error(), { code: 'INTEGRITY' });
      return { host, entry: path.join(source, managedFiles[0]) };
    }
    return { host, entry: paths[0] };
  };
}

module.exports = { digest, brokerRuntime, brokerError, managedFiles, brokerLaunch, installedRuntime };
