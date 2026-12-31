// Generates a P-256 VAPID key pair for Cloudflare Workers Web Push.
// Run: node worker/tools/generate-vapid.mjs

import { base64UrlEncode } from "../src/webpush.js";

const keyPair = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"]
);

const rawPublic = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
const publicKeyB64 = base64UrlEncode(rawPublic);

console.log("=== VAPID Keys Generated (save private JWK safely, never commit it!) ===\n");
console.log("VAPID_PUBLIC_KEY:");
console.log(publicKeyB64);
console.log("\nVAPID_PRIVATE_JWK:");
console.log(JSON.stringify(privateJwk));
console.log("\n=== Next commands (inside worker/ directory) ===");
console.log("npx wrangler secret put VAPID_PUBLIC_KEY");
console.log("npx wrangler secret put VAPID_PRIVATE_JWK");
