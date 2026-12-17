import fs from 'node:fs/promises';
import path from 'node:path';
import { digest, managedFiles } from './broker-runtime.cjs';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const broker = path.join(root, 'vpn/artifacts/broker/Switchboard.Vpn.exe');
const hash = await digest(broker);
if (!hash && process.argv.includes('--release')) throw new Error('VPN 组件缺失，请先执行 npm run vpn:build。');
if (hash) await fs.writeFile(path.join(root, 'desktop/broker-hash.json'), JSON.stringify(hash));
if (hash) {
  const hashes = {};
  for (const name of managedFiles) {
    hashes[name] = await digest(path.join(root, 'vpn/artifacts/managed', name));
    if (!hashes[name]) throw new Error('缺少 .NET 8 VPN 组件，请先执行 npm run vpn:build。');
  }
  await fs.writeFile(path.join(root, 'desktop/managed-hashes.json'), JSON.stringify(hashes));
}
if (process.argv.includes('--release')) {
  const { version, updateNotice } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  if (updateNotice?.version !== version || !updateNotice.summary?.trim() || updateNotice.summary.length > 100) {
    throw new Error('请在 package.json 的 updateNotice 中填写本版本的一句更新摘要。');
  }
  const { default: bundle } = await import('./vpn-bundle.cjs');
  await bundle.bundleInfo(path.join(root, 'vpn/artifacts/distribution/bootstrap.enc')).catch(() => {
    throw new Error('正式版必须包含授权的加密 VPN 资源。请先配置 vpn/artifacts/distribution/bootstrap.enc。');
  });
}
await fs.copyFile(path.join(root, 'node_modules/lucide/dist/umd/lucide.js'), path.join(root, 'public/lucide.js'));
