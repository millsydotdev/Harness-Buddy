export const tuiTheme = {
  background: '#0a0a0d',
  surface: '#151519',
  surfaceRaised: '#202025',
  border: '#36363d',
  borderFocus: '#5a3440',
  accent: '#ed5368',
  accentSurface: '#3b2026',
  text: '#eeeeef',
  muted: '#aaaab2',
  subtle: '#74747d',
  success: '#7ec8a4',
  warning: '#e5bd72',
  error: '#ee7f84'
} as const;

export type TuiTheme = typeof tuiTheme;
