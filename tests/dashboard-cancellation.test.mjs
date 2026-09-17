import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { build } from 'tsup';

test('dashboard wrapper waits for cancellation and preserves genuine failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runapp-dashboard-cancel-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    await build({ entry: ['src/lib/launch/dashboard-child.ts'], outDir: dir,
      config: false, dts: false, splitting: false, format: ['esm'], silent: true });
    const { waitForDashboardChild } = await import(pathToFileURL(path.join(dir, 'dashboard-child.js')).href);
    const fixture = (platform = 'win32') => {
      const parent = Object.assign(new EventEmitter(), { platform });
      const child = new EventEmitter();
      const signals = [];
      child.kill = signal => { signals.push(signal); return true; };
      const result = waitForDashboardChild(child, parent);
      const assertDisposed = () => {
        for (const signal of ['SIGINT', 'SIGTERM']) assert.equal(parent.listenerCount(signal), 0);
        for (const event of ['close', 'error']) assert.equal(child.listenerCount(event), 0);
      };
      return { parent, child, signals, result, assertDisposed };
    };

    const windows = fixture();
    let settled = false;
    windows.result.then(() => { settled = true; });
    windows.parent.emit('SIGINT');
    windows.parent.emit('SIGINT');
    windows.child.emit('exit', 0, null);
    await Promise.resolve();
    assert.equal(settled, false, 'wait for child close, not parent interruption or child exit');
    assert.deepEqual(windows.signals, [], 'do not force-kill Windows cleanup');
    windows.child.emit('close', 0, null);
    await windows.result;
    windows.assertDisposed();

    for (const signal of ['SIGINT', 'SIGTERM']) {
      const posix = fixture('linux');
      posix.parent.emit(signal);
      assert.deepEqual(posix.signals, [signal]);
      posix.child.emit('close', null, signal);
      await posix.result;
      posix.assertDisposed();
    }

    const cancelledWindows = fixture();
    cancelledWindows.parent.emit('SIGINT');
    cancelledWindows.child.emit('close', 3221225786, null);
    await cancelledWindows.result;
    cancelledWindows.assertDisposed();

    for (const interrupted of [false, true]) {
      const failed = fixture();
      const rejection = assert.rejects(failed.result, /Dashboard exited with code 1/);
      if (interrupted) failed.parent.emit('SIGINT');
      failed.child.emit('close', 1, null);
      await rejection;
      failed.assertDisposed();
    }

    const killed = fixture();
    const killedRejection = assert.rejects(killed.result, /Dashboard exited with signal SIGKILL/);
    killed.child.emit('close', null, 'SIGKILL');
    await killedRejection;
    killed.assertDisposed();

    const missing = fixture();
    const error = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    const missingRejection = assert.rejects(missing.result, value => value === error);
    missing.child.emit('error', error);
    await missingRejection;
    missing.assertDisposed();

    const unkillable = fixture('linux');
    const killError = new Error('signal delivery failed');
    unkillable.child.kill = () => { throw killError; };
    const killRejection = assert.rejects(unkillable.result, value => value === killError);
    assert.doesNotThrow(() => unkillable.parent.emit('SIGINT'));
    await killRejection;
    unkillable.assertDisposed();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
