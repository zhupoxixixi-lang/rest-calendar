import test from "node:test";
import assert from "node:assert/strict";
import {
  base64UrlDecode,
  base64UrlEncode,
  buildDeclarativePayload,
  buildPushRequest,
  concatBytes
} from "../src/webpush.js";
import {
  addOneDay,
  createWorkerHandler,
  getLocalDateAndHour,
  runScheduledReminders
} from "../src/index.js";

const TE = new TextEncoder();
const TD = new TextDecoder();

// Independent RFC 8291 client-side decryptor to verify our encryptor byte-for-byte
async function decryptAes128Gcm(uaPrivateKey, uaPublicRaw, authSecret, encryptedBody) {
  const salt = encryptedBody.slice(0, 16);
  const rs = new DataView(encryptedBody.buffer, encryptedBody.byteOffset + 16, 4).getUint32(0, false);
  const idLen = encryptedBody[20];
  assert.equal(rs, 4096);
  assert.equal(idLen, 65);
  const asPublicRaw = encryptedBody.slice(21, 21 + idLen);
  const ciphertext = encryptedBody.slice(21 + idLen);

  const asPublicKey = await crypto.subtle.importKey(
    "raw",
    asPublicRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: asPublicKey }, uaPrivateKey, 256)
  );

  async function hmac(key, data) {
    const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
  }
  async function hkdf(saltBytes, ikmBytes, infoBytes, len) {
    const prk = await hmac(saltBytes, ikmBytes);
    return (await hmac(prk, concatBytes(infoBytes, new Uint8Array([1])))).slice(0, len);
  }

  const keyInfo = concatBytes(TE.encode("WebPush: info\0"), uaPublicRaw, asPublicRaw);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);
  const cek = await hkdf(salt, ikm, TE.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, TE.encode("Content-Encoding: nonce\0"), 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
  const decrypted = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, aesKey, ciphertext)
  );

  // Strip trailing 0x00 padding and final 0x02 delimiter
  let end = decrypted.length - 1;
  while (end >= 0 && decrypted[end] === 0) end--;
  assert.equal(decrypted[end], 2);
  return TD.decode(decrypted.slice(0, end));
}

async function createTestKeys() {
  const vapidPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const vapidPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", vapidPair.publicKey));
  const vapidPrivJwk = await crypto.subtle.exportKey("jwk", vapidPair.privateKey);

  const uaPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", uaPair.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));

  return {
    vapidPair,
    vapid: {
      publicKey: base64UrlEncode(vapidPubRaw),
      privateJwk: JSON.stringify(vapidPrivJwk),
      subject: "mailto:test@example.com"
    },
    uaPair,
    uaPubRaw,
    authSecret,
    subscription: {
      endpoint: "https://web.push.apple.com/QTestEndpoint123",
      keys: {
        p256dh: base64UrlEncode(uaPubRaw),
        auth: base64UrlEncode(authSecret)
      }
    }
  };
}

