const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

const app = express();
app.use(cors({ origin: true }));
app.use(express.json());

// تهيئة Firebase عبر متغير البيئة (سنضعه في إعدادات Render)
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "{}");
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});
const db = admin.firestore();

// إعدادات زين كاش والنظام المالي
const CONFIG = {
  ZC_BASE: process.env.ZC_BASE || "https://REPLACE-WITH-ZAINCASH-BASE-URL",
  ZC_CLIENT_ID: process.env.ZAINCASH_CLIENT_ID || "",
  ZC_CLIENT_SECRET: process.env.ZAINCASH_CLIENT_SECRET || "",
  ZC_API_KEY: process.env.ZAINCASH_API_KEY || "",
  ZC_SCOPE: process.env.ZC_SCOPE || "payment:read payment:write",
  SERVICE_TYPE: process.env.SERVICE_TYPE || "SAREE_CAPTAIN_TOPUP",
  MAX_BALANCE: 15000,
  MIN_TOPUP: 1000,
  DEFAULT_COMMISSION: 0.15
};

const PAID_STATUSES = ["SUCCESS", "SUCCEEDED", "COMPLETED", "PAID"];

// مسار فحص حالة الخادم (مفيد لإبقاء الخادم نشطاً)
app.get("/", (req, res) => {
  res.json({ status: "Saree Finance Server is running" });
});

// الحصول على توكن زين كاش
async function getZainCashToken() {
  const res = await fetch(CONFIG.ZC_BASE + "/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: CONFIG.ZC_CLIENT_ID,
      client_secret: CONFIG.ZC_CLIENT_SECRET,
      scope: CONFIG.ZC_SCOPE
    })
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error("zc-oauth-failed");
  return data.access_token;
}

// 1) إنشاء عملية شحن عبر زين كاش
app.post("/createZainCashTopup", async (req, res) => {
  try {
    const { capId, phone, amount, returnUrl } = req.body || {};
    const amt = Math.floor(Number(amount));

    if (!/^cap_\d+$/.test(String(capId || ""))) return res.status(400).json({ error: "invalid-capId" });
    if (amt < CONFIG.MIN_TOPUP || amt > CONFIG.MAX_BALANCE) return res.status(400).json({ error: "invalid-amount" });

    const wSnap = await db.collection("wallets").doc(capId).get();
    const currentBal = wSnap.exists ? Number(wSnap.data().balance || 0) : 0;
    const maxAllowed = CONFIG.MAX_BALANCE - currentBal;

    if (amt > maxAllowed) {
      return res.status(400).json({ error: "exceeds-max-balance", maxAllowed });
    }

    const orderId = `topup_${capId}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const token = await getZainCashToken();

    const payload = {
      amount: amt,
      serviceType: CONFIG.SERVICE_TYPE,
      msisdn: String(phone || ""),
      orderId,
      redirectUrl: returnUrl || "",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60 * 30
    };

    const signedToken = jwt.sign(payload, CONFIG.ZC_API_KEY);
    const initRes = await fetch(CONFIG.ZC_BASE + "/transaction/init", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`
      },
      body: JSON.stringify({ token: signedToken, clientId: CONFIG.ZC_CLIENT_ID, lang: "ar" })
    });

    const initData = await initRes.json();
    if (!initRes.ok || !initData.id) throw new Error("zc-init-failed");

    await db.collection("topup_requests").doc(orderId).set({
      capId,
      phone: phone || "",
      amount: amt,
      zcTxId: initData.id,
      status: "pending",
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.json({
      orderId,
      txId: initData.id,
      payUrl: `${CONFIG.ZC_BASE}/transaction/pay?id=${initData.id}`
    });
  } catch (e) {
    console.error("Topup Init Error:", e);
    return res.status(500).json({ error: "server-error" });
  }
});

