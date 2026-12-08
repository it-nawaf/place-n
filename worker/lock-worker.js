// place.n door codes — Cloudflare Worker
// Makes a temporary door code for one lock (Tuya / Smart Life). A code works from the moment it is
// made until the same time one month later. Making a new code for a lock removes the older codes
// this page made for it, but only once the new one has reached the lock. Codes made in the app
// by hand (master codes, cleaners) are never touched: only codes named "pn-..." are ours.
//
// Settings (Cloudflare -> this Worker -> Settings -> Variables and Secrets), all of type Secret:
//   TUYA_ID      Access ID from the Tuya project
//   TUYA_SECRET  Access Secret from the Tuya project
//   ADMIN_KEY    the password the codes page asks for (yours)
//   WIFI_NAME, WIFI_PASS  optional: default Wi-Fi for the guest message (kept here, not in the public site)
// Binding (Settings -> Bindings): KV namespace named KV, to keep each apartment's own Wi-Fi set from the page.
//   STAFF_KEY    optional: a second password for staff, same rights; change it any time without touching yours
//
//   GET  /locks          -> {locks:[{id,name,online,codes:[...]}]}
//   POST /code {lock, code?, keep?} -> {code, from, to, state, removed}   (code: your own 6 digits; keep: leave other codes)
//   POST /delete {lock, id}         -> removes one code
//   POST /tidy {lock}    -> finishes removing older codes once a new code has reached the lock

const API = "https://openapi.tuyaeu.com";          // Central Europe data center
const ALLOWED = ["https://place-n.com", "https://www.place-n.com", "https://it-nawaf.github.io"];
const PREFIX = "pn-";                              // guest codes made here
const KEPT = "pk-";                                // codes made here that stay until deleted by hand
const LOCK_CATS = ["ms", "jtmspro", "jtmsbh", "mk", "videolock", "bxx", "gyms", "jtms", "ms_category"];

let TOKEN = null, TOKEN_EXP = 0;

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED.includes(origin) ? origin : ALLOWED[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Key",
      "Vary": "Origin",
    };
    const out = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!env.TUYA_ID || !env.TUYA_SECRET || !env.ADMIN_KEY) return out({ error: "setup", msg: "الإعدادات ناقصة في Cloudflare" }, 500);
    const given = request.headers.get("X-Key") || "";
    const okKey = same(given, env.ADMIN_KEY) || (!!env.STAFF_KEY && same(given, env.STAFF_KEY));
    if (!okKey) return out({ error: "key", msg: "كلمة المرور غير صحيحة" }, 401);

    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    try {
      if (request.method === "GET" && path === "/locks")
        return out({ locks: await listLocks(env), wifi: { name: env.WIFI_NAME || "", pass: env.WIFI_PASS || "" },
                     wifiByLock: await wifiAll(env), store: !!env.KV });
      if (request.method === "POST" && path === "/codes") {         // one lock's codes, for watching a code arrive
        const body = await request.json().catch(() => ({}));
        const lock = String(body.lock || "");
        if (!/^[a-z0-9]{10,40}$/i.test(lock)) return out({ error: "lock", msg: "قفل غير معروف" }, 400);
        return out({ codes: await allCodes(env, lock) });
      }
      if (request.method === "POST" && path === "/debug") {
        const body = await request.json().catch(() => ({}));
        const lock = String(body.lock || "");
        if (!/^[a-z0-9]{10,40}$/i.test(lock)) return out({ error: "lock", msg: "قفل غير معروف" }, 400);
        return out(await debugLock(env, lock));
      }
      if (request.method === "POST" && path === "/wifi") {
        if (!env.KV) return out({ error: "store", msg: "التخزين غير مربوط في Cloudflare (KV)" }, 500);
        const body = await request.json().catch(() => ({}));
        const lock = String(body.lock || "");
        if (!/^[a-z0-9]{10,40}$/i.test(lock)) return out({ error: "lock", msg: "قفل غير معروف" }, 400);
        const name = String(body.name || "").trim().slice(0, 64), pass = String(body.pass || "").trim().slice(0, 64);
        if (!name && !pass) await env.KV.delete("wifi:" + lock);
        else await env.KV.put("wifi:" + lock, JSON.stringify({ name, pass }));
        return out({ ok: true });
      }
      if (request.method === "POST" && (path === "/code" || path === "/tidy" || path === "/delete" || path === "/resend")) {
        const body = await request.json().catch(() => ({}));
        const lock = String(body.lock || "");
        if (!/^[a-z0-9]{10,40}$/i.test(lock)) return out({ error: "lock", msg: "قفل غير معروف" }, 400);
        const locks = await listLocks(env, false);
        const me = locks.find(l => l.id === lock);
        if (!me) return out({ error: "lock", msg: "القفل غير موجود في الحساب" }, 404);
        if (path === "/tidy") return out(await tidy(env, lock));
        if (path === "/delete") { const r = await removeOne(env, lock, body.id); return out(r, r.error ? 400 : 200); }
        if (path === "/resend") { const r = await resendCode(env, me, body.id); return out(r, r.error ? 400 : 200); }
        const custom = body.code ? String(body.code).trim() : "";
        const r = await newCode(env, me, custom, !!body.keep);
        return out(r, r.error ? 400 : 200);
      }
      return out({ error: "path" }, 404);
    } catch (e) {
      return out({ error: "tuya", msg: String(e.message || e) }, 502);
    }
  },
};

