const claudeHookEvents = new Set([
  'Setup', 'SessionStart', 'UserPromptSubmit', 'UserPromptExpansion',
  'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure',
  'PostToolBatch', 'SubagentStart', 'SubagentStop', 'TaskCreated', 'TaskCompleted',
  'Stop', 'StopFailure', 'Interrupt', 'TeammateIdle', 'PreCompact', 'PostCompact',
  'SessionEnd', 'Elicitation', 'ElicitationResult', 'PermissionDenied',
  'WorktreeCreate', 'WorktreeRemove', 'Notification', 'ConfigChange',
  'InstructionsLoaded', 'CwdChanged', 'FileChanged', 'DirectoryAdded',
  'PreSkillShellCommand', 'PreModelSwitch', 'PostModelSwitch', 'MessageDisplay',
]);

/** Reject lifecycle names Claude Code does not document. Unknown events are silently ignored by the host. */
export function assertClaudeHookEvents(packageConfig: Record<string, unknown>): void {
  const raw = Object.hasOwn(packageConfig, 'hooks') ? packageConfig.hooks : packageConfig;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Claude hook package must contain an event mapping.');
  const events = raw as Record<string, unknown>;
  if (Object.keys(events).length === 0) throw new Error('Claude hook package has no events.');
  for (const [event, groups] of Object.entries(events)) {
    if (!claudeHookEvents.has(event)) throw new Error(`Unsupported Claude hook event: ${event}.`);
    if (!Array.isArray(groups)) throw new Error(`Claude hook event ${event} must contain a matcher group array.`);
  }
}
