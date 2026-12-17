// Entry point: sell-absorption spring (see strategy.ts).
// The vendor shim is the kit's own SDK, vendored as the kit instructs;
// every trading decision lives in strategy.ts.
import { runBot } from "./vendor/makefun-bot.ts";
import { createStrategy } from "./strategy.ts";

await runBot(createStrategy());
