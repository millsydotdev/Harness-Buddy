import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyGithubCandidate, discoverGithubRepositories, discoverGithubTree, githubCatalogueCommand } from './github_catalogue.js';
import type { HttpsTransport } from './sources.js';

const revision = 'a'.repeat(40), root = 'b'.repeat(40), skills = 'c'.repeat(40), otherTree = 'd'.repeat(40), blob = 'e'.repeat(40);
const revision2 = '1'.repeat(40), root2 = '2'.repeat(40);
const dir = (path: string, sha = skills) => ({path,sha,type:'tree',mode:'040000'});
const file = (path: string, sha = blob, mode = '100644') => ({path,sha,type:'blob',mode,size:120});

test('GitHub catalogue classifies only candidate shapes for the twelve supported kinds', () => {
  const fixtures = {
    'skills/example/SKILL.md':'skill', 'instructions/format.instructions.md':'rule', 'agent/workflows/build.md':'workflow',
    'tools/lookup/tool.json':'tool', 'mcp/example/mcp.json':'mcp', 'lsp/lsp.json':'lsp', 'commands/review.md':'prompt-command',
    'commands/check.sh':'shell-command', 'agents/reviewer.agent.md':'agent', 'subagents/reviewer.agent.md':'subagent',
    'plugins/example/.claude-plugin/plugin.json':'plugin', 'hooks/hooks.json':'hook'
  };
  for (const [path,kind] of Object.entries(fixtures)) assert.equal(classifyGithubCandidate(path),kind);
  assert.equal(classifyGithubCandidate('.opencode/tools/lookup.ts'),'tool');
  assert.equal(classifyGithubCandidate('.opencode/tool/lookup.ts'),'tool');
  // Markdown shell interpolation needs later exact-byte review, not a path guess.
  assert.equal(classifyGithubCandidate('.opencode/command/status.md'),'prompt-command');
  assert.equal(classifyGithubCandidate('unrelated/tool/lookup.ts'),null);
  assert.equal(classifyGithubCandidate('.opencode/plugins/extension.js'),'plugin');
  assert.equal(classifyGithubCandidate('.cursor-plugin/plugin.json'),'plugin');
  assert.equal(classifyGithubCandidate('.codex-plugin/plugin.json'),'plugin');
  for (const path of ['.github/workflows/ci.yml','README.md','package.json','server.json','config.json']) assert.equal(classifyGithubCandidate(path),null);
});

