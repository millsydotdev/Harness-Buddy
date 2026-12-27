import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { gooseConfigDirectory, zedConfigLocation } from './host_config_paths.js';
import { harnessStatus } from './harness.js';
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
    assert.equal(report.harnesses.length,12);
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

test('Copilot CLI MCP inventory reads exact user and project files without starting configured servers', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hb-copilot-mcp-')));
  const home = join(root, 'home'), osProfile = join(root, 'os-profile'), project = join(root, 'project'), copilotHome = join(root, 'copilot-home');
  const config = (where: string, value: unknown) => { mkdirSync(dirname(where), { recursive: true }); writeFileSync(where, JSON.stringify(value)); };
  try {
    mkdirSync(home, { recursive: true }); mkdirSync(osProfile, { recursive: true }); mkdirSync(project, { recursive: true }); mkdirSync(copilotHome, { recursive: true });
    const marker = join(root, 'must-not-execute');
    config(join(copilotHome, 'mcp-config.json'), { mcpServers: { global: { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran')`] } } });
    config(join(project, '.mcp.json'), { '$schema': 'https://example.test/schema.json', projectBare: { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran')`] } });
    config(join(project, '.github/mcp.json'), { mcpServers: { projectGithub: { command: 'uvx', args: ['server-name'] } } });
    const report = discoverMcpConfigurations({ home, project, copilotHome, harness: 'copilot' });
    assert.equal(report.readOnly, true); assert.equal(report.executed, false); assert.equal(report.networkAccess, false);
    assert.equal(report.effectiveConfigurationResolved, false);
    assert.deepEqual(report.associations.map(row => row.name).sort(), ['global', 'projectBare', 'projectGithub']);
    assert.deepEqual(report.associations.map(row => row.scope).sort(), ['global', 'project', 'project']);
    assert.ok(report.associations.every(row => row.harness === 'copilot' && row.liveVerified === false));
    assert.ok(report.associations.some(row => row.source === 'COPILOT_HOME/mcp-config.json'));
    assert.ok(report.associations.some(row => row.source === '.github/mcp.json'));
    assert.equal(JSON.stringify(report).includes(root), false);
    assert.equal(existsSync(marker), false);
    // Both candidate user homes are authored and isolated. Windows os.homedir()
    // uses USERPROFILE, so divergent HOME must not suppress the explicit override.
    for (const userHome of [home, osProfile]) config(join(userHome, '.copilot/mcp-config.json'), { mcpServers: { mustNotDefault: { command: 'never-run' } } });
    const runCli = (override: string) => spawnSync(process.execPath, ['dist/cli.js', 'harness', 'mcp-inventory', '--project', project, '--harness', 'copilot', '--json'], {
      encoding: 'utf8', timeout: 10000,
      env: { ...process.env, HOME: home, USERPROFILE: osProfile, COPILOT_HOME: override, HARNESS_BUDDY_HOME: join(root, 'library') }
    });
    const cli = runCli(copilotHome);
    assert.equal(cli.status, 0, cli.stderr);
    const cliReport = JSON.parse(cli.stdout) as typeof report;
    assert.deepEqual(cliReport.associations.map(row => row.name).sort(), ['global', 'projectBare', 'projectGithub']);
    assert.equal(cliReport.executed, false); assert.equal(cliReport.networkAccess, false);
    for (const invalid of ['', 'relative/copilot']) {
      const result = runCli(invalid); assert.equal(result.status, 0, result.stderr);
      const refused = JSON.parse(result.stdout) as typeof report;
      assert.ok(refused.issues.some(issue => issue.harness === 'copilot' && issue.scope === 'global' && issue.source === 'COPILOT_HOME/mcp-config.json' && issue.reason === 'unreadable-or-unsafe-file'));
      assert.deepEqual(refused.associations.map(row => row.name).sort(), ['projectBare', 'projectGithub']);
      assert.equal(refused.executed, false); assert.equal(refused.networkAccess, false);
    }
    assert.equal(existsSync(marker), false);
    assert.throws(() => discoverMcpConfigurations({ home, project, copilotHome, harness: 'openai-agents-sdk' as never }), /Unsupported/);
    const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
    const globalPath = join(copilotHome, 'mcp-config.json');
    const projectPath = join(project, '.mcp.json');
    const githubPath = join(project, '.github/mcp.json');
    const goodGlobal = { mcpServers: { global: { command: 'never-run' } }, $schema: 'https://example.test/schema.json' };
    const goodProject = { project: { command: 'never-run' }, $schema: 'https://example.test/schema.json' };
    const cases: Array<{ path: string; source: string; scope: 'global' | 'project'; value: unknown }> = [
      { path: globalPath, source: 'COPILOT_HOME/mcp-config.json', scope: 'global', value: { loneServer: { command: 'never-run' } } },
      { path: globalPath, source: 'COPILOT_HOME/mcp-config.json', scope: 'global', value: { mcpServers: { ok: { command: 'never-run' } }, extra: {} } },
      { path: projectPath, source: '.mcp.json', scope: 'project', value: { mcpServers: { ok: { command: 'never-run' } }, bare: { command: 'never-run' } } },
      { path: projectPath, source: '.mcp.json', scope: 'project', value: { good: { command: 'never-run' }, metadata: true } },
      ...([false, {}, null] as const).flatMap(schema => [
        { path: globalPath, source: 'COPILOT_HOME/mcp-config.json', scope: 'global' as const, value: { mcpServers: { ok: { command: 'never-run' } }, $schema: schema } },
        { path: projectPath, source: '.mcp.json', scope: 'project' as const, value: { mcpServers: { ok: { command: 'never-run' } }, $schema: schema } },
      ]),
    ];
    for (const row of cases) {
      // Restore every unrelated candidate before each case so a prior
      // malformed source cannot satisfy this case's issue assertion.
      write(globalPath, goodGlobal); write(projectPath, goodProject); write(githubPath, { mcpServers: { github: { command: 'never-run' } } });
      write(row.path, row.value);
      const checked = discoverMcpConfigurations({ home, project, copilotHome, harness: 'copilot' });
      assert.ok(checked.issues.some(issue => issue.harness === 'copilot' && issue.source === row.source && issue.scope === row.scope && issue.reason === 'unsupported-config'));
      assert.ok(!checked.associations.some(item => item.harness === 'copilot' && item.source === row.source));
      const oldHome=process.env.HOME,oldCopilot=process.env.COPILOT_HOME;
      try {
        process.env.HOME=home;process.env.COPILOT_HOME=copilotHome;
        assert.equal(harnessStatus(home,project,join(root,'library')).find(item=>item.id==='copilot')?.mcpConfigured,null);
      } finally {
        if(oldHome===undefined)delete process.env.HOME;else process.env.HOME=oldHome;
        if(oldCopilot===undefined)delete process.env.COPILOT_HOME;else process.env.COPILOT_HOME=oldCopilot;
      }
    }
    write(globalPath, { mcpServers: { global: { command: 'never-run' } } });
    write(projectPath, { projectBare: { command: 'never-run' } });
    const relativeOverride = discoverMcpConfigurations({ home, project, copilotHome: 'relative/copilot', harness: 'copilot' });
    assert.ok(relativeOverride.issues.some(issue => issue.harness === 'copilot' && issue.scope === 'global' && issue.reason === 'unreadable-or-unsafe-file'));
    assert.ok(!relativeOverride.associations.some(row => row.scope === 'global'));
    assert.equal(JSON.stringify(relativeOverride).includes('relative/copilot'), false);
    const linkedHome = join(root, 'copilot-link');
    // Windows directory junctions need no separate symlink-creation privilege.
    symlinkSync(copilotHome, linkedHome, process.platform === 'win32' ? 'junction' : 'dir');
    assert.ok(lstatSync(linkedHome).isSymbolicLink());
    assert.equal(realpathSync(linkedHome), copilotHome);
    const linkedOverride = discoverMcpConfigurations({ home, project, copilotHome: linkedHome, harness: 'copilot' });
    assert.ok(linkedOverride.issues.some(issue => issue.harness === 'copilot' && issue.scope === 'global' && issue.reason === 'unreadable-or-unsafe-file'));
    assert.ok(!linkedOverride.associations.some(row => row.scope === 'global'));
    assert.equal(JSON.stringify(linkedOverride).includes(root), false);
    assert.equal(JSON.stringify(report).includes('effectiveConfigurationResolved'), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Use a wholly disposable host environment, including Windows roaming and
// user profile locations. Never inherit another harness's location overrides.
function zedFixture(root: string) {
  const home=join(root,'home'), osProfile=join(root,'os-profile'), project=join(root,'project'), xdg=join(root,'xdg'), appData=join(root,'roaming');
  const library=join(root,'library'), bin=join(root,'bin'), localAppData=join(root,'local');
  for(const dir of [home,osProfile,project,xdg,appData,library,bin,localAppData])mkdirSync(dir,{recursive:true});
  const env:NodeJS.ProcessEnv={HOME:home,USERPROFILE:osProfile,APPDATA:appData,LOCALAPPDATA:localAppData,XDG_CONFIG_HOME:xdg,HARNESS_BUDDY_HOME:library,PATH:bin,TMP:root,TEMP:root,TMPDIR:root};
  // Windows needs its system-root process bootstrap; this is not a user config path.
  if(process.platform==='win32'&&process.env.SystemRoot)env.SystemRoot=process.env.SystemRoot;
  const overrideKey=process.platform==='win32'?'APPDATA':'XDG_CONFIG_HOME';
  const override=env[overrideKey]!;
  const location=zedConfigLocation(home,override)!;
  const fallbacks=[home,osProfile].map(userHome=>zedConfigLocation(userHome,undefined)!);
  const inventoryHome=process.platform==='win32'?osProfile:home;
  return {home,osProfile,inventoryHome,project,xdg,appData,library,env,overrideKey,location,fallbacks};
}

test('Zed MCP inventory reads the current platform global and project JSONC without executing servers or claiming ACP', () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'hb-zed-mcp-'));
  const config = (where: string, text: string) => { mkdirSync(dirname(where), { recursive: true }); writeFileSync(where, text); };
  try {
    const {inventoryHome,project,xdg,appData,env,overrideKey,location,fallbacks}=zedFixture(root);
    const marker = join(root, 'must-not-execute');
    config(join(location.root,location.file), JSON.stringify({context_servers:{global:{command:process.execPath,args:['-e', 'require("node:fs").writeFileSync('+JSON.stringify(marker)+',"ran")']}}}));
    config(join(project,'.zed/settings.json'), '// Zed project MCP settings\n'+JSON.stringify({tab_size:2,context_servers:{project:{command:'uvx',args:['server-name']}}}));
    for(const fallback of fallbacks)config(join(fallback.root,fallback.file),JSON.stringify({context_servers:{mustNotDefault:{command:'not-launched'}}}));
    const options={home:inventoryHome,project,xdgConfigHome:xdg,appData,harness:'zed' as const};
    const report = discoverMcpConfigurations(options);
    assert.equal(report.readOnly, true); assert.equal(report.executed, false); assert.equal(report.networkAccess, false);
    assert.equal(report.effectiveConfigurationResolved,false);
    assert.deepEqual(report.associations.map(row => row.name).sort(), ['global', 'project']);
    assert.deepEqual(report.associations.map(row => row.scope).sort(), ['global', 'project']);
    assert.ok(report.associations.every(row => row.harness === 'zed' && row.liveVerified === false));
    assert.ok(report.associations.some(row => row.source === location.source));
    assert.ok(report.associations.some(row => row.source === '.zed/settings.json'));
    assert.equal(JSON.stringify(report).includes(root), false);
    const cli = (override?: string) => {
      const result=spawnSync(process.execPath,['dist/cli.js','harness','mcp-inventory','--project',project,'--harness','zed','--json'],{
        encoding:'utf8',timeout:10000,env:override===undefined?env:{...env,[overrideKey]:override},
      });
      assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout) as typeof report;
    };
    const cliReport=cli();
    assert.deepEqual(cliReport.associations.map(row => row.name).sort(), ['global','project']);
    assert.equal(cliReport.executed,false); assert.equal(cliReport.networkAccess,false); assert.equal(cliReport.effectiveConfigurationResolved,false);
    for(const invalid of ['', 'relative/config']) {
      const invalidOptions=process.platform==='win32'?{...options,appData:invalid}:{...options,xdgConfigHome:invalid};
      for(const refused of [discoverMcpConfigurations(invalidOptions),cli(invalid)]){
        assert.deepEqual(refused.associations.map(row=>row.name),['project']);
        assert.deepEqual(refused.issues,[{harness:'zed',scope:'global',source:location.source,reason:'unreadable-or-unsafe-file'}]);
        assert.equal(refused.harnesses[0]?.inspection,'partial');
        assert.equal(JSON.stringify(refused).includes(root),false);
      }
    }
    assert.equal(existsSync(marker), false);
    assert.throws(() => discoverMcpConfigurations({ home:inventoryHome, project, harness: 'openai-agents-sdk' as never }), /Unsupported/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Zed host status isolates the actual platform settings owner and refuses unresolved overrides without claiming a handshake', () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'hb-zed-status-'));
  const config = (where: string, value: unknown) => { mkdirSync(dirname(where), { recursive: true }); writeFileSync(where, JSON.stringify(value)); };
  try {
    const {home,osProfile,project,library,env,overrideKey,location,fallbacks}=zedFixture(root);
    config(join(location.root,location.file),{context_servers:{example:{command:'not-launched'}}});
    for(const fallback of fallbacks)config(join(fallback.root,fallback.file),{context_servers:{mustNotDefault:{command:'not-launched'}}});
    config(join(project,'.zed/settings.json'),{context_servers:{projectExample:{command:'not-launched'}}});
    const peer=join(root,'selected-peer');mkdirSync(peer);
    const peerLocation=zedConfigLocation(peer,undefined)!;
    config(join(peerLocation.root,peerLocation.file),{context_servers:{peerExample:{command:'not-launched'}}});
    const status=(selectedHome:string,override?:string)=>{
      const child=spawnSync(process.execPath,['--input-type=module','-e',
        'import {harnessStatus} from "./dist/harness.js";const [home,project,library]=process.argv.slice(1);console.log(JSON.stringify(harnessStatus(home,project,library).find(row=>row.id==="zed")));',
        selectedHome,project,library],{encoding:'utf8',timeout:10000,env:override===undefined?env:{...env,[overrideKey]:override}});
      assert.equal(child.status,0,child.stderr);
      return JSON.parse(child.stdout);
    };
    const row = status(home);
    assert.equal(row.detected, true);assert.equal(row.mcpConfigured, false);
    assert.equal(row.verified,false);assert.equal(row.hostHandshake,'not-observed');
    assert.match(row.mechanism,/no Zed launch.*ACP registration/);
    for(const invalid of ['', 'relative/config'])assert.equal(status(home,invalid).mcpConfigured,null);
    // This separate OS profile, like any explicitly selected peer, does not
    // inherit the shell HOME's overrides when status is explicitly scoped.
    assert.equal(status(osProfile,'relative/config').mcpConfigured,false);
    // An explicitly different home ignores the ambient host override, even when invalid.
    assert.equal(status(peer,'relative/config').detected,true);
    assert.equal(status(peer,'relative/config').mcpConfigured,false);
  } finally { rmSync(root, { recursive: true, force: true }); }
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
