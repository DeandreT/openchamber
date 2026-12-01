import { createServer } from 'node:http';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function startWebUiServer({ port, host, uiPassword }) {
  if (host !== '127.0.0.1' || !port || uiPassword !== null) throw Error('unexpected managed launch');
  const file = name => join(process.env.OC_TEST_UPDATE_WORK, name);
  const log = (name, line) => appendFileSync(file(name), `${line}\n`);
  const pid = process.pid;
  let checks = 0;
  const server = createServer(async (req, res) => {
    log(`requests-${pid}`, `${req.method} ${req.url}`);
    if (req.method === 'GET' && req.url === '/counter-control') {
      res.writeHead(200, { 'Content-Length': 13, Connection: 'close' }).end('counter ready');
      return;
    }
    if (req.method !== 'GET' || req.url !== '/api/openchamber/update-check?appType=desktop-native&reportUsage=false') {
      res.writeHead(404).end();
      return;
    }
    const id = ++checks;
    res.on('close', () => log(`closed-${pid}`, `${id} ${res.writableEnded}`));
    const gate = file(`reply-${pid}-${id}`);
    while (!res.destroyed && !existsSync(gate)) await delay(5);
    if (res.destroyed) return;
    const version = readFileSync(gate, 'utf8');
    log(`replies-${pid}`, `${id} ${version}`);
    if (version === 'fail') {
      res.writeHead(503).end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        updateOwner: 'native-desktop', packageManager: 'apt', installBlocked: 'desktop-host',
        currentVersion: version, channel: 'stable', available: false,
      }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  log(`children-${port}`, pid);
  while (!existsSync(file(`ready-${pid}`))) await delay(5);
  const crash = setInterval(() => {
    if (existsSync(file(`exit-${pid}`))) process.exit(23);
  }, 5);
  return {
    getPort: () => server.address().port,
    stop: async () => {
      clearInterval(crash);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
