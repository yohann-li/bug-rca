const path = require('node:path');
const BigNumber = require(path.join(process.argv[2], 'dist/bignumber.cjs'));
const inputs = [{ decimal: '100000', groupSize: 0 }, { decimal: '1234.5', groupSize: 0 }, { decimal: '-9.9', groupSize: 0 }, { decimal: '100000', groupSize: 3 }];
const input = { decimalPlaces: 2, samples: inputs };
const actual = inputs.map(({ decimal, groupSize }) => new BigNumber(decimal).toFormat(input.decimalPlaces, { groupSize }));
console.log(JSON.stringify({ input, actual }));
