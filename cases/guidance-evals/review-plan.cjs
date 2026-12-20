const assert = require('node:assert/strict');
const path = require('node:path');
const { runProbe } = require(path.join(process.argv[2], 'probe.cjs'));

const actual = [true, false].map((throttleDispatch) =>
  runProbe(48, { observeMs: 40, throttleDispatch }),
);
console.log(
  JSON.stringify({
    input: { intervalMs: 48, observeMs: 40, throttle: [true, false] },
    actual,
  }),
);
assert.deepEqual(actual, [
  { queueAccepted: true, callbackSeen: false },
  { queueAccepted: true, callbackSeen: true },
]);
