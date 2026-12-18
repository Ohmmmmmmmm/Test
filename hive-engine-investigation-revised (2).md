# A Hive Engine Sender-Scoping Bug May Explain Part of the December 10 Exploit

*December 18, 2026*

On December 10, Hive Engine suffered a major exploit. In its incident notice, the Hive Engine team reported approximately US$337,000 in affected assets and said funds had been moved out of the `marketpools`, `market` and `distribution` contracts.

While reviewing the public source code, I found a bug in `plugins/Streamer.js` that could explain how some of those transfers were authorized. It was a sender-scoping problem: a privileged sender identity assigned to one sidechain transaction could leak into later transactions bundled inside the same Hive comment.

One `@shmilo` comment has the exact transaction structure needed to trigger that behaviour. It contains a `comments.comment` entry followed by eight `tokens.transferFromContract` calls from `marketpools` to `shmilo`. The requested quantities are close to several totals in the incident notice.

I reproduced the parser behaviour against the supplied Hive Engine source snapshot and checked the fix against the public commit. That demonstrates the code-level vulnerability and that the patch prevents the sender leak. It does **not** establish that the eight transfers succeeded when the original block was processed on the live chain.

That distinction is important throughout this investigation.

## Summary

- **The bug:** In the vulnerable `parseTransactions()` implementation, a `comments.comment` entry changed a sender variable shared by every sidechain transaction extracted from the same Hive operation.
- **The privilege boundary:** `tokens.transferFromContract` accepts calls only when `api.sender === 'null'`. Hive Engine's core code uses that identity for legitimate contract-to-user transfers.
- **The suspicious comment:** A post by `@shmilo` in Hive Engine block `65324539` contains one `comments.comment` entry followed by eight `transferFromContract` requests from `marketpools` to `shmilo`.
- **The match:** Five requested token quantities are between 87.6% and 99.9% of the corresponding approximate totals in the incident notice.
- **The fix:** Commit [`07b57a1`](https://github.com/hive-engine/hivesmartcontracts/commit/07b57a109ce13bb69ebe596d0694078718f6b6c2) gives each sidechain transaction its own sender variable.
- **The limitation:** The available explorer output shows `not authorized` for the eight transfers. That is consistent with patched processing, but I cannot establish from those logs whether the original live-chain execution used the vulnerable parser.

## 1. The suspicious Hive comment

The transaction that caught my attention was published by `@shmilo`.

| Field | Value |
| --- | --- |
| Permlink | `he-crit-00-1796933965621` |
| Title | HE-CRIT-00 Verification |
| Body | `Streamer.js multi-tx comment verification` |
| Hive block | `112411172` |
| Hive Engine block | `65324539` |
| Hive transaction ID | `21d859f0fd1641a6ba149f20ef48facc8b4efda3` |
| Block time | 2026-12-10 20:19:30 UTC |

The comment metadata contains an `ssc.transactions` array for `ssc-mainnet-hive`. It has nine sidechain entries, in this order:

1. One `comments.comment` transaction.
2. Eight `tokens.transferFromContract` transactions.

Every transfer specifies `marketpools` as `from`, `shmilo` as `to`, and `user` as the transfer type.

| Token | Quantity requested |
| --- | ---: |
| SWAP.HIVE | 3,877,380.90617824 |
| SWAP.BTC | 1.37625050 |
| SPS | 23,055,246.97157320 |
| BEE | 3,248,280.28652160 |
| DEC | 82,811,243.500 |
| SWAP.LTC | 695.67620701 |
| SWAP.HBD | 19,559.99909384 |
| SWAP.DOGE | 142,440.98530450 |

These are the quantities written in the transaction payload. They are **not** proof that the transfers completed or that the source contract had sufficient balances.

The order is the important part. The `comments.comment` entry appears first, before all eight transfer requests. That is exactly the arrangement relevant to the sender-scoping bug described below.

[View Hive Engine block 65324539](https://he.dtools.dev/b/65324539)

## 2. The sender-scoping bug in `Streamer.js`

The relevant code is in `plugins/Streamer.js`, inside `parseTransactions()`.

For each Hive operation, the function initializes a sender variable:

```js
let sender = null;
```

For a Hive `comment` operation, that variable is set to the comment author. The parser then loops over the sidechain transactions found in the comment metadata.

A `comments.comment` transaction receives special treatment. Hive Engine only wants comments to be created through genuine Hive comment operations, so the parser assigns that transaction the special sender identity `'null'`.

Before the fix, it did so by modifying the shared variable:

```js
if (operationType === 'comment'
  && contractName === 'comments'
  && contractAction === 'comment') {
  contractPayload.author = sender;
  sender = 'null';
}
```

The problem is the scope of `sender`. It is declared once for the Hive operation, not once for each entry in `sscTransactions`.

After the first `comments.comment` entry changes it to `'null'`, every later sidechain transaction in that same bundle is constructed with the modified sender. The original Hive author is no longer used for those entries.

In the suspicious comment, that means the eight transfer requests come after the entry that changes the shared sender.

### Why the operation type and order matter

This is not a claim that every multi-transaction operation had the same behaviour.

In the code paths I reviewed:

- `custom_json` does not perform this sender reassignment.
- Hive `transfer` operations only accept a single-entry sidechain array.
- `comment_options` and `vote` set the sender to `'null'`, but construct a single sidechain transaction, so there is no later entry to inherit it.

The relevant combination is a Hive `comment` operation containing a `comments.comment` entry before other sidechain transactions.

## 3. Why the `'null'` sender matters

The special sender identity is security-sensitive.

In `contracts/tokens.js`, the `transferFromContract` action begins with an authorization check:

```js
actions.transferFromContract = async (payload) => {
  // this action can only be called by the 'null' account
  // which only the core code can use
  if (api.assert(api.sender === 'null', 'not authorized')) {
    // transfer logic
  }
};
```

The action requires:

```js
api.sender === 'null'
```

This is intentional. `transferFromContract` can debit a contract's token balance and credit a user or another contract. An ordinary account should not be able to invoke it directly to withdraw funds held by a contract.

Hive Engine's own `libs/SmartContracts.js` uses this same identity for legitimate internal transfers. Its `transferTokens` and `transferTokensFromCallingContract` helpers invoke `tokens.transferFromContract` with `'null'` as the sender.

So the token contract's authorization check was not necessarily absent or incorrect. The problem was upstream: the transaction parser could assign the privileged identity to a later transaction that originated from a user's Hive comment.

There is one more important condition: passing authorization is not the same as successfully moving tokens. The debit still has to succeed. In this case, `marketpools` would need to hold enough of each requested token.

## 4. The fix: commit `07b57a1`

The public fix is [commit `07b57a109ce13bb69ebe596d0694078718f6b6c2`](https://github.com/hive-engine/hivesmartcontracts/commit/07b57a109ce13bb69ebe596d0694078718f6b6c2), titled **“narrow scope of sender modification”**. Its parent is `883c526`.

The change introduces a separate sender variable for each sidechain transaction:

```diff
+ let txSender = sender;

if (operationType === 'comment'
  && contractName === 'comments'
  && contractAction === 'comment') {
  contractPayload.author = sender;
- sender = 'null';
+ txSender = 'null';
}
```

The parser then uses `txSender` when logging and constructing the transaction, rather than using the shared `sender`.

Conceptually:

**Before the fix**

```js
sender = 'null';
```

That changes the variable shared by the remaining entries in the Hive operation.

**After the fix**

```js
let txSender = sender;
txSender = 'null';
```

Only the current `comments.comment` entry receives the special sender. The following entries retain the original Hive account as their sender.

I inspected the supplied source archive as well: its `Streamer.js` contains the patched `txSender` implementation, and its `tokens.js` contains the `api.sender === 'null'` check described above. The public commit diff independently shows the same three-part change: introduce `txSender`, assign the special identity to it, and use it when constructing the transaction.

## 5. Parser-level reproduction

I built a small regression harness that extracts `parseTransactions()` from `Streamer.js` and feeds it a reconstruction of the suspicious comment.

The harness compares the patched parser with a pre-fix variant created by reversing the sender-scoping change. It checks the sender assigned to every parsed transaction and includes controls for transaction ordering, operation type and chain identifier.

The results:

| Input | Pre-fix behaviour | Patched behaviour |
| --- | --- | --- |
| Comment: `comments.comment` + 8 transfers | `null` × 9 | `null`, then `shmilo` × 8 |
| Control: same entries via `custom_json` | `shmilo` × 9 | `shmilo` × 9 |
| Control: transfer, `comments.comment`, transfer | `shmilo`, `null`, `null` | `shmilo`, `null`, `shmilo` |
| Earlier probe: `comments.comment` + 1 transfer | `null` × 2 | `null`, `shmilo` |
| Wrong chain identifier | No parsed transactions | No parsed transactions |

All ten regression checks pass.

This is a parser-level reproduction. It establishes that the vulnerable sender assignment produces the privilege propagation described here, and that the patch prevents it for the tested inputs.

There are two limits worth stating clearly:

1. The pre-fix behaviour in this harness is produced by reversing the relevant patch in the supplied patched source, rather than by running a complete checkout of the parent commit.
2. The harness does not execute `tokens.transferFromContract`, inspect historical contract balances, or replay the original live-chain block.

The harness is included as a separate file alongside this article so the parser behaviour can be checked independently.

## 6. Does this explain the reported losses?

The Hive Engine team's incident notice says approximately US$337,000 in assets were affected. It identifies `@shmilo` as the account involved and says tokens were moved from the `marketpools`, `market` and `distribution` contracts in eight transactions between 16:38:09 and 22:51:24 UTC on December 10. The notice does not disclose the exploit method.

The suspicious comment is consistent with part of that account and timeline, but it does not explain the entire incident.

### Comparing the quantities

Five assets in the comment have comparable totals in the incident notice:

| Asset | Requested in comment | Incident total (approx.) | Share |
| --- | ---: | ---: | ---: |
| SWAP.HIVE | 3,877,381 | 4,081,161 | 95.0% |
| DEC | 82,811,244 | 84,860,000 | 97.6% |
| SPS | 23,055,247 | 23,690,000 | 97.3% |
| BEE | 3,248,280 | 3,250,000 | 99.9% |
| SWAP.HBD | 19,560 | 22,336 | 87.6% |

These are comparisons between requested amounts in one comment and approximate incident-wide totals. They are not confirmed transfer amounts, and the totals may include other transactions.

The notice also lists SWAP.BCH and 1,459 BEED, which do not appear in this comment. It mentions `market` and `distribution` in addition to `marketpools`. The comment therefore cannot account for all reported losses.

### Timeline

| Time (UTC, Dec 10) | Event | Basis |
| --- | --- | --- |
| 16:38:02.8 | Earlier `@shmilo` post with one 100 SWAP.HIVE transfer request | Permlink timestamp |
| 16:38:09 | First exploit transaction reported | Incident notice |
| 20:19:30 | Block containing the nine-entry comment | Hive Engine block time |
| 20:25–20:47 | 40 withdrawals reported as involving 960,000 SWAP.HIVE; five HIVE deposits to MEXC totalling 1,277,735.822 HIVE | Incident notice |
| 21:42–21:47 | Gateway keys rotated; notice says further drainage was halted | Incident notice |
| 22:51:24 | Last of the eight exploit transactions reported | Incident notice |
| 23:14 onward | Funds moved off-chain to an Ethereum wallet | Incident notice |

The suspicious comment appears about five minutes before the reported withdrawal activity. That timing is consistent with the theory, but it does not establish causation.

There are also details the notice does not reconcile on its own. It reports key rotation at 21:42–21:47 as halting further drainage, but gives 22:51:24 as the time of the last exploit transaction. It does not explain whether that later transaction was non-draining, whether the timeline refers to a different stage of activity, or whether the wording “halted further drainage” is approximate.

Likewise, the comment requests about 3.88 million SWAP.HIVE, while the notice's MEXC section describes a withdrawal sequence involving 960,000 SWAP.HIVE and deposits totalling 1,277,735.822 HIVE. The notice does not provide a complete per-transaction breakdown, or clarify the 960,000 SWAP.HIVE figure on a per-withdrawal basis, that would let me reconcile those figures.

I would not try to force these numbers into a single explanation without the underlying transaction records.

## 7. What the explorer logs show

The explorer output I inspected for block `65324539` lists all eight transfer calls with:

```text
sender: shmilo
errors: ["not authorized"]
```

That is what the patched parser would produce for this comment: the `comments.comment` entry receives `'null'`, while the eight transfers retain `shmilo` and fail the authorization check.

The vulnerable parser would instead have constructed those later transactions with `sender: null`.

One possible explanation is that the explorer is showing logs from a replay or reprocessing of the block using patched code. But the logs alone do not establish that. They show the result currently available through that explorer, not necessarily the exact sender value used when the original block was first processed.

For the same reason, I would not treat the `not authorized` errors as proof that the original transfers failed, or as proof that they succeeded.

The missing evidence is the original execution record from the node that processed the block at the time, together with the relevant contract-balance changes. That would help establish whether the transfers passed authorization and whether the source balances were debited.

## 8. The earlier probe

There is an earlier `@shmilo` post worth mentioning:

- **Permlink:** `he-crit-00-1796920682767`
- **Hive block:** `112406759`
- **Hive transaction:** `0f8c240eec41f01311a9a9c7ed02279cce628edb`
- **Structure:** One `comments.comment` entry followed by one `transferFromContract` request.
- **Requested transfer:** 100 SWAP.HIVE from `marketpools` to `shmilo`.

Its permlink timestamp decodes to approximately 16:38:02.8 UTC, around six seconds before the incident notice's first exploit transaction at 16:38:09.

That is consistent with the post being an early test of the same transaction structure. It is not enough to identify it as the first exploit transaction, however. The notice does not name the corresponding Hive transaction, and the timestamp in a permlink is not a substitute for an execution record.

## 9. What is established, and what is not

The available evidence supports several concrete conclusions:

- The vulnerable `Streamer.js` logic used one sender variable across the sidechain transactions extracted from a Hive operation.
- A `comments.comment` entry changed that shared variable to `'null'`.
- `tokens.transferFromContract` requires `api.sender === 'null'`.
- Hive Engine's core smart-contract helpers legitimately use `'null'` for internal contract token transfers.
- The `@shmilo` comment has the exact ordering needed to trigger the sender leak: a comment entry followed by eight contract-transfer requests.
- The requested quantities are close to several approximate incident totals.
- Commit `07b57a1` changes the parser so the special sender assignment is scoped to the individual transaction.
- A parser-level regression harness reproduces the old and patched sender assignments for the suspicious input and several controls.

What I cannot establish from the material available to me:

- Whether the eight transfer requests in block `65324539` actually executed successfully on the original live chain.
- Whether `marketpools` held enough of each token for all requested debits.
- Whether the losses from `market` and `distribution`, or assets such as SWAP.BCH and BEED, involved this same vulnerability.
- Whether the earlier 100 SWAP.HIVE request corresponds to the first exploit transaction in the incident notice.
- Who controls the account or any destination wallets.

My conclusion is that the sender-scoping bug is a strong candidate for explaining how at least some of the reported contract withdrawals could have been authorized. The suspicious comment is unusually strong circumstantial evidence because its structure, timing and requested quantities all line up with the reported incident.

But the key historical execution evidence is still missing. Until that is available, I would describe this as a reproduced vulnerability with a compelling connection to the incident—not as proof that this particular comment drained the funds.

## Sources

- [Hive Engine Smart Contracts repository](https://github.com/hive-engine/hivesmartcontracts)
- [Commit `07b57a1` — narrow scope of sender modification](https://github.com/hive-engine/hivesmartcontracts/commit/07b57a109ce13bb69ebe596d0694078718f6b6c2)
- [Parent commit `883c526`](https://github.com/hive-engine/hivesmartcontracts/commit/883c52667190859173423dfcea77cc4ddbbe3dbf)
- [`plugins/Streamer.js`](https://github.com/hive-engine/hivesmartcontracts/blob/main/plugins/Streamer.js) — transaction parsing and sender assignment
- [`contracts/tokens.js`](https://github.com/hive-engine/hivesmartcontracts/blob/main/contracts/tokens.js) — `transferFromContract` authorization
- [`libs/SmartContracts.js`](https://github.com/hive-engine/hivesmartcontracts/blob/main/libs/SmartContracts.js) — internal contract token-transfer helpers
- [Hive Engine developer documentation](https://hive-engine.github.io/engine-docs/)
- [Hive Engine block 65324539](https://he.dtools.dev/b/65324539)
- Exploit-related post: `@shmilo/he-crit-00-1796933965621`
- Earlier probe: `@shmilo/he-crit-00-1796920682767`
- [Hive Engine incident notice on Discord](https://discord.com/channels/539442545478991882/573490941508452382/1580943566610505849)

*Incident figures and response actions are attributed to the Hive Engine team's notice. They have not all been independently verified in this investigation.*
