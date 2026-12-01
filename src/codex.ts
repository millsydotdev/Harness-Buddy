import { spawn } from 'node:child_process';
import { Codex } from '@openai/codex-sdk';
import { dataHome } from './store.js';

type RpcResponse = { id?: number; result?: unknown; error?: { message?: string } };

async function requestAppServer(method: string, params: Record<string, unknown>, cwd: string): Promise<unknown> {
  const child = spawn(process.env.CODEX_CLI_PATH ?? 'codex', ['app-server', '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  const pending = new Map<number, (response: RpcResponse) => void>();
  let nextId = 1;
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    for (let newline; (newline = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message: RpcResponse;
      try { message = JSON.parse(line) as RpcResponse; } catch { continue; }
      if (typeof message.id === 'number') pending.get(message.id)?.(message);
    }
  });
  const call = (rpcMethod: string, rpcParams: Record<string, unknown>): Promise<unknown> => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Codex App Server timed out calling ${rpcMethod}.`)); child.kill(); }, 20_000);
    pending.set(id, response => {
      clearTimeout(timer);
      pending.delete(id);
      if (response.error) reject(new Error(response.error.message ?? `Codex App Server rejected ${rpcMethod}.`));
      else resolve(response.result);
    });
    child.stdin.write(`${JSON.stringify({ id, method: rpcMethod, params: rpcParams })}\n`);
  });
  try {
    await call('initialize', { clientInfo: { name: 'skill-manager', title: 'Skill Manager', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
    return await call(method, params);
  } finally {
    child.stdin.end();
    child.kill();
  }
}

export class CodexAdapter {
  async listSkills(cwd = process.cwd()): Promise<unknown> {
    return requestAppServer('skills/list', { cwds: [cwd], forceReload: true }, cwd);
  }

  async setSkillEnabled(path: string, enabled: boolean): Promise<unknown> {
    return requestAppServer('skills/config/write', { path, enabled }, process.cwd());
  }

  async runTask(prompt: string, cwd = process.cwd()): Promise<string> {
    const codex = new Codex();
    const thread = codex.startThread({ workingDirectory: cwd, skipGitRepoCheck: true, sandboxMode: 'read-only', approvalPolicy: 'never', additionalDirectories: [dataHome()] });
    const result = await thread.run(prompt);
    return result.finalResponse;
  }
}
