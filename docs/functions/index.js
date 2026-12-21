const { onRequest } = require("firebase-functions/v2/https");
const { onObjectFinalized } = require("firebase-functions/v2/storage");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const { getStorage } = require("firebase-admin/storage");
const express = require("express");
const cors = require("cors");
const Stripe = require("stripe");
const { Resend } = require("resend");
const sharp = require("sharp");
const { COMPLIMENTARY_CLAIM, INVITE_COLLECTION, invitationDocumentId,
  isValidInviteRecord, hasVerifiedComplimentaryClaim } = require("./founding-invites");
const { randomUUID } = require("node:crypto");
const promotion = require("./december-promotion");
const attribution = require("./vendor-subscription");
const measurementEnabled = () => process.env.OWDH_VENDOR_MEASUREMENT === "approved-v1";
const path = require("path");
const os = require("os");
const fs = require("fs");
const {
  PRICE_IDS,
  checkoutPriceMatches,
  membershipPlanFromSubscription,
  sessionBelongsToVendor,
  canReuseCheckout,
  normalizePlan,
  resolvePlanPriceId,
  checkoutIdempotencyKey,
  customerIdempotencyKey,
  subscriptionGrantsAccess,
  sessionGrantsAccess,
  isComplimentaryVendor,
  stripeObjectId,
  invoiceSubscriptionId,
  uidFromStripeObject,
  customerEmailFromStripeObject,
  stripeEventClaimDecision,
  grantMembershipPatch,
  revokeMembershipPatch,
  nextCheckoutAttempt
} = require("./membership");

initializeApp();
const db = getFirestore();
const stripeSecret = defineSecret("STRIPE_SECRET_KEY");
const foundingInviteKey = defineSecret("FOUNDING_INVITE_SIGNING_KEY");
const stripeWebhookSecret = defineSecret("STRIPE_WEBHOOK_SECRET");
const resendApiKey = defineSecret("RESEND_API_KEY");
const constantContactClientSecret = defineSecret("CONSTANT_CONTACT_CLIENT_SECRET");
const constantContactRefreshToken = defineSecret("CONSTANT_CONTACT_REFRESH_TOKEN");
const constantContactVendorListId = defineSecret("CONSTANT_CONTACT_VENDOR_LIST_ID");
const constantContactCoupleListId = defineSecret("CONSTANT_CONTACT_COUPLE_LIST_ID");
const CONSTANT_CONTACT_CLIENT_ID = "b5586c07-4edd-442e-af03-cba30ffa9f1a";
const FROM_EMAIL = "noreply@ourweddingdayhub.com";
const SITE_URL = "https://ourweddingdayhub.com";
const app = express();
app.use(cors({ origin: true }));
const promotionEnabled = () => process.env.DECEMBER_PROMOTION_ENABLED === "true";
const epochSeconds = () => Math.floor(Date.now() / 1000);
app.get("/december-promotion", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ active: promotionEnabled() && promotion.inWindow(epochSeconds()) });
});
app.get("/membership-health", (_req, res) => res.json({ version: "20261014-reconciliation-v1" }));
app.use((req, res, next) => {
  if (req.path === "/stripe-webhook") return express.raw({ type: "application/json" })(req, res, next);
  return express.json()(req, res, next);
});

exports.convertToWebP = onObjectFinalized({ memory: "512MiB", timeoutSeconds: 120 }, async (event) => {
  const filePath = event.data.name;
  const contentType = event.data.contentType;
  const bucket = getStorage().bucket(event.data.bucket);
  if (!contentType || !contentType.startsWith("image/")) return;
  if (contentType === "image/webp") return;
  if (filePath.includes("_webp") || filePath.includes("thumb_")) return;
  const vendorFolders = ["vendor-gallery-images", "vendor-profile-images", "vendor-logos", "vendor-gallery-videos", "boutique-product-images"];
  if (!vendorFolders.some((folder) => filePath.includes(folder))) return;
  const fileName = path.basename(filePath);
  const fileDir = path.dirname(filePath);
  const webpFileName = `${path.basename(fileName, path.extname(fileName))}.webp`;
  const webpFilePath = path.join(fileDir, webpFileName);
  const tempFilePath = path.join(os.tmpdir(), fileName);
  const tempWebpPath = path.join(os.tmpdir(), webpFileName);
  try {
    await bucket.file(filePath).download({ destination: tempFilePath });
    await sharp(tempFilePath).webp({ quality: 85 }).toFile(tempWebpPath);
    await bucket.upload(tempWebpPath, { destination: webpFilePath, metadata: { contentType: "image/webp", cacheControl: "public, max-age=31536000" } });
    await bucket.file(webpFilePath).makePublic();
    await bucket.file(filePath).makePublic();
    const webpUrl = `https://storage.googleapis.com/${event.data.bucket}/${webpFilePath}`;
    const originalUrl = `https://storage.googleapis.com/${event.data.bucket}/${filePath}`;
    await updateFirestoreImageUrl(originalUrl, webpUrl, filePath);
    await bucket.file(filePath).delete();
  } catch (err) {
    console.error(`WebP conversion error for ${filePath}:`, err);
  } finally {
    if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
    if (fs.existsSync(tempWebpPath)) fs.unlinkSync(tempWebpPath);
  }
});