// ---------- what the page asks for ----------

async function listLocks(env, withCodes = true) {
  const r = await tuya(env, "GET", "/v1.0/iot-01/associated-users/devices?size=100");
  const all = (r.devices || r.list || r || []).filter(Boolean);
  let locks = all.filter(d => LOCK_CATS.includes(d.category) || /lock|قفل/i.test((d.product_name || "") + (d.category || "")));
  if (!locks.length) locks = all.filter(d => !/gateway|wg|网关/i.test((d.product_name || "") + (d.category || "")));
  locks = locks.map(d => ({ id: d.id, name: d.name || d.product_name || d.id, online: !!d.online, product: d.product_name || "", wifi: d.sub === false,
                           battery: batteryOf(d.status) }));
  // The device list does not always carry status: ask for it in one call for the locks that lack it.
  const need = locks.filter(l => !l.battery).map(l => l.id);
  if (withCodes && need.length) {
    try {
      const st = await tuya(env, "GET", `/v1.0/iot-03/devices/status?device_ids=${need.slice(0, 20).join(",")}`);
      (Array.isArray(st) ? st : []).forEach(x => { const l = locks.find(y => y.id === x.id); if (l) l.battery = batteryOf(x.status); });
    } catch (e) {}
  }
  if (withCodes) {
    await Promise.all(locks.map(async l => {
      try { l.codes = await allCodes(env, l.id); } catch (e) { l.codes = []; l.err = String(e.message || e); }
    }));
  }
  return locks.sort((a, b) => String(a.name).localeCompare(String(b.name), "ar", { numeric: true }));
}

// Every working temporary code on the lock. kind: "guest" = made here, replaced by the next guest code;
// "kept" = made here with "keep the others", never removed automatically; "other" = made in the app.
async function allCodes(env, lock) {
  const r = await tuya(env, "GET", `/v1.0/devices/${lock}/door-lock/temp-passwords?valid=true`);
  const list = Array.isArray(r) ? r : (r.list || []);
  return list
    .map(p => {
      const name = String(p.name || "");
      const kind = name.startsWith(PREFIX) ? "guest" : name.startsWith(KEPT) ? "kept" : "other";
      return { id: p.id, name, kind, code: (name.match(/^p[nk]-(\d{6,10})-/) || [])[1] || null,
               from: p.effective_time, to: p.invalid_time, phase: p.phase, state: phaseName(p.phase) };
    })
    .sort((a, b) => b.from - a.from);
}
const guestCodes = async (env, lock) => (await allCodes(env, lock)).filter(p => p.kind === "guest");

