import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { build } from 'tsup';

test('service shutdown releases resources and reports failure after cleanup exceptions', async () => {
  const dir = fs.mkdtempSync(path.join(import.meta.dirname, 'cleanup-fixture-'));
  const name = `cleanup-test-${process.pid}-${Date.now()}`;
  let child;
  try {
    const entry = path.join(dir, 'fixture.ts');
    const marker = path.join(dir, 'closed');
    const source = file => JSON.stringify(path.resolve(file).replaceAll('\\', '/'));
    fs.writeFileSync(entry, `
      import fs from 'node:fs';
      import { launchApp } from ${source('src/index.ts')};
      import { ProcessManager } from ${source('src/lib/process-manager.ts')};
      const original = ProcessManager.prototype.stopAll;
      ProcessManager.prototype.stopAll = async function () {
        await original.call(this);
        throw new Error('injected stop failure');
      };
      await launchApp({name:${JSON.stringify(name)}, mutexName:${JSON.stringify(name)}, mode:'service',
        commands:[{cmd:process.execPath,args:['-e','setInterval(()=>{},1000)']}],
        onReady(){setTimeout(()=>process.emit('SIGINT'),50)},
        onClose(){fs.writeFileSync(${JSON.stringify(marker)},'closed'); throw new Error('injected callback failure')}
      });
    `);
    await build({entry:[entry.replaceAll('\\', '/')],outDir:path.join(dir,'out'),config:false,dts:false,splitting:false,format:['esm'],silent:true});
    child = spawn(process.execPath,[path.join(dir,'out','fixture.js')], {
      env:{...process.env,HOME:dir,USERPROFILE:dir,TMP:dir,TEMP:dir,TMPDIR:dir}, stdio:['ignore','pipe','pipe'],
    });
    let stderr = '';
    child.stderr.on('data',data => stderr += data);
    child.stdout.resume();
    const timer = setTimeout(()=>child.kill(),20000);
    let result;
    try { result = await once(child,'close'); } finally { clearTimeout(timer); }
    assert.equal(result[0],1,stderr);
    assert.equal(fs.readFileSync(marker,'utf8'),'closed');
    assert.match(stderr,/stop commands: injected stop failure/);
    assert.match(stderr,/onClose callback: injected callback failure/);
    assert.doesNotMatch(stderr,/UnhandledRejection|UnhandledPromiseRejection/);
    assert.equal(fs.existsSync(path.join(dir,`${name}.lock`)),false);
    const state = JSON.parse(fs.readFileSync(path.join(dir, `runapp-${name}.state.json`),'utf8'));
    assert.equal(state.status,'failed');
    assert.match(state.error,/injected stop failure/);
    assert.match(state.error,/injected callback failure/);
  } finally {
    if(child && child.exitCode===null) child.kill();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
