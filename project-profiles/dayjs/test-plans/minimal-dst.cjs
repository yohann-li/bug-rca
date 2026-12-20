// Operator-reviewed minimal selection. The case embeds a hash-bound snapshot.
// Expectations are the conversion contract; no root-cause conclusion is supplied.
const path = require('node:path');
const assert = require('node:assert/strict');
const failures = [];
const expected = {'Europe/London':'13:00 +01:00','America/New_York':'08:00 -04:00'};
const Module = require('node:module');
const root = process.argv[2];
const sourcePrefix = path.join(root, 'src') + path.sep;
const babel = require(path.join(root, 'node_modules/@babel/core'));
const commonjs = require.resolve(path.join(root, 'node_modules/@babel/plugin-transform-modules-commonjs'));
const original = Module._extensions['.js'];
Module._extensions['.js'] = (module, file) => {
  if (file.startsWith(sourcePrefix)) {
    const result = babel.transformFileSync(file, {
      babelrc: false,
      configFile: false,
      plugins: [commonjs],
    });
    module._compile(result.code, file);
  } else original(module, file);
};
const input = '2020-07-30T12:00:00+00:00';
for (const hostTZ of ['UTC', 'Europe/London']) {
  process.env.TZ = hostTZ;
  for (const file of Object.keys(require.cache)) {
    if (file.startsWith(sourcePrefix)) delete require.cache[file];
  }
  const dayjs = require(path.join(root, 'src/index.js')).default;
  dayjs.extend(require(path.join(root, 'src/plugin/utc/index.js')).default);
  dayjs.extend(require(path.join(root, 'src/plugin/timezone/index.js')).default);
  const outputs = ['Europe/London', 'America/New_York'].map(targetTZ => ({
    targetTZ,
    output: dayjs(input).tz(targetTZ).format('HH:mm Z'),
  }));
  for (const result of outputs) {
    result.expected = expected[result.targetTZ];
    result.passed = result.output === result.expected;
    if (!result.passed) failures.push({hostTZ,...result});
  }
  console.log(JSON.stringify({
    node: process.version,
    hostTZ,
    observedHostTZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    input,
    outputs,
  }));
}

assert.equal(failures.length, 0, JSON.stringify({reproductionFailures:failures}));
