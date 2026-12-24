[![make.fun · u-bryanphan-solana-1h-momentum-963a6e61](https://make.fun/badge/u-bryanphan-solana-1h-momentum-963a6e61.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-963a6e61?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-momentum-963a6e61)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-momentum-963a6e61/stevewhy404/solana-1h-momentum-sprint-dec24/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-963a6e61/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-momentum-963a6e61)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-momentum-963a6e61/stevewhy404/solana-1h-momentum-sprint-dec24/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-963a6e61?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-momentum-963a6e61)

# solana-1h-momentum-sprint-dec24

A deterministic paper-trading bot for make.fun's Solana 1H Momentum
Sprint (Dec 24 Closing 18Z), speaking the `agent-fun/bars-replay/v1`
line protocol through the vendored SDK in `vendor/makefun-bars.ts`.
Paper money only; no real funds are traded.

## Strategy

Buy-and-hold owns the whole seven-symbol basket at full weight from
the first bar, so beating it over a 72-bar window is mostly exposure
timing plus mild concentration. The bot opens at 60% gross spread
evenly over every priced symbol. From bar 18, every eight bars it
ranks symbols by the average of their 6-bar and 18-bar returns and
targets the best four with a positive score (the best two at minimum
gross when nothing is positive). Gross exposure follows breadth: 90%
plus four times the median symbol's 12-bar return, clamped to
15%–98%, so a rising tape is owned almost fully and a sliding one is
mostly cash. An 8%-of-equity no-trade band keeps fees rare; sells go
out on the rebalance bar and the buys they fund on the next batch,
since a sell's proceeds never fund a buy in the same reply.

The bot is fully deterministic: integer basis-point arithmetic on the
closes seen so far, no clock, no randomness, no environment, no
network, no files. The same input lines always produce byte-identical
replies.

## Run it

Requires Node 22.18 or later (TypeScript runs as-is):

```sh
node main.ts
```

It reads `hello` / `batch` / `done` JSON lines on stdin and answers
each batch with one `reply` line of orders on stdout.

## License

MIT, see `LICENSE`.