function createMemoryKV() {
  const map = new Map();
  return {
    async get(key, type) {
      if (!map.has(key)) return null;
      const v = map.get(key);
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(key, val) {
      map.set(key, String(val));
    },
    async delete(key) {
      map.delete(key);
    },
    async list({ prefix = "" } = {}) {
      const keys = [];
      for (const k of map.keys()) {
        if (k.startsWith(prefix)) keys.push({ name: k });
      }
      return { keys, list_complete: true };
    },
    _map: map
  };
}

test("RFC 8291 aes128gcm round-trip + RFC 8292 ES256 VAPID signature verification", async () => {
  const { vapidPair, vapid, uaPair, uaPubRaw, authSecret, subscription } = await createTestKeys();
  const payload = buildDeclarativePayload({
    title: "明天休息",
    body: "1月1日 · 周五 · 元旦",
    navigate: "https://zhupoxixixi-lang.github.io/rest-calendar/",
    tag: "rest-2027-01-01-18"
  });

  const req = await buildPushRequest(subscription, payload, vapid, 43200);
  assert.equal(req.init.headers["Content-Encoding"], "aes128gcm");
  assert.equal(req.init.headers["Content-Type"], "application/octet-stream");
  assert.equal(req.init.headers.Urgency, "high");

  // Verify ES256 VAPID JWT signature
  const authMatch = /^vapid t=([^,]+), k=(.+)$/.exec(req.init.headers.Authorization);
  assert.ok(authMatch, "Authorization header must follow RFC 8292 vapid scheme");
  assert.equal(authMatch[2], vapid.publicKey);
  const [hB64, cB64, sB64] = authMatch[1].split(".");
  const claims = JSON.parse(TD.decode(base64UrlDecode(cB64)));
  assert.equal(claims.aud, "https://web.push.apple.com");
  assert.equal(claims.sub, "mailto:test@example.com");

  const sigValid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    vapidPair.publicKey,
    base64UrlDecode(sB64),
    TE.encode(`${hB64}.${cB64}`)
  );
  assert.equal(sigValid, true, "VAPID JWT signature must verify");

  // Decrypt payload and verify Declarative Web Push JSON
  const decryptedText = await decryptAes128Gcm(uaPair.privateKey, uaPubRaw, authSecret, req.init.body);
  const parsed = JSON.parse(decryptedText);
  assert.equal(parsed.web_push, 8030);
  assert.equal(parsed.notification.title, "明天休息");
  assert.equal(parsed.notification.body, "1月1日 · 周五 · 元旦");
  assert.equal(parsed.notification.navigate, "https://zhupoxixixi-lang.github.io/rest-calendar/");
});

test("Timezone scheduling triggers at local 18:00 and 22:00, handles year rollover, dedups, and cleans 410", async () => {
  assert.equal(addOneDay("2026-12-31"), "2027-01-01");
  // 2026-12-31 10:00 UTC = 18:00 Asia/Shanghai = 19:00 Asia/Seoul
  assert.deepEqual(getLocalDateAndHour(new Date("2026-12-31T10:00:00Z"), "Asia/Shanghai"), {
    date: "2026-12-31",
    hour: 18
  });
  assert.deepEqual(getLocalDateAndHour(new Date("2026-12-31T10:00:00Z"), "Asia/Seoul"), {
    date: "2026-12-31",
    hour: 19
  });

  const keys = await createTestKeys();
  const kv = createMemoryKV();
  const env = {
    SUBS: kv,
    VAPID_PUBLIC_KEY: keys.vapid.publicKey,
    VAPID_PRIVATE_JWK: keys.vapid.privateJwk,
    VAPID_SUBJECT: keys.vapid.subject,
    ALLOWED_ORIGIN: "https://zhupoxixixi-lang.github.io",
    APP_URL: "https://zhupoxixixi-lang.github.io/rest-calendar/"
  };

  const sentCalls = [];
  let mockStatus = 201;
  const mockFetch = async (url, init) => {
    sentCalls.push({ url, init });
    return new Response("", { status: mockStatus });
  };
  const worker = createWorkerHandler(mockFetch);

  // Sync device in Asia/Shanghai with rest day on 2027-01-01
  const syncRes = await worker.fetch(
    new Request("https://worker.example/api/sync", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: "https://zhupoxixixi-lang.github.io" },
      body: JSON.stringify({
        deviceId: "dev_test_000001",
        token: "tok_secret_1234567890",
        enabled: true,
        timeZone: "Asia/Shanghai",
        subscription: keys.subscription,
        days: [{ date: "2027-01-01", note: "元旦休息" }]
      })
    }),
    env
  );
  assert.equal(syncRes.status, 200);

  // At 17:00 CST (09:00 UTC): should NOT send
  let r = await runScheduledReminders(new Date("2026-12-31T09:00:00Z"), env, mockFetch);
  assert.equal(r.sent, 0);

  // At 18:00 CST (10:00 UTC): SHOULD send once
  r = await runScheduledReminders(new Date("2026-12-31T10:00:00Z"), env, mockFetch);
  assert.equal(r.sent, 1);
  assert.equal(sentCalls.length, 1);

  // Re-running 18:00 CST tick must deduplicate
  r = await runScheduledReminders(new Date("2026-12-31T10:05:00Z"), env, mockFetch);
  assert.equal(r.sent, 0);

  // At 22:00 CST (14:00 UTC): SHOULD send second reminder
  r = await runScheduledReminders(new Date("2026-12-31T14:00:00Z"), env, mockFetch);
  assert.equal(r.sent, 1);
  assert.equal(sentCalls.length, 2);

  // Both reminders show only the date and weekday on the lock screen.
  for (const call of sentCalls) {
    const message = JSON.parse(
      await decryptAes128Gcm(keys.uaPair.privateKey, keys.uaPubRaw, keys.authSecret, call.init.body)
    );
    assert.equal(message.notification.title, "明天休息");
    assert.equal(message.notification.body, "1月1日 · 周五");
  }

  // Test 410 Gone auto-cleanup on /api/test
  mockStatus = 410;
  const testRes = await worker.fetch(
    new Request("https://worker.example/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "dev_test_000001", token: "tok_secret_1234567890" })
    }),
    env
  );
  assert.equal(testRes.status, 502);
  assert.equal(await kv.get("sub:dev_test_000001"), null, "Expired 410 subscription must be removed");
});

