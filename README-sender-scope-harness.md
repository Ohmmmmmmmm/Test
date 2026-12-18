# Hive Engine sender-scope regression harness

This harness tests the sender values emitted by `parseTransactions()` in Hive Engine's `plugins/Streamer.js`.

## Run

Requires Node.js 18 or newer. No npm install is needed.

```sh
node sender-scope-regression.js /path/to/hivesmartcontracts/plugins/Streamer.js
```

The supplied Hive Engine source archive contains the patched `plugins/Streamer.js`. Pass that file's path to the script.

## What it checks

- A `comments.comment` entry followed by eight transfers.
- The same entries inside `custom_json`.
- A transfer before and after the comment entry.
- The earlier one-transfer probe structure.
- A wrong chain identifier.

The harness loads the parser function from the supplied source file. It constructs a pre-fix variant by reversing the sender-scoping assignment from commit `07b57a1`, then compares the results with the patched parser.

**Scope limitation:** This is a parser-level regression test only. It does not execute smart contracts, verify contract balances, or replay the historical Hive block. It cannot establish whether any transfer succeeded on the live chain.
