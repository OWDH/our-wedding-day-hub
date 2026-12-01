"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { START_MS, END_MS, promotionCodeStatus, firstRegularBillingMs } = require("./december-promotion");

test("accepts the correct code during December", () => {
  assert.equal(promotionCodeStatus("DECEMBER2026", Date.parse("2026-12-15T12:00:00+11:00")), "valid");
});

test("rejects an incorrect code and malformed input", () => {
  assert.equal(promotionCodeStatus("DEC2026", START_MS), "invalid");
  assert.equal(promotionCodeStatus(["DECEMBER2026"], START_MS), "invalid");
});

test("identifies blank and absent codes as standard registration", () => {
  for (const input of ["", "  ", null, undefined]) {
    assert.equal(promotionCodeStatus(input, START_MS), "standard");
  }
});

test("accepts lowercase and mixed-case codes", () => {
  assert.equal(promotionCodeStatus("december2026", START_MS), "valid");
  assert.equal(promotionCodeStatus("DeCeMbEr2026", START_MS), "valid");
});

test("trims leading and trailing whitespace", () => {
  assert.equal(promotionCodeStatus("  DECEMBER2026\t", START_MS), "valid");
});

for (const [label, instant, expected] of [
  ["immediately before the inclusive start", "2026-11-30T12:59:59.999Z", "outside_window"],
  ["at the inclusive start", "2026-11-30T13:00:00.000Z", "valid"],
  ["at 23:59:59 AEDT on 31 December", "2026-12-31T12:59:59.000Z", "valid"],
  ["at the last millisecond", "2026-12-31T12:59:59.999Z", "valid"],
  ["at the exclusive end", "2026-12-31T13:00:00.000Z", "outside_window"]
]) {
  test(`applies the Sydney window ${label}`, () => {
    assert.equal(promotionCodeStatus("DECEMBER2026", Date.parse(instant)), expected);
  });
}

for (const day of ["01", "10", "15", "28", "29", "30", "31"]) {
  const februaryDay = day > "28" ? "28" : day;
  test(`maps ${day} December to ${februaryDay} February in Sydney`, () => {
    const paidAt = Date.parse(`2026-12-${day}T23:59:59.123+11:00`);
    const expected = Date.parse(`2027-02-${februaryDay}T23:59:59.123+11:00`);
    assert.equal(firstRegularBillingMs(paidAt), expected);
  });
}

test("uses the Sydney date across the UTC date boundary", () => {
  assert.equal(firstRegularBillingMs(START_MS), Date.parse("2027-02-01T00:00:00+11:00"));
});

test("maps an eligible after-midnight payment to 1 March in Sydney", () => {
  assert.equal(firstRegularBillingMs(END_MS + 60_000), Date.parse("2027-03-01T00:01:00+11:00"));
});

test("refuses to calculate a billing date outside the maximum checkout window", () => {
  for (const instant of [START_MS - 1, END_MS + 31 * 60_000, NaN, "2026-12-12"]) {
    assert.throws(() => firstRegularBillingMs(instant), RangeError);
  }
});

test("requires an explicit sandbox key and five separate price mappings", () => {
  const { sandboxConfiguration } = require("./verify-december-promotion-billing");
  const config = {
    OWDH_PROMOTION_SANDBOX_KEY: "sk_test_synthetic",
    STRIPE_PRICE_SETUP: "price_mocksetup",
    STRIPE_PRICE_EDIT: "price_mockedit",
    STRIPE_PRICE_SPOTLIGHT: "price_mockspotlight",
    STRIPE_PRICE_FEATURE: "price_mockfeature",
    STRIPE_PRICE_ICON: "price_mockicon"
  };
  assert.equal(sandboxConfiguration(config).prices.setup, config.STRIPE_PRICE_SETUP);
  assert.throws(() => sandboxConfiguration({ ...config, OWDH_PROMOTION_SANDBOX_KEY: "sk_live_synthetic" }), /sandbox secret key/);
  assert.throws(() => sandboxConfiguration({ ...config, STRIPE_PRICE_SETUP: "" }), /sandbox Price ID/);
  assert.throws(() => sandboxConfiguration({ ...config, STRIPE_PRICE_SETUP: config.STRIPE_PRICE_EDIT }), /distinct/);
});

const promotion = require("./december-promotion");
const { PRICE_IDS } = require("./membership");

test("Sydney redemption boundaries are inclusive at the start and exclusive at the end", () => {
  const start = Date.parse("2026-12-01T00:00:00+11:00") / 1000;
  const end = Date.parse("2027-01-01T00:00:00+11:00") / 1000;
  assert.equal(promotion.inWindow(start - 1), false);
  assert.equal(promotion.inWindow(start), true);
  assert.equal(promotion.inWindow(end - 1), true);
  assert.equal(promotion.inWindow(end), false);
  assert.equal(promotion.checkoutTiming(end - 3600).expiresAt, end - 900);
  assert.ok(promotion.checkoutTiming(end - 1).expiresAt > end);
});

test("unpaid signups remain eligible and historical membership is excluded", async () => {
  const membershipItems = { data: [{ price: PRICE_IDS.icon }] };
  const stripe = {
    customers: { list: async function* () { yield { id: "cus_test", metadata: { firebaseUid: "test" } }; } },
    subscriptions: { list: async function* () { yield { status: "incomplete", items: membershipItems }; } }
  };
  const verify = vendor => promotion.eligibleCustomer(stripe, vendor, "test", "test@example.test");
  assert.equal(await verify({ paymentStatus: "pending" }), "cus_test");
  for (const vendor of [{ founding: true }, { complimentaryPlan: true }, { paymentStatus: "cancelled" }, { paidSetupFee: true }]) {
    await assert.rejects(verify(vendor), { status: 403 });
  }
  stripe.subscriptions.list = async function* () { yield { status: "canceled", items: membershipItems }; };
  await assert.rejects(verify({ paymentStatus: "pending" }), { status: 403 });
});
