import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { approveCapabilityActivation, importCapability, previewCapabilityWiring, restoreWiring, trustCapability, wireCapability } from './capabilities.js';
import { checkNativeDrift } from './security_guard.js';

test('Freebuff MCP writes and rolls back only the native .agents/mcp.json slot in each explicit scope',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'hb-freebuff-native-mcp-')));
  try {
    const home=join(root,'registry'),globalHome=join(root,'host'),projectRoot=join(root,'project'),source=join(root,'source');
    for(const dir of [globalHome,projectRoot,source])mkdirSync(dir);
    writeFileSync(join(source,'mcp.json'),JSON.stringify({mcpServers:{fixture:{command:'node',args:['authored-no-execution-fixture.js']}}}));
    const cap=importCapability('mcp',source,{home,name:'freebuff-fixture',description:'Authored native MCP wiring fixture.'});
    trustCapability(cap.id,home);approveCapabilityActivation(cap.id,home);
    const authority={globalHome,projectRoot};
    for (const [base,scope] of [[globalHome,'global'],[projectRoot,'project']] as const) {
      const expected=join(base,'.agents','mcp.json'),doubled=join(base,'.agents','.agents','mcp.json');
      mkdirSync(dirname(expected),{recursive:true});
      const original=Buffer.from('{"mcpServers":{"owner":{"command":"node","args":["keep.js"]}},"ownerFlag":true}\n');
      writeFileSync(expected,original);
      const preview=previewCapabilityWiring(cap.id,'freebuff',base,home,scope);
      assert.equal(preview.target,dirname(expected));
      assert.deepEqual(preview.destinations.map(row=>row.path),['mcp.json']);
      assert.deepEqual(readFileSync(expected),original);
      const tx=wireCapability(cap.id,'freebuff',base,home,scope);
      const current=JSON.parse(readFileSync(expected,'utf8'));
      assert.deepEqual(current.mcpServers.owner,{command:'node',args:['keep.js']});
      assert.deepEqual(current.mcpServers.fixture,{command:'node',args:['authored-no-execution-fixture.js']});
      assert.equal(current.ownerFlag,true);
      assert.equal(existsSync(doubled),false);
      assert.equal(checkNativeDrift(home,authority).ok,true);
      const backup=join(home,'backups','capability-wire-'+tx.transaction+'.json');
      const legacy=JSON.parse(readFileSync(backup,'utf8'));
      legacy.files[0].path=join('.agents','mcp.json');
      mkdirSync(dirname(doubled),{recursive:true});writeFileSync(doubled,'Unrelated authored legacy-route fixture.');
      legacy.files[0].afterSha256=createHash('sha256').update(readFileSync(doubled)).digest('hex');
      const legacyTx=randomUUID(),legacyPath=join(dirname(backup),'capability-wire-'+legacyTx+'.json');
      const bytes=JSON.stringify(legacy);writeFileSync(legacyPath,bytes);
      writeFileSync(legacyPath+'.confirmed',createHash('sha256').update(bytes).digest('hex'));
      const originalOpen=fs.openSync;let opened=false;
      fs.openSync=(path:fs.PathLike,flags:fs.OpenMode,mode?:fs.Mode|null)=>{
        if(path===doubled){opened=true;throw new Error('Legacy doubled route must not be opened');}
        return originalOpen(path,flags,mode);
      };
      syncBuiltinESMExports();
      try{
        const rejected=checkNativeDrift(home,authority).items.find(row=>row.transaction===legacyTx);
        assert.equal(rejected?.status,'conflict');assert.equal(rejected?.actualSha256,null);
      }finally{fs.openSync=originalOpen;syncBuiltinESMExports();}
      assert.equal(opened,false);
      assert.equal(readFileSync(doubled,'utf8'),'Unrelated authored legacy-route fixture.');
      rmSync(legacyPath);rmSync(legacyPath+'.confirmed');
      restoreWiring(tx.transaction,home,base);
      assert.deepEqual(readFileSync(expected),original);
      assert.equal(readFileSync(doubled,'utf8'),'Unrelated authored legacy-route fixture.');
      rmSync(dirname(doubled),{recursive:true,force:true}); // fixture-owner cleanup only
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
