# December 2026 vendor promotion

**Launch status as of 1 December 2026:** Stripe sandbox billing and automated regression checks passed. Integrated Stripe Checkout and Firebase activation, live preflight and launch approval remain pending. Production redemption remains disabled.

## Verified production baseline

- GitHub Pages uses `main`. The latest Pages deployment record points to `51be511ef9e1ecd804c6c4f7969ad35a6f761288`.
- Cloud Browser showed the existing vendor signup and four tiers. The live Firebase backend passed the repository's membership health and authentication route probes.
- Firebase Functions create Stripe Checkout Sessions in subscription mode. Checkout uses the existing one-off setup Price and one recurring Price. Firebase holds the Stripe credential in Secret Manager.
- Account-specific Stripe dashboard configuration, GST, production webhook subscriptions, backups and live prices still need verification. The signup and repository values below agree.

| Vendor tier | Stripe sandbox registration date (Sydney) | Paid upfront (AUD) | First regular billing date (Sydney) | First recurring invoice paid (AUD) |
| --- | --- | ---: | --- | ---: |
| Edit | 1 December 2026 | 50.00 | 1 February 2027 | 14.75 |
| Spotlight | 29 December 2026 | 50.00 | 28 February 2027 | 15.95 |
| Feature | 30 December 2026 | 50.00 | 28 February 2027 | 17.25 |
| Icon | 31 December 2026 | 50.00 | 28 February 2027 | 19.95 |

The Stripe Test Clock runs used synthetic customers, matching AUD prices and test card payment methods. Each trial had no additional invoice before it ended, and each first regular invoice contained one line. These trials verified Stripe billing independently of the website. The updated draft passed 115 function tests and nine Firestore emulator tests. GitHub membership regression checks also passed.

## Implementation

The promo code is trimmed and matched case-insensitively. Firebase checks the dates, role, vendor history and Stripe membership history before starting Checkout. Blank codes use standard pricing. The Checkout Session uses the published recurring price, an upfront A$50 Price and a Stripe subscription trial. This path uses cards and disables local-currency Checkout pricing for the offer. It needs no Stripe coupon or new Payment Link. Customers see the amount payable today, the monthly renewal price and an estimated first billing date before they proceed.

A verified initial registration invoice supplies the payment timestamp. The server adjusts the trial to end two Sydney calendar months after actual payment and clamps 29–31 December to 28 February 2027. The first billing date on the confirmation page comes from that verified payment. The Stripe webhook and authenticated confirmation can both reconcile the payment. Firestore stores one server-only redemption per vendor and serialises checkout attempts, and membership is granted once the A$50 invoice and subscription are matched. Existing verified-purchase tracking uses the actual Checkout total.

## December expiry and required approval

Eligibility opens at 00:00 AEDT on 1 December and ends at 00:00 AEDT on 1 January. Stripe accepts a Session expiry at least 30 minutes after creation. An existing session opened in the final 31 minutes can therefore cross midnight. The draft lets a vendor start Checkout throughout the advertised window. If Stripe records the payment after the cutoff, the app records it for manual review, prevents regular renewal and withholds membership activation. The customer is advised to contact support before paying again. Approve a customer-facing explanation and refund or exception procedure, and verify the case in sandbox, before enabling the campaign. The code issues no automatic refund.

Request approval for the calendar-month and February handling, late-payment policy and GST treatment. A$50 must be the final amount charged. Review Stripe's renewal and trial reminder settings and approve any promotional email template changes. This branch updates the on-screen confirmation. It does not change receipt or email templates.

## QA and launch dependencies

Local verification used Node 24 and the installed repository dependencies. All 115 local automated tests passed, including the focused December tests. Those results include mock Stripe and Firestore boundaries and do not constitute mandatory end-to-end acceptance. The production browser inspection and route probes were read-only.

1. Give the implementation team an authorised Stripe Sandbox with permission to create test Checkout Sessions, subscriptions and clocks plus an isolated Firebase project with deployment and Firestore access. Use sandbox-only Stripe prices, secrets and webhook destination. Keep the production Stripe dashboard role read-only. Use the existing sandbox-only verifier in `docs/functions/verify-december-promotion-billing.js` for hosted Checkout receipts and Stripe Test Clock renewal simulations. Run it for each required December date with the five sandbox Price IDs. The isolated application and signed webhook tests must also pass.
2. Run the signed payment flow for all four tiers and capture the A$50 initial invoice, the free period, first paid recurring invoice and next renewal. Check Firebase activation, plan access, cancellation, failed renewal, duplicate and interrupted checkout, delayed webhook delivery, browser coverage and tracking without sending events to production ad accounts. Review all cases from the launch brief, with blocked or unavailable cases reported separately.
3. The production Firebase owner runs the existing read-only payment preflight with the deployed Stripe credentials and exports a private backup of affected state and function configuration. Check deployed price overrides, GST, receipts, Customer Portal, and Stripe webhook events for Checkout completion, invoice payment and subscription updates or cancellation. The Stripe owner only needs to intervene where settings or credential permissions need a change.
4. After QA and authorisation, deploy matching Firestore rules and Firebase functions from the reviewed commit using the existing project workflow with `DECEMBER_PROMOTION_ENABLED=false`. Publish the matching Pages frontend and smoke test standard registration with the flag off. Enable it only after launch approval, via the Firebase functions environment configuration. Keep both code and live payment smoke tests within the approved environment.

## Emergency controls and recovery

Set `DECEMBER_PROMOTION_ENABLED=false` and redeploy the API to stop new promotional checkout creation. Use authorised Stripe controls to expire still-open promotional sessions if required. Verified in-window redemptions retain their existing Stripe trial and Firebase entitlement. Leave compatible webhook code in place to process outstanding paid checkouts.

For a verified payment missing from Firestore, use authenticated payment confirmation or replay the original successful Stripe event through the authorised Stripe tooling. The generic reconciliation script intentionally sends promotional cases to review. For a checkout attempt needing manual recovery, inspect the vendor's private attempt record and Stripe Sessions before clearing a reservation. Preserve paid history, close only confirmed unpaid sessions as approved and record any manual reconciliation. Restore website or functions from the recorded previous deployment only after confirming that no promotional payment or subscription still depends on the current handlers.
