// iSpend
// deployed automatically from GitHub (.github/workflows/supabase.yml)
// iSpend: evening reminders (Supabase Edge Function "ispend-push").
// GET  ?vapid=1  -> the public key the phone subscribes with (the key pair is made on first use and kept in push_keys)
// POST ?test=1   -> a test push to the signed-in user
// POST ?paid     -> { token, amount, merchant, payments }: "נרשם ב-iSpend" to the owner of that Apple Pay key
// POST (every 15 minutes, from cron) -> at each person's chosen time (Israel time, 21:00 if not chosen), a reminder if nothing was added that day
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

async function keys() {
  const { data } = await sb.from("push_keys").select("public_key, private_key, cron_secret").eq("id", 1).maybeSingle();
  if (data) return data;
  const k = webpush.generateVAPIDKeys();
  await sb.from("push_keys").upsert({ id: 1, public_key: k.publicKey, private_key: k.privateKey });
  const again = await sb.from("push_keys").select("public_key, private_key, cron_secret").eq("id", 1).single();
  return again.data!;
}
function israelNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  const hour = +p.hour % 24, minute = +p.minute;
  return { day: `${p.year}-${p.month}-${p.day}`, hour, mins: hour * 60 + minute, sinceMidnight: new Date(Date.now() - (hour * 60 + minute) * 60000) };
}
// only real push services (Apple, Google, Mozilla, Microsoft) get a message
const PUSH_HOST = /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9.-]+\.notify\.windows\.com|[a-z0-9.-]+\.push\.apple\.com)\//;
// the Sunday that opened the week which just ended (Israel weeks run Sunday to Saturday)
function lastSunday(day: string) { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - d.getUTCDay() - 7); return d.toISOString().slice(0, 10); }
const shek = (v: number) => "₪" + Math.round(v).toLocaleString("en-US");
// the phone sends its own numbers when the site is open (total, the week before, top category and its amount, days with no spending);
// if they are not for last week, the message stays general
function weeklyMsg(s: { week_stats?: unknown }, ws: string) {
  const st = s.week_stats as Record<string, { ws?: string; total?: number; ptotal?: number; top?: string; topAmt?: number; free?: number }> | null;
  const w = st && [st.prev, st.cur].find(x => x && x.ws === ws);
  if (!w || typeof w.total !== "number") return { title: "השבוע שלך 📊", body: "הסיכום של השבוע שעבר מוכן. לחיצה פותחת אותו.", url: "./?week", tag: "ispend-week" };
  const t = w.total || 0, p = w.ptotal || 0, d = t - p;
  // "₪1,240 (14% פחות משבוע שעבר)"
  const pct = p > 0 ? Math.round(Math.abs(d) / p * 100) : 0;
  const cmp = p > 0 ? (pct < 3 ? " (בערך כמו שבוע שעבר)" : d < 0 ? ` (${pct}% פחות משבוע שעבר 👏)` : ` (${pct}% יותר משבוע שעבר)`) : "";
  const top = w.top ? `הכי הרבה: ${String(w.top).slice(0, 30)}${w.topAmt ? " " + shek(w.topAmt) : ""}.` : "";
  const free = typeof w.free === "number" && w.free > 0 ? (w.free === 1 ? "יום אחד בלי הוצאות ✨" : `${w.free} ימים בלי הוצאות ✨`) : "";
  return { title: "השבוע שלך 📊", body: [`הוצאת ${shek(t)}${cmp}.`, top, free].filter(Boolean).join(" "), url: "./?week", tag: "ispend-week" };
}
const MSG = { title: "🧾 תזכורת", body: "יש הוצאות/הכנסות חדשות להיום? לחץ להוספה", url: "./?add" };

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);
  const k = await keys();
  if (url.searchParams.has("vapid")) return json({ key: k.public_key });
  webpush.setVapidDetails("mailto:ispend@users.noreply.github.com", k.public_key, k.private_key);

  const send = async (s: { endpoint: string; sub: unknown }, msg: object) => {
    if (!PUSH_HOST.test(s.endpoint)) return false;
    try { await webpush.sendNotification(s.sub as any, JSON.stringify(msg)); return true; }
    catch (e) { const c = (e as { statusCode?: number }).statusCode; if (c === 404 || c === 410) await sb.from("push_subs").delete().eq("endpoint", s.endpoint); return false; }
  };

  // an Apple Pay payment was saved: tell that person's phones (the personal Apple Pay key says who)
  if (url.searchParams.has("paid")) {
    let b: { token?: string; amount?: unknown; merchant?: unknown; payments?: unknown; id?: unknown; cat?: unknown } = {};
    try { b = await req.json(); } catch (e) { return json({ error: "bad request" }, 400); }
    const token = String(b.token || "").replace(/\s/g, "");
    if (!/^[0-9a-f]{32,64}$/.test(token)) return json({ error: "key" }, 403);
    const { data: prof } = await sb.from("profiles").select("id, settings").eq("pay_token", token).maybeSingle();
    if (!prof) return json({ error: "key" }, 403);
    // at most 30 of these an hour per person, so a leaked key can't flood the phone
    { const hour = new Date().toISOString().slice(0, 13);
      const { data: use } = await sb.from("pay_push_usage").select("n").eq("user_id", prof.id).eq("hour", hour).maybeSingle();
      if ((use?.n || 0) >= 30) return json({ error: "too many" }, 429);
      await sb.from("pay_push_usage").upsert({ user_id: prof.id, hour, n: (use?.n || 0) + 1 }); }
    const amt = Math.abs(parseFloat(String(b.amount ?? "").replace(/[^\d.]/g, ""))) || 0;
    const m = String(b.merchant ?? "").replace(/[<>\n\r]/g, " ").trim().slice(0, 60) || "ללא שם";
    const n = Math.max(1, Math.min(36, parseInt(String(b.payments ?? "1"), 10) || 1));
    // the category: as it was saved, or the person's own rule for this business, or what the site learned about it
    let cat = String(b.cat ?? "").replace(/[<>\n\r]/g, " ").trim().slice(0, 40);
    if (!cat || cat === "לא מסווג") {
      const low = m.toLowerCase(), rules = Array.isArray(prof.settings) ? prof.settings as unknown[][] : [];
      const own = rules.find(r => Array.isArray(r) && String(r[11] || "").trim().toLowerCase() === low && String(r[13] || "").trim());
      if (own) cat = String(own[13]).trim();
      else {
        // the person's own categories (column A of their settings): a guess must be one of them
        const mine = new Set(rules.map(r => Array.isArray(r) ? String(r[0] || "").trim() : "").filter(Boolean));
        if (mine.size < 3) { // no categories kept here (a linked sheet): the ones their recent payments use
          const { data: recent } = await sb.from("tx").select("vals").eq("user_id", prof.id).order("created_at", { ascending: false }).limit(400);
          (recent || []).forEach(r => { const c = String(((r as { vals?: unknown[] }).vals || [])[4] || "").trim(); if (c) mine.add(c); }); }
        const ok = (c: string) => !!c && c !== "לא מסווג" && c !== "הכנסה" && (mine.size < 3 || mine.has(c));
        // what this same business got before in their own payments
        const { data: before } = await sb.from("tx").select("vals").eq("user_id", prof.id).eq("vals->>2", m).order("created_at", { ascending: false }).limit(20);
        const prev = (before || []).map(r => String(((r as { vals?: unknown[] }).vals || [])[4] || "").trim()).find(ok);
        if (prev) cat = prev;
        else {
          // the shared guess, only when this person has such a category (it may say "קניות" after they split it up)
          const key = low.replace(/[0-9*#_.,'"()\/\\|:;!?+\-]+/g, " ").replace(/\s+/g, " ").trim();
          const { data: hit } = key ? await sb.from("merchant_cache").select("cat").eq("raw_key", key).maybeSingle() : { data: null };
          if (hit && ok(String(hit.cat || "").trim())) cat = String(hit.cat).trim();
        }
      }
    }
    if (!cat) cat = "לא מסווג";
    const money = "₪" + amt.toLocaleString("en-US", { minimumFractionDigits: amt % 1 ? 2 : 0, maximumFractionDigits: 2 });
    const msg = { title: "תנועה חדשה! 💳", body: `${m} · ${money}${n > 1 ? ` · ${n} תשלומים` : ""}\nקטגוריה: ${cat}\nלחיצה פותחת את התנועה לעריכה`, url: "./?tx=" + (/^ap-\d{10,16}$/.test(String(b.id ?? "")) ? String(b.id) : ""), tag: "ispend-pay-" + Date.now() };
    const { data: subs } = await sb.from("push_subs").select("endpoint, sub").eq("user_id", prof.id);
    let sent = 0; for (const s of subs || []) if (await send(s, msg)) sent++;
    return json({ sent });
  }

  // a test from the settings: only to the person who asked
  if (url.searchParams.has("test")) {
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await sb.auth.getUser(token);
    if (!u?.user) return json({ error: "not signed in" }, 401);
    const { data: subs } = await sb.from("push_subs").select("endpoint, sub, week_stats").eq("user_id", u.user.id);
    const weekTest = url.searchParams.get("test") === "week";
    let sent = 0; for (const s of subs || []) if (await send(s, weekTest ? weeklyMsg(s as { week_stats?: unknown }, lastSunday(israelNow().day)) : { title: "iSpend 🔔", body: "ככה תיראה התזכורת של הערב.", url: "./?add", tag: "ispend-test" })) sent++;
    return json({ sent });
  }

  // the run every 15 minutes: only the database's own scheduler knows this secret
  if (!k.cron_secret || req.headers.get("x-ispend-cron") !== k.cron_secret) return json({ error: "forbidden" }, 403);
  // the run every 15 minutes: each phone at its own time, once a day (a time missed by more than two hours waits for tomorrow)
  const now = israelNow();
  const { data: subs } = await sb.from("push_subs").select("endpoint, sub, user_id, last_add, last_sent, remind_at, weekly, week_stats, week_sent");
  let sent = 0;
  // Sunday 08:30–10:30: last week in one notification
  const sunday = new Date(now.day + "T12:00:00Z").getUTCDay() === 0;
  if (sunday && now.mins >= 8 * 60 + 30 && now.mins <= 10 * 60 + 30) {
    const ws = lastSunday(now.day);
    for (const s of subs || []) {
      if (s.weekly === false || s.week_sent === now.day) continue;
      if (await send(s, weeklyMsg(s, ws))) { sent++; await sb.from("push_subs").update({ week_sent: now.day }).eq("endpoint", s.endpoint); }
    }
  }
  for (const s of subs || []) {
    const m = String(s.remind_at || "21:00").match(/^(\d{1,2}):(\d{2})/), at = m ? +m[1] * 60 + +m[2] : 21 * 60;
    if (now.mins < at || now.mins > at + 120) continue;
    if (s.last_sent === now.day || s.last_add === now.day) continue;
    // anything that reached the account today (Apple Pay included) counts as added
    const { count } = await sb.from("tx").select("id", { count: "exact", head: true }).eq("user_id", s.user_id).gte("created_at", now.sinceMidnight.toISOString());
    if (count) continue;
    if (await send(s, MSG)) { sent++; await sb.from("push_subs").update({ last_sent: now.day }).eq("endpoint", s.endpoint); }
  }
  return json({ sent });
});
