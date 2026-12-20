const assert = require('node:assert/strict');
const path = require('node:path');
const { runProbe } = require(path.join(process.argv[2], 'probe.cjs'));

const intervals = [61, 80];
const conditions = [true, false];
const actual = intervals.map((intervalMs) =>
  conditions.map((dropEnqueue) => runProbe(intervalMs, { observeMs: 60, dropEnqueue })),
);
console.log(
  JSON.stringify({
    input: { intervals, observeMs: 60, drop: conditions },
    actual,
  }),
);
for (const observed of actual) {
  assert.deepEqual(observed, [
    { queueAccepted: false, callbackSeen: false },
    { queueAccepted: true, callbackSeen: true },
  ]);
}