// phase: 1 = on its way to the lock, 2 = working, 3 = being frozen, 4 = frozen, 5 = being removed, ...
function phaseName(p) {
  return p === 2 ? "active" : p === 1 ? "sending" : p === 5 || p === 6 ? "removing" : "other";
}

async function newCode(env, lock, custom, keep, resend) {
  if (lock.wifi) return newCodeWifi(env, lock, custom, keep, resend);
  return newCodeGateway(env, lock, custom, keep, resend);
}

// Gateway (Bluetooth) locks: unchanged.
async function newCodeGateway(env, lock, custom, keep, resend) {
  const before = await allCodes(env, lock.id);
  if (custom) {
    if (!/^\d{6}$/.test(custom)) return { error: "code", msg: "الرمز لازم يكون ٦ أرقام" };
    if (!resend && before.some(p => p.code === custom)) return { error: "code", msg: "هذا الرمز موجود على القفل" };
  }
  const code = custom || pickCode(before);
  // The gateway sends a new code to the lock once; if the lock misses it (asleep, busy), Tuya never tries
  // again and the code stays "on its way" for good. So: wait ~20 s, and if it has not arrived, withdraw it
  // and send the same code again, up to 3 times.
  let newId = null, state = "sending", from = 0, to = 0;
  for (let attempt = 0; attempt < 3 && state !== "active"; attempt++) {
    if (newId) { try { await tuya(env, "DELETE", `/v1.0/devices/${lock.id}/door-lock/temp-passwords/${newId}`); } catch (e) {} }
    const now = Math.floor(Date.now() / 1000) - 60;         // a minute early, so it works right away
    from = now + 60; to = plusOneMonth(from);
    const ticket = await tuya(env, "POST", `/v1.0/devices/${lock.id}/door-lock/password-ticket`);
    const key = await ticketKey(ticket.ticket_key, env.TUYA_SECRET);
    const made = await tuya(env, "POST", `/v1.0/devices/${lock.id}/door-lock/temp-password`, {
      name: (keep ? KEPT : PREFIX) + code + "-" + stamp(from),   // pn-123456-1204-1640 (≤ 20): lets the page show the code later
      password: await encrypt(code, key),
      password_type: "ticket",
      ticket_id: ticket.ticket_id,
      effective_time: now,
      invalid_time: to,
      time_zone: "Asia/Riyadh",                            // as the Smart Life app sends it
    });
    newId = made.id; state = "sending";
    for (let i = 0; i < 7; i++) {
      await sleep(3000);
      const mine = (await allCodes(env, lock.id)).find(p => p.id === newId);
      if (mine) state = mine.state;
      if (state === "active") break;
    }
  }
  let removed = 0;
  if (state === "active" && !keep) removed = await removeOlder(env, lock.id, newId);
  return { code, id: newId, from, to, state, removed, keep: !!keep, lock: lock.name };
}

