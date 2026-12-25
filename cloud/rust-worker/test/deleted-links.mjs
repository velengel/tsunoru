import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { APP_ORIGIN, capability, request, rowCounts } from "./fixtures.mjs";
import { bob, identity } from "./identity.mjs";
import { login } from "./staging-session.mjs";

const events = "/api/events";
const creation = {
  id: capability(501), name: "架空の読書会", time_zone: "Asia/Tokyo",
  organizer_capability: capability(502),
  candidates: [{ id: "a", local_date: "2027-02-18", local_time: "12:30" }],
};
const post = { origin: APP_ORIGIN, method: "POST" };
const item = events + "/" + creation.id;
const key = { "x-organizer-capability": creation.organizer_capability };
const digest = id => createHash("sha256").update("deleted-event-link:v1\n" + id).digest("hex");
const empty = { events: 0, candidates: 0, responses: 0, answers: 0 };
const markers = async db => (await db.prepare("SELECT * FROM deleted_event_links").all()).results;
const answer = (fixture, name, status) => request(fixture, item + "/responses", {
  ...post, headers: { "x-response-capability": capability(503) }, status,
  payload: { respondent_name: name, availabilities: [{ candidate_id: "a", availability: "maybe" }] },
});

async function setup(pool) {
  const fixture = await pool.create();
  const owner = await login(fixture);
  const create = (status, payload = creation, headers = owner) =>
    request(fixture, events, { ...post, payload, headers, status });
  const remove = (status, headers = { ...owner, ...key }) =>
    request(fixture, item, { method: "DELETE", origin: APP_ORIGIN, headers, status });
  return { fixture, owner, create, remove };
}

export async function verifyDeletedLinks(pool) {
  const { fixture, create, remove } = await setup(pool);
  await create(201);
  await create(200);
  await remove(200);
  await request(fixture, item, { status: 404 });
  const replay = await create(409);
  assert.deepEqual(replay.json, { error: { code: "event_conflict" } });
  const other = await login(fixture, identity(bob));
  await create(409, { ...creation, name: "別の予定", organizer_capability: capability(504) }, other);
  await remove(404);
  await answer(fixture, "古いタブ", 404);
  await request(fixture, item, { status: 404 });
  assert.deepEqual(await rowCounts(fixture.db), empty);
  const saved = await markers(fixture.db);
  assert.deepEqual(saved, [{ id_hash: digest(creation.id) }]);
  const fresh = { ...creation, id: capability(505) };
  await create(201, fresh);
  await create(200, fresh);
  await fixture.close();

  // Restore to before creation, then reapply only the protected digest.
  const restored = await setup(pool);
  await restored.fixture.db.prepare("INSERT INTO deleted_event_links(id_hash) VALUES(?)")
    .bind(saved[0].id_hash).run();
  await restored.create(409);
  await request(restored.fixture, item, { status: 404 });
  await restored.fixture.close();

  await verifyRace(pool);
  await verifyMigrationAndRollback(pool);
  console.log("PASS deleted URLs resist replay, concurrent writes and reuse after migration");
}

async function verifyRace(pool) {
  const { fixture, create, remove } = await setup(pool);
  await create(201);
  await answer(fixture, "初回", 201);
  const [a, replay, edit, b] = await Promise.all([remove(), create(), answer(fixture, "変更"), remove()]);
  assert.deepEqual([a.status, b.status].sort(), [200, 404]);
  // A retry or edit may have committed before deletion, never as a new event.
  assert.ok([200, 409].includes(replay.status));
  assert.ok([200, 404].includes(edit.status));
  await create(409);
  await request(fixture, item, { status: 404 });
  assert.deepEqual(await rowCounts(fixture.db), empty);
  assert.deepEqual(await markers(fixture.db), [{ id_hash: digest(creation.id) }]);
  await fixture.close();
}

async function verifyMigrationAndRollback(pool) {
  const { fixture, owner, create, remove } = await setup(pool);
  const { db } = fixture;
  const other = await login(fixture, identity(bob));
  await create(201);
  await answer(fixture, "保持", 201);
  const untouched = { ...creation, id: capability(506) };
  await create(201, untouched);
  const before = await rowCounts(db);
  const summary = () => request(fixture, item + "/responses", { headers: { ...owner, ...key }, status: 200 });
  const original = (await summary()).json;
  // Reconstruct the populated pre-migration schema in this disposable DB only.
  await db.prepare("DROP TABLE deleted_event_links").run();
  await remove(500);
  await create(500, { ...creation, id: capability(507) });
  assert.deepEqual(await rowCounts(db), before);
  const migration = await readFile(new URL("../migrate-deleted-links.sql", import.meta.url), "utf8");
  await db.prepare(migration).run();
  await remove(401, key);
  await remove(403, { ...other, ...key });
  await remove(403, { ...owner, "x-organizer-capability": capability(508) });
  await request(fixture, events + "/unknown", {
    method: "DELETE", origin: APP_ORIGIN, headers: { ...owner, ...key }, status: 404,
  });
  assert.deepEqual(await markers(db), []);
  await db.prepare(`CREATE TRIGGER reject_marker BEFORE INSERT ON deleted_event_links
    BEGIN SELECT RAISE(ABORT, 'private-marker-error'); END`).run();
  const failed = await remove(500);
  assert.deepEqual(failed.json, { error: { code: "internal_error" } });
  assert.deepEqual(await markers(db), []);
  assert.deepEqual(await rowCounts(db), before);
  assert.deepEqual((await summary()).json, original);
  await db.prepare("DROP TRIGGER reject_marker").run();
  await create(200);
  await remove(200);
  await create(409);
  await create(200, untouched);
  assert.deepEqual(await rowCounts(db), { ...empty, events: 1, candidates: 1 });
  assert.deepEqual(await markers(db), [{ id_hash: digest(creation.id) }]);
  await fixture.close();
}
