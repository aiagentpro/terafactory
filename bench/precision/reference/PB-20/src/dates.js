const DAY_MS = 86_400_000;

/** A new date `days` days after `date`; `date` is not changed. */
export function addDays(date, days) {
  return new Date(date.getTime() + days * DAY_MS);
}

/** True on Saturday and Sunday. */
export function isWeekend(date) {
  const day = date.getDay();
  return day === 0 || day === 6;
}