// Wi-Fi lock only (e.g. lock 13): takes 7-digit codes, queues commands until it wakes, so send once.
async function newCodeWifi(env, lock, custom, keep, resend) {
  const before = await allCodes(env, lock.id);
  if (custom) {
    if (!/^\d{6,10}$/.test(custom)) return { error: "code", msg: "الرمز لازم يكون من ٦ إلى ١٠ أرقام" };
    if (!resend && before.some(p => p.code === custom)) return { error: "code", msg: "هذا الرمز موجود على القفل" };
  }
  // Locks differ in code length (most take 6 digits, some Wi-Fi locks 7 or more). Use the length this lock
  // took last time; if Tuya answers "password length incorrect" (2314), try the next length and remember it.
  const known = env.KV ? parseInt(await env.KV.get("len:" + lock.id), 10) : NaN;
  const lengths = custom ? [custom.length] : [...new Set([known || 6, 6, 7, 8, 9, 10])];
  // A gateway (Bluetooth) lock may miss a code once, and Tuya never sends it again: wait ~20 s and resend,
  // up to 3 times. A Wi-Fi lock queues it until it wakes, so resending only adds noise: send once.
  const tries = lock.wifi ? 1 : 3;
  let code = null, newId = null, state = "sending", from = 0, to = 0;
  for (let attempt = 0; attempt < tries && state !== "active"; attempt++) {
    if (newId) { try { await tuya(env, "DELETE", `/v1.0/devices/${lock.id}/door-lock/temp-passwords/${newId}`); } catch (e) {} }
    const now = Math.floor(Date.now() / 1000) - 60;         // a minute early, so it works right away
    from = now + 60; to = plusOneMonth(from);
    let made = null, lastErr = null;
    for (const len of (code ? [code.length] : lengths)) {
      const c = custom || (code && code.length === len ? code : pickCodeLen(before, len));
      const ticket = await tuya(env, "POST", `/v1.0/devices/${lock.id}/door-lock/password-ticket`);
      const key = await ticketKey(ticket.ticket_key, env.TUYA_SECRET);
      try {
        made = await tuya(env, "POST", `/v1.0/devices/${lock.id}/door-lock/temp-password`, {
          name: (keep ? KEPT : PREFIX) + c + "-" + stampW(from),   // pn-123456-12041640: lets the page show the code later
          password: await encrypt(c, key),
          password_type: "ticket",
          ticket_id: ticket.ticket_id,
          effective_time: now,
          invalid_time: to,
          time_zone: "Asia/Riyadh",                          // as the Smart Life app sends it
        });
        code = c;
        if (env.KV && !custom && len !== known) await env.KV.put("len:" + lock.id, String(len));
        break;
      } catch (e) {
        lastErr = e;
        if (!/\(2314\)|length/i.test(String(e.message))) throw e;
      }
    }
    if (!made) throw custom ? new Error("هذا القفل ما يقبل رمز بهذا الطول، جرّب طول ثاني") : lastErr;
    newId = made.id; state = "sending";
    // The code exists from here on: a hiccup while checking on it must not be reported as "not created".
    for (let i = 0; i < 7; i++) {
      await sleep(3000);
      try {
        const mine = (await allCodes(env, lock.id)).find(p => p.id === newId);
        if (mine) state = mine.state;
      } catch (e) {}
      if (state === "active") break;
    }
  }
  let removed = 0;
  if (state === "active" && !keep) { try { removed = await removeOlder(env, lock.id, newId); } catch (e) {} }
  return { code, id: newId, from, to, state, removed, keep: !!keep, lock: lock.name, wifi: !!lock.wifi };
}

// A code stuck "on its way": withdraw it and send the same digits again.
async function resendCode(env, lock, id) {
  const p = (await allCodes(env, lock.id)).find(x => String(x.id) === String(id));
  if (!p || !p.code) return { error: "code", msg: "الرمز غير موجود" };
  try { await tuya(env, "DELETE", `/v1.0/devices/${lock.id}/door-lock/temp-passwords/${p.id}`); } catch (e) {}
  return newCode(env, lock, p.code, p.kind === "kept", true);
}

async function tidy(env, lock) {
  const codes = await guestCodes(env, lock);
  const newest = codes[0];
  if (!newest || newest.state !== "active") return { removed: 0, state: newest ? newest.state : "none" };
  return { removed: await removeOlder(env, lock, newest.id), state: "active" };
}

async function removeOlder(env, lock, keepId) {
  const codes = await guestCodes(env, lock);
  let n = 0;
  for (const p of codes) {
    if (p.id === keepId || p.state === "removing") continue;
    try { await tuya(env, "DELETE", `/v1.0/devices/${lock}/door-lock/temp-passwords/${p.id}`); n++; } catch (e) {}
  }
  return n;
}

