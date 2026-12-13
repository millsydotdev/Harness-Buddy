import { createElement as h } from 'react';
import { render } from 'ink';
import { TuiApp } from './app.js';
import { buildTuiDashboardModel } from './model.js';
import type { TuiRoute } from './state.js';

export async function runInkTui(options: { projectPath?: string; home?: string; initialRoute?: TuiRoute }): Promise<void> {
  const model = buildTuiDashboardModel(options);
  const app = render(h(TuiApp, { ...options, model }), { alternateScreen: true, exitOnCtrlC: true, patchConsole: false });
  await app.waitUntilExit();
}
