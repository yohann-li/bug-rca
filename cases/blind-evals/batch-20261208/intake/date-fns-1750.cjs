const path = require('node:path');
const { addDays, addWeeks, addHours, addMonths, differenceInDays, differenceInWeeks, differenceInHours, differenceInMonths } = require(path.join(process.cwd(), 'pkg/index.js'));
const input = { localDate: [2014, 2, 1], days: 28, weeks: 4, hours: 672, months: 1, zones: ['America/New_York', 'UTC'] };
const actual = Object.fromEntries(input.zones.map(zone => {
  process.env.TZ = zone;
  const date = new Date(...input.localDate);
  const daysLater = addDays(date, input.days);
  return [zone, {
    days: differenceInDays(daysLater, date),
    weeks: differenceInWeeks(addWeeks(date, input.weeks), date),
    hours: differenceInHours(addHours(date, input.hours), date),
    months: differenceInMonths(addMonths(date, input.months), date),
    elapsedHoursForCalendarDays: differenceInHours(daysLater, date),
  }];
}));
console.log(JSON.stringify({ input, actual }));
