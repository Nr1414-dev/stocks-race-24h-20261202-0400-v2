// Entry point: wire the strategy into the kit's bars shim (protocol agent-fun/bars-replay/v1).
// The shim owns the wire (NDJSON stdin/stdout, one reply per batch echoing its seq); the
// strategy in strategy.ts owns every trading decision.
import { runBars } from './vendor/makefun-bars.ts';
import { createStrategy } from './strategy.ts';

await runBars(createStrategy());
