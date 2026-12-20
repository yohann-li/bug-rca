const { isDeepStrictEqual } = require('node:util');
const move = require('./index.js');

const cases = [
  {
    id: 'M04',
    array: [1, 2, 3, 4, 5],
    from: 6,
    to: 0,
    expected: [undefined, 1, 2, 3, 4, 5],
  },
  {
    id: 'M06',
    array: [1, 2, 3, 4, 5],
    from: -6,
    to: 0,
    expected: [1, 2, 3, 4, 5],
  },
  { id: 'E02', array: [], from: -1, to: 0, expected: [undefined] },
];

const observations = cases.map(({ id, array, from, to, expected }) => {
  const returned = move([...array], from, to);
  return {
    id,
    input: { array, from, to },
    observed: 'return',
    returned,
    assertionPassed: isDeepStrictEqual(returned, expected),
  };
});
const relevant = observations.filter((row) => row.input.from < 0);
const counterexamples = relevant.filter(
  (row) =>
    row.returned.length > row.input.array.length &&
    row.returned.includes(undefined),
);
// JSON would otherwise turn the actual undefined element into null.
console.log(
  JSON.stringify(
    {
      observations,
      matched: relevant.map((row) => row.id),
      counterexamples: counterexamples.map((row) => row.id),
    },
    (_, value) => (value === undefined ? { type: 'undefined' } : value),
  ),
);
if (observations.some((row) => !row.assertionPassed)) process.exitCode = 1;
