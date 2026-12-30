// The local calendar that days are kept and shown in: a day is what the user lived, not a UTC day.
// No requires: the Harness view's page loads it as a plain script, and the main process requires it.
const localDate = (() => {
  const pad = (n) => String(n).padStart(2, '0');

  /** The local date of a time, as YYYY-MM-DD, so that days sort as text. @param {number} time */
  function dayOf(time) {
    const date = new Date(time);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  /** When the month `monthsBack` before the one of `time` began, in local time. @param {number} time @param {number} monthsBack */
  function monthStart(time, monthsBack) {
    const date = new Date(time);
    return new Date(date.getFullYear(), date.getMonth() - monthsBack, 1).getTime();
  }

  return { dayOf, monthStart };
})();
if (typeof module === 'object') module.exports = localDate;
