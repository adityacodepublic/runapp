import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'tsup';

test('shell command exit code 1 remains an exit, not a fabricated ENOENT', async () => {
  const dir = fs.mkdtempSync(path.join(import.meta.dirname, 'shell-exit-test-'));
  try {
    await build({entry:['src/lib/process-manager.ts'],outDir:dir,config:false,dts:false,splitting:false,format:['esm'],silent:true});
    const {ProcessManager} = await import(pathToFileURL(path.join(dir,'process-manager.js')).href);
    const manager = new ProcessManager();
    const child = manager.start({identityKey:'exit-test',displayLabel:'exit-test',logKey:'exit-test',
      command:'echo started && exit 1',path:dir});
    const errors = [];
    const exits = [];
    let output = '';
    child.on('error',error => errors.push(error));
    child.on('exit',code => exits.push(code));
    child.stdout.on('data',data => output += data);
    await new Promise(resolve => child.once('close',resolve));
    assert.match(output,/started/);
    assert.deepEqual(errors,[]);
    assert.deepEqual(exits,[1]);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('dashboard analyzes and launches apps with only the active runtime available', async () => {
  const dir = fs.mkdtempSync(path.join(import.meta.dirname, 'dashboard-test-'));
  let server;
  try {
    const socket = net.createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['PATH', 'HOME', 'USERPROFILE'].includes(k.toUpperCase())));
    Object.assign(env, { HOME: dir, USERPROFILE: dir, PORT: String(port),
      PATH: process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin' });
    server = spawn(process.execPath, ['dashboard/server.mjs'], { env, stdio: 'pipe' });
    let output = '';
    server.stderr.on('data', data => output += data);
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { ready = (await fetch(base + '/api/health')).ok; } catch {}
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, output);
    const project = path.join(dir, 'project with spaces');
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({scripts:{dev:'unused'}}));
    const post = (endpoint, body) => fetch(base + endpoint, { method: 'POST',
      headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) });
    const analysis = await (await post('/api/actions/analyze-project', {path:project})).json();
    assert.equal(analysis.commands[0].command, `${process.versions.bun ? 'bun' : 'npm'} run dev`);
    const scriptPath = path.join(project, 'fixture.mjs');
    const result = path.join(project, 'result.json');
    fs.writeFileSync(scriptPath, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(result + '.tmp')}, JSON.stringify({runtime:process.execPath,cwd:process.cwd()})); fs.renameSync(${JSON.stringify(result + '.tmp')}, ${JSON.stringify(result)});`);
    const launched = await post('/api/actions/launch-app', {scriptPath});
    assert.equal(launched.status, 200);
    assert.ok((await launched.json()).pid);
    for (let i = 0; !fs.existsSync(result) && i < 100; i++) await new Promise(resolve => setTimeout(resolve,100));
    const actual = JSON.parse(fs.readFileSync(result,'utf8'));
    assert.equal(actual.runtime, process.execPath);
    assert.equal(actual.cwd.toLowerCase(), project.toLowerCase());
  } finally {
    if (server && server.exitCode === null) { const exited = once(server,'exit'); server.kill(); await exited; }
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('ProcessManager executes Windows command wrappers with spaced paths and arguments', {skip:process.platform !== 'win32'}, async () => {
  const dir = fs.mkdtempSync(path.join(import.meta.dirname, 'wrapper-test-'));
  try {
    await build({entry:['src/lib/process-manager.ts'],outDir:dir,config:false,dts:false,splitting:false,format:['esm'],silent:true});
    const {ProcessManager} = await import(pathToFileURL(path.join(dir,'process-manager.js')).href);
    const wrapper = path.join(dir,'command with spaces.cmd');
    fs.writeFileSync(wrapper,'@echo off\r\necho %~1\r\n');
    const manager = new ProcessManager();
    const child = manager.start({identityKey:'test',displayLabel:'test',logKey:'test',cmd:wrapper,args:['hello world'],path:dir});
    let output = '';
    child.stdout.on('data',data => output += data);
    const [code] = await once(child,'close');
    assert.equal(code,0);
    assert.equal(output.trim(),'hello world');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
