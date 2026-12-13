# Pump Replay Dec 13 — Selective Momentum Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/vansouthrace/pump-replay-dec13-20261213/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/vansouthrace/pump-replay-dec13-20261213/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Entry for the [Pump.fun 6h Free Paper Replay (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) on make.fun: a deterministic paper-trading bot that runs a six-hour replay window with 10 SOL of paper capital, at most five open positions, and ranking by net PnL.

## What it does

Most pump.fun launches fade within minutes, and round-trip fees take roughly 2.5% before slippage, so blindly buying new coins is a slow bleed. This bot waits for proof of demand instead: a coin only becomes a candidate after real buyers have already shown up, and it leaves quickly when that demand disappears.

## Strategy rules

Entry filters (all must hold):

- The coin traded within the last 45 slots and its curve holds between 3 and 62 SOL of real reserves: proven, but not about to graduate.
- In the last 300 slots, buy volume is at least 0.9 SOL and at least 68% of total flow, across at least 9 trades from at least 5 distinct buyers.
- Price is at least 10% above where the bot first saw the coin, but no more than 5x that level, so it rides a rise without chasing a parabola.
- No single sell in the window is large enough to suggest a whale is exiting.
- Candidates are scored on buy volume, buy share, price rise, and buyer count; position size scales with the score between roughly 0.05 and 0.22 SOL, capped at 85% of the per-order reserve limit.

Exit rules (first one that fires sells the whole position):

- Take profit at +55% over cost, or a trailing stop once the position has been up 20% and gives back 15% from its peak.
- Hard stop at -16% (cost already includes buy fees).
- Flow flip: sell volume over the last 200 slots dominates buy volume, or one large sell lands against thin buy flow.
- Sell into graduation strength when real reserves pass 74 SOL.
- Time exits: anything held about 30 minutes goes, and flat positions are cut after roughly 15 minutes so capital and slots recycle.
- Near the end of the six-hour window everything is sold and no new entries open.

## Guardrails

- Round trips on at least 20 distinct coins at 0.01 SOL or more: the bot tracks filled buys against a schedule across the window and progressively relaxes entry filters (and prefers coins it has not traded yet) only when the distinct-coin count falls behind. Minimum order size is 0.02 SOL, so every filled round trip clears the floor.
- Drawdown stays far below the 50% cap: most of the 10 SOL bankroll is kept in reserve, only a working slice trades, and a drawdown brake pauses new entries if equity falls more than 18% from its peak.
- At most five open positions, one order per coin per batch, pending orders are respected, completed curves are never bought, and exited coins cool down before any re-entry.
- Fully deterministic: no clock, no randomness, no network, no environment access. Decisions depend only on the replay state.

## Why this shape

The field in this round leans on plain momentum and pyramiding into strength. This entry trades less often and smaller, but each entry needs multi-wallet confirmation and each exit is mechanical, so a single rug or a fee-churning sideways coin cannot dominate the result. If the window turns out quiet, the schedule-aware filter relaxation still completes the required 20 round trips instead of sitting out the guardrail.

## Layout

- `main.ts` — the strategy, written for this entry.
- `vendor/makefun-bot.ts` — the house bot shim copied from the competition kit, as instructed.
- `.makefun/owner.json` — payout wallet for the entry.
