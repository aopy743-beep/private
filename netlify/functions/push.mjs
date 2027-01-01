// خادم إشعارات سريع
const HEAD = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type", "content-type": "application/json" };
const EVENTS = {
  ride_new: ["pending", "alive", "🚖 طلب جديد", "افتح التطبيق لقبول الطلب"],
  ride_accepted: ["accepted", "acceptedAt", "✅ قبل الكابتن طلبك", "الكابتن في الطريق إليك"],
  ride_arrived: [null, "arrivedAt", "📍 وصل الكابتن", "الكابتن بانتظارك"],
  ride_started: [null, "startedAt", "🛣️ بدأت رحلتك", "رحلة سعيدة"],
  ride_completed: ["completed", "completedAt", "✅ اكتملت رحلتك", "قيّم الكابتن"],
  ride_cancelled: ["cancelled", "cancelledAt", "❌ أُلغيت الرحلة", "ألغى الزبون الطلب"]
};
let cached = null;

const b64 = (d) => btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = (o) => b64(new TextEncoder().encode(JSON.stringify(o)));

// يقرأ المفتاح حتى لو فقد الأقواس أو علامات التنصيص حول أسماء الحقول
function readAccount(raw) {
  const pick = (name) => {
    const m = String(raw || "").match(new RegExp(name + '"?\\s*:\\s*"([^"]+)"'));
    if (!m) throw new Error("missing " + name);
    return m[1];
  };
  return { project_id: pick("project_id"), client_email: pick("client_email"), private_key: pick("private_key").replace(/\\n/g, "\n") };
}

async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.exp > now + 60) return cached.token;
  const body = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({
    iss: sa.client_email, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
    scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging"
  });
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: body + "." + b64(sig) })
  });
  const j = await res.json();
  if (!j.access_token) throw new Error("auth");
  cached = { token: j.access_token, exp: now + 3600 };
  return cached.token;
}

const val = (f) => !f ? null : f.integerValue !== undefined ? Number(f.integerValue) : f.stringValue ?? f.booleanValue ?? f.doubleValue ?? null;
const plain = (doc) => Object.fromEntries(Object.entries((doc && doc.fields) || {}).map(([k, v]) => [k, val(v)]));

export default async (request) => {
    if (request.method === "OPTIONS") return new Response(null, { headers: HEAD });
    const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: HEAD });
    // فحص مؤقت: ?test يرسل تنبيهاً تجريبياً ويعرض رد Google دون كشف الرموز
    if (request.method === "GET" && new URL(request.url).searchParams.has("test")) {
      try {
        const sa = readAccount(process.env.SERVICE_ACCOUNT);
        const auth = { Authorization: "Bearer " + (await accessToken(sa)) };
        const r = await fetch(`https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/push_tokens?pageSize=10`, { headers: auth });
        if (!r.ok) return reply({ firestore: r.status });
        const results = [];
        for (const d of (await r.json()).documents || []) {
          const t = plain(d);
          // مهلة 8 ثوانٍ لفتح التطبيق: ?test&wait
          if (!results.length && new URL(request.url).searchParams.has("wait")) await new Promise((ok) => setTimeout(ok, 8000));
          const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
            method: "POST", headers: { ...auth, "content-type": "application/json" },
            body: JSON.stringify({ message: { token: t.token, notification: { title: "تجربة سريع", body: "الإشعارات تعمل" },
              android: { priority: "high", notification: { sound: "default", channel_id: "saree" } } } })
          });
          const j = await res.json().catch(() => ({}));
          results.push({ who: d.name.split("/").pop().startsWith("cap_") ? "captain" : "customer", on: t.on, status: res.status, minutesAgo: t.ts ? Math.round((Date.now() - t.ts) / 60000) : null,
            error: j.error ? j.error.status + ": " + String(j.error.message).slice(0, 140) : "" });
        }
        return reply({ results });
      } catch (e) { return reply({ error: "test failed" }, 500); }
    }
    if (request.method !== "POST") {
      // فحص المفتاح دون كشفه
      let key = false;
      let why = "";
      try { await accessToken(readAccount(process.env.SERVICE_ACCOUNT)); key = true; }
      catch (e) { why = /^(missing \w+|auth)$/.test(e.message) ? e.message : "bad private_key"; }
      return reply({ ok: true, key, why });
    }
    try {
      const { event, id, after } = await request.json();
      const ev = EVENTS[event];
      if (!ev || !/^[A-Za-z0-9_-]{6,40}$/.test(id || "")) return reply({ error: "bad" }, 400);
      const sa = readAccount(process.env.SERVICE_ACCOUNT);
      const auth = { Authorization: "Bearer " + (await accessToken(sa)) };
      const db = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
      const get = async (path) => { const r = await fetch(db + path, { headers: auth }); return r.ok ? r.json() : null; };
      const send = (token) => fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
        method: "POST", headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ message: { token, notification: { title: ev[2], body: ev[3] },
          android: { priority: "high", notification: { sound: "default", tag: id + event, channel_id: "saree" } } } })
      });

      // نتأكد من الرحلة نفسها: الحالة صحيحة والحدث حديث
      const ride = plain(await get("/rides/" + id));
      if ((ev[0] && ride.status !== ev[0]) || !ride[ev[1]] || Date.now() - ride[ev[1]] > 5 * 60000) return reply({ skipped: true });

      if (event === "ride_new") {
        // 40 كابتن في كل طلب (حد الخطة المجانية)
        const page = await get("/push_tokens?pageSize=40" + (after ? "&pageToken=" + encodeURIComponent(after) : ""));
        const list = ((page && page.documents) || [])
          .filter((d) => d.name.split("/").pop().startsWith("cap_"))
          .map(plain).filter((t) => t.on && t.token);
        await Promise.all(list.map((t) => send(t.token)));
        return reply({ sent: list.length, next: (page && page.nextPageToken) || null });
      }

      const target = event === "ride_cancelled" ? ride.captainId : ride.customerCid;
      if (!target) return reply({ skipped: true });
      const t = plain(await get("/push_tokens/" + encodeURIComponent(target)));
      if (!t.token) return reply({ sent: 0 });
      await send(t.token);
      return reply({ sent: 1 });
    } catch (e) {
      return reply({ error: "server" }, 500);
    }
};
