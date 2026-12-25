// Only the public key crosses into the local Worker. No test provider in runtime code.
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const kid = "local-only";
export const client = "1234-local.apps.googleusercontent.com";
export const alice = "100000000000000000001";
export const bob = "100000000000000000002";
export const settings = {
  GOOGLE_CLIENT_ID: client, INVITED_GOOGLE_SUBS: JSON.stringify([alice, bob]),
  ORGANIZER_SESSION_SECRET: randomBytes(32).toString("hex"),
};
export function outboundService(request) {
  if (request.url !== "https://www.googleapis.com/oauth2/v3/certs" || request.method !== "GET") {
    return new Response(null, { status: 403 });
  }
  return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256" }] });
}
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
export function identity(sub = alice, overrides = {}) {
  const nonce = randomBytes(32).toString("hex");
  const claims = { sub, iss: "https://accounts.google.com", aud: client,
    exp: Math.floor(Date.now() / 1000) + 3600, nonce, ...overrides };
  const raw = encode({ kid, alg: "RS256" }) + "." + encode(claims);
  return { nonce, id_token: raw + "." + sign("sha256", Buffer.from(raw), privateKey).toString("base64url") };
}