// 2) التحقق من الدفع وإضافة الرصيد لمحفظة الكابتن
app.all("/verifyZainCashTopup", async (req, res) => {
  try {
    const orderId = req.body?.orderId || req.query?.orderId;
    if (!orderId) return res.status(400).json({ error: "missing-orderId" });

    const reqRef = db.collection("topup_requests").doc(String(orderId));
    const reqSnap = await reqRef.get();
    if (!reqSnap.exists) return res.status(404).json({ error: "not-found" });

    const reqData = reqSnap.data();
    if (reqData.status === "completed") {
      return res.json({ status: "completed", alreadyProcessed: true });
    }

    const token = await getZainCashToken();
    const checkToken = jwt.sign(
      { id: reqData.zcTxId, msisdn: reqData.phone, iat: Math.floor(Date.now() / 1000) },
      CONFIG.ZC_API_KEY
    );

    const inqRes = await fetch(CONFIG.ZC_BASE + "/transaction/get", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
      body: JSON.stringify({ token: checkToken, clientId: CONFIG.ZC_CLIENT_ID })
    });

    const inqData = await inqRes.json();
    const txStatus = String(inqData.status || "").toUpperCase();

    if (!PAID_STATUSES.includes(txStatus)) {
      return res.json({ status: txStatus || "pending" });
    }

    await db.runTransaction(async (tx) => {
      const freshReq = await tx.get(reqRef);
      if (freshReq.data().status === "completed") return;

      const wRef = db.collection("wallets").doc(reqData.capId);
      const wSnap = await tx.get(wRef);
      const oldBal = wSnap.exists ? Number(wSnap.data().balance || 0) : 0;
      const newBal = oldBal + Number(reqData.amount);

      tx.set(wRef, { balance: newBal, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      tx.update(reqRef, { status: "completed", completedAt: admin.firestore.FieldValue.serverTimestamp() });
      tx.set(db.collection("wallet_transactions").doc(), {
        walletId: reqData.capId,
        type: "topup_zaincash",
        amount: Number(reqData.amount),
        balanceAfter: newBal,
        orderId,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    return res.json({ status: "completed" });
  } catch (e) {
    console.error("Verify Error:", e);
    return res.status(500).json({ error: "verify-failed" });
  }
});

// 3) دالة تسوية الرحلة (تُستدعى عند إنهاء الرحلة لحساب العمولة وتحديث المحفظة)
app.post("/settleRide", async (req, res) => {
  try {
    const { rideId } = req.body || {};
    if (!rideId) return res.status(400).json({ error: "missing-rideId" });

    const rideRef = db.collection("rides").doc(String(rideId));
    const settingsSnap = await db.collection("settings").doc("finance").get();
    const rate = settingsSnap.exists
      ? Number(settingsSnap.data().commissionRate || CONFIG.DEFAULT_COMMISSION)
      : CONFIG.DEFAULT_COMMISSION;

    let resultData = null;

    await db.runTransaction(async (tx) => {
      const rideSnap = await tx.get(rideRef);
      if (!rideSnap.exists) throw new Error("ride-not-found");

      const ride = rideSnap.data();
      if (ride.financeApplied) {
        resultData = { alreadyApplied: true, commissionAmount: ride.commissionAmount, captainNet: ride.captainNet };
        return;
      }
      if (!ride.captainId) throw new Error("no-captain");

      const fare = Number(ride.fare || 0);
      const commission = Math.round((fare * rate) / 50) * 50;
      const isWallet = ride.paymentMethod === "wallet";
      const netChange = isWallet ? (fare - commission) : (-commission);

      const capWalletRef = db.collection("wallets").doc(String(ride.captainId));
      const wSnap = await tx.get(capWalletRef);
      const oldBal = wSnap.exists ? Number(wSnap.data().balance || 0) : 0;
      const newBal = oldBal + netChange;

      tx.set(capWalletRef, { balance: newBal, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      tx.update(rideRef, {
        status: "completed",
        financeApplied: true,
        commissionAmount: commission,
        captainNet: netChange,
        completedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      tx.set(db.collection("wallet_transactions").doc(), {
        walletId: String(ride.captainId),
        type: isWallet ? "ride_wallet_earning" : "ride_cash_commission",
        amount: netChange,
        fare,
        commission,
        balanceAfter: newBal,
        rideId: String(rideId),
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      resultData = { success: true, commissionAmount: commission, captainNet: netChange, newBalance: newBal };
    });

    return res.json(resultData);
  } catch (e) {
    console.error("Settle Ride Error:", e);
    return res.status(500).json({ error: e.message || "settle-failed" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server listening on port ${PORT}`));
