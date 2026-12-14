const DAY_MS = 86_400_000;

/** The date `days` days after `date`. */
export function addDays(date, days) {
  date.setTime(date.getTime() + days * DAY_MS);
  return date;
}

/** True on Saturday and Sunday, in UTC. */
export function isWeekend(date) {
  const day = date.getUTCDay();
  return day === 0 || day === 6;
}