test("New site syncs, tests a notification, and cancels it without accessing a real device", async () => {
  const origin = "https://rest.jeong.top";
  const keys = await createTestKeys();
  const env = {
    SUBS: createMemoryKV(), ALLOWED_ORIGIN: origin, APP_URL: origin + "/",
    VAPID_PUBLIC_KEY: keys.vapid.publicKey, VAPID_PRIVATE_JWK: keys.vapid.privateJwk
  };
  const calls = [];
  const send = async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 201 });
  };
  const worker = createWorkerHandler(send);
  const credentials = { deviceId: "test_device_2027", token: "test_token_2027_calendar" };
  const sync = { ...credentials, subscription: keys.subscription, timeZone: "Asia/Seoul", days: [{date:"2027-01-01"}] };
  const request = (method, path, body, source = origin) => worker.fetch(new Request(origin + "/api/" + path, {
    method, headers: { Origin: source, "Content-Type": "application/json" }, body: JSON.stringify(body)
  }), env);
  const config = await (await request("GET", "config")).json();
  assert.deepEqual(config.hours, [18, 22]);
  assert.equal(config.configured, true);
  assert.equal((await request("PUT", "sync", sync, "https://other.example")).status, 403);
  const invalid = { ...keys.subscription, endpoint: "https://other.example/push" };
  assert.equal((await request("PUT", "sync", { ...sync, subscription: invalid })).status, 400);
  assert.equal((await request("PUT", "sync", sync)).status, 200);
  assert.equal((await request("POST", "test", credentials)).status, 200);
  const message = JSON.parse(await decryptAes128Gcm(keys.uaPair.privateKey, keys.uaPubRaw, keys.authSecret, calls[0].init.body));
  assert.equal(message.notification.navigate, env.APP_URL);
  assert.equal(message.notification.title, "测试通知");
  assert.equal(message.notification.body, "休息提醒已开启");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal((await runScheduledReminders(new Date("2026-12-31T09:00:00Z"), env, send)).sent, 1);
  assert.equal((await request("PUT", "sync", { ...sync, days: [] })).status, 200);
  assert.equal((await runScheduledReminders(new Date("2026-12-31T13:00:00Z"), env, send)).sent, 0);
  // A manual test targets just the requesting device, even with no selected days.
  assert.equal((await request("POST", "test", { ...credentials, token: "invalid_test_token" })).status, 404);
  assert.equal(calls.length, 2);
  assert.equal((await request("POST", "test", credentials)).status, 200);
  assert.equal(calls.length, 3);
  assert.equal((await request("DELETE", "sync", credentials)).status, 200);
  assert.equal((await request("POST", "test", credentials)).status, 404);
  assert.equal(calls.length, 3);
});
