import { createElement as h } from 'react';
import { render } from 'ink';
import { TuiApp } from './app.js';
import type { TuiRoute } from './state.js';

export async function runInkTui(options: { projectPath?: string; home?: string; initialRoute?: TuiRoute }): Promise<void> {
  const app = render(h(TuiApp, options), { alternateScreen: true, exitOnCtrlC: true, patchConsole: false });
  const onTerminate = (): void => {
    app.unmount();
    process.exitCode = 128 + 15;
    void app.waitUntilExit().then(() => process.exit(128 + 15));
  };
  process.once('SIGTERM', onTerminate);
  try {
    await app.waitUntilExit();
  } finally {
    process.off('SIGTERM', onTerminate);
    if (process.stdout.isTTY) {
      await new Promise<void>(resolve => process.stdout.write('\u001B[?1049l\u001B[?25h', 'utf8', () => resolve()));
    }
  }
}
