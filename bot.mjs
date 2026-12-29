// Launcher for the live paper bot. The strategy itself lives in
// main.ts (the same file the make.fun sandbox runs in receipt mode);
// this shim just flips it into live mode so the familiar command keeps
// working:
//
//   CT_API_KEY=... RACE_COMMIT8=<8 hex> node bot.mjs          one cycle
//   CT_API_KEY=... RACE_COMMIT8=<8 hex> LOOP_MIN=240 node bot.mjs
//   CT_API_KEY=... DRY_RUN=1 node bot.mjs                     plan only
//
// The API key comes from CT_API_KEY only and is never committed.

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const result = spawnSync(process.execPath, [join(here, 'main.ts')], {
  stdio: 'inherit',
  env: { ...process.env, RUN_BOT: '1' },
});
process.exit(result.status ?? 1);