async function updateFirestoreImageUrl(oldUrl, newUrl, filePath) {
  try {
    const parts = filePath.split("/");
    if (parts.length < 2) return;
    const uid = parts[1];
    const vendorRef = db.collection("vendors").doc(uid);
    const vendorSnap = await vendorRef.get();
    if (!vendorSnap.exists) return;
    const vendorData = vendorSnap.data();
    const updates = {};
    if (vendorData.coverImageUrl === oldUrl) updates.coverImageUrl = newUrl;
    if (vendorData.profileImageUrl === oldUrl) updates.profileImageUrl = newUrl;
    if (vendorData.logoUrl === oldUrl) updates.logoUrl = newUrl;
    if (Array.isArray(vendorData.images)) {
      const updatedImages = vendorData.images.map((url) => (url === oldUrl ? newUrl : url));
      if (JSON.stringify(updatedImages) !== JSON.stringify(vendorData.images)) {
        updates.images = updatedImages;
        if (!updates.coverImageUrl && vendorData.images[0] === oldUrl) updates.coverImageUrl = newUrl;
      }
    }
    if (Object.keys(updates).length) await vendorRef.update(updates);
  } catch (err) {
    console.error("Firestore URL update error:", err);
  }
}

async function getConstantContactAccessToken() {
  const tokenRef = db.collection("constantContact").doc("tokens");
  const tokenSnap = await tokenRef.get();
  const tokenData = tokenSnap.exists ? tokenSnap.data() : {};
  const now = Date.now();
  if (tokenData.accessToken && tokenData.expiresAt && tokenData.expiresAt > now + 5 * 60 * 1000) return tokenData.accessToken;
  const refreshToken = tokenData.refreshToken || constantContactRefreshToken.value();
  const basicAuth = Buffer.from(`${CONSTANT_CONTACT_CLIENT_ID}:${constantContactClientSecret.value()}`).toString("base64");
  const response = await fetch("https://authz.constantcontact.com/oauth2/default/v1/token", {
    method: "POST",
    headers: { Authorization: `Basic ${basicAuth}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken })
  });
  const data = await response.json();
  if (!response.ok) throw new Error("Could not refresh Constant Contact token.");
  await tokenRef.set({
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresAt: now + data.expires_in * 1000,
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  return data.access_token;
}

function getStripe() { return new Stripe(stripeSecret.value(), { timeout: 10000, maxNetworkRetries: 0 }); }

async function hasServerComplimentaryGrant(uid) {
  const user = await getAuth().getUser(uid);
  return hasVerifiedComplimentaryClaim(user);
}

app.post("/redeem-founding-invite", async (req, res) => {
  try {
    const decoded = await requireFirebaseUser(req);
    await requireVendorAccount(decoded.uid);
    const user = await getAuth().getUser(decoded.uid);
    if (!user.email || user.emailVerified !== true) {
      return res.status(403).json({ error: "Verify your email address before redeeming an invitation." });
    }
    const token = req.body && req.body.token;
    let inviteId;
    try { inviteId = invitationDocumentId(token, foundingInviteKey.value()); }
    catch (_) { return res.status(400).json({ error: "Invalid invitation." }); }
    const vendorRef = db.collection("vendors").doc(decoded.uid);
    const inviteRef = db.collection(INVITE_COLLECTION).doc(inviteId);
    const result = await db.runTransaction(async tx => {
      const [inviteSnap, vendorSnap] = await Promise.all([tx.get(inviteRef), tx.get(vendorRef)]);
      if (!vendorSnap.exists) throw Object.assign(new Error("Vendor account not found."), { status: 403 });
      const vendor = vendorSnap.data();
      if (vendor.accountStatus && vendor.accountStatus !== "active") {
        throw Object.assign(new Error("Account restricted."), { status: 403 });
      }
      if (!inviteSnap.exists) throw Object.assign(new Error("Invalid or expired invitation."), { status: 403 });
      const invite = inviteSnap.data();
      if (invite.redeemedBy === decoded.uid && isValidInviteRecord(invite, user.email)) return { granted: true };
      if (invite.redeemedBy || !isValidInviteRecord(invite, user.email)) {
        throw Object.assign(new Error("Invalid, expired or already used invitation."), { status: 403 });
      }
      tx.update(inviteRef, { redeemedBy: decoded.uid, redeemedAt: FieldValue.serverTimestamp() });
      return { granted: true };
    });
    // If a claim write fails, retrying the same redemption is safe.
    if (result.granted) {
      const latest = await getAuth().getUser(decoded.uid);
      await getAuth().setCustomUserClaims(decoded.uid, {
        ...(latest.customClaims || {}), [COMPLIMENTARY_CLAIM]: true
      });
      await vendorRef.set({ updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    }
    res.json({ access: true, source: "server_invitation" });
  } catch (error) {
    if (error.status === 401 || error.status === 403) return res.status(error.status).json({ error: error.message });
    console.error("Invitation redemption failed:", error);
    res.status(503).json({ error: "Invitation verification is temporarily unavailable. Please try again." });
  }
});

async function requireFirebaseUser(req) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) {
    const err = new Error("Sign in required.");
    err.status = 401;
    throw err;
  }
  try {
    return await getAuth().verifyIdToken(header.slice(7), true);
  } catch (error) {
    const err = new Error("Sign in required.");
    err.status = 401;
    throw err;
  }
}

async function findVendorUid({ uid, customerId, subscriptionId, email }) {
  if (uid) return uid;
  if (subscriptionId) {
    const snap = await db.collection("vendors").where("stripeSubscriptionId", "==", subscriptionId).limit(2).get();
    if (snap.size > 1) throw new Error("Ambiguous membership account.");
    if (!snap.empty) return snap.docs[0].id;
  }
  if (customerId) {
    const snap = await db.collection("vendors").where("stripeCustomerId", "==", customerId).limit(2).get();
    if (snap.size > 1) throw new Error("Ambiguous membership account.");
    if (!snap.empty) return snap.docs[0].id;
  }
  const normalisedEmail = String(email || "").trim().toLowerCase();
  if (normalisedEmail) {
    const vendorSnap = await db.collection("vendors").where("email", "==", normalisedEmail).limit(2).get();
    if (vendorSnap.size > 1) throw new Error("Ambiguous membership account.");
    if (!vendorSnap.empty) return vendorSnap.docs[0].id;
    const userSnap = await db.collection("users").where("email", "==", normalisedEmail).limit(2).get();
    if (userSnap.size > 1) throw new Error("Ambiguous membership account.");
    if (!userSnap.empty && userSnap.docs[0].data().role !== "vendor") return "";
    if (!userSnap.empty) return userSnap.docs[0].id;
  }
  return "";
}

async function requireVendorAccount(uid) {
  const [user, vendor] = await Promise.all([
    db.collection("users").doc(uid).get(), db.collection("vendors").doc(uid).get()
  ]);
  if (!user.exists || user.data().role !== "vendor" || !vendor.exists) {
    const error = new Error("A vendor account is required. Please contact support.");
    error.status = 403;
    throw error;
  }
}

async function findLiveSubscription(stripe, { customerId, email, uid }) {
  const customers = new Set(customerId ? [customerId] : []);
  const normalisedEmail = String(email || "").trim().toLowerCase();
  if (normalisedEmail) {
    for await (const customer of stripe.customers.list({ email: normalisedEmail, limit: 100 })) {
      if (!uidFromStripeObject(customer) || uidFromStripeObject(customer) === uid) customers.add(customer.id);
    }
  }
  const matches = [];
  for (const id of customers) {
    for await (const sub of stripe.subscriptions.list({ customer: id, status: "all", limit: 100 })) {
      if (uidFromStripeObject(sub) && uidFromStripeObject(sub) !== uid) continue;
      if (subscriptionGrantsAccess(sub.status) && membershipPlanFromSubscription(sub)) matches.push(sub);
    }
  }
  if (matches.length > 1) throw new Error("Multiple memberships found. Contact support before making another payment.");
  return matches[0] || null;
}

async function applyGrantFromSession(session, fallbackUid) {
  const uid = await findVendorUid({
    uid: uidFromStripeObject(session) || fallbackUid || "",
    customerId: stripeObjectId(session.customer),
    subscriptionId: stripeObjectId(session.subscription),
    email: customerEmailFromStripeObject(session)
  });
  if (!uid) throw new Error("Checkout session is missing vendor id.");
  await requireVendorAccount(uid);
  if (session.mode !== "subscription" || !sessionGrantsAccess(session)) throw new Error("Not a completed membership checkout.");
  let subscriptionStatus = "";
  let subscription;
  const subscriptionId = stripeObjectId(session.subscription);
  if (!subscriptionId) throw new Error("Membership subscription is missing.");
  if (subscriptionId) {
    try {
      const sub = subscription = await getStripe().subscriptions.retrieve(subscriptionId);
      if (!membershipPlanFromSubscription(sub)) throw new Error("Not an OWDH membership subscription.");
      subscriptionStatus = sub.status;
      session = { ...session, metadata: { ...session.metadata, plan: membershipPlanFromSubscription(sub) } };
    } catch (error) {
      throw new Error("Subscription verification unavailable. Please retry.");
    }
  }
  if (session.metadata?.promotion === promotion.CODE || subscription.metadata?.promotion === promotion.CODE) {
    return applyDecemberRegistration(uid, session, subscription);
  }
  if (!subscriptionGrantsAccess(subscriptionStatus)) {
    return { uid, access: false };
  }
  const vendorRef = db.collection("vendors").doc(uid);
  const vendorSnap = await vendorRef.get();
  const existingVendor = vendorSnap.exists ? vendorSnap.data() : {};
  const patch = grantMembershipPatch({
    existingTier: existingVendor.membershipTier || existingVendor.tier,
    customerId: stripeObjectId(session.customer),
    subscriptionId,
    sessionId: session.id,
    plan: session.metadata && session.metadata.plan,
    subscriptionStatus
  });
  patch.paidAt = FieldValue.serverTimestamp();
  patch.updatedAt = FieldValue.serverTimestamp();
  await db.collection("vendors").doc(uid).set(patch, { merge: true });
  return { uid, access: subscriptionGrantsAccess(subscriptionStatus) };
}

async function applyDecemberRegistration(uid, session, subscription) {
  const stripe = getStripe();
  const paidAt = await promotion.paidRegistration(stripe, session, subscription);
  const ref = db.collection("vendorDecemberRedemptions").doc(uid);
  const existing = (await ref.get()).data();
  if (existing?.subscriptionId && existing.subscriptionId !== subscription.id) {
    throw new Error("Vendor already has a December redemption.");
  }
  if (!promotion.acceptsPayment(session, paidAt)) {
    await ref.set({ status: "late_payment_review", sessionId: session.id, subscriptionId: subscription.id, paidAt }, { merge: true });
    if (subscription.status === "trialing" && !subscription.cancel_at_period_end) {
      await stripe.subscriptions.update(subscription.id, { cancel_at_period_end: true }, {
        idempotencyKey: `december-close:${session.id}`
      });
    }
    return { uid, access: false, paymentReview: true };
  }
  if (existing?.status === "redeemed") return { uid, access: subscriptionGrantsAccess(subscription.status), trialEndsAt: existing.trialEndsAt };
  if (subscription.status !== "trialing") return { uid, access: false };
  const trialEndsAt = promotion.trialEnd(paidAt);
  if (subscription.trial_end !== trialEndsAt) {
    await stripe.subscriptions.update(subscription.id, { trial_end: trialEndsAt, proration_behavior: "none" }, {
      idempotencyKey: `december-trial:${session.id}`
    });
  }
  const vendorRef = db.collection("vendors").doc(uid);
  await db.runTransaction(async tx => {
    const [redemption, vendor] = await Promise.all([tx.get(ref), tx.get(vendorRef)]);
    if (redemption.data()?.status === "redeemed") {
      if (redemption.data().subscriptionId !== subscription.id) throw new Error("Duplicate December redemption.");
      return;
    }
    if (!vendor.exists || (vendor.data()?.accountStatus && vendor.data().accountStatus !== "active")) {
      throw new Error("December registration account needs review.");
    }
    if (vendor.data().stripeSubscriptionId && vendor.data().stripeSubscriptionId !== subscription.id) {
      throw new Error("Vendor already has another membership.");
    }
    tx.set(ref, { status: "redeemed", sessionId: session.id, subscriptionId: subscription.id, paidAt, trialEndsAt });
    tx.set(vendorRef, {
      ...grantMembershipPatch({
        customerId: stripeObjectId(session.customer), subscriptionId: subscription.id,
        sessionId: session.id, plan: session.metadata.plan, subscriptionStatus: subscription.status
      }),
      paidAt: new Date(paidAt * 1000), updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });
  return { uid, access: true, trialEndsAt };
}

async function applySubscriptionUpdate(subscription, fallbackUid) {
  let email = customerEmailFromStripeObject(subscription);
  if (!email && subscription.customer) {
    try {
      const customerId = stripeObjectId(subscription.customer);
      if (customerId) {
        const customer = await getStripe().customers.retrieve(customerId);
        email = customerEmailFromStripeObject(customer);
      }
    } catch (error) {
      console.warn("Customer retrieve for subscription failed:", error.message);
    }
  }
  const uid = await findVendorUid({
    uid: uidFromStripeObject(subscription) || fallbackUid || "",
    customerId: stripeObjectId(subscription.customer),
    subscriptionId: subscription.id,
    email
  });
  if (!uid) return;
  await requireVendorAccount(uid);
  const vendorRef = db.collection("vendors").doc(uid);
  const vendorSnap = await vendorRef.get();
  const vendor = vendorSnap.exists ? vendorSnap.data() : {};
  if (await hasServerComplimentaryGrant(uid)) return;
  const plan = membershipPlanFromSubscription(subscription);
  if (!plan) return;
  const status = subscription.status;
  if (subscription.metadata?.promotion === promotion.CODE) {
    const redemption = (await db.collection("vendorDecemberRedemptions").doc(uid).get()).data();
    if (redemption?.status !== "redeemed" || redemption.subscriptionId !== subscription.id) return false;
  }
  // Late invoice notifications for an old cancelled subscription must not
  // revoke access granted by a newer replacement subscription. Apply this
  // safeguard centrally so it also covers invoice.paid webhook events.
  if (vendor.stripeSubscriptionId && vendor.stripeSubscriptionId !== subscription.id
      && (vendor.subscriptionActive === true || !subscriptionGrantsAccess(status))) return;
  const patch = subscriptionGrantsAccess(status)
    ? grantMembershipPatch({ customerId: stripeObjectId(subscription.customer), subscriptionId: subscription.id, plan, subscriptionStatus: status, existingTier: vendor.membershipTier || vendor.tier })
    : revokeMembershipPatch(status);
  patch.updatedAt = FieldValue.serverTimestamp();
  await vendorRef.set(patch, { merge: true });
  return true;
}

function checkoutResponse(session) {
  if (session.metadata?.promotion !== promotion.CODE) return { url: session.url };
  return {
    url: session.url,
    promotion: {
      upfrontCents: promotion.FEE,
      monthlyCents: Number(session.metadata.monthlyCents),
      provisionalTrialEnd: Number(session.metadata.trialEndsAt)
    }
  };
}

app.get("/vendor-measurement", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ available: measurementEnabled() });
});

app.post("/withdraw-vendor-measurement", async (req, res) => {
  try {
    const { uid } = await requireFirebaseUser(req);
    await requireVendorAccount(uid);
    await attribution.withdrawChoice(db, uid);
    res.json({ ok: true });
  } catch (error) {
    res.status([401,403].includes(error.status) ? error.status : 503).json({error:"Unable to confirm withdrawal."});
  }
});

async function saveMeasurementChoice(req, session, uid) {
  if (!measurementEnabled()) return;
  await attribution.recordChoice(db, req, session, uid, true);
}

app.post("/create-checkout-session", async (req, res) => {
  let lock;
  try {
    const decoded = await requireFirebaseUser(req);
    const uid = decoded.uid;
    await requireVendorAccount(uid);
    const plan = normalizePlan(req.body && req.body.plan);
    const planPriceId = resolvePlanPriceId(plan);
    if (!planPriceId) return res.status(400).json({ error: "Invalid plan selected." });
    const usePromotion = promotion.validateCode(req.body?.promotionCode, promotionEnabled(), epochSeconds());
    const lockRef = db.collection("vendorCheckoutAttempts").doc(uid);
    const owner = randomUUID();
    let previousAttempt = await db.runTransaction(async tx => {
      const attempt = (await tx.get(lockRef)).data();
      if (attempt?.leaseUntil > Date.now()) {
        throw promotion.promotionError("Your checkout is being prepared. Please wait a moment and try again.", 409);
      }
      tx.set(lockRef, { owner, leaseUntil: Date.now() + 120000 }, { merge: true });
      return attempt?.pending || null;
    });
    lock = { ref: lockRef, owner };
    const vendorRef = db.collection("vendors").doc(uid);
    const vendorSnap = await vendorRef.get();
    const vendor = vendorSnap.exists ? vendorSnap.data() : {};
    if (vendor.accountStatus && vendor.accountStatus !== "active") return res.status(403).json({ error: "This account is restricted. Please contact support." });
    if (await hasServerComplimentaryGrant(uid)) return res.status(409).json({ error: "Membership already active.", alreadyPaid: true });
    const stripe = getStripe();
    let existingSession = null;
    const email = String(decoded.email || vendor.email || "").trim().toLowerCase();
    const liveSub = await findLiveSubscription(stripe, { customerId: vendor.stripeCustomerId || "", email, uid });
    if (liveSub) {
      if (await applySubscriptionUpdate(liveSub, uid) === false) {
        throw promotion.promotionError("Your registration payment is being verified. Please contact support before paying again.", 409);
      }
      if (usePromotion) throw promotion.promotionError("This offer is available to new vendors only. No payment has been taken.", 403);
      return res.status(409).json({ error: "Membership already active.", alreadyPaid: true });
    }
    if ((await db.collection("vendorDecemberRedemptions").doc(uid).get()).exists) {
      throw promotion.promotionError("This account already has a December registration. Contact support before paying again.", 409);
    }
    const promoCustomer = usePromotion ? await promotion.eligibleCustomer(stripe, vendor, uid, email) : "";
    if (vendor.stripeCheckoutSessionId) {
      try {
        existingSession = await stripe.checkout.sessions.retrieve(vendor.stripeCheckoutSessionId);
        if (!sessionBelongsToVendor(existingSession, uid, vendor)) return res.status(403).json({ error: "Stored checkout does not belong to this account. Please contact support." });
        if (previousAttempt && existingSession.metadata?.checkoutAttempt === previousAttempt.idempotencyKey) {
          await lock.ref.set({ pending: null }, { merge: true });
          previousAttempt = null;
        }
        const existingPromo = existingSession.metadata?.promotion === promotion.CODE;
        if (existingPromo === usePromotion && canReuseCheckout(existingSession, plan)) {
          if (usePromotion && (existingSession.currency !== "aud" || existingSession.amount_total !== promotion.FEE)) {
            throw promotion.promotionError("The registration total needs verification. Contact support before paying.", 409);
          }
          // A previous choice must never be silently reused for a new attempt.
          await saveMeasurementChoice(req, existingSession, uid);
          return res.json(checkoutResponse(existingSession));
        }
        if (existingSession.status === "complete" && existingSession.payment_status === "unpaid") {
          throw promotion.promotionError("Your previous payment is pending. Please wait for confirmation before paying again.", 409);
        }
        if (existingSession.status === "open") {
          await stripe.checkout.sessions.expire(existingSession.id);
          existingSession = { ...existingSession, status: "expired" };
        }
        if (sessionGrantsAccess(existingSession)) {
          const grant = await applyGrantFromSession(existingSession, uid);
          if (grant.paymentReview) throw promotion.promotionError("Your registration payment needs review. Contact support before paying again.", 409);
          if (grant.access) return res.status(409).json({ error: "Membership already active.", alreadyPaid: true });
        }
      } catch (retrieveError) {
        // A Stripe outage must not start a second checkout or charge.
        if (retrieveError.code !== "resource_missing") throw retrieveError;
        existingSession = { status: "expired" };
      }
    }
    const attempt = nextCheckoutAttempt(vendor, existingSession);
    const idempotencyKey = checkoutIdempotencyKey(uid, plan, attempt);
    if (previousAttempt && (previousAttempt.idempotencyKey !== idempotencyKey || previousAttempt.usePromotion !== usePromotion)) {
      throw promotion.promotionError("A previous checkout could not be confirmed. Contact support before changing your payment.", 409);
    }
    let customerId = usePromotion ? promoCustomer : vendor.stripeCustomerId || "";
    if (!customerId && email && !usePromotion) {
      const existingCustomers = await stripe.customers.list({ email, limit: 1 });
      if (existingCustomers.data[0]) customerId = existingCustomers.data[0].id;
    }
    if (!customerId) {
      const customer = await stripe.customers.create({ email: email || undefined, metadata: { firebaseUid: uid } }, { idempotencyKey: customerIdempotencyKey(uid) });
      customerId = customer.id;
    }
    const [setupPrice, recurringPrice] = await Promise.all([
      stripe.prices.retrieve(PRICE_IDS.setup), stripe.prices.retrieve(planPriceId)
    ]);
    if (!checkoutPriceMatches("setup", setupPrice) || !checkoutPriceMatches(plan, recurringPrice)) {
      return res.status(503).json({ error: "The selected plan's price needs verification. Please contact support before paying." });
    }
    const now = epochSeconds();
    if (usePromotion) promotion.validateCode(promotion.CODE, promotionEnabled(), now);
    const timing = usePromotion ? promotion.checkoutTiming(now) : null;
    const pending = previousAttempt;
    if (pending && (pending.customerId !== customerId || pending.setupPriceId !== PRICE_IDS.setup || pending.planPriceId !== planPriceId
        || (pending.timing && pending.timing.expiresAt <= now + 30 * 60)
        || pending.createdAt < now - 23 * 3600)) {
      throw promotion.promotionError("A previous checkout could not be confirmed. Please contact support before making another payment.", 409);
    }
    const reservation = pending || {
      idempotencyKey, usePromotion, customerId, timing, createdAt: now, setupPriceId: PRICE_IDS.setup, planPriceId
    };
    if (!pending) await lock.ref.set({ pending: reservation }, { merge: true });
    const metadata = { firebaseUid: uid, plan, recurringPriceId: planPriceId, checkoutAttempt: idempotencyKey };
    const subscriptionMetadata = { firebaseUid: uid, plan };
    if (usePromotion) {
      metadata.promotion = subscriptionMetadata.promotion = promotion.CODE;
      metadata.promotionStartedAt = String(reservation.createdAt);
      metadata.trialEndsAt = String(reservation.timing.trialEndsAt);
      metadata.monthlyCents = String(recurringPrice.unit_amount);
    }
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      client_reference_id: uid,
      line_items: [{ price: PRICE_IDS.setup, quantity: 1 }, { price: planPriceId, quantity: 1 }],
      success_url: `${SITE_URL}/payment-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE_URL}/payment-required.html`,
      metadata,
      subscription_data: { metadata: subscriptionMetadata, ...(usePromotion && { trial_end: reservation.timing.trialEndsAt }) },
      ...(usePromotion ? {
        expires_at: reservation.timing.expiresAt,
        payment_method_types: ["card"],
        adaptive_pricing: { enabled: false },
        custom_text: { submit: { message: "Pay A$50 today. This offer applies to eligible checkouts started in December and paid before the checkout expires. Regular monthly billing starts automatically two calendar months after your successful registration payment." } }
      } : { allow_promotion_codes: true })
    }, { idempotencyKey });
    await vendorRef.set({
      membershipTier: plan,
      paymentStatus: "pending",
      stripeCustomerId: customerId,
      stripeCheckoutSessionId: session.id,
      stripeCheckoutAttempt: attempt,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    await lock.ref.set({ pending: null }, { merge: true });
    if (usePromotion && (session.currency !== "aud" || session.amount_total !== promotion.FEE)) {
      if (session.status === "open") await stripe.checkout.sessions.expire(session.id);
      throw promotion.promotionError("The registration total needs verification. Contact support before paying.", 409);
    }
    try { await saveMeasurementChoice(req, session, uid); }
    catch (_) { console.warn("Optional new checkout measurement unavailable"); }
    res.json(checkoutResponse(session));
  } catch (error) {
    if (error.promotionError || error.status === 401 || error.status === 403) {
      return res.status(error.status).json({ error: error.message, promotionError: Boolean(error.promotionError) });
    }
    console.error("Stripe session error:", error.type || error.name);
    res.status(503).json({ error: "Payment is not available right now. Please try again before making another payment." });
  } finally {
    if (lock) {
      try {
        await db.runTransaction(async tx => {
          if ((await tx.get(lock.ref)).data()?.owner === lock.owner) tx.set(lock.ref, { leaseUntil: 0 }, { merge: true });
        });
      } catch (error) {
        console.error("Checkout lease release failed:", error.name);
      }
    }
  }
});

app.post("/confirm-checkout", async (req, res) => {
  try {
    const decoded = await requireFirebaseUser(req);
    await requireVendorAccount(decoded.uid);
    const sessionId = req.body && req.body.sessionId;
    if (!sessionId || typeof sessionId !== "string" || !sessionId.startsWith("cs_")) return res.status(400).json({ error: "Missing checkout session." });
    const session = await getStripe().checkout.sessions.retrieve(sessionId);
    const vendorSnap = await db.collection("vendors").doc(decoded.uid).get();
    if (!sessionBelongsToVendor(session, decoded.uid, vendorSnap.exists ? vendorSnap.data() : {})) return res.status(403).json({ error: "This payment does not belong to your account." });
    if (!sessionGrantsAccess(session)) {
      return res.json({ access: false, status: session.status, payment_status: session.payment_status });
    }
    const result = await applyGrantFromSession(session, decoded.uid);
    res.json({
      access: result.access,
      verified: !result.paymentReview,
      // The new flow has one revenue source. No browser fallback after an opt-out.
      serverMeasurementMode: measurementEnabled(),
      ...(result.paymentReview && { payment_review: true }),
      ...(result.trialEndsAt && {
        promotion: { trialEndsAt: result.trialEndsAt, monthlyCents: Number(session.metadata.monthlyCents) }
      }),
      source: "checkout_session",
      session_id: session.id,
      payment_status: session.payment_status,
      amount_total: Number(session.amount_total || 0),
      currency: String(session.currency || "aud").toUpperCase(),
      plan: normalizePlan(session.metadata && session.metadata.plan)
    });
  } catch (error) {
    if (error.status === 401 || error.status === 403) return res.status(error.status).json({ error: error.message });
    console.error("confirm-checkout error:", error);
    res.status(500).json({ error: "Unable to confirm payment." });
  }
});

app.post("/verify-membership", async (req, res) => {
  try {
    const decoded = await requireFirebaseUser(req);
    await requireVendorAccount(decoded.uid);
    const vendorRef = db.collection("vendors").doc(decoded.uid);
    const vendorSnap = await vendorRef.get();
    const vendor = vendorSnap.exists ? vendorSnap.data() : {};
    if (vendor.accountStatus && vendor.accountStatus !== "active") return res.json({ access: false, status: vendor.accountStatus, source: "account" });
    if (await hasServerComplimentaryGrant(decoded.uid)) return res.json({ access: true, source: "complimentary", status: "complimentary" });
    const stripe = getStripe();
    const email = decoded.email || vendor.email || "";
    if (vendor.stripeSubscriptionId) {
      try {
        const subscription = await stripe.subscriptions.retrieve(vendor.stripeSubscriptionId);
        if (uidFromStripeObject(subscription) && uidFromStripeObject(subscription) !== decoded.uid) throw new Error("Membership account mismatch.");
        const applied = await applySubscriptionUpdate(subscription, decoded.uid);
        if (applied === false) return res.json({ access: false, status: "payment_review" });
        if (membershipPlanFromSubscription(subscription) && subscriptionGrantsAccess(subscription.status)) return res.json({ access: true, source: "subscription", status: subscription.status });
      } catch (retrieveError) {
        if (retrieveError.code !== "resource_missing") throw retrieveError;
      }
    }
    const liveSub = await findLiveSubscription(stripe, { customerId: vendor.stripeCustomerId || "", email, uid: decoded.uid });
    if (liveSub) {
      const applied = await applySubscriptionUpdate(liveSub, decoded.uid);
      return res.json({ access: applied !== false && subscriptionGrantsAccess(liveSub.status), source: "subscription", status: liveSub.status });
    }
    res.json({ access: false, source: "none", status: vendor.stripeSubscriptionStatus || vendor.paymentStatus || "unpaid" });
  } catch (error) {
    if (error.status === 401 || error.status === 403) return res.status(error.status).json({ error: error.message });
    console.error("verify-membership error:", error);
    res.status(503).json({ error: "Membership verification is temporarily unavailable. Please retry before making another payment." });
  }
});

app.post("/add-to-constant-contact", async (req, res) => {
  try {
    const { email, name, type } = req.body;
    if (!email || !type) return res.status(400).json({ error: "Missing email or account type." });
    let listId;
    if (type === "vendor") listId = constantContactVendorListId.value();
    else if (type === "couple") listId = constantContactCoupleListId.value();
    else return res.status(400).json({ error: "Invalid account type." });
    const accessToken = await getConstantContactAccessToken();
    const response = await fetch("https://api.cc.email/v3/contacts/sign_up_form", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email_address: { address: email, permission_to_send: "implicit" }, first_name: name || "", list_memberships: [listId] })
    });
    const data = await response.json();
    if (!response.ok) return res.status(400).json({ error: "Unable to add contact to Constant Contact.", details: data });
    res.json({ success: true, data });
  } catch (error) {
    console.error("Constant Contact function error:", error);
    res.status(500).json({ error: "Unable to add contact to Constant Contact." });
  }
});

app.post("/send-message-notification", async (req, res) => {
  try {
    const { conversationId, senderName, recipientEmail, recipientName, messageBody, recipientType } = req.body;
    if (!conversationId || !recipientEmail || !messageBody) return res.status(400).json({ error: "Missing required fields." });
    const convSnap = await db.collection("conversations").doc(conversationId).get();
    if (!convSnap.exists) return res.status(404).json({ error: "Conversation not found." });
    const conv = convSnap.data();
    const unreadCount = recipientType === "vendor" ? (conv.vendorUnread || 0) : (conv.coupleUnread || 0);
    if (unreadCount > 1) return res.json({ success: true, skipped: true });
    const dashboardLink = recipientType === "vendor" ? `${SITE_URL}/dashboard.html` : `${SITE_URL}/couple-dashboard.html`;
    const previewText = messageBody.length > 120 ? messageBody.slice(0, 120) + "..." : messageBody;
    const resend = new Resend(resendApiKey.value());
    const sent = await resend.emails.send({
      from: `Our Wedding Day Hub <${FROM_EMAIL}>`,
      to: recipientEmail,
      subject: `New message from ${senderName} on Our Wedding Day Hub`,
      html: `<p>Hi ${recipientName || "there"},</p><p>${senderName} sent you a message:</p><p>"${previewText}"</p><p><a href="${dashboardLink}">View Message</a></p>`
    });
    if (!sent || sent.error || !sent.data || !sent.data.id) throw new Error("Email delivery provider did not accept the message.");
    res.json({ success: true });
  } catch (error) {
    console.error("Message notification error:", error);
    res.status(500).json({ error: "Unable to send message notification." });
  }
});

app.post("/send-enquiry-notification", async (req, res) => {
  try {
    const { vendorEmail, vendorName, coupleName, coupleEmail, preferredDate, message } = req.body;
    if (!vendorEmail || !coupleName || !message) return res.status(400).json({ error: "Missing required fields." });
    const resend = new Resend(resendApiKey.value());
    const sent = await resend.emails.send({
      from: `Our Wedding Day Hub <${FROM_EMAIL}>`,
      to: vendorEmail,
      subject: `New booking enquiry from ${coupleName} on Our Wedding Day Hub`,
      html: `<p>Hi ${vendorName || "there"},</p><p>${coupleName} sent a booking enquiry${preferredDate ? ` for ${preferredDate}` : ""}.</p><p>"${message}"</p><p>Reply to <a href="mailto:${coupleEmail}">${coupleEmail}</a> or <a href="${SITE_URL}/dashboard.html">open your dashboard</a>.</p>`
    });
    if (!sent || sent.error || !sent.data || !sent.data.id) throw new Error("Email delivery provider did not accept the enquiry.");
    res.json({ success: true });
  } catch (error) {
    console.error("Enquiry notification error:", error);
    res.status(500).json({ error: "Unable to send enquiry notification." });
  }
});

async function beginStripeEvent(event) {
  const ref = db.collection("stripeEvents").doc(event.id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.exists ? snap.data() : null;
    const decision = stripeEventClaimDecision(existing);
    if (decision !== "claim") return decision;
    tx.set(ref, { status: "processing", type: event.type, startedAtMs: Date.now(), startedAt: FieldValue.serverTimestamp() }, { merge: true });
    return "claimed";
  });
}
async function markStripeEventProcessed(event) {
  await db.collection("stripeEvents").doc(event.id).set({ status: "processed", type: event.type, processedAt: FieldValue.serverTimestamp() }, { merge: true });
}
async function markStripeEventFailed(event) {
  await db.collection("stripeEvents").doc(event.id).set({ status: "failed", type: event.type, failedAt: FieldValue.serverTimestamp() }, { merge: true });
}
async function handleStripeEvent(event) {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const session = event.data.object;
      if (session.mode && session.mode !== "subscription") return;
      if (!sessionGrantsAccess(session) && session.payment_status !== "paid") return;
      await applyGrantFromSession(session, uidFromStripeObject(session));
      return;
    }
    case "invoice.paid": {
      const invoice = event.data.object;
      const subscriptionId = invoiceSubscriptionId(invoice);
      if (!subscriptionId) return;
      const stripe = getStripe();
      const subscription = await stripe.subscriptions.retrieve(subscriptionId);
      if (subscription.metadata?.promotion === promotion.CODE && invoice.billing_reason === "subscription_create") {
        const sessions = await stripe.checkout.sessions.list({ subscription: subscriptionId, limit: 2 });
        if (sessions.data.length !== 1) throw new Error("December registration checkout needs reconciliation.");
        await applyGrantFromSession(sessions.data[0], uidFromStripeObject(subscription));
      } else {
        await applySubscriptionUpdate(subscription);
      }
      return;
    }
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      // Stripe may deliver events out of order. Re-read the current object.
      const subscription = await getStripe().subscriptions.retrieve(event.data.object.id);
      const uid = await findVendorUid({ uid: uidFromStripeObject(subscription), customerId: stripeObjectId(subscription.customer), subscriptionId: subscription.id });
      if (uid && !subscriptionGrantsAccess(subscription.status)) {
        const snap = await db.collection("vendors").doc(uid).get();
        const vendor = snap.exists ? snap.data() : {};
        // A cancelled old subscription must not revoke its replacement.
        if (vendor.stripeSubscriptionId && vendor.stripeSubscriptionId !== subscription.id) return;
      }
      await applySubscriptionUpdate(subscription);
      return;
    }
    default:
      return;
  }
}
function constructStripeEvent(req) {
  const signature = req.headers["stripe-signature"];
  const rawBody = req.rawBody || req.body;
  if (!signature) throw new Error("Missing Stripe signature.");
  return getStripe().webhooks.constructEvent(rawBody, signature, stripeWebhookSecret.value());
}
async function processStripeWebhook(req, res) {
  if (req.method !== "POST") {
    res.status(405).send("Method Not Allowed");
    return;
  }
  let event;
  try {
    event = constructStripeEvent(req);
  } catch (error) {
    console.error("Stripe webhook signature failed:", error.message);
    res.status(400).send(`Webhook Error: ${error.message}`);
    return;
  }
  try {
    const claim = await beginStripeEvent(event);
    if (claim === "duplicate") {
      res.json({ received: true, duplicate: true });
      return;
    }
    if (claim === "in_progress") {
      res.status(500).json({ error: "Webhook already processing." });
      return;
    }
    await handleStripeEvent(event);
    await markStripeEventProcessed(event);
    res.json({ received: true });
  } catch (error) {
    console.error("Stripe webhook handler failed:", error);
    try { await markStripeEventFailed(event); } catch (markError) { console.error("Failed to mark Stripe event as failed:", markError); }
    res.status(500).json({ error: "Webhook handler failed." });
  }
}

app.post("/stripe-webhook", (req, res) => processStripeWebhook(req, res));

exports.api = onRequest({
  timeoutSeconds: 60,
  secrets: [stripeSecret, stripeWebhookSecret, foundingInviteKey, resendApiKey, constantContactClientSecret, constantContactRefreshToken, constantContactVendorListId, constantContactCoupleListId]
}, app);

exports.stripeWebhook = onRequest({
  secrets: [stripeSecret, stripeWebhookSecret]
}, (req, res) => processStripeWebhook(req, res));

// Deploy this independent trigger only after approval. No Meta request runs
// inside the payment webhook. The signed event has to be processed first.
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const metaToken = defineSecret("OWDH_META_CAPI_TOKEN");
exports.reportVendorSubscription = onDocumentWritten({
  document: "stripeEvents/{id}", retry: true, timeoutSeconds: 45,
  secrets: [stripeSecret, metaToken]
}, async event => {
  const after = event.data?.after.data();
  if (!measurementEnabled() || after?.status !== "processed" ||
      !attribution.eventTypes.has(after.type) || event.data.before.data()?.status === "processed") return;
  try {
    await attribution.processSubscription({db, stripe:getStripe(), eventId:event.params.id,
      token:metaToken.value(), enabled:true});
  } catch (_) {
    throw new Error("Vendor measurement not confirmed");
  }
});
