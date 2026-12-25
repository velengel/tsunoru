import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { APP_ORIGIN, STAGING_TOKEN, request } from "./fixtures.mjs";
import { alice, bob, identity } from "./identity.mjs";

const session = "/api/organizer/session";
const post = { method: "POST", origin: APP_ORIGIN };

export async function login(fixture, payload = identity()) {
  const reply = await request(fixture, session, { ...post, payload, status: 200 });
  const attributes = reply.headers.get("set-cookie");
  assert(attributes?.startsWith("__Host-tsunoru_organizer=v2."));
  const cookie = attributes.split(";")[0];
  const status = await request(fixture, session, { headers: { cookie }, status: 200 });
  assert.equal(status.json.authenticated, true);
  for (const attribute of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=43200"]) {
    assert(attributes.includes(attribute));
  }
  assert(!/Domain=/i.test(attributes));
  assert(![alice, bob, payload.id_token].some(value => (cookie + status.text + reply.text).includes(value)));
  assert.match(status.json.storage_scope, /^[a-f0-9]{64}$/);
  return { cookie, "x-creation-scope": status.json.storage_scope };
}

export async function verifyStagingSession(pool) {
  const fixture = await pool.create();
  const token = identity();
  const owner = await login(fixture, token);
  const config = await request(fixture, "/api/organizer/config", { status: 200 });
  assert.deepEqual(Object.keys(config.json), ["client_id"]);
  await request(fixture, session, { ...post, payload: token, status: 401 });
  // Simulate restoring to a snapshot preceding this login, then rotating
  // the Worker secret. The Cookie dies, but Google's signature is independent.
  const restored = await pool.create({ bindings: { ORGANIZER_SESSION_SECRET: randomBytes(32).toString("hex") } });
  await request(restored, session, { headers: owner, status: 401 });
  await login(restored, token);
  await request(restored, session, { ...post, payload: identity(alice, { exp: Math.floor(Date.now()/1000) - 1 }), status: 401 });
  await restored.close();
  console.log("PASS pre-expiry replay after losing nonce history demonstrates why restore must wait");
  const another = await login(fixture, identity(bob));
  assert.notEqual(owner["x-creation-scope"], another["x-creation-scope"]);
  for (const change of [{ iss: "invalid" }, { aud: "other" }, { nonce: "wrong" }, { exp: 1 }]) {
    await request(fixture, session, { ...post, payload: identity(alice, change), status: 401 });
  }
  const bad = identity();
  bad.id_token = bad.id_token.slice(0, -4) + "AAAA";
  await request(fixture, session, { ...post, payload: bad, status: 401 });
  const rejected = await request(fixture, session, { ...post, payload: identity("100000000000000000003"), status: 403 });
  assert(!rejected.headers.has("set-cookie"));
  for (const origin of [undefined, "null", "https://another.example.test"]) {
    await request(fixture, session, { ...post, origin, payload: identity(), status: 403 });
    await request(fixture, session, { method: "DELETE", origin, headers: owner, status: 403 });
  }
  for (const cookie of [owner.cookie + "0", owner.cookie + "; " + owner.cookie,
      owner.cookie.replace("v2.", "v1."), "__Host-tsunoru_staging=v1." + STAGING_TOKEN]) {
    await request(fixture, session, { headers: { cookie }, status: 401 });
  }
  await request(fixture, "/api/staging/session", { ...post, payload: { access_code: STAGING_TOKEN }, status: 404 });
  await request(fixture, "/api/events", { ...post, bearer: STAGING_TOKEN, status: 401 });
  // Reopen the same session records with a different allowlist. The remaining
  // invitee still works, so a missing DB or a bad cookie cannot explain denial.
  const removed = await pool.create({ bindings: { INVITED_GOOGLE_SUBS: JSON.stringify([bob]) } });
  for (const row of (await fixture.db.prepare("SELECT * FROM organizer_sessions").all()).results) {
    await removed.db.prepare("INSERT INTO organizer_sessions(session_hash,owner_hash,nonce_hash,expires_at) VALUES(?,?,?,?)")
      .bind(row.session_hash, row.owner_hash, row.nonce_hash, row.expires_at).run();
  }
  await request(removed, session, { headers: another, status: 200 });
  await request(removed, session, { headers: owner, status: 401 });
  await request(removed, "/api/events", { ...post, headers: owner, status: 401 });
  await removed.close();
  const logout = await request(fixture, session, { method: "DELETE", origin: APP_ORIGIN, headers: owner, status: 200 });
  assert(logout.headers.get("set-cookie").includes("Max-Age=0"));
  await request(fixture, session, { headers: owner, status: 401 });
  await request(fixture, session, { ...post, payload: token, status: 401 });
  assert.equal((await login(fixture))["x-creation-scope"], owner["x-creation-scope"]);
  await request(fixture, session, { headers: another, status: 200 });
  await fixture.db.prepare("UPDATE organizer_sessions SET expires_at = 0").run();
  await request(fixture, session, { headers: another, status: 401 });
  await fixture.schedule();
  assert.equal((await fixture.db.prepare("SELECT count(*) AS n FROM organizer_sessions").first()).n, 0);
  await fixture.close();
  for (const missing of ["GOOGLE_CLIENT_ID", "INVITED_GOOGLE_SUBS", "ORGANIZER_SESSION_SECRET"]) {
    const invalid = await pool.create({ omit: [missing], database: false });
    await request(invalid, "/api/events", { ...post, bearer: STAGING_TOKEN, status: 503 });
    await request(invalid, "/api/organizer/config", { status: 503 });
    await request(invalid, session, { ...post, payload: identity(), status: 503 });
    await invalid.close();
  }
  for (const bindings of [{ INVITED_GOOGLE_SUBS: "" }, { INVITED_GOOGLE_SUBS: '["*"]' },
    { INVITED_GOOGLE_SUBS: '[]' }, { ORGANIZER_SESSION_SECRET: "bad" },
    { GOOGLE_CLIENT_ID: " " }, { GOOGLE_CLIENT_ID: "not-a-client" }]) {
    const invalid = await pool.create({ bindings, database: false });
    await request(invalid, "/api/events", { ...post, bearer: STAGING_TOKEN, status: 503 });
    await invalid.close();
  }
  console.log("PASS Google signature, invitation, Cookie round trip, Origin, expiry and logout");
}