test('GitHub catalogue pages exact pinned trees deterministically and resumes without caller supplied tree identity or blob fetch', async () => {
  const prior = process.env.HARNESS_BUDDY_TESTING;
  process.env.HARNESS_BUDDY_TESTING='1';
  try {
    const calls: string[] = [];
    let failure = '', reverse = false;
    const transport = {
      lookup:async()=>[{address:'1.1.1.1',family:4}],
      request:async(url:URL) => {
        assert.equal(url.origin,'https://api.github.com'); calls.push(url.pathname);
        if (failure==='rate') return {status:429};
        if (failure==='access') return {status:403};
        if (failure==='redirect') return {status:302,location:'https://example.invalid/'};
        let data: unknown;
        if (url.pathname.endsWith('/git/commits/'+revision)) data={sha:failure==='commit'?'f'.repeat(40):revision,tree:{sha:root}};
        else if (url.pathname.endsWith('/git/commits/'+revision2)) data={sha:revision2,tree:{sha:root2}};
        else if (url.pathname.endsWith('/git/trees/'+root)||url.pathname.endsWith('/git/trees/'+root2)) {
          const selectedRoot = url.pathname.endsWith(root2) ? root2 : root;
          const rows=[dir('skills',selectedRoot===root2?otherTree:skills),file('mcp.json'),file('format.instructions.md'),file('link',blob,'120000'),file('.env'),dir('node_modules'),file('private-key.json'),file('api-token.json'),file('my_secret.md'),{path:'submodule',type:'commit',mode:'160000',sha:otherTree}];
          if (failure==='duplicate') rows.push(file('MCP.JSON'));
          if (failure==='bidi') rows.push(file('safe\u202e.json'));
          if (failure==='c1') rows.push(file('safe\u0085.json'));
          data={sha:selectedRoot,truncated:failure==='truncated',tree:reverse?rows.reverse():rows};
        } else if (url.pathname.endsWith('/git/trees/'+skills)||url.pathname.endsWith('/git/trees/'+otherTree)) data={sha:url.pathname.endsWith(skills)?skills:otherTree,truncated:false,tree:[file('SKILL.md'),file('README.md')]};
        else throw new Error('Unexpected request');
        return {status:200,bytes:Buffer.from(JSON.stringify(data))};
      }
    } as unknown as HttpsTransport;
    const scope={repository:'Sample/Repo',revision,subtree:'',offset:0,limit:2,transport};
    const first=await discoverGithubTree(scope);
    assert.equal(first.status,'observed-tree-page');
    if(first.status!=='observed-tree-page') throw new Error('unexpected refusal');
    assert.deepEqual(first.items.map(r=>r.path),['format.instructions.md','mcp.json']);
    assert.equal(first.nextOffset,2); assert.equal(first.excluded,7); assert.equal(first.trustGranted,false);
    assert.ok(first.items.every(r=>r.type==='candidate'&&r.registrationEligible===false&&r.runtimeTrust==='not-registered'&&!r.contentHashVerified&&!r.licenceVerified));
    reverse=true;
    assert.deepEqual(await discoverGithubTree(scope),first);
    const second=await discoverGithubTree({...scope,offset:2});
    assert.deepEqual(second.items.map(r=>r.path),['skills']); assert.equal(second.nextOffset,null);
    const skill=await discoverGithubTree({...scope,subtree:'skills'});
    assert.equal(skill.items[0]?.type,'candidate');
    const key=skill.items[0]?.type==='candidate'?skill.items[0].sourceKey:null;
    const changed=await discoverGithubTree({...scope,revision:revision2,subtree:'skills'});
    // Same manifest bytes, different containing package tree must be visible.
    assert.notEqual(changed.items[0]?.type==='candidate'?changed.items[0].sourceKey:null,key);
    assert.ok(!calls.some(path=>path.includes('/git/blobs/')));
    for (const [f,expected] of [['commit',/pinned commit/],['truncated',/incomplete/],['duplicate',/ambiguous/],['bidi',/ambiguous/],['c1',/ambiguous/],['redirect',/Redirects are not allowed/]] as const) {
      failure=f; await assert.rejects(discoverGithubTree(scope),expected);
    }
    for (const f of ['rate','access']) {
      failure=f; const paused=await discoverGithubTree({...scope,offset:2});
      assert.equal(paused.status,'paused-rate-or-access-limit'); assert.equal(paused.nextOffset,2); assert.deepEqual(paused.items,[]);
    }
    failure='';
    await assert.rejects(discoverGithubTree({...scope,subtree:'../skills'}),/bounded relative/);
    await assert.rejects(discoverGithubTree({...scope,subtree:'link'}),/not a regular directory/);
    await assert.rejects(discoverGithubTree({...scope,subtree:'unknown'}),/not a regular directory/);
    await assert.rejects(githubCatalogueCommand(['tree','sample/repo',revision,'--apply','yes']),/Invalid or duplicate/);
    await assert.rejects(githubCatalogueCommand(['tree','sample/repo',revision,'--offset','0','--offset','1']),/Invalid or duplicate/);
  } finally { if(prior===undefined)delete process.env.HARNESS_BUDDY_TESTING;else process.env.HARNESS_BUDDY_TESTING=prior; }
});

