import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
if (process.argv.includes('--release')) {
  const { default: bundle } = await import('./vpn-bundle.cjs');
  await bundle.bundleInfo(path.join(root, 'vpn/artifacts/distribution/bootstrap.enc')).catch(() => {
    throw new Error('正式版必须包含授权的加密 VPN 资源。请先配置 vpn/artifacts/distribution/bootstrap.enc。');
  });
}
await fs.copyFile(path.join(root, 'node_modules/lucide/dist/umd/lucide.js'), path.join(root, 'public/lucide.js'));
