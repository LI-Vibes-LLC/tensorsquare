// What the parts of the Square share. Made once, in src/main.ts.
import type { Db } from '../core/db.ts';
import type { Bus } from '../core/types.ts';
import type { Bank } from '../bank/bank.ts';
import type { T3Hub } from '../t3.ts';
import type { Marks, SettingsStore } from '../settings.ts';
import type { Files } from './files.ts';
import type { Learn } from './learn.ts';
import type { Share } from './share.ts';
import type { Hear } from './hear.ts';
import type { Five } from './five.ts';
import type { Night } from './night.ts';
import type { Blocks } from './blocks.ts';
import type { Leftovers } from './leftovers.ts';
import type { Stranger } from './stranger.ts';
import type { Loop } from './loop.ts';
import type { GitHub } from './github.ts';
import type { Site } from './site.ts';
import type { Tests } from './tests.ts';
import type { Packs } from './packs.ts';

export interface Parts {
  db: Db; bus: Bus; bank: Bank; hub: T3Hub; settings: SettingsStore; marks: Marks; files: Files;
  learn: Learn; share: Share; hear: Hear; five: Five; night: Night; blocks: Blocks; leftovers: Leftovers; stranger: Stranger; loop: Loop; github: GitHub; site: Site; tests: Tests; packs: Packs;
}