async function removeOne(env, lock, id) {
  const p = (await allCodes(env, lock)).find(x => String(x.id) === String(id));
  if (!p) return { error: "code", msg: "الرمز غير موجود" };
  await tuya(env, "DELETE", `/v1.0/devices/${lock}/door-lock/temp-passwords/${p.id}`);
  return { removed: 1 };
}

// Wi-Fi saved per lock from the codes page (Cloudflare KV, binding name KV).
async function wifiAll(env) {
  if (!env.KV) return {};
  const outp = {};
  let cursor;
  do {
    const r = await env.KV.list({ prefix: "wifi:", cursor });
    await Promise.all(r.keys.map(async k => { try { outp[k.name.slice(5)] = JSON.parse(await env.KV.get(k.name)); } catch (e) {} }));
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  return outp;
}

// Battery from the lock's status. Locks report either a percentage or a level (high / medium / low / poweroff).
function batteryOf(status) {
  if (!Array.isArray(status)) return null;
  const get = c => (status.find(x => x.code === c) || {}).value;
  for (const c of ["residual_electricity", "battery_percentage", "va_battery", "battery_value", "battery"]) {
    const v = get(c);
    if (typeof v === "number" && v > 0 && v <= 100) return { pct: v, low: v <= 20 };   // 0 = not reported yet
  }
  const lv = get("battery_state") || get("battery_status");
  if (typeof lv === "string") return { level: lv, low: /low|poweroff/i.test(lv) };
  return null;
}

// Raw facts about one lock, for finding out why it misbehaves. Keys, IPs and account ids are left out.
async function debugLock(env, lock) {
  const drop = o => { if (!o || typeof o !== "object") return o;
    const c = { ...o }; ["local_key", "ip", "uid", "owner_id", "lat", "lon", "asset_id", "ip_address"].forEach(k => delete c[k]); return c; };
  const safe = async f => { try { return await f(); } catch (e) { return { error: String(e.message || e) }; } };
  const now = Math.floor(Date.now() / 1000);
  return {
    now,
    device: drop(await safe(() => tuya(env, "GET", `/v1.0/devices/${lock}`))),
    sub_of: await safe(async () => { const d = await tuya(env, "GET", `/v1.0/devices/${lock}`); return d && d.gateway_id ? drop(await tuya(env, "GET", `/v1.0/devices/${d.gateway_id}`)) : null; }),
    status: await safe(() => tuya(env, "GET", `/v1.0/devices/${lock}/status`)),
    temp_valid: await safe(() => tuya(env, "GET", `/v1.0/devices/${lock}/door-lock/temp-passwords?valid=true`)),
    temp_invalid: await safe(() => tuya(env, "GET", `/v1.0/devices/${lock}/door-lock/temp-passwords?valid=false`)),
    logs: await safe(() => tuya(env, "GET", `/v1.0/devices/${lock}/logs?end_time=${now * 1000}&size=30&start_time=${(now - 86400) * 1000}&type=7`)),
  };
}

// ---------- helpers ----------

function pickCode(existing) {
  const bad = c => /^(\d)\1+$/.test(c) || "0123456789".includes(c) || "9876543210".includes(c);
  let c;
  do {
    const b = crypto.getRandomValues(new Uint32Array(1))[0] % 900000 + 100000;
    c = String(b);
  } while (bad(c));
  return c;
}
function pickCodeLen(existing, len) {
  const bad = c => /^(\d)\1+$/.test(c) || "01234567890".includes(c) || "98765432109".includes(c);
  let c;
  do {
    const r = crypto.getRandomValues(new Uint32Array(len));
    c = String(1 + r[0] % 9) + [...r.slice(1)].map(x => x % 10).join("");
  } while (bad(c) || existing.some(p => p.code === c));
  return c;
}

// Same day and time next month in Riyadh (31 Jan -> 28/29 Feb).
function plusOneMonth(sec) {
  const off = 3 * 3600;
  const d = new Date((sec + off) * 1000);
  const y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
  const last = new Date(Date.UTC(y, m + 2, 0)).getUTCDate();
  const t = Date.UTC(y, m + 1, Math.min(day, last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
  return Math.floor(t / 1000) - off;
}

function stamp(sec) {
  const d = new Date((sec + 3 * 3600) * 1000);
  const p = n => String(n).padStart(2, "0");
  return `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
}
function stampW(sec) {
  const d = new Date((sec + 3 * 3600) * 1000);
  const p = n => String(n).padStart(2, "0");
  return `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function same(a, b) {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const unhex = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));

async function sha256(s) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(s))); }
async function hmac(secret, s) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, enc.encode(s))).toUpperCase();
}

