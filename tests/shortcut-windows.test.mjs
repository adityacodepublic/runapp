import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { build } from 'tsup';

test('Windows shortcut survives removal of a version-manager junction and a minimal desktop PATH', {
  skip: process.platform !== 'win32',
}, async () => {
  const scratch = fs.mkdtempSync(path.join(import.meta.dirname, 'shortcut-fixture-'));
  let artifactDir;
  const originalPath = process.env.PATH;
  try {
    const modulePath = path.join(scratch, 'shortcut.js');
    await build({ entry: ['src/lib/shortcut.ts'], outDir: scratch,
      config: false, dts: false, splitting: false, platform: 'node', format: ['esm'], silent: true });
    const { createShortcut } = await import(pathToFileURL(modulePath).href);
    const project = path.join(scratch, 'project with spaces');
    fs.mkdirSync(project);
    const realRuntime = fs.realpathSync(process.execPath);
    const junction = path.join(scratch, 'temporary runtime junction');
    fs.symlinkSync(path.dirname(realRuntime), junction, 'junction');
    const ephemeralTools = path.join(scratch, 'ephemeral session tools');
    fs.mkdirSync(ephemeralTools);
    const toolJunction = path.join(scratch, 'temporary tool junction');
    fs.symlinkSync(ephemeralTools, toolJunction, 'junction');
    process.env.PATH = [junction, toolJunction, ephemeralTools, originalPath].join(';');
    const scriptPath = path.join(project, 'script.mjs');
    const resultPath = path.join(project, 'result.json');
    fs.writeFileSync(scriptPath, `
      import fs from 'node:fs';
      import { spawnSync } from 'node:child_process';
      const child = spawnSync(${JSON.stringify(path.basename(realRuntime))}, ['--version'], { encoding: 'utf8', windowsHide: true });
      fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
        runtime: fs.realpathSync(process.execPath), cwd: process.cwd(),
        path: process.env.PATH, childStatus: child.status, childError: child.error?.message
      }));
    `);
    const result = await createShortcut({ name: `runapp-beta-test-${process.pid}`,
      scriptPath, runtime: path.join(junction, path.basename(realRuntime)),
      desktop: false, visibleCopyMode: 'if-exists' });
    artifactDir = path.dirname(result.internalPath);
    assert.ok(fs.existsSync(result.internalPath), 'shortcut was created');
    const vbs = path.join(artifactDir, `runapp-beta-test-${process.pid}.vbs`);
    fs.unlinkSync(junction);
    fs.unlinkSync(toolJunction);
    process.env.PATH = originalPath;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
    const desktopPath = path.join(process.env.SystemRoot, 'System32');
    env.PATH = desktopPath;
    const launch = spawnSync(path.join(desktopPath, 'cscript.exe'), ['//Nologo', vbs], {
      env, cwd: scratch, encoding: 'utf8', timeout: 15000, windowsHide: true,
    });
    assert.equal(launch.status, 0, launch.stderr || launch.stdout);
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(resultPath) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(fs.existsSync(resultPath), 'VBScript launched the JavaScript runtime');
    const actual = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(actual.runtime.toLowerCase(), realRuntime.toLowerCase());
    assert.equal(actual.cwd.toLowerCase(), project.toLowerCase());
    assert.equal(actual.childStatus, 0, actual.childError);
    assert.ok(actual.path.toLowerCase().includes(path.dirname(realRuntime).toLowerCase()), 'resolved runtime dir is prepended');
    assert.ok(!actual.path.toLowerCase().includes(ephemeralTools.toLowerCase()), 'ephemeral caller PATH entries are not frozen');
    assert.ok(actual.path.endsWith(desktopPath), 'launch-time PATH is preserved');
    assert.ok(!actual.path.includes(junction));
    assert.ok(!actual.path.includes(toolJunction));
  } finally {
    process.env.PATH = originalPath;
    if (artifactDir) {
      const root = path.join(os.homedir(), '.runapp', 'shortcuts') + path.sep;
      assert.ok(artifactDir.startsWith(root) && path.basename(artifactDir).startsWith('runapp-beta-test-'));
      fs.rmSync(artifactDir, { recursive: true, force: true });
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
