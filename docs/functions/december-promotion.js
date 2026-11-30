"use strict";

const PROMOTION_CODE = "DECEMBER2026";
const START_MS = Date.parse("2026-12-01T00:00:00+11:00");
const END_MS = Date.parse("2027-01-01T00:00:00+11:00");
const REGISTRATION_FEE_CENTS = 5000;
const formatter = new Intl.DateTimeFormat("en-AU", {
  timeZone: "Australia/Sydney",
  year: "numeric", month: "numeric", day: "numeric"
});
const AEDT_OFFSET_MS = 11 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function isWithinPromotion(instantMs) {
  return Number.isFinite(instantMs) && instantMs >= START_MS && instantMs < END_MS;
}

function promotionCodeStatus(input, nowMs) {
  if (input == null || (typeof input === "string" && !input.trim())) return "standard";
  if (typeof input !== "string" || input.trim().toUpperCase() !== PROMOTION_CODE) return "invalid";
  return isWithinPromotion(nowMs) ? "valid" : "outside_window";
}

function firstRegularBillingMs(paidAtMs) {
  if (!isWithinPromotion(paidAtMs)) {
    throw new RangeError("Payment timestamp is outside the December promotion window.");
  }

  const date = Object.fromEntries(formatter.formatToParts(paidAtMs)
    .filter(part => part.type !== "literal")
    .map(part => [part.type, Number(part.value)]));
  const targetMonth = date.month - 1 + 2;
  const lastDay = new Date(Date.UTC(date.year, targetMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(date.day, lastDay);

  // Both December and February are on AEDT. Retain the local time of day.
  const timeOfDayMs = (paidAtMs + AEDT_OFFSET_MS) % DAY_MS;
  return Date.UTC(date.year, targetMonth, targetDay) - AEDT_OFFSET_MS + timeOfDayMs;
}

module.exports = { START_MS, END_MS, REGISTRATION_FEE_CENTS, promotionCodeStatus, firstRegularBillingMs };
