export * from './presentation/tui.mjs';

import { pathToFileURL } from 'node:url';
const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  import('./presentation/tui.mjs').then((m) => m.runTuiFromCommandLine());
}