test('GitHub immutable source occurrence keys bind non-skill mode, tree and revision and plugin parent trees', async () => {
  const prior=process.env.HARNESS_BUDDY_TESTING; process.env.HARNESS_BUDDY_TESTING='1';
  try {
    const revision3='3'.repeat(40), pluginTree='4'.repeat(40), pluginFolder='5'.repeat(40);
    const transport={lookup:async()=>[{address:'1.1.1.1',family:4}],request:async(url:URL)=>{
      const id=url.pathname.split('/').at(-1);
      let data:unknown;
      if(url.pathname.includes('/git/commits/')) data={sha:id,tree:{sha:id===revision3?root2:root}};
      else if(id===root||id===root2) data={sha:id,truncated:false,tree:[file('format.instructions.md',blob,id===root?'100644':'100755'),dir('plugins',pluginTree)]};
      else if(id===pluginTree) data={sha:id,truncated:false,tree:['.claude-plugin','.cursor-plugin','.codex-plugin'].map(name=>dir(name,pluginFolder))};
      else if(id===pluginFolder) data={sha:id,truncated:false,tree:[file('plugin.json')]};
      else throw new Error('Unexpected request');
      return {status:200,bytes:Buffer.from(JSON.stringify(data))};
    }} as unknown as HttpsTransport;
    const scope={repository:'sample/repo',revision,subtree:'',offset:0,limit:100,transport};
    const candidate=async (rev:string,subtree='')=>{
      const result=await discoverGithubTree({...scope,revision:rev,subtree});
      const row=result.items.find(r=>r.type==='candidate');
      if(!row||row.type!=='candidate')throw new Error('Missing fixture candidate');
      return row;
    };
    const a=await candidate(revision), b=await candidate(revision2), c=await candidate(revision3);
    assert.equal(a.blob,b.blob); assert.equal(a.containingTree,b.containingTree);
    assert.notEqual(a.sourceKey,b.sourceKey); assert.equal(a.provisionalContentGroup,b.provisionalContentGroup);
    assert.equal(a.blob,c.blob); assert.notEqual(a.mode,c.mode); assert.notEqual(a.containingTree,c.containingTree);
    assert.notEqual(a.sourceKey,c.sourceKey); assert.notEqual(a.provisionalContentGroup,c.provisionalContentGroup);
    for(const folder of ['.claude-plugin','.cursor-plugin','.codex-plugin']) {
      const plugin=await candidate(revision,'plugins/'+folder);
      assert.equal(plugin.kind,'plugin'); assert.equal(plugin.containingTree,pluginFolder); assert.equal(plugin.packageTree,pluginTree);
      assert.equal(plugin.registrationEligible,false);
    }
  } finally { if(prior===undefined)delete process.env.HARNESS_BUDDY_TESTING;else process.env.HARNESS_BUDDY_TESTING=prior; }
});

test('GitHub repository search uses bounded kind topics, keeps mutable discovery incomplete, and pauses on rate refusal', async () => {
  const prior=process.env.HARNESS_BUDDY_TESTING; process.env.HARNESS_BUDDY_TESTING='1';
  try {
    let rate=false; const calls:URL[]=[];
    const transport={lookup:async()=>[{address:'1.1.1.1',family:4}],request:async(url:URL)=>{
      calls.push(url); if(rate)return {status:429};
      return {status:200,bytes:Buffer.from(JSON.stringify({total_count:1001,incomplete_results:false,items:[{full_name:'Sample/Repo',id:1,private:false,archived:false,fork:false}]}))};
    }} as unknown as HttpsTransport;
    const first=await discoverGithubRepositories({kind:'mcp',page:1,transport});
    assert.equal(calls[0]?.searchParams.get('q'),'topic:mcp-server is:public archived:false');
    assert.equal(calls[0]?.searchParams.get('page'),'1'); assert.equal(first.nextPage,2); assert.equal(first.complete,false);
    assert.equal(first.candidates[0]?.repository,'sample/repo'); assert.equal(first.candidates[0]?.revisionRequired,true);
    assert.equal((await discoverGithubRepositories({kind:'mcp',page:20,transport})).nextPage,null);
    rate=true; const paused=await discoverGithubRepositories({kind:'mcp',page:3,transport}); assert.equal(paused.status,'paused-rate-or-access-limit'); assert.equal(paused.nextPage,3);
    await assert.rejects(discoverGithubRepositories({kind:'mcp',page:21,transport}),/Invalid repository page/);
    assert.ok(calls.every(url=>url.origin==='https://api.github.com'&&url.pathname==='/search/repositories'));
  } finally { if(prior===undefined)delete process.env.HARNESS_BUDDY_TESTING;else process.env.HARNESS_BUDDY_TESTING=prior; }
});
