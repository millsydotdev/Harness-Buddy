import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { gooseConfigDirectory } from './host_config_paths.js';
import { discoverMcpConfigurations } from './mcp_discovery.js';
import { assertSafeMcpDefinition, mergeCodexTomlMcp, parseJsoncObject, parseMcpConfigText, patchJsoncTopLevelKey, redactSecretsInText } from './native_config.js';

test('bounded discovery covers native shapes without executing commands or exposing config values', () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-mcp-discovery-'));
  const home = join(root, 'user'), project = join(root, 'project');
  const config = (where: string, text: string) => { mkdirSync(dirname(where), { recursive: true }); writeFileSync(where, text); };
  const json = (where: string, value: unknown) => config(where, JSON.stringify(value));
  try {
    mkdirSync(project, { recursive: true });
    const codex = join(home, '.codex/config.toml');
    config(codex, '[mcp_servers.cloudflare]\nurl="https://mcp.example.test/mcp"\nbearer_token_env_var="CLOUDFLARE_TOKEN"\n[mcp_servers.vercel]\nurl="https://vercel.example.test/mcp"\n[mcp_servers.python]\ncommand="python3"\nargs=["/private/path/secret.py"]\n');
    json(join(home, '.claude.json'), { mcpServers: { shared: { command:'uv', args:['run','hidden.py'] } }, projects: { [project]: { mcpServers: { local: { command:'uvx', args:['mcp-server'] } } }, '/other/project': { mcpServers: { neverInspect: { command:'private' } } } } });
    json(join(project, '.mcp.json'), { mcpServers: { shared: { command:'uvx',args:['mcp-server'] } } });
    json(join(home, '.gemini/settings.json'), {mcpServers:{ old:{url:'https://legacy.example.test/sse'}, modern:{httpUrl:'https://modern.example.test/mcp'} }});
    json(join(home, '.gemini/config/mcp_config.json'), {mcpServers:{ remote:{type:'http',serverUrl:'https://remote.example.test/mcp'} }});
    json(join(home, '.config/opencode/opencode.json'), {mcp:{flat:{type:'local',command:['npx','hidden-package'],environment:{TOKEN:'{env:OPEN_TOKEN}'}}}});
    json(join(project, 'opencode.json'), {mcp:{servers:{nested:{type:'remote',url:'https://opencode.example.test/mcp',oauth:{clientId:'internal-id'},enabled:false}}}});
    json(join(home, '.pi/agent/mcp.json'), {mcpServers:{ py:{command:'python',args:['hidden.py']}}});
    json(join(home, '.cursor/mcp.json'), {mcpServers:{ sse:{type:'sse',url:'https://sse.example.test/private/path',headers:{Authorization:'Bearer opaque-secret-malicious'} }, argv:{command:'python',args:['--token','argv-credential-sentinel']}, benign:{command:'python',args:['run.py'],env:{LOG_LEVEL:'debug'}}, bad:{url:'https://user:credential@example.test/mcp'}, query:{url:'https://example.test/mcp?token=hidden-query'} }});
    config(join(gooseConfigDirectory(home), 'config.yaml'), 'extensions:\n  developer:\n    type: builtin\n  remote:\n    type: streamable_http\n    uri: https://goose.example.test/mcp\n  python:\n    type: stdio\n    cmd: uvx\n    args: [hidden]\n');
    json(join(home, '.agents/mcp.json'), {mcpServers:{ shared:{command:'node',args:['hidden.js']}}});
    const dangling = join(project,'.cursor/mcp.json');
    mkdirSync(dirname(dangling),{recursive:true});
    if (process.platform !== 'win32') symlinkSync(codex,dangling);
    const original = readFileSync(codex,'utf8');
    const report = discoverMcpConfigurations({ home,project });
    const str = JSON.stringify(report);
    assert.equal(report.executed,false);
    assert.equal(report.networkAccess,false);
    assert.equal(report.harnesses.length,10);
    assert.equal(report.harnesses.find(h=>h.id==='aider')?.inspection,'manual-only');
    assert.equal(report.associations.every(row=>row.liveVerified===false),true);
    assert.equal(report.associations.find(row=>row.harness==='codex'&&row.name==='cloudflare')?.transport,'streamable-http');
    assert.deepEqual(report.associations.find(row=>row.name==='cloudflare')?.credentialReferences,['CLOUDFLARE_TOKEN']);
    assert.equal(report.associations.find(row=>row.harness==='codex'&&row.name==='python')?.runtime,'python');
    assert.equal(report.associations.find(row=>row.name==='old')?.transport,'sse');
    assert.equal(report.associations.find(row=>row.name==='modern')?.transport,'streamable-http');
    assert.equal(report.associations.find(row=>row.name==='nested')?.status,'disabled');
    assert.equal(report.associations.find(row=>row.name==='nested')?.auth,'host-oauth');
    assert.equal(report.associations.find(row=>row.name==='argv')?.status,'unsafe');
    assert.equal(report.associations.find(row=>row.name==='sse')?.status,'unsafe');
    assert.equal(report.associations.find(row=>row.name==='benign')?.status,'configured');
    assert.equal(report.associations.find(row=>row.name==='benign')?.auth,'not-declared');
    assert.equal(report.associations.find(row=>row.name==='bad')?.status,'unsafe');
    assert.equal(report.associations.find(row=>row.name==='query')?.status,'unsafe');
    assert.equal(report.associations.filter(row=>row.harness==='claude'&&row.name==='shared').length,2);
    assert.equal(report.associations.some(row=>row.name==='neverInspect'||row.name==='developer'),false);
    for (const hidden of ['opaque-secret-malicious','argv-credential-sentinel','hidden-query','credential@example','/private/path','hidden.py','internal-id','hidden-package','private/path','hidden.js',root]) assert.equal(str.includes(hidden),false,hidden);
    assert.equal(readFileSync(codex,'utf8'),original);
    if (process.platform !== 'win32') assert.ok(report.issues.some(issue=>issue.harness==='cursor'&&issue.reason==='unreadable-or-unsafe-file'));
    assert.equal(discoverMcpConfigurations({home,project,harness:'codex'}).associations.every(row=>row.harness==='codex'),true);
    assert.throws(()=>discoverMcpConfigurations({home,project,harness:'openai-agents-sdk' as never}),/Unsupported/);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('JSONC normalization preserves quoted comma and rejects ambiguous duplicate keys, token joining', () => {
  assert.deepEqual(parseJsoncObject('{"x": "literal,}", "y": "literal,]", /* comment */ "z": [1,],}'),{x:'literal,}',y:'literal,]',z:[1]});
  assert.throws(()=>parseJsoncObject('{"mcpServers":{"same":{},"same":{}}}'),/Duplicate/);
  assert.throws(()=>parseJsoncObject('{"x":1/* comment */2}'));
  assert.throws(()=>patchJsoncTopLevelKey('{"mcp":{},"mcp":{}}','mcp',{}),/Duplicate/);
});

test('raw credentials, ambiguous transport and insecure endpoints are refused, references preserved', () => {
  for (const spec of [
    {url:'https://user:opaque@example.test/mcp'},
    {url:'https://example.test/mcp?token=opaque'},
    {url:'http://example.test/mcp'},
    {url:'https://example.test/mcp',command:'python'},
    {url:'https://example.test/mcp',headers:{Authorization:'Bearer opaque-short'}},
    {url:'https://example.test/mcp',headers:{'x-api-key':'tiny'}},
    {command:'uvx',args:['--token','opaque']},
    {command:'python',args:['--password=tiny']},
    {command:'uv',args:['https://user:opaque@example.test/mcp']},
  ]) assert.throws(()=>assertSafeMcpDefinition(spec));
  assert.doesNotThrow(()=>assertSafeMcpDefinition({command:'uvx',args:['--token','{env:TOKEN}']}));
  assert.doesNotThrow(()=>assertSafeMcpDefinition({url:'http://127.0.0.1:8765/mcp'}));
  assert.doesNotThrow(()=>assertSafeMcpDefinition({url:'https://example.test/mcp',headers:{Authorization:'Bearer {env:TOKEN}'}}));
  const rendered = mergeCodexTomlMcp('',{remote:{url:'https://example.test/mcp',headers:{Authorization:'Bearer {env:TOKEN}','X-Foo':'{env:OTHER}'}}});
  assert.match(rendered,/bearer_token_env_var = "TOKEN"/);
  assert.match(rendered,/env_http_headers/);
  assert.match(rendered,/"X-Foo" = "OTHER"/);
  const parsed = parseMcpConfigText('mcp.toml',rendered);
  assert.equal((parsed.mcpServers as Record<string,{bearer_token_env_var:string}>).remote?.bearer_token_env_var,'TOKEN');
  for (const raw of ['{"authorization":"Bearer opaque-token"}', '{"token":"tiny"}', 'Authorization: Bearer opaque-token', 'eyJabcdefghijk.abcdefghijk.abcdefghijk']) assert.doesNotMatch(redactSecretsInText(raw),/opaque-token|tiny|eyJabcdefghijk/);
});

test('actual CLI respects exact overridden native locations and never starts configured servers', () => {
  const root=mkdtempSync(join(tmpdir(),'hb-custom-mcp-')), home=join(root,'home'), project=join(root,'project');
  const codex=join(root,'custom-codex'), xdg=join(root,'custom-xdg'), claude=join(root,'custom-claude'), pi=join(root,'custom-pi'), opencode=join(root,'custom-open.json');
  const config=(where:string,body:string)=>{mkdirSync(dirname(where),{recursive:true});writeFileSync(where,body);};
  try {
    mkdirSync(home);mkdirSync(project);
    const marker=join(root,'must-not-execute');
    config(join(codex,'config.toml'),'[mcp_servers.custom_vercel]\nurl="https://vercel.example.test/mcp"\nbearer_token_env_var="LOCAL_AUTH_REF"\n');
    config(join(claude,'.claude.json'),JSON.stringify({mcpServers:{custom_claude:{command:process.execPath,args:['-e',`require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed')`]}}}));
    config(join(pi,'mcp.json'),JSON.stringify({mcpServers:{custom_pi:{command:'uvx'}}}));
    config(opencode,JSON.stringify({mcp:{custom_open:{type:'remote',url:'https://open.example.test/mcp'}}}));
    config(join(root,'goose-root/config/config.yaml'),'extensions:\n  custom_goose:\n    type: stdio\n    cmd: uvx\n');
    const before=readFileSync(join(codex,'config.toml'),'utf8');
    const env={PATH:process.env.PATH,HOME:home,USERPROFILE:home,SystemRoot:process.env.SystemRoot,HARNESS_BUDDY_HOME:join(root,'hb'),CODEX_HOME:codex,CLAUDE_CONFIG_DIR:claude,PI_CODING_AGENT_DIR:pi,OPENCODE_CONFIG:opencode,XDG_CONFIG_HOME:xdg,GOOSE_PATH_ROOT:join(root,'goose-root')};
    const run=(...args:string[])=>spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','dist/cli.js','harness','mcp-inventory','--project',project,'--json',...args],{env,encoding:'utf8',timeout:10000});
    const result=run();assert.equal(result.status,0,result.stderr);
    const report=JSON.parse(result.stdout) as ReturnType<typeof discoverMcpConfigurations>;
    assert.deepEqual(report.associations.map(row=>row.name).sort(),['custom_claude','custom_goose','custom_open','custom_pi','custom_vercel']);
    assert.equal(report.executed,false);assert.equal(report.networkAccess,false);
    assert.equal(report.associations.every(row=>row.liveVerified===false),true);
    assert.deepEqual(report.associations.find(row=>row.name==='custom_vercel')?.credentialReferences,['LOCAL_AUTH_REF']);
    assert.doesNotMatch(result.stdout,/must-not-execute|custom-codex|custom-open\.json/);
    assert.equal(readFileSync(join(codex,'config.toml'),'utf8'),before);
    const only=run('--harness','codex');assert.equal(only.status,0,only.stderr);
    assert.deepEqual(JSON.parse(only.stdout).associations.map((row:{name:string})=>row.name),['custom_vercel']);
    assert.notEqual(run('--harness','openai-agents-sdk').status,0);
    assert.throws(()=>readFileSync(marker),/ENOENT/);
  } finally {rmSync(root,{recursive:true,force:true});}
});
