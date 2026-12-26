function matches(field, value) {
  return field === '*' || Number(field) === value;
}

export function nextRun(expression, timeZone, after) {
  const [minute, hour, day, month, weekday] = expression.split(' ');
  const date = new Date(after);
  date.setUTCSeconds(0, 0);
  for (;;) {
    date.setUTCMinutes(date.getUTCMinutes() + 1);
    if (
      matches(minute, date.getUTCMinutes()) &&
      matches(hour, date.getUTCHours()) &&
      matches(day, date.getUTCDate()) &&
      matches(month, date.getUTCMonth() + 1) &&
      matches(weekday, date.getUTCDay())
    ) return date;
  }
}