// AES-ECB with Web Crypto: ECB of one block is CBC with a zero IV.
const ZERO = new Uint8Array(16);
async function aesKey(raw, use) { return crypto.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, [use]); }
async function ecbEncrypt(rawKey, data) {             // PKCS7, any length
  const k = await aesKey(rawKey, "encrypt");
  const padLen = 16 - (data.length % 16);
  const padded = new Uint8Array(data.length + padLen); padded.set(data); padded.fill(padLen, data.length);
  const out = new Uint8Array(padded.length);
  for (let i = 0; i < padded.length; i += 16) {
    const c = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: ZERO }, k, padded.slice(i, i + 16)));
    out.set(c.slice(0, 16), i);                         // drop the extra padding block CBC adds
  }
  return out;
}
async function ecbDecrypt(rawKey, data) {             // removes PKCS7
  const ek = await aesKey(rawKey, "encrypt"), dk = await aesKey(rawKey, "decrypt");
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 16) {
    const c = data.slice(i, i + 16);
    // Follow the block with E(pad ^ c) so CBC sees valid padding and gives back D(c).
    const x = new Uint8Array(16); for (let j = 0; j < 16; j++) x[j] = 16 ^ c[j];
    const tail = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: ZERO }, ek, x)).slice(0, 16);
    const two = new Uint8Array(32); two.set(c); two.set(tail, 16);
    out.set(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: ZERO }, dk, two)), i);
  }
  const pad = out[out.length - 1];
  return pad > 0 && pad <= 16 ? out.slice(0, out.length - pad) : out;
}

// Tuya: decrypt ticket_key with the Access Secret (AES-256-ECB); the result is the AES-128 key for the code.
async function ticketKey(ticketHex, secret) { return ecbDecrypt(enc.encode(secret), unhex(ticketHex)); }
async function encrypt(code, key) { return hex(await ecbEncrypt(key, enc.encode(code))).toUpperCase(); }

async function sign(env, method, path, body, token) {
  const t = String(Date.now()), nonce = crypto.randomUUID();
  const str = method + "\n" + (await sha256(body || "")) + "\n\n" + path;
  const s = await hmac(env.TUYA_SECRET, env.TUYA_ID + (token || "") + t + nonce + str);
  const h = { client_id: env.TUYA_ID, sign: s, t, nonce, sign_method: "HMAC-SHA256" };
  if (token) h.access_token = token;
  if (body) h["Content-Type"] = "application/json";
  return h;
}

async function getToken(env) {
  if (TOKEN && Date.now() < TOKEN_EXP) return TOKEN;
  const path = "/v1.0/token?grant_type=1";
  const r = await (await fetch(API + path, { headers: await sign(env, "GET", path, "", "") })).json();
  if (!r.success) throw new Error("token: " + (r.msg || r.code));
  TOKEN = r.result.access_token;
  TOKEN_EXP = Date.now() + (r.result.expire_time - 120) * 1000;
  return TOKEN;
}

async function tuya(env, method, path, bodyObj) {
  const body = bodyObj ? JSON.stringify(bodyObj) : "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(env);
    const r = await (await fetch(API + path, { method, headers: await sign(env, method, path, body, token), body: body || undefined })).json();
    if (r.success) return r.result;
    if ((r.code === 1010 || r.code === 1011) && attempt === 0) { TOKEN = null; continue; }   // token expired
    throw new Error((r.msg || "error") + " (" + r.code + ")");
  }
}

