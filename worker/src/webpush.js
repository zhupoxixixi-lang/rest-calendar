// Zero-dependency RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256) Web Push sender
// using the standard Web Crypto API (Cloudflare Workers & Node 20+ compatible).

const TE = new TextEncoder();

export function base64UrlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < arr.length; i++) {
    bin += String.fromCharCode(arr[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, dataBytes);
  return new Uint8Array(sig);
}

async function hkdfExtractAndExpand(salt, ikm, info, length) {
  const prk = await hmacSha256(salt, ikm);
  // Single block (length <= 32) covers all RFC 8291 / RFC 8188 derivations
  const t1 = await hmacSha256(prk, concatBytes(info, new Uint8Array([1])));
  return t1.slice(0, length);
}

export async function createVapidAuthHeader(endpoint, vapid) {
  const audience = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const headerB64 = base64UrlEncode(TE.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claimsB64 = base64UrlEncode(
    TE.encode(JSON.stringify({ aud: audience, exp, sub: vapid.subject }))
  );
  const unsigned = `${headerB64}.${claimsB64}`;

  const privateJwk = typeof vapid.privateJwk === "string"
    ? JSON.parse(vapid.privateJwk)
    : vapid.privateJwk;

  const signingKey = await crypto.subtle.importKey(
    "jwk",
    privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );

  // Web Crypto ECDSA returns IEEE P1363 raw (r || s, 64 bytes), which JWS ES256 requires
  const sigBuf = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKey,
    TE.encode(unsigned)
  );
  const jwt = `${unsigned}.${base64UrlEncode(new Uint8Array(sigBuf))}`;
  return `vapid t=${jwt}, k=${vapid.publicKey}`;
}

export async function encryptAes128Gcm(subscription, plaintextBytes) {
  const uaPublicBytes = base64UrlDecode(subscription.keys.p256dh);
  const authSecret = base64UrlDecode(subscription.keys.auth);

  if (uaPublicBytes.length !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error("Invalid subscription p256dh key");
  }
  if (authSecret.length !== 16) {
    throw new Error("Invalid subscription auth secret");
  }

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    uaPublicBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const asKeyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const asPublicBytes = new Uint8Array(
    await crypto.subtle.exportKey("raw", asKeyPair.publicKey)
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaPublicKey },
      asKeyPair.privateKey,
      256
    )
  );

  // RFC 8291 Section 3.3: IKM derivation
  const keyInfo = concatBytes(
    TE.encode("WebPush: info\0"),
    uaPublicBytes,
    asPublicBytes
  );
  const ikm = await hkdfExtractAndExpand(authSecret, sharedSecret, keyInfo, 32);

  // RFC 8188 Section 2.2: CEK and NONCE derivation
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdfExtractAndExpand(
    salt,
    ikm,
    TE.encode("Content-Encoding: aes128gcm\0"),
    16
  );
  const nonce = await hkdfExtractAndExpand(
    salt,
    ikm,
    TE.encode("Content-Encoding: nonce\0"),
    12
  );

  // Single final record: plaintext || 0x02 delimiter
  const paddedRecord = concatBytes(plaintextBytes, new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey(
    "raw",
    cek,
    { name: "AES-GCM" },
    false,
    ["encrypt"]
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      aesKey,
      paddedRecord
    )
  );

  // RFC 8188 header: salt(16) || rs(4, BE uint32) || idlen(1=65) || as_public(65)
  const recordSize = 4096;
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, recordSize, false);
  header[20] = 65;
  header.set(asPublicBytes, 21);

  return concatBytes(header, ciphertext);
}

// Declarative Web Push format (web_push: 8030) works natively on iOS 18.4+ / 26+
// without waking a Service Worker, and is also parsed cleanly by sw.js on older browsers.
export function buildDeclarativePayload({ title, body, navigate, tag }) {
  return {
    web_push: 8030,
    notification: {
      title,
      lang: "zh-CN",
      dir: "ltr",
      body,
      navigate,
      tag,
      silent: false
    }
  };
}

export async function buildPushRequest(subscription, payloadObj, vapid, ttlSeconds) {
  const plaintext = TE.encode(JSON.stringify(payloadObj));
  const [body, authorization] = await Promise.all([
    encryptAes128Gcm(subscription, plaintext),
    createVapidAuthHeader(subscription.endpoint, vapid)
  ]);

  return {
    url: subscription.endpoint,
    init: {
      method: "POST",
      // Workers with compatibility_date 2026-01-01 reject "error" before sending.
      // Treat any 3xx as failure without forwarding the push or its authorization.
      redirect: "manual",
      headers: {
        Authorization: authorization,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(ttlSeconds),
        Urgency: "high"
      },
      body
    }
  };
}

export async function sendWebPush(subscription, payloadObj, vapid, fetchFn) {
  const req = await buildPushRequest(subscription, payloadObj, vapid, 43200);
  const res = await fetchFn(req.url, req.init);
  if (res.ok) {
    return { ok: true, status: res.status, expired: false };
  }
  const detail = await res.text().catch(() => "");
  return {
    ok: false,
    status: res.status,
    expired: res.status === 404 || res.status === 410,
    detail: detail.slice(0, 200)
  };
}
