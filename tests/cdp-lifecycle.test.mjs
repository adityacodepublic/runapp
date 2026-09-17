import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'tsup';
import { WebSocketServer } from 'ws';

async function fixture(t, holdDiscovery = false) {
  const dir = fs.mkdtempSync(path.join(import.meta.dirname, 'cdp-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await build({ entry: ['src/lib/cdp-monitor.ts'], outDir: dir, config: false,
    dts: false, splitting: false, format: ['esm'], silent: true });
  const { CDPMonitor } = await import(pathToFileURL(path.join(dir, 'cdp-monitor.js')).href);
  const httpServer = createServer();
  const server = new WebSocketServer({ server: httpServer });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const requests = new EventEmitter();
  let peer;
  server.on('connection', socket => {
    peer = socket;
    socket.on('message', raw => {
      const { id, method } = JSON.parse(raw.toString());
      if (!holdDiscovery && (method === 'Target.setDiscoverTargets' || method === 'Target.getTargets')) {
        socket.send(JSON.stringify({ id, result: { targetInfos: [] } }));
      } else {
        requests.emit('request'); // Deliberately leave the command unanswered.
      }
    });
  });
  const monitor = new CDPMonitor();
  t.after(async () => {
    await monitor.disconnect();
    for (const socket of server.clients) socket.terminate();
    server.close();
    httpServer.close();
  });
  const browser = new EventEmitter();
  browser.stderr = new PassThrough();
  fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), `${httpServer.address().port}\n/\n`);
  const firstRequest = holdDiscovery ? once(requests, 'request') : null;
  const connecting = monitor.connect(browser, { profileDir: dir });
  browser.stderr.write(`DevTools listening on ws://127.0.0.1:${httpServer.address().port}/\n`);
  if (holdDiscovery) await firstRequest;
  else await connecting;
  return { monitor, requests, connecting, get peer() { return peer; } };
}

test('intentional disconnect during discovery stops connection retries', { timeout: 5000 }, async t => {
  const connection = await fixture(t, true);
  const stopped = assert.rejects(connection.connecting, /Browser disconnected/);
  await connection.monitor.disconnect();
  await stopped;
});

for (const mode of ['explicit disconnect', 'browser disconnect']) {
  test(`${mode} rejects all outstanding CDP requests`, { timeout: 5000 }, async t => {
    const connection = await fixture(t);
    let closes = 0;
    connection.monitor.onClose(() => closes++);
    const pending = [];
    for (let index = 0; index < 2; index++) {
      const received = once(connection.requests, 'request');
      pending.push(assert.rejects(connection.monitor.getWindowIdForTarget(`page-${index}`),
        /Browser disconnected/));
      await received;
    }
    if (mode === 'explicit disconnect') await connection.monitor.disconnect();
    else connection.peer.close();
    await Promise.all(pending);
    assert.equal(closes, mode === 'explicit disconnect' ? 0 : 1);
    await assert.rejects(connection.monitor.getWindowIdForTarget('after-close'), /Not connected/);
    await connection.monitor.disconnect(); // Repeated cleanup is safe.
  });
}
