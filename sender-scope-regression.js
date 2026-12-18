
#!/usr/bin/env node
'use strict';

// Parser-only regression harness for Hive Engine's Streamer.js.
// It does not execute smart contracts or prove historical live-chain outcomes.
//
// Usage:
// node sender-scope-regression.js /path/to/hivesmartcontracts/plugins/Streamer.js

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const sourcePath = process.argv[2] || path.join(__dirname, 'Streamer.js');
const source = fs.readFileSync(sourcePath, 'utf8');

const start = source.indexOf('const parseTransactions =');
if (start < 0) {
  throw new Error('Could not find parseTransactions in ' + sourcePath);
}

const end = source.indexOf('\n};', start);
if (end < 0) {
  throw new Error('Could not find end of parseTransactions');
}

const parserSource = source.slice(start, end + 3);

class StubTransaction {
  constructor(refBlockNumber, transactionId, sender, contract, action, payload) {
    Object.assign(this, {
      refBlockNumber,
      transactionId,
      sender,
      contract,
      action,
      payload: JSON.parse(payload),
    });
  }
}

function loadParser(code, chain = 'mainnet-hive') {
  const context = {
    useBlockApi: false,
    chainIdentifier: chain,
    Transaction: StubTransaction,
    log: { info() {} },
    JSON,
    console,
  };

  return vm.runInNewContext(
    code + '\nparseTransactions;',
    context
  );
}

function commentOp(entries, author = 'shmilo') {
  return ['comment', {
    author,
    permlink: 'he-crit-00-1796933965621',
    body: 'Streamer.js multi-tx comment verification',
    json_metadata: JSON.stringify({
      ssc: {
        id: 'ssc-mainnet-hive',
        transactions: entries,
      },
    }),
  }];
}

function transfer(quantity = '100') {
  return {
    contractName: 'tokens',
    contractAction: 'transferFromContract',
    contractPayload: {
      from: 'marketpools',
      to: 'shmilo',
      symbol: 'SWAP.HIVE',
      quantity,
      type: 'user',
    },
  };
}

function commentEntry() {
  return {
    contractName: 'comments',
    contractAction: 'comment',
    contractPayload: {},
  };
}

function block(operation, id = 'test-hive-tx') {
  return {
    transactions: [
      { operations: [operation] },
    ],
    transaction_ids: [id],
  };
}

function senders(parser, operation) {
  return parser(123, block(operation)).map(tx => tx.sender);
}

function equal(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);

  if (a !== e) {
    throw new Error(
      `${label}\n expected ${e}\n      got ${a}`
    );
  }

  console.log('PASS', label);
}

// Load the parser from the supplied source.
const patchedParser = loadParser(parserSource);

// Reconstruct the pre-fix behavior by reversing the sender-scoping change.
// This is a controlled comparison, not a checkout of the historical commit.
const oldSource = parserSource
  .replace(
    'let txSender = sender;',
    'let txSender = sender;'
  )
  .replace(
    "txSender = 'null';",
    "sender = 'null'; txSender = sender;"
  );

if (oldSource === parserSource) {
  throw new Error(
    'Could not derive pre-fix sender assignment'
  );
}

const oldParser = loadParser(oldSource);

const eightTransfers = Array.from(
  { length: 8 },
  () => transfer()
);

const bundle = [
  commentEntry(),
  ...eightTransfers,
];

// 1. Pre-fix: sender leaks into subsequent transactions.
equal(
  senders(oldParser, commentOp(bundle)),
  Array(9).fill('null'),
  'pre-fix: comment followed by eight transfers inherits null'
);

// 2. Patched: only the comment transaction receives null.
equal(
  senders(patchedParser, commentOp(bundle)),
  ['null', ...Array(8).fill('shmilo')],
  'patched: only comments.comment receives null'
);

// Control: custom_json behavior.
const customJsonOp = ['custom_json', {
  id: 'ssc-mainnet-hive',
  required_auths: [],
  required_posting_auths: ['shmilo'],
  json: JSON.stringify([
    commentEntry(),
    ...eightTransfers,
  ]),
}];

// 3. Pre-fix custom_json.
equal(
  senders(oldParser, customJsonOp),
  Array(9).fill('shmilo'),
  'pre-fix control: custom_json keeps the Hive account sender'
);

// 4. Patched custom_json.
equal(
  senders(patchedParser, customJsonOp),
  Array(9).fill('shmilo'),
  'patched control: custom_json keeps the Hive account sender'
);

// Test transaction ordering.
const reordered = [
  transfer(),
  commentEntry(),
  transfer(),
];

// 5. Pre-fix ordering.
equal(
  senders(oldParser, commentOp(reordered)),
  ['shmilo', 'null', 'null'],
  'pre-fix control: transfer before comment entry is unaffected'
);

// 6. Patched ordering.
equal(
  senders(patchedParser, commentOp(reordered)),
  ['shmilo', 'null', 'shmilo'],
  'patched control: sender does not leak past comment entry'
);

// Earlier one-transfer probe.
const earlierProbe = [
  commentEntry(),
  transfer('100'),
];

// 7. Pre-fix probe.
equal(
  senders(oldParser, commentOp(earlierProbe)),
  ['null', 'null'],
  'pre-fix: earlier one-transfer probe inherits null'
);

// 8. Patched probe.
equal(
  senders(patchedParser, commentOp(earlierProbe)),
  ['null', 'shmilo'],
  'patched: earlier one-transfer probe retains account sender'
);

// Wrong-chain controls.
const wrongChainParser = loadParser(
  parserSource,
  'wrong-chain'
);

// 9. Patched wrong-chain behavior.
equal(
  senders(wrongChainParser, commentOp(bundle)),
  [],
  'patched control: wrong chain identifier yields no parsed transactions'
);

const wrongChainOldParser = loadParser(
  oldSource,
  'wrong-chain'
);

// 10. Pre-fix wrong-chain behavior.
equal(
  senders(wrongChainOldParser, commentOp(bundle)),
  [],
  'pre-fix control: wrong chain identifier yields no parsed transactions'
);

console.log('\nAll 10 regression checks passed.');
console.log(
  'Scope: parser sender assignment only; no contract execution or live-chain replay.'
);
