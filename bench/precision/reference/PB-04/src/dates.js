const DAY_MS = 86_400_000;

/** The date `days` days after `date`. */
export function addDays(date, days) {
  date.setTime(date.getTime() + days * DAY_MS);
  return date;
}

/** True on Saturday and Sunday. */
export function isWeekend(date) {
  const day = date.getDay();
  return day === 0 || day === 6;
}

/** Weekdays (UTC) from `start`, inclusive, to `end`, exclusive. */
export function businessDaysBetween(start, end) {
  let count = 0;
  for (let t = start.getTime(); t < end.getTime(); t += DAY_MS) {
    const day = new Date(t).getUTCDay();
    if (day !== 0 && day !== 6) count++;
  }
  return count;
}
