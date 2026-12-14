# Agent-Ready Miner Check (unofficial)

Which Flop **testnet** miners can do real agent work: tool calls and JSON mode, not just plain chat?

This is a community project by [@leonodeops](https://x.com/leonodeops). It is **not made or endorsed by Flop Labs**.

- **Web page:** https://saq52.github.io/flop-agent-check/
- **`agent-test.mjs`:** a small beta script that runs one paid test session from your own agent wallet with Flop's official SDK and prints whether the miner returned a tool call. Read it before you run it. It runs locally; use a dedicated testnet wallet.
- **`results.json`:** the public results board and our field notes.

## Run the test yourself

```
npm install @flop-labs/sdk@0.17.1
FLOP_KEYSTORE=./agent-key.json FLOP_KEY_PASSWORD=your-password node agent-test.mjs tools check
FLOP_KEYSTORE=./agent-key.json FLOP_KEY_PASSWORD=your-password node agent-test.mjs tools
```

`check` spends nothing. The real run pays one session with an escrow ceiling of 1.5 test FLOP to an independent miner.
Set `FLOP_EXCLUDE_MINERS` to your own miner address so you never pay yourself.

## If a session fails after the channel opens

Do not interrupt a running payment (no Ctrl+C): the session needs to finish or time out cleanly.
If the script prints `FAILED AFTER OPENING`, it saves the channel id in `agent-test-pending-refunds.txt`.
The escrow is not gone. After the channel's deadline you can reclaim it with the standard `computeChannel.timeout`
call (the official CLI and SDK expose it). Check the channel on an explorer first.

## Share a result

Open an issue and paste the content of `agent-test-result.json`. It contains the miner, channel id, settle transaction and the miner's answer, and no wallet or key data. Anyone can check the channel on chain.

## Rules of this project

1. We never test or rank our own miner.
2. We never ask for keys, seed phrases or signatures.
3. Every published result has a channel id that anyone can verify.
4. Miners are tested only on public offers they publish themselves. Operators can ask to be left out.
