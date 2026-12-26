`src/cron.mjs` works out when a scheduled job runs next. It only understands `*` and single numbers, ignores the time zone, and hangs on rare dates. Implement `nextRun(expression, timeZone, after)`.

- `after` is a `Date` and `timeZone` an IANA name such as `Europe/Paris`. Return the `Date` of the earliest run strictly after `after`, or `null` if there is none in the following 10 years. Runs happen on whole minutes. All dates used are between 2000 and 2050.
- The five fields, separated by one or more spaces, are minute (0-59), hour (0-23), day of month (1-31), month (1-12) and day of week (0-7, where 0 and 7 are both Sunday). They describe local time in `timeZone`.
- A field is a comma-separated list. Each item is `*`, a number, a range `a-b`, or `*` or a range followed by `/n`, meaning every `n`th value counted from the start of the range. `n` is at least 1.
- A field is restricted if it is anything other than exactly `*`. If both day of month and day of week are restricted, a day matches when either matches. Otherwise both must match.
- When clocks go forward, local times that are skipped do not exist and nothing runs for them, neither early nor late.
- When clocks go back, some local times happen twice. Jobs run only the first time.
- Time zones may change by amounts other than an hour, at any time of day, or skip a whole day.
- Throw a `SyntaxError` for a malformed expression or a value outside its field's limits, including ranges that run backwards. An unknown time zone throws a `RangeError`.
- Each call must finish well within a second, however rare the schedule is. No date library is available; use `Intl`.
