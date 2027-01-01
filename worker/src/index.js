import { buildDeclarativePayload, sendWebPush } from "./webpush.js";

const DEFAULT_HOURS = [18, 22];
const DEFAULT_TIMEZONE = "Asia/Shanghai";
const MAX_SYNCED_DAYS = 400;
const SUB_PREFIX = "sub:";
const SENT_PREFIX = "sent:";
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders
    }
  });
}

function getCorsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = env.ALLOWED_ORIGIN || "";
  const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
  const allowOrigin = origin && (origin === allowed || isLocal) ? origin : allowed || "*";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin"
  };
}

function isValidDeviceId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{12,64}$/.test(id);
}

function isValidToken(token) {
  return typeof token === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(token);
}

function isValidTimeZone(tz) {
  if (typeof tz !== "string" || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function sanitizeSubscription(sub) {
  if (!sub || typeof sub !== "object") return null;
  if (typeof sub.endpoint !== "string" || !sub.endpoint.startsWith("https://") || sub.endpoint.length > 2048) {
    return null;
  }
  let endpoint;
  try {
    endpoint = new URL(sub.endpoint);
  } catch {
    return null;
  }
  const host = endpoint.hostname;
  const knownProvider = host.endsWith(".push.apple.com") || host === "fcm.googleapis.com" ||
    host.endsWith(".push.services.mozilla.com") || host.endsWith(".notify.windows.com");
  if (!knownProvider || endpoint.username || endpoint.password || endpoint.port || endpoint.hash) return null;
  if (!sub.keys || typeof sub.keys.p256dh !== "string" || typeof sub.keys.auth !== "string" ||
      !/^[A-Za-z0-9_-]{87}=?$/.test(sub.keys.p256dh) || !/^[A-Za-z0-9_-]{22}(==)?$/.test(sub.keys.auth)) {
    return null;
  }
  return {
    endpoint: endpoint.href,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }
  };
}

function sanitizeDays(rawDays) {
  if (!Array.isArray(rawDays)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawDays) {
    if (!item || typeof item.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) continue;
    if (seen.has(item.date)) continue;
    seen.add(item.date);
    out.push({
      date: item.date,
      note: typeof item.note === "string" ? item.note.trim().slice(0, 60) : ""
    });
    if (out.length >= MAX_SYNCED_DAYS) break;
  }
  out.sort((a, b) => (a.date < b.date ? -1 : 1));
  return out;
}

function getVapidConfig(env) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) return null;
  return {
    publicKey: env.VAPID_PUBLIC_KEY.trim(),
    privateJwk: env.VAPID_PRIVATE_JWK.trim(),
    subject: (env.VAPID_SUBJECT || "mailto:rest-calendar@example.com").trim()
  };
}

// Compute local YYYY-MM-DD and integer hour [0..23] for an IANA timeZone
export function getLocalDateAndHour(nowDate, timeZone) {
  const tz = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIMEZONE;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23"
  }).formatToParts(nowDate);

  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const hour = Number(map.hour) % 24;
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    hour
  };
}

// Calendar-safe +1 day arithmetic without DST drift
export function addOneDay(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  const ny = next.getUTCFullYear();
  const nm = String(next.getUTCMonth() + 1).padStart(2, "0");
  const nd = String(next.getUTCDate()).padStart(2, "0");
  return `${ny}-${nm}-${nd}`;
}

export function buildReminderCopy(restDay) {
  const [y, m, d] = restDay.date.split("-").map(Number);
  const wd = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] || "";
  return { title: "明天休息", body: `${m}月${d}日 · ${wd}` };
}

async function handleSyncPut(request, env, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, cors);
  }

  if (!isValidDeviceId(body.deviceId) || !isValidToken(body.token)) {
    return jsonResponse({ error: "Invalid device credentials" }, 400, cors);
  }
  const subscription = sanitizeSubscription(body.subscription);
  if (!subscription) {
    return jsonResponse({ error: "Invalid push subscription" }, 400, cors);
  }

  const kvKey = SUB_PREFIX + body.deviceId;
  const existing = await env.SUBS.get(kvKey, "json");
  if (existing && existing.token !== body.token) {
    return jsonResponse({ error: "Unauthorized device token" }, 403, cors);
  }

  const timeZone = isValidTimeZone(body.timeZone) ? body.timeZone : DEFAULT_TIMEZONE;
  const days = sanitizeDays(body.days);
  const record = {
    deviceId: body.deviceId,
    token: body.token,
    enabled: body.enabled !== false,
    timeZone,
    hours: DEFAULT_HOURS,
    subscription,
    days,
    updatedAt: new Date().toISOString()
  };

  await env.SUBS.put(kvKey, JSON.stringify(record));
  return jsonResponse({ ok: true, count: days.length, timeZone, hours: DEFAULT_HOURS }, 200, cors);
}

async function handleSyncDelete(request, env, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, cors);
  }
  if (!isValidDeviceId(body.deviceId) || !isValidToken(body.token)) {
    return jsonResponse({ error: "Invalid device credentials" }, 400, cors);
  }
  const kvKey = SUB_PREFIX + body.deviceId;
  const existing = await env.SUBS.get(kvKey, "json");
  if (existing && existing.token !== body.token) {
    return jsonResponse({ error: "Unauthorized device token" }, 403, cors);
  }
  await env.SUBS.delete(kvKey);
  return jsonResponse({ ok: true }, 200, cors);
}

