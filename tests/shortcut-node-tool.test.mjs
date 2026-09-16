import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'tsup';

for (const withNode of [true, false]) {
  test(`Bun shortcut with ${withNode ? 'a temporary Node shim' : 'no Node on PATH'}`, {
    skip: process.platform !== 'win32' || !process.versions.bun,
  }, async () => {
    const scratch = fs.mkdtempSync(path.join(import.meta.dirname, 'node-tool-fixture-'));
    const originalPath = process.env.PATH;
    let artifactDir;
    try {
      const systemDir = path.join(process.env.SystemRoot, 'System32');
      const node = withNode ? spawnSync('node', ['-p', 'process.execPath'], {encoding:'utf8'}).stdout.trim() : null;
      if (withNode) assert.ok(node && fs.existsSync(node), 'this regression test requires installed Node');
      await build({entry:['src/lib/shortcut.ts'],outDir:scratch,config:false,dts:false,
        splitting:false,format:['esm'],silent:true});
      const {createShortcut} = await import(pathToFileURL(path.join(scratch,'shortcut.js')).href);
      const project = path.join(scratch,'project with spaces');
      const shims = path.join(scratch,'temporary session shims');
      fs.mkdirSync(project);
      fs.mkdirSync(shims);
      const shim = path.join(shims,'node.cmd');
      if (withNode) fs.writeFileSync(shim, `@echo off\r\n"${node}" %*\r\n`);
      // Node's real directory is deliberately absent. Directory realpath alone
      // cannot turn this shim directory into the directory of the executable.
      process.env.PATH = [shims,path.dirname(process.execPath),systemDir].join(';');
      const scriptPath = path.join(project,'app.mjs');
      const outputPath = path.join(project,'result.json');
      fs.writeFileSync(scriptPath, `
        import fs from 'node:fs';
        import {spawnSync} from 'node:child_process';
        const node = ${withNode} ? spawnSync('node', ['-p','JSON.stringify({exe:process.execPath,bun:!!process.versions.bun})'], {encoding:'utf8',windowsHide:true}) : null;
        fs.writeFileSync(${JSON.stringify(outputPath)},JSON.stringify({bun:!!process.versions.bun,node:node && {status:node.status,stdout:node.stdout,error:node.error?.message}}));
      `);
      const name = `runapp-node-tool-test-${process.pid}-${withNode}`;
      const result = await createShortcut({name,scriptPath,desktop:false,visibleCopyMode:'if-exists'});
      artifactDir = path.dirname(result.internalPath);
      const vbsPath = path.join(artifactDir,`${name}.vbs`);
      const content = fs.readFileSync(vbsPath,'utf8');
      if (withNode) {
        assert.ok(content.toLowerCase().includes(path.dirname(fs.realpathSync(node)).toLowerCase()), 'resolved Node directory is captured');
        fs.unlinkSync(shim);
      }
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
      env.PATH = systemDir;
      const launched = spawnSync(path.join(systemDir,'cscript.exe'),['//Nologo',vbsPath],{env,encoding:'utf8',timeout:15000,windowsHide:true});
      assert.equal(launched.status,0,launched.stderr || launched.stdout);
      for (let i=0; !fs.existsSync(outputPath) && i<100; i++) await new Promise(resolve => setTimeout(resolve,100));
      const actual = JSON.parse(fs.readFileSync(outputPath,'utf8'));
      assert.equal(actual.bun,true,'shortcut continues to use Bun');
      if (withNode) {
        assert.equal(actual.node.status,0,actual.node.error);
        const child = JSON.parse(actual.node.stdout);
        assert.equal(child.bun,false,'child executes real Node, not a Bun alias');
        assert.equal(fs.realpathSync(child.exe).toLowerCase(),fs.realpathSync(node).toLowerCase());
      }
    } finally {
      process.env.PATH = originalPath;
      if (artifactDir) {
        assert.ok(artifactDir.startsWith(path.join(os.homedir(),'.runapp','shortcuts') + path.sep));
        assert.ok(path.basename(artifactDir).startsWith('runapp-node-tool-test-'));
        fs.rmSync(artifactDir,{recursive:true,force:true});
      }
      fs.rmSync(scratch,{recursive:true,force:true});
    }
  });
}
