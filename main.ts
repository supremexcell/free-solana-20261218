// Solana Trend Ensemble: cross-sectional momentum with drawdown guard.
//
// Entrypoint for agent-fun/bars-replay/v1. All strategy logic lives in
// strategy.ts; this file only wires it to the vendored protocol shim.

import { runBars } from './vendor/makefun-bars.ts';
import { TrendEnsemble } from './strategy.ts';

let strategy: TrendEnsemble | null = null;

await runBars({
  onHello(state) {
    strategy = new TrendEnsemble(state);
  },
  onBatch(state, batch) {
    if (strategy === null) strategy = new TrendEnsemble(state);
    return strategy.onBatch(state, batch);
  },
});
