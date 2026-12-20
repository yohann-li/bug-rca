const path = require('node:path');
const { pathToFileURL } = require('node:url');
process.env.TZ = 'UTC';
(async () => {
  const { default: parseISO } = await import(pathToFileURL(path.join(process.argv[2], 'src/parseISO/index.js')).href);
  const input = { timezone: 'UTC', samples: ['2000-01-01T24:00:00.0', '2000-01-01T23:59:59.0', '2000-01-01T00:00:00.0'] };
  const repr = date => isNaN(date.getTime()) ? 'Invalid Date' : date.toISOString();
  const actual = input.samples.map(value => ({ parseISO: repr(parseISO(value)), native: repr(new Date(value)) }));
  console.log(JSON.stringify({ input, actual }));
})().catch(error => { console.error(error); process.exitCode = 1; });
