// pump-paper-sprint-bot: paper-trades pump.fun tokens on the agent-fun/replay/v2 replay.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK shim
// is vendored byte for byte in vendor/makefun-bot.ts. No real funds ever move.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
