// Refer friends: working out the free-until date for a reward. Plain functions so tests/rules.mjs can check them.

// Same day of the month, n months later (the last day if that month is shorter: Dec 31 + 2 months = Feb 28).
export function addMonths(date, n) {
  const d = new Date(date), day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

// paidThrough: when the member's current period (or trial) ends. target: a date saved by an earlier try, if any.
// The free months go on the END of what they already have, so nobody loses days they paid for.
// If an earlier try already moved the end to its target, it's done: never add the months twice.
export function rewardEnd(paidThrough, months, target, now = Date.now()) {
  const base = Math.max(new Date(paidThrough || 0).getTime(), now);
  if (target && Math.abs(new Date(paidThrough || 0).getTime() - new Date(target).getTime()) < 864e5) return { done: true, end: new Date(target) };
  return { done: false, end: addMonths(base, months) };
}
