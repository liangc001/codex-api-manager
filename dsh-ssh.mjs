import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { createServer, isIPv4 } from 'node:net';
import { createHmac } from 'node:crypto';

export function localToken(profile, key) {
  return createHmac('sha256', key).update('dsh-local:' + profile.id).digest('hex');
}

// A fixed remote command acknowledges the loopback bind and exits on stdin EOF
// so that an unexpected desktop exit also tears down the forwarding process.
async function startTunnel({ alias, host, port }, signal) {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const local = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  signal.throwIfAborted();
  const ssh = path.join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe');
  const child = spawn(ssh, ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ExitOnForwardFailure=yes', '-o', 'GatewayPorts=no', '-o', 'ForwardAgent=no',
    '-o', 'ConnectTimeout=7', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
    '-L', '127.0.0.1:' + local + ':' + host + ':' + port, alias, 'echo switchboard-ready && cat >/dev/null'],
  { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const stop = () => child.kill();
  signal.addEventListener('abort', stop, { once: true });
  child.once('close', () => signal.removeEventListener('abort', stop));
  child.stdin.on('error', stop);
  await new Promise((resolve, reject) => {
    const fail = () => { clearTimeout(timer); reject(new Error('SSH 转发无法启动。')); };
    const timer = setTimeout(() => { stop(); fail(); }, 10000);
    child.once('error', fail);
    child.once('close', fail);
    let output = '';
    child.stdout.on('data', data => {
      output = (output + data).slice(-1024);
      if (output.includes('switchboard-ready')) {
        clearTimeout(timer);
        child.removeListener('close', fail);
        resolve();
      }
    });
  });
  return { port: local, stop, alive: () => !child.killed && child.exitCode === null && !child.signalCode };
}

export async function openForward(profile, key, config, start = startTunnel) {
  const { alias, host, port, localPort } = config;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(alias) || !isIPv4(host) ||
      ![port, localPort].every(n => Number.isInteger(n) && n > 1023 && n <= 65535) ||
      profile.url !== 'http://127.0.0.1:' + localPort + '/v1') throw new Error('SSH 转发配置无效。');
  const token = localToken(profile, key);
  const lifetime = new AbortController();
  let tunnel, starting, active = 0, stale = false;
  function resetIdle() {
    if (active) { stale = true; return; }
    tunnel?.stop?.();
    tunnel = null;
    stale = false;
  }
  const server = http.createServer(async (req, res) => {
    const fail = code => {
      if (res.headersSent) res.destroy();
      else res.writeHead(code).end();
    };
    if (req.headers['x-api-key'] !== token && req.headers.authorization !== 'Bearer ' + token) return fail(401);
    const url = req.url.split('?')[0];
    const listing = req.method === 'GET' && ['/models', '/v1/models'].includes(url);
    if (!listing && !(req.method === 'POST' && ['/v1/messages', '/v1/messages/count_tokens'].includes(url))) return fail(404);
    active++;
    res.once('close', () => { active--; if (stale && !active) resetIdle(); });
    try {
      if (!tunnel?.alive()) {
        starting ??= start(config, lifetime.signal).finally(() => { starting = null; });
        tunnel = await starting;
      }
      if (res.destroyed || lifetime.signal.aborted || !tunnel.alive()) return fail(502);
    } catch { return fail(502); }
    const headers = { 'x-api-key': key, 'content-type': 'application/json',
      'anthropic-version': req.headers['anthropic-version'] || '2023-06-01' };
    for (const k of ['accept', 'anthropic-beta', 'content-length']) if (req.headers[k]) headers[k] = req.headers[k];
    headers.host = host + ':' + port;
    const upstream = http.request({ host: '127.0.0.1', port: tunnel.port, path: listing ? '/v1/models' : req.url,
      method: req.method, headers, agent: false, signal: AbortSignal.timeout(600000) },
    response => {
      res.writeHead(response.statusCode, { 'content-type': response.headers['content-type'] || 'application/json' });
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    upstream.on('error', () => { stale = true; fail(502); });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  try {
    server.listen({ host: '127.0.0.1', port: localPort, exclusive: true });
    await once(server, 'listening');
  } catch { throw new Error('SSH 本地端口不可用，请检查端口占用。'); }
  return { id: profile.id, token, resetIdle, listening: () => server.listening,
    close() { server.close(); server.closeAllConnections(); lifetime.abort(); } };
}