async function handleTestPush(request, env, cors, fetchFn) {
  const vapid = getVapidConfig(env);
  if (!vapid) {
    return jsonResponse({ error: "VAPID keys are not configured on Worker" }, 503, cors);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, cors);
  }
  if (!isValidDeviceId(body.deviceId) || !isValidToken(body.token)) {
    return jsonResponse({ error: "Invalid device credentials" }, 400, cors);
  }
  const kvKey = SUB_PREFIX + body.deviceId;
  const existing = await env.SUBS.get(kvKey, "json");
  if (!existing || existing.token !== body.token) {
    return jsonResponse({ error: "Subscription not found" }, 404, cors);
  }

  const payload = buildDeclarativePayload({
    title: "测试通知",
    body: "休息提醒已开启",
    navigate: env.APP_URL || "https://zhupoxixixi-lang.github.io/rest-calendar/",
    tag: "rest-calendar-test"
  });

  let result;
  try {
    result = await sendWebPush(existing.subscription, payload, vapid, fetchFn);
  } catch {
    return jsonResponse({ ok: false, error: "暂时无法连接推送服务，请稍后再试" }, 502, cors);
  }
  if (result.expired) {
    await env.SUBS.delete(kvKey);
  }
  return jsonResponse(result, result.ok ? 200 : 502, cors);
}

export async function runScheduledReminders(nowDate, env, fetchFn) {
  const vapid = getVapidConfig(env);
  if (!vapid) return { checked: 0, sent: 0, expired: 0, skippedNoVapid: true };

  const appUrl = env.APP_URL || "https://zhupoxixixi-lang.github.io/rest-calendar/";
  let cursor = undefined;
  let checked = 0;
  let sent = 0;
  let expired = 0;

  do {
    const listed = await env.SUBS.list({ prefix: SUB_PREFIX, cursor });
    for (const keyInfo of listed.keys) {
      checked++;
      const record = await env.SUBS.get(keyInfo.name, "json");
      if (!record || !record.enabled || !record.subscription || !Array.isArray(record.days)) continue;

      const local = getLocalDateAndHour(nowDate, record.timeZone);
      const hours = Array.isArray(record.hours) && record.hours.length ? record.hours : DEFAULT_HOURS;
      if (!hours.includes(local.hour)) continue;

      const tomorrow = addOneDay(local.date);
      const match = record.days.find((d) => d.date === tomorrow);
      if (!match) continue;

      const sentKey = `${SENT_PREFIX}${record.deviceId}:${tomorrow}:${local.hour}`;
      if (await env.SUBS.get(sentKey)) continue;

      const copy = buildReminderCopy(match);
      const payload = buildDeclarativePayload({
        title: copy.title,
        body: copy.body,
        navigate: appUrl,
        tag: `rest-${tomorrow}-${local.hour}`
      });

      // One unreachable device must not stop other scheduled reminders.
      let res;
      try {
        res = await sendWebPush(record.subscription, payload, vapid, fetchFn);
      } catch {
        console.warn("Reminder delivery failed for one subscription");
        continue;
      }
      if (res.ok) {
        sent++;
        await env.SUBS.put(sentKey, "1", { expirationTtl: 172800 });
      } else if (res.expired) {
        expired++;
        await env.SUBS.delete(keyInfo.name);
      }
    }
    cursor = listed.list_complete ? undefined : listed.cursor;
  } while (cursor);

  return { checked, sent, expired };
}

export function createWorkerHandler(fetchFn) {
  return {
    async fetch(request, env) {
      const cors = getCorsHeaders(request, env);
      const origin = request.headers.get("Origin");
      if (env.ALLOWED_ORIGIN && origin && origin !== env.ALLOWED_ORIGIN && origin !== new URL(request.url).origin) {
        return jsonResponse({ error: "Origin not allowed" }, 403, cors);
      }
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: cors });
      }

      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/api/config") {
        const vapid = getVapidConfig(env);
        return jsonResponse(
          {
            configured: Boolean(vapid),
            vapidPublicKey: vapid ? vapid.publicKey : "",
            hours: DEFAULT_HOURS
          },
          200,
          cors
        );
      }
      if (request.method === "PUT" && url.pathname === "/api/sync") {
        return handleSyncPut(request, env, cors);
      }
      if (request.method === "DELETE" && url.pathname === "/api/sync") {
        return handleSyncDelete(request, env, cors);
      }
      if (request.method === "POST" && url.pathname === "/api/test") {
        return handleTestPush(request, env, cors, fetchFn);
      }
      return jsonResponse({ error: "Not found" }, 404, cors);
    },

    async scheduled(event, env, ctx) {
      const nowDate = event && event.scheduledTime ? new Date(event.scheduledTime) : new Date();
      const job = runScheduledReminders(nowDate, env, fetchFn);
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(job);
      }
      return job;
    }
  };
}

export default createWorkerHandler((url, init) => fetch(url, init));
