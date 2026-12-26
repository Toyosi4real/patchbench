const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LIMITS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function parseField(field, [low, high]) {
  const values = new Set();
  for (const item of field.split(',')) {
    const found = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
    if (!found) throw new SyntaxError(`Invalid cron field: ${field}`);
    const [, star, first, last, every] = found;
    if (every !== undefined && !star && last === undefined) throw new SyntaxError(`A step needs a range: ${item}`);
    const from = star ? low : Number(first);
    const to = star ? high : Number(last ?? first);
    const step = Number(every ?? 1);
    if (from < low || to > high || from > to || step < 1) throw new SyntaxError(`Value out of range: ${item}`);
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

function parse(expression) {
  const fields = expression.trim().split(/ +/);
  if (fields.length !== 5) throw new SyntaxError('A cron expression has five fields');
  // "*" for weekdays must mean 0-6, or steps would treat Sunday as two different days.
  const limits = LIMITS.map((limit, i) => (i === 4 && fields[4].startsWith('*') ? [0, 6] : limit));
  const [minutes, hours, days, months, weekdays] = fields.map((field, i) => parseField(field, limits[i]));
  if (weekdays.has(7)) weekdays.add(0);
  const either = fields[2] !== '*' && fields[4] !== '*';
  const ascending = (set) => [...set].sort((a, b) => a - b);
  return {
    minutes: ascending(minutes),
    hours: ascending(hours),
    matchesDay(date) {
      if (!months.has(date.getUTCMonth() + 1)) return false;
      const day = days.has(date.getUTCDate());
      const weekday = weekdays.has(date.getUTCDay());
      return either ? day || weekday : day && weekday;
    },
  };
}

/** Local wall-clock time as if it were UTC, which makes it easy to calculate with. */
function localClock(timeZone) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  });
  return (time) => {
    const parts = Object.fromEntries(format.formatToParts(time).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  };
}

export function nextRun(expression, timeZone, after) {
  const schedule = parse(expression);
  const toLocal = localClock(timeZone);
  const afterTime = after.getTime();
  const lastTime = new Date(after).setUTCFullYear(after.getUTCFullYear() + 10);

  // The first instant showing this local time, or null if the clock skipped it.
  const firstInstant = (local) => {
    const candidates = [local - 1.5 * DAY, local + 1.5 * DAY]
      .map((nearby) => local - (toLocal(nearby) - nearby))
      .filter((time) => toLocal(time) === local);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  };

  // First occurrences happen in the same order as local times, so the first hit is the answer.
  const startOfDay = Math.floor(toLocal(Math.floor(afterTime / 1000) * 1000) / DAY) * DAY;
  for (let day = startOfDay; day <= lastTime + 2 * DAY; day += DAY) {
    if (!schedule.matchesDay(new Date(day))) continue;
    for (const hour of schedule.hours) {
      for (const minute of schedule.minutes) {
        const time = firstInstant(day + (hour * 60 + minute) * MINUTE);
        if (time !== null && time > afterTime) return time <= lastTime ? new Date(time) : null;
      }
    }
  }
  return null;
}
