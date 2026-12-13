export type TuiColorDepth = 'none' | '16' | '256' | 'truecolor';

export interface TuiTerminalCapabilities {
  interactive: boolean;
  columns: number;
  rows: number;
  colorDepth: TuiColorDepth;
  unicode: boolean;
  mouse: false;
}

export function detectTuiTerminalCapabilities(options: {
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  columns?: number;
  rows?: number;
  env?: NodeJS.ProcessEnv;
} = {}): TuiTerminalCapabilities {
  const env = options.env ?? process.env;
  const interactive = (options.stdinIsTTY ?? Boolean(process.stdin.isTTY)) && (options.stdoutIsTTY ?? Boolean(process.stdout.isTTY));
  const term = env.TERM?.toLowerCase() ?? '';
  const colorDepth: TuiColorDepth = env.NO_COLOR !== undefined || term === 'dumb'
    ? 'none'
    : env.FORCE_COLOR === '3' || /truecolor|24bit/i.test(env.COLORTERM ?? '')
      ? 'truecolor'
      : env.FORCE_COLOR === '2' || /256color/i.test(term)
        ? '256'
        : interactive && term.length > 0
          ? '16'
          : 'none';
  const locale = `${env.LC_ALL ?? ''} ${env.LC_CTYPE ?? ''} ${env.LANG ?? ''}`;
  const unicode = term !== 'dumb' && !/^(C|POSIX)(\s|$)/i.test(locale.trim());
  return {
    interactive,
    columns: Math.max(1, options.columns ?? process.stdout.columns ?? 80),
    rows: Math.max(1, options.rows ?? process.stdout.rows ?? 24),
    colorDepth,
    unicode,
    mouse: false
  };
}
