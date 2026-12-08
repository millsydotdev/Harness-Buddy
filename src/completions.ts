export type ShellKind = 'bash' | 'zsh' | 'fish';

const topCommands = [
  'init', 'setup', 'scan', 'import', 'list', 'search', 'resolve', 'discover', 'explain', 'get',
  'inspect', 'install', 'create', 'lint', 'updates', 'review', 'sync', 'restore', 'health',
  'doctor', 'compatibility', 'validate', 'index', 'maintenance', 'harness', 'capability',
  'plugin', 'bundle', 'pack', 'companion', 'blueprint', 'collection', 'prefer', 'lsp', 'proxy',
  'tool', 'guard', 'goal', 'checkpoint', 'task', 'context', 'memory', 'mcp', 'hook', 'ui',
  'telemetry', 'completion', 'version', 'help'
];

export function generateShellCompletion(shell: ShellKind): string {
  const cmds = topCommands.join(' ');
  if (shell === 'bash') {
    return `# bash completion for skill-manager
_skill_manager_completions() {
  local cur prev
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( \$(compgen -W "${cmds}" -- "\${cur}") )
    return 0
  fi
  case "\${prev}" in
    companion) COMPREPLY=( \$(compgen -W "status doctor budget profile sync rollback telemetry" -- "\${cur}") ) ;;
    blueprint) COMPREPLY=( \$(compgen -W "init lock preview apply" -- "\${cur}") ) ;;
    lsp) COMPREPLY=( \$(compgen -W "detect list register-preset register approve remove query" -- "\${cur}") ) ;;
    proxy) COMPREPLY=( \$(compgen -W "list register approve remove discover call" -- "\${cur}") ) ;;
    tool) COMPREPLY=( \$(compgen -W "list register approve remove run" -- "\${cur}") ) ;;
    guard) COMPREPLY=( \$(compgen -W "install uninstall policy audit" -- "\${cur}") ) ;;
    goal) COMPREPLY=( \$(compgen -W "add list update milestone verify run ui-check verifications gate" -- "\${cur}") ) ;;
    checkpoint) COMPREPLY=( \$(compgen -W "save latest list" -- "\${cur}") ) ;;
    collection) COMPREPLY=( \$(compgen -W "list create add remove search" -- "\${cur}") ) ;;
    harness) COMPREPLY=( \$(compgen -W "list detect status matrix build-plugin connect disconnect consolidate restore" -- "\${cur}") ) ;;
    completion) COMPREPLY=( \$(compgen -W "bash zsh fish" -- "\${cur}") ) ;;
  esac
}
complete -F _skill_manager_completions skill-manager
`;
  }
  if (shell === 'zsh') {
    return `#compdef skill-manager
_skill_manager() {
  local -a commands
  commands=(
${topCommands.map(c => `    '${c}:${c} subcommand'`).join('\n')}
  )
  _describe 'command' commands
}
compdef _skill_manager skill-manager
`;
  }
  return `# fish completion for skill-manager
complete -c skill-manager -f
${topCommands.map(c => `complete -c skill-manager -n '__fish_use_subcommand' -a '${c}'`).join('\n')}
`;
}
