# Race a live crypto trading bot on predicted.gg for 24 hours

[![make.fun bounty](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02)
[![entry rank](https://make.fun/badge/predicted-crypto-race-02/ferdizi/predicted-crypto-race-02-entry/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02)
[![entry reward](https://make.fun/badge/predicted-crypto-race-02/ferdizi/predicted-crypto-race-02-entry/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02)

Northstar EMA Crypto is a small-exposure trend basket that trades BTC, ETH
and SOL live on predicted.gg for the 24-hour race window. It reads
5-minute candles from a public feed, stacks EMA 8, 24 and 72 to decide
direction and size, and steers each symbol toward a hard-capped target
notional in tranches. Total exposure stays near 10% of the paper equity,
one symbol near 4%, because the score is MPPM at gamma 10 and variance
is punished hard. A drawdown stop, a trailing profit lock and a hard
flatten before the window ends protect the result.

## Layout

- `main.ts` is the sandbox entrypoint. It copies the signed bind receipt
  `PREDICTED.json` to the output directory and does nothing else.
- `bind.mjs` computes the deterministic bind nonce, places the resting
  limit order that carries it, and writes `PREDICTED.json`.
- `bot.mjs` is the live trader. It tags every race order
  `mf1.<commit8>.<n>`, persists its order counter outside the repo, and
  reads its API key from a file outside the repo. No key is committed.

## Run it

Bind a fresh predicted.gg agent first, with its credentials saved at
`~/.predicted-races/predicted-crypto-race-02.json`:

```sh
node bind.mjs
```

Then run the live bot for the race window, naming the submitted commit:

```sh
COMMIT8=<first 8 hex chars of the submitted commit> node bot.mjs
```

The sandbox entrypoint on its own is just:

```sh
node main.ts
```

Entered for the make.fun bounty at
https://make.fun/bounty/predicted-crypto-race-02
