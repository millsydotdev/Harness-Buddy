#!/usr/bin/env -S node --disable-warning=ExperimentalWarning

const argv = process.argv.slice(2);
const fastHookSub = argv[0] === 'hook' && !argv.includes('--help') && !argv.includes('-h') ? argv[1] : undefined;

async function readStdinFast(): Promise<string> {
  const chunks: Buffer[] = [];
  let size=0;
  for await (const chunk of process.stdin) {
    const buffer=Buffer.from(chunk);size+=buffer.byteLength;
    if(size>1024*1024)throw new Error('Hook payload exceeds size limit.');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function fastFlagValue(args: string[], name: string, fallback: string): string {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] && !args[idx + 1]!.startsWith('--') ? args[idx + 1]! : fallback;
}

const supportedHookHarnesses = new Set(['codex', 'claude', 'gemini', 'antigravity', 'opencode', 'cursor', 'pi', 'goose']);

async function runFastHook(sub: 'pre-tool' | 'post-tool' | 'stop'): Promise<void> {
  if (sub !== 'pre-tool' && process.env.HARNESS_BUDDY_SKIP_PROMPT_HOOK === '1') return;
  const harness = fastFlagValue(argv, '--harness', '');
  if (!supportedHookHarnesses.has(harness)) {
    throw new Error(harness ? 'Unsupported prompt hook harness.' : 'Prompt hooks require an explicit --harness value.');
  }
  try {
    const raw = await readStdinFast();
    const payload = (raw.trim() ? JSON.parse(raw) : {}) as Record<string, unknown>;
    if (sub === 'pre-tool') {
      const { formatPreToolHookOutput } = await import('./security_guard.js');
      const out = formatPreToolHookOutput(harness as 'antigravity' | 'claude' | 'gemini' | 'codex' | 'opencode' | 'cursor' | 'pi' | 'goose', payload);
      console.log(JSON.stringify(out));
      return;
    }
    if (sub === 'post-tool') {
      const [{ syncNativeTodoToolEvent }, { recordToolAttemptOutcome }, { autoRecordVerificationFromPostTool }] = await Promise.all([
        import('./tasks.js'),
        import('./security_guard.js'),
        import('./goals.js')
      ]);
      syncNativeTodoToolEvent(payload, harness);
      recordToolAttemptOutcome(harness, payload);
      autoRecordVerificationFromPostTool(payload, harness);
      console.log('{}');
      return;
    }
    if (sub === 'stop') {
      if (harness === 'antigravity' || harness === 'claude') {
        const { formatUnifiedStopGateHookOutput } = await import('./goals.js');
        const out = formatUnifiedStopGateHookOutput(harness, payload);
        if (Object.keys(out).length) console.log(JSON.stringify(out));
        else if (harness === 'antigravity') console.log(JSON.stringify({ decision: 'allow' }));
      }
      return;
    }
  } catch (error) {
    if (sub === 'pre-tool') {
      // Malformed input or unavailable policy is never a positive allow.
      // Keep stdout protocol-correct even with debugging enabled.
      const reason='Harness Buddy security policy could not be evaluated. Retry after checking the hook.';
      if (harness==='cursor') console.log(JSON.stringify({permission:'deny',userMessage:reason,agentMessage:reason}));
      else if(harness==='claude')console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason}}));
      else console.log(JSON.stringify({decision:'deny',reason}));
      if(process.env.HARNESS_BUDDY_HOOK_DEBUG)console.error('Pre-tool guard unavailable.');
    }
    else if (process.env.HARNESS_BUDDY_HOOK_DEBUG) console.error(error);
    else if (sub === 'stop' && harness === 'antigravity') console.log(JSON.stringify({ decision: 'allow' }));
    else { console.error(error instanceof Error ? error.message : 'Hook failed.'); process.exitCode = 1; }
  }
}

if (fastHookSub === 'pre-tool' || fastHookSub === 'post-tool' || fastHookSub === 'stop') {
  runFastHook(fastHookSub).catch(error => {
    console.error(error instanceof Error ? error.message : 'Hook failed.');
    process.exitCode = 1;
  });
} else {
  void import('./cli_main.js').then(mod => mod.runCli());
}
