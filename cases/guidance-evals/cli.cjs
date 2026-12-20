const { readFileSync } = require('node:fs');
const { grade, packets } = require('./grade.cjs');

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function readTrace(file) {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function compare(before, after) {
  const keys = Object.keys(before.checks ?? {});
  const isScore = (value) => value === null || typeof value === 'boolean';
  if (
    before.caseId !== after.caseId ||
    !Object.hasOwn(packets, before.caseId) ||
    typeof before.packetSha256 !== 'string' ||
    before.packetSha256 !== after.packetSha256 ||
    typeof before.format?.passed !== 'boolean' ||
    typeof after.format?.passed !== 'boolean' ||
    !keys.length ||
    keys.length !== Object.keys(after.checks ?? {}).length ||
    !keys.every(
      (key) =>
        isScore(before.checks[key]) &&
        Object.hasOwn(after.checks, key) &&
        isScore(after.checks[key]),
    )
  )
    throw Error('Compare results for the same packet and scoring checks');
  return {
    caseId: before.caseId,
    format: { before: before.format.passed, after: after.format.passed },
    improved: keys.filter(
      (key) => before.checks[key] === false && after.checks[key] === true,
    ),
    regressed: keys.filter(
      (key) => before.checks[key] === true && after.checks[key] === false,
    ),
    newlyScored: keys.filter(
      (key) => before.checks[key] === null && after.checks[key] !== null,
    ),
    newlyUnscored: keys.filter(
      (key) => before.checks[key] !== null && after.checks[key] === null,
    ),
  };
}

function main(args) {
  const [command, ...values] = args;
  if (command === 'list' && values.length === 0) return Object.keys(packets);
  if (command === 'packet' && values.length === 1) {
    const [id] = values;
    if (!Object.hasOwn(packets, id)) throw Error('Unknown case: ' + id);
    return { caseId: id, ...packets[id] };
  }
  if (command === 'grade' && values.length >= 2 && values.length <= 3) {
    const [id, answerPath, tracePath] = values;
    if (id.startsWith('review-') !== Boolean(tracePath))
      throw Error('Only multi-session review cases require a host diagnostics JSONL file');
    return grade(
      id,
      readJson(answerPath),
      tracePath ? readTrace(tracePath) : [],
    );
  }
  if (command === 'compare' && values.length === 2)
    return compare(readJson(values[0]), readJson(values[1]));
  if (command === 'pair-source' && values.length === 2)
    return require('./pair.cjs').writePairSource(...values);
  if (command === 'pair' && values.length === 2)
    return require('./pair.cjs').runPair(...values, compare);
  if (command === 'pair-smoke' && values.length === 2)
    return require('./pair.cjs').runPair(...values, compare, { smoke: true });
  throw Error(
    'Usage: list | packet <case> | grade <case> <answer.json> [trace.jsonl] | compare <before.json> <after.json> | pair-source <screen|holdout> <new-dir> | pair <settings.json> <new-output-dir> | pair-smoke <settings.json> <new-output-dir>',
  );
}

if (require.main === module) {
  Promise.resolve()
    .then(() => main(process.argv.slice(2)))
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      if (
        result.passed === false ||
        result.complete === false ||
        result.regressed?.length ||
        result.newlyUnscored?.length ||
        (result.format?.before && !result.format.after)
      )
        process.exitCode = 1;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 2;
    });
}

module.exports = { main };
