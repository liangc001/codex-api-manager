const path = require('node:path');
const asar = require('@electron/asar');
const { digest } = require('./broker-runtime.cjs');

module.exports = async ({ appOutDir }) => {
  const dir = path.join(appOutDir, 'resources');
  const hash = await digest(path.join(dir, 'vpn', 'Switchboard.Vpn.exe'));
  const expected = JSON.parse(asar.extractFile(path.join(dir, 'app.asar'), path.join('desktop', 'broker-hash.json')));
  if (!hash || hash !== expected) throw new Error('VPN 组件缺失或与当前构建不一致，已停止打包。');
};
