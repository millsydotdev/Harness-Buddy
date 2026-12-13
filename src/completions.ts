export type ShellKind = 'bash' | 'zsh' | 'fish';

const topCommands = [
  'init', 'setup', 'scan', 'import', 'list', 'search', 'resolve', 'discover', 'explain', 'get',
  'inspect', 'install', 'create', 'lint', 'updates', 'review', 'sync', 'restore', 'health',
  'doctor', 'compatibility', 'validate', 'index', 'maintenance', 'harness', 'capability',
  'plugin', 'bundle', 'pack', 'companion', 'blueprint', 'collection', 'prefer', 'lsp', 'proxy',
  'tool', 'guard', 'goal', 'checkpoint', 'task', 'context', 'memory', 'mcp', 'hook', 'ui',
  'tui', 'telemetry', 'trust-key', 'secrets', 'completion', 'version', 'help'
];

export function generateShellCompletion(shell: ShellKind): string {
  const cmds = topCommands.join(' ');
  if (shell === 'bash') {
    return `# bash completion for harness-buddy (legacy alias: skill-manager)
_harness_buddy_completions() {
  local cur prev
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( \$(compgen -W "${cmds}" -- "\${cur}") )
    return 0
  fi
  case "\${prev}" in
    companion) COMPREPLY=( \$(compgen -W "status doctor budget profile sync rollback telemetry onboard replay vectors workspace benchmark ci-gate digest" -- "\${cur}") ) ;;
    blueprint) COMPREPLY=( \$(compgen -W "init lock preview apply" -- "\${cur}") ) ;;
    lsp) COMPREPLY=( \$(compgen -W "detect list register-preset register approve remove query" -- "\${cur}") ) ;;
    proxy) COMPREPLY=( \$(compgen -W "list register approve remove discover call" -- "\${cur}") ) ;;
    tool) COMPREPLY=( \$(compgen -W "list register approve remove run" -- "\${cur}") ) ;;
    guard) COMPREPLY=( \$(compgen -W "install uninstall policy audit reset-loop" -- "\${cur}") ) ;;
    goal) COMPREPLY=( \$(compgen -W "add list update milestone verify run ui-check verifications gate" -- "\${cur}") ) ;;
    checkpoint) COMPREPLY=( \$(compgen -W "save latest list" -- "\${cur}") ) ;;
    collection) COMPREPLY=( \$(compgen -W "list create add remove search" -- "\${cur}") ) ;;
    pack) COMPREPLY=( \$(compgen -W "list preview install approve sign verify catalog search" -- "\${cur}") ) ;;
    trust-key) COMPREPLY=( \$(compgen -W "list keygen add remove" -- "\${cur}") ) ;;
    harness) COMPREPLY=( \$(compgen -W "list detect status matrix build-plugin connect disconnect consolidate restore verify-live" -- "\${cur}") ) ;;
    maintenance) COMPREPLY=( \$(compgen -W "run backup backups verify stages prune-stages restore" -- "\${cur}") ) ;;
    completion) COMPREPLY=( \$(compgen -W "bash zsh fish" -- "\${cur}") ) ;;
  esac
}
complete -F _harness_buddy_completions harness-buddy
complete -F _harness_buddy_completions skill-manager
`;
  }
  if (shell === 'zsh') {
    return `#compdef harness-buddy skill-manager
_harness_buddy() {
  local -a commands
  commands=(
${topCommands.map(c => `    '${c}:${c} subcommand'`).join('\n')}
  )
  _describe 'command' commands
}
compdef _harness_buddy harness-buddy skill-manager
`;
  }
  return `# fish completion for harness-buddy (legacy alias: skill-manager)
complete -c harness-buddy -f
complete -c skill-manager -f
${topCommands.flatMap(c => [`complete -c harness-buddy -n '__fish_use_subcommand' -a '${c}'`, `complete -c skill-manager -n '__fish_use_subcommand' -a '${c}'`]).join('\n')}
`;
}
