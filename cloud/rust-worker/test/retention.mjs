import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { APP_ORIGIN, assertPublicPayload, capability, request } from "./fixtures.mjs";

const marker = id => createHash("sha256").update("deleted-event-link:v1\n" + id).digest("hex");

export async function checkScheduledRejection(pool) {
  const probe = await pool.create({ scheduledProbe: true });
  const { db } = probe;
  await db.prepare("INSERT INTO rate_limits VALUES ('private-fixture-source', 'read', 0, 1)").run();
  await db.prepare(`CREATE TRIGGER fail_cleanup BEFORE DELETE ON rate_limits
    BEGIN SELECT RAISE(ABORT, 'private-fixture-database-error'); END`).run();
  assert.equal(await (await probe.fetch("/")).text(), "fixed rejection");
  assert.equal((await db.prepare("SELECT count(*) AS n FROM rate_limits").first()).n, 1);
  await db.prepare("DROP TRIGGER fail_cleanup").run();
  assert.equal(await (await probe.fetch("/")).text(), "resolved");
  assert.equal((await db.prepare("SELECT count(*) AS n FROM rate_limits").first()).n, 0);
  await probe.close();
  console.log("PASS generated scheduled promise rejects with a fixed error, no raw cause or console output, then recovers");
}

export async function checkRetention(fixture, { createEvent, event, submit, answer }) {
  const { db } = fixture;
  const read = async (id, status = 200) => (await request(fixture, "/api/events/" + id, { status })).json;
  const create = async (id, date = "2024-02-09") => {
    const payload = { ...event(id), time_zone: "America/New_York", candidates: [
      { id: "c2", local_date: "2022-01-01", local_time: "19:00" },
      { id: "c1", local_date: date, local_time: "02:00" },
    ] };
    await createEvent(fixture, id, { payload });
  };
  const graph = async id => {
    const counts = await db.prepare(`SELECT
      (SELECT count(*) FROM events WHERE id=?1) AS e,
      (SELECT count(*) FROM candidates WHERE event_id=?1) AS c,
      (SELECT count(*) FROM responses WHERE event_id=?1) AS r,
      (SELECT count(*) FROM answers WHERE event_id=?1) AS a`).bind(id).first();
    return [counts.e, counts.c, counts.r, counts.a];
  };
  await create("future", "2099-12-31");
  await db.prepare("UPDATE events SET created_at=1 WHERE id='future'").run();
  await submit(fixture, "future", capability(57), answer("開催前"), 201);
  await fixture.schedule();
  const current = await read("future");
  assertPublicPayload(current);
  assert.deepEqual(Object.keys(current).sort(),
    ["candidates", "deletion_eligible_at", "id", "name", "organizer_note", "time_zone"]);
  assert.equal(current.deletion_eligible_at, "2100-01-30T02:00:00-05:00");
  assert.deepEqual(await graph("future"), [1, 2, 1, 2]);

  // A valid occurrence 720 hours earlier than the NY spring transition.
  await create("all-past");
  assert.equal((await read("all-past")).deletion_eligible_at, "2024-03-10T03:00:00-04:00");
  await submit(fixture, "all-past", capability(58), answer("日次処理前"), 201);
  await fixture.schedule();
  await read("all-past", 404);
  assert.deepEqual(await graph("all-past"), [0, 0, 0, 0]);

  await create("bad-created");
  for (const invalid of [0, -1, "bad", 123.5, Date.now(), Math.floor(Date.now() / 1000) + 86400]) {
    await db.prepare("UPDATE events SET created_at=? WHERE id='bad-created'").bind(invalid).run();
    assert.equal((await read("bad-created")).deletion_eligible_at, null);
  }
  for (const [id, sql] of [
    ["bad-zone", "UPDATE events SET time_zone='Mars/Base' WHERE id=?"],
    ["partial", "DELETE FROM candidates WHERE event_id=? AND id='c1'"],
    ["empty", "DELETE FROM candidates WHERE event_id=?"],
    ["invalid", "UPDATE candidates SET local_time='24:00' WHERE event_id=? AND id='c2'"],
    ["damaged", "UPDATE events SET creation_payload_hash=lower(hex(randomblob(32))) WHERE id=?"],
  ]) {
    await create(id);
    await db.prepare(sql).bind(id).run();
    assert.equal((await read(id)).deletion_eligible_at, null);
  }
  await create("legacy");
  await db.prepare("UPDATE events SET owner_hash=NULL WHERE id='legacy'").run();
  await read("legacy", 404);

  // Reproduce a changed candidate between selection and the next event's guarded DELETE.
  await create("a-expired");
  await create("b-replaced");
  // Push the final expired ID onto a second page, with the first page changing size.
  for (let i = 0; i < 33; i++) await create("page-" + i);
  await submit(fixture, "b-replaced", capability(59), answer("変更中"), 201);
  await db.prepare(`CREATE TRIGGER change_next AFTER DELETE ON events WHEN OLD.id='a-expired'
    BEGIN UPDATE candidates SET local_date='2099-01-01' WHERE event_id='b-replaced' AND id='c1'; END`).run();
  // Exercise the optional explicit-deletion schema as well as the standalone path above.
  await db.prepare("CREATE TABLE IF NOT EXISTS deleted_event_links(id_hash TEXT PRIMARY KEY NOT NULL)").run();
  await fixture.schedule();
  await fixture.schedule();
  assert.deepEqual(await graph("a-expired"), [0, 0, 0, 0]);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM events WHERE id LIKE 'page-%'").first()).n, 0);
  assert.deepEqual(await graph("b-replaced"), [1, 2, 1, 2]);
  assert.deepEqual(await graph("future"), [1, 2, 1, 2]);
  for (const id of ["bad-created", "bad-zone", "partial", "empty", "invalid", "damaged", "legacy"]) {
    assert.equal((await graph(id))[0], 1, id);
  }
  const retired = async id => db.prepare("SELECT id_hash FROM deleted_event_links WHERE id_hash=?").bind(marker(id)).first();
  assert.deepEqual(await retired("a-expired"), { id_hash: marker("a-expired") });
  assert.equal(await retired("b-replaced"), null);
  await create("racing-answer");
  await submit(fixture, "racing-answer", capability(60), answer("訂正前"), 201);
  const [edit] = await Promise.all([
    request(fixture, "/api/events/racing-answer/responses", {
      method: "POST", origin: APP_ORIGIN, headers: { "x-response-capability": capability(60) }, payload: answer("訂正後"),
    }),
    fixture.schedule(),
    fixture.schedule(),
  ]);
  assert([200, 404].includes(edit.status), `unexpected concurrent edit status: ${edit.status}`);
  assert.deepEqual(await graph("racing-answer"), [0, 0, 0, 0]);
  assert.deepEqual(await retired("racing-answer"), { id_hash: marker("racing-answer") });

  // If the marker cannot be saved, no part of the graph may disappear.
  await create("rollback");
  await submit(fixture, "rollback", capability(61), answer("削除保留"), 201);
  await db.prepare(`CREATE TRIGGER stop_marker BEFORE INSERT ON deleted_event_links
    BEGIN SELECT RAISE(ABORT, 'private-fixture-marker-failure'); END`).run();
  await fixture.schedule("exception");
  assert.deepEqual(await graph("rollback"), [1, 2, 1, 2]);
  assert.equal(await retired("rollback"), null);
  await db.prepare("DROP TRIGGER stop_marker").run();
  await fixture.schedule();
  assert.deepEqual(await graph("rollback"), [0, 0, 0, 0]);
  assert.deepEqual(await retired("rollback"), { id_hash: marker("rollback") });
  console.log("PASS scheduled outcome exception with atomic rollback, then ok after recovery");
  console.log("PASS last candidate retention, DST, pre/post cleanup, partial/legacy holds and race-safe deletion");
}
