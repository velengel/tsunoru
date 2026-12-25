import { readFile } from "node:fs/promises";
import { login } from "./staging-session.mjs";
import { bob, identity } from "./identity.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  APP_ORIGIN, ORGANIZER_TOKEN, assertPublicPayload, capability, request as dispatch, rowCounts,
} from "./fixtures.mjs";

// Exercise the original validation, transaction and race cases via a real login.
function request(fixture, path, options = {}) {
  return dispatch(fixture, path, {
    origin: APP_ORIGIN, ...options, headers: { ...fixture.organizer, ...options.headers },
  });
}

const event = (id) => ({
  id,
  name: "週末の予定",
  organizer_note: "参加できる日時を教えてください。",
  time_zone: "Asia/Tokyo",
  organizer_capability: ORGANIZER_TOKEN,
  candidates: [
    { id: "c1", local_date: "2026-09-10", local_time: "10:00" },
    { id: "c2", local_date: "2026-09-11", local_time: "18:00" },
  ],
});
const answer = (respondent_name = "同じ名前") => ({
  respondent_name,
  availabilities: [
    { candidate_id: "c1", availability: "available" },
    { candidate_id: "c2", availability: "maybe" },
  ],
});
const responsePath = (id) => `/api/events/${id}/responses`;
const responseHeaders = (token) => ({ "x-response-capability": token });
const organizerHeaders = (token = ORGANIZER_TOKEN) => ({ "x-organizer-capability": token });
const canonical = (choices) => [...choices].sort((left, right) => left.candidate_id.localeCompare(right.candidate_id));

async function createEvent(fixture, id, extra = {}) {
  const created = await request(fixture, "/api/events", {
    method: "POST", payload: event(id), status: 201, ...extra,
  });
  assert.deepEqual(created.json, { id, name: event(id).name });
  assertPublicPayload(created.json);
}

async function submit(fixture, id, token, payload, status) {
  const response = await request(fixture, responsePath(id), {
    method: "POST", headers: responseHeaders(token), payload, status,
  });
  assertPublicPayload(response.json);
  if (response.status < 300) {
    assert.equal(response.json.event_id, id);
    assert.equal(typeof response.json.response_id, "string");
    assert(response.json.response_id.length > 0);
  }
  return response;
}

async function checkDeletionTime(fixture) {
  const id = "eligibility";
  const payload = { ...event(id), time_zone: "America/New_York" };
  await createEvent(fixture, id, { payload });
  const read = async () => (await dispatch(fixture, `/api/events/${id}`, { status: 200 })).json;
  const { created_at } = await fixture.db.prepare("SELECT created_at FROM events WHERE id=?").bind(id).first();
  const current = await read();
  assertPublicPayload(current);
  assert.deepEqual(Object.keys(current).sort(),
    ["candidates", "deletion_eligible_at", "id", "name", "organizer_note", "time_zone"]);
  assert.equal(Date.parse(current.deletion_eligible_at), (created_at + 30 * 86400 + 1) * 1000);

  const setCreated = (value) => fixture.db.prepare("UPDATE events SET created_at=? WHERE id=?").bind(value, id).run();
  for (const invalid of [0, -1, "bad", 123.5, Date.now(), Math.floor(Date.now() / 1000) + 86400]) {
    await setCreated(invalid);
    assert.equal((await read()).deletion_eligible_at, null);
  }
  // The first eligible second crosses the spring gap in New York.
  await setCreated(Date.parse("2024-02-09T06:59:59Z") / 1000);
  assert.equal((await read()).deletion_eligible_at, "2024-03-10T03:00:00-04:00");
  await submit(fixture, id, capability(58), answer("日次処理前"), 201);
  await fixture.schedule();
  await dispatch(fixture, `/api/events/${id}`, { status: 404 });
  console.log("PASS event deletion eligibility, offset, unknown values and access until cleanup");
}

export async function verifyStagingApi(pool) {
  // First prove that unauthenticated API calls are rejected before DB access.
  const closed = await pool.create({ database: false });
  await request(closed, "/api/events/missing/responses", { status: 401 });
  await request(closed, "/health", { bearer: null, status: 200 });
  await request(closed, "/api/events", {
    method: "POST", rawBody: "not JSON", bearer: capability(999), status: 401,
  });
  for (const origin of ["https://attacker.example", "null", `${APP_ORIGIN}:444`, `${APP_ORIGIN}, https://attacker.example`]) {
    await request(closed, "/api/events/missing", { origin, status: 403 });
  }
  await closed.close();
  console.log("PASS authentication and Origin reject before database access");

  const limited = await pool.create();
  limited.organizer = await login(limited);
  const limitedSource = { "cf-connecting-ip": "198.51.100.24" };
  for (let index = 0; index < 60; index += 1) {
    const result = await request(limited, "/api/events", {
      method: "POST", headers: limitedSource, payload: event(`limited-${index}`), status: 201,
    });
    assert.equal(result.headers.get("retry-after"), null);
  }
  const rejected = await request(limited, "/api/events", {
    method: "POST", headers: limitedSource, payload: event("limited-rejected"), status: 429,
  });
  assert.equal(rejected.json.error.code, "rate_limited");
  assert.match(rejected.headers.get("retry-after") || "", /^([1-5]?[0-9]|60)$/);
  const storedSource = await limited.db.prepare("SELECT source_hash FROM rate_limits WHERE route='create' LIMIT 1").first();
  assert.notEqual(storedSource.source_hash, "198.51.100.24");
  await limited.db.prepare("UPDATE rate_limits SET window_start = window_start - 60 WHERE route='create'").run();
  await request(limited, "/api/events", {
    method: "POST", headers: limitedSource, payload: event("limited-reset"), status: 201,
  });
  const concurrent = await Promise.all(["limited-concurrent-a", "limited-concurrent-b"].map((id) => request(limited, "/api/events", {
    method: "POST", headers: limitedSource, payload: event(id), status: 201,
  })));
  assert.deepEqual(concurrent.map((result) => result.status), [201, 201]);
  await limited.close();
  console.log("PASS hashed source rate limits reject excess requests, expose Retry-After and reset by window");

  const invalidConfigurations = [
    { omit: ["APP_ORIGIN"] },
    { bindings: { APP_ORIGIN: "null" } },
    { bindings: { APP_ORIGIN: `${APP_ORIGIN}/unexpected-path` } },
    { bindings: { APP_ORIGIN: "https://user:password@tsunoru-staging.example.test" } },
    { bindings: { APP_ORIGIN: "ftp://tsunoru-staging.example.test" } },
  ];
  for (const configuration of invalidConfigurations) {
    const candidate = await pool.create({ ...configuration, database: false });
    await request(candidate, "/api/events/missing", { status: 503 });
    await candidate.close();
  }
  console.log("PASS absent or malformed staging configuration fails closed");

  const retention = await pool.create();
  retention.organizer = await login(retention);
  const retentionDb = retention.db;
  await checkDeletionTime(retention);
  await createEvent(retention, "retention-old");
  await submit(retention, "retention-old", capability(59), answer("期限切れ"), 201);
  await retentionDb.prepare("UPDATE events SET created_at=0 WHERE id='retention-old'").run();
  await createEvent(retention, "retention-fresh");
  await retention.schedule();
  await request(retention, "/api/events/retention-old", { status: 404 });
  await request(retention, "/api/events/retention-fresh", { status: 200 });
  assert.equal((await retentionDb.prepare("SELECT COUNT(*) AS count FROM responses WHERE event_id='retention-old'").first()).count, 0);
  await retention.schedule();
  await retention.close();
  console.log("PASS scheduled retention removes expired event graphs, preserves fresh events and is idempotent");
  await checkSessionRace(pool);
  await checkMigration(pool);
  await checkVisibility(pool);
  const fixture = await pool.create();
  fixture.organizer = await login(fixture);
  const { db } = fixture;
  await createEvent(fixture, "event-one", { origin: APP_ORIGIN, contentType: "application/json; charset=utf-8" });
  await createEvent(fixture, "event-two");
  const publicEvent = await dispatch(fixture, "/api/events/event-one", { status: 200 });
  assert.equal(publicEvent.json.id, "event-one");
  assert.equal(publicEvent.json.name, event("event-one").name);
  assert.equal(publicEvent.json.organizer_note, event("event-one").organizer_note);
  assert.equal(publicEvent.json.time_zone, "Asia/Tokyo");
  assert.deepEqual(publicEvent.json.candidates, event("event-one").candidates);
  assertPublicPayload(publicEvent.json);
  const storedEvent = await db.prepare("SELECT organizer_capability_hash FROM events WHERE id = ?1").bind("event-one").first();
  assert.equal(storedEvent.organizer_capability_hash, createHash("sha256").update(ORGANIZER_TOKEN).digest("hex"));
  const beforeDuplicate = await rowCounts(db);
  const replayedEvent = await request(fixture, "/api/events", { method: "POST", payload: event("event-one"), status: 200 });
  assert.deepEqual(replayedEvent.json, { id: "event-one", name: event("event-one").name });
  const normalizedRetry = {
    ...event("event-one"), name: `  ${event("event-one").name}\n`,
    organizer_note: `\n${event("event-one").organizer_note} `, time_zone: " Asia/Tokyo ",
    candidates: [...event("event-one").candidates].reverse().map((candidate) => ({
      ...candidate, local_date: ` ${candidate.local_date} `, local_time: ` ${candidate.local_time} `,
    })),
  };
  await request(fixture, "/api/events", { method: "POST", payload: normalizedRetry, status: 200 });
  const conflictingEvents = [
    { ...event("event-one"), organizer_capability: capability(999) },
    { ...event("event-one"), name: "別の予定" },
    { ...event("event-one"), organizer_note: "変更後のひとこと" },
    { ...event("event-one"), time_zone: "UTC" },
    { ...event("event-one"), candidates: [{ ...event("e").candidates[0], id: "injected" }] },
    { ...event("event-one"), candidates: event("e").candidates.map((candidate) => ({ ...candidate, local_time: "11:00" })) },
  ];
  for (const payload of conflictingEvents) await request(fixture, "/api/events", { method: "POST", payload, status: 409 });
  assert.deepEqual(await rowCounts(db), beforeDuplicate);
  await request(fixture, "/api/events/unknown", { status: 404 });
  console.log("PASS event creation: structured metadata, normalized authorized retries and immutable conflicts");

  const emptyNoteEvent = { ...event("empty-note"), organizer_note: " \n " };
  await request(fixture, "/api/events", { method: "POST", payload: emptyNoteEvent, status: 201 });
  await request(fixture, "/api/events", { method: "POST", payload: { ...emptyNoteEvent, organizer_note: null }, status: 200 });
  delete emptyNoteEvent.organizer_note;
  await request(fixture, "/api/events", { method: "POST", payload: emptyNoteEvent, status: 200 });
  assert.equal((await request(fixture, "/api/events/empty-note", { status: 200 })).json.organizer_note, null);

  const validDatetimeEvents = [
    { ...event("leap-day"), name: "名".repeat(100), organizer_note: "文".repeat(500), time_zone: "UTC", candidates: [{ id: "leap", local_date: "2028-02-29", local_time: "23:59" }] },
    { ...event("after-spring-gap"), organizer_note: "複数行\nでも入力できる", time_zone: "America/New_York", candidates: [{ id: "spring", local_date: "2026-03-08", local_time: "03:30" }] },
    { ...event("after-autumn-fold"), time_zone: "America/New_York", candidates: [{ id: "autumn", local_date: "2026-11-01", local_time: "02:30" }] },
  ];
  for (const payload of validDatetimeEvents) {
    await request(fixture, "/api/events", { method: "POST", payload, status: 201 });
    const actual = await request(fixture, `/api/events/${payload.id}`, { status: 200 });
    assert.equal(actual.json.organizer_note, payload.organizer_note);
    assert.equal(actual.json.time_zone, payload.time_zone);
    assert.deepEqual(actual.json.candidates, payload.candidates);
  }
  console.log("PASS optional note normalization, exact input limits, leap day and valid DST-adjacent times");

  const beforeInvalid = await rowCounts(db);
  for (const rawBody of ["{", "null", "[]", "{}", '{"id":42}']) {
    await request(fixture, "/api/events", { method: "POST", rawBody, status: 400 });
  }
  for (const contentType of ["text/plain", "application/jsonp", null]) {
    await request(fixture, "/api/events", { method: "POST", payload: event("rejected-type"), contentType, status: 415 });
  }
  const largeJson = JSON.stringify({ ...event("large-event"), name: "x".repeat(70_000) });
  const streamedBody = new ReadableStream({
    start(controller) {
      const bytes = new TextEncoder().encode(largeJson);
      for (let offset = 0; offset < bytes.length; offset += 1_024) controller.enqueue(bytes.slice(offset, offset + 1_024));
      controller.close();
    },
  });
  await request(fixture, "/api/events", { method: "POST", rawBody: streamedBody, status: 413 });
  const malformedEvents = [
    { ...event("invalid-empty"), name: " " },
    { ...event("invalid-capability"), organizer_capability: "short" },
    { ...event("invalid-candidates"), candidates: [] },
    { ...event("duplicate-candidates"), candidates: [event("e").candidates[0], event("e").candidates[0]] },
    { ...event("duplicate-ids"), candidates: event("e").candidates.map((candidate) => ({ ...candidate, id: "same" })) },
    { ...event("duplicate-datetimes"), candidates: [event("e").candidates[0], { ...event("e").candidates[0], id: "other" }] },
    { ...event("long-name"), name: "名".repeat(101) },
    { ...event("long-note"), organizer_note: "文".repeat(501) },
    { ...event("unknown-timezone"), time_zone: "Mars/Base" },
    { ...event("offset-not-timezone"), time_zone: "+09:00" },
    { ...event("empty-timezone"), time_zone: " " },
    { ...event("many-candidates"), candidates: Array.from({ length: 21 }, (_, i) => ({ id: `c${i}`, local_date: "2026-09-10", local_time: `${i.toString().padStart(2, "0")}:00` })) },
    ...["2026-02-29", "2026-04-31", "2026-13-01", "0000-01-01", "2026-9-10", "2026-09-10T00:00:00Z"].map((local_date) => ({ ...event("bad-date"), candidates: [{ ...event("e").candidates[0], local_date }] })),
    ...["24:00", "12:60", "9:00", "10:00:00"].map((local_time) => ({ ...event("bad-time"), candidates: [{ ...event("e").candidates[0], local_time }] })),
    { ...event("dst-gap"), time_zone: "America/New_York", candidates: [{ id: "gap", local_date: "2026-03-08", local_time: "02:30" }] },
    { ...event("dst-fold"), time_zone: "America/New_York", candidates: [{ id: "fold", local_date: "2026-11-01", local_time: "01:30" }] },
  ];
  for (const payload of malformedEvents) {
    await request(fixture, "/api/events", { method: "POST", payload, status: 400 });
  }
  assert.deepEqual(await rowCounts(db), beforeInvalid);
  console.log("PASS invalid dates, times, time zones and DST gaps/folds reject without writes");

  await createEvent(fixture, "revoke-event");
  await submit(fixture, "revoke-event", capability(60), answer("失効対象"), 201);
  await request(fixture, "/api/events/revoke-event/responses/unknown/capability", {
    method: "DELETE", headers: organizerHeaders(capability(99)), status: 403,
  });
  const revoked = await request(fixture, "/api/events/revoke-event/responses/unknown/capability", {
    method: "DELETE", headers: organizerHeaders(), status: 404,
  });
  assert.deepEqual(revoked.json, { error: { code: "response_not_found" } });
  const revokeList = await request(fixture, "/api/events/revoke-event/responses", {
    headers: organizerHeaders(), status: 200,
  });
  const revokeResponseId = revokeList.json.responses[0].response_id;
  await request(fixture, `/api/events/revoke-event/responses/${revokeResponseId}/capability`, {
    method: "DELETE", headers: organizerHeaders(capability(99)), status: 403,
  });
  await request(fixture, `/api/events/revoke-event/responses/${revokeResponseId}/capability`, {
    method: "DELETE", headers: organizerHeaders(), status: 200,
  });
  const denied = await submit(fixture, "revoke-event", capability(60), answer("訂正できない"), 403);
  assert.equal(denied.json.error.code, "response_revoked");
  assert.equal((await db.prepare("SELECT respondent_name FROM responses WHERE id=?").bind(revokeResponseId).first()).respondent_name, "失効対象");
  await submit(fixture, "revoke-event", capability(61), answer("新しい回答"), 201);
  await request(fixture, `/api/events/revoke-event/responses/${revokeResponseId}/capability`, {
    method: "DELETE", headers: organizerHeaders(), status: 200,
  });
  console.log("PASS organizer-only response capability revocation preserves public reads and new anonymous responses");

  const beforeParallelEvents = await rowCounts(db);
  const repeatedCreates = await Promise.all(Array.from({ length: 6 }, () => request(fixture, "/api/events", {
    method: "POST", payload: event("parallel-event"),
  })));
  assert.deepEqual(repeatedCreates.map((result) => result.status).sort(), [200, 200, 200, 200, 200, 201]);
  const competingCreates = [event("competing-event"), {
    ...event("competing-event"), name: "競合する予定", organizer_note: "別の内容",
    candidates: event("e").candidates.map((candidate) => ({ ...candidate, local_time: "12:00" })),
  }];
  const createRace = await Promise.all(competingCreates.map((payload) => request(fixture, "/api/events", { method: "POST", payload })));
  assert.deepEqual(createRace.map((result) => result.status).sort(), [201, 409]);
  const winningCreate = competingCreates[createRace.findIndex((result) => result.status === 201)];
  const savedCreate = await request(fixture, "/api/events/competing-event", { status: 200 });
  assert.equal(savedCreate.json.name, winningCreate.name);
  assert.equal(savedCreate.json.organizer_note, winningCreate.organizer_note);
  assert.deepEqual(savedCreate.json.candidates, winningCreate.candidates);
  assert.deepEqual(await rowCounts(db), { ...beforeParallelEvents, events: beforeParallelEvents.events + 2, candidates: beforeParallelEvents.candidates + 4 });
  console.log("PASS concurrent event retries save one complete event and preserve the winning payload");

  const beforeResponses = await rowCounts(db);
  await request(fixture, responsePath("event-one"), { method: "POST", payload: answer(), status: 403 });
  await submit(fixture, "event-one", "short", answer(), 403);
  await submit(fixture, "unknown", capability(10), answer(), 404);
  const invalidAnswers = [
    { ...answer(), respondent_name: " " },
    { ...answer(), respondent_name: "名".repeat(101) },
    { ...answer(), availabilities: [] },
    { ...answer(), availabilities: [answer().availabilities[0]] },
    { ...answer(), availabilities: [...answer().availabilities, { candidate_id: "other", availability: "maybe" }] },
    { ...answer(), availabilities: [answer().availabilities[0], answer().availabilities[0]] },
    { ...answer(), availabilities: [answer().availabilities[0], { candidate_id: "other", availability: "maybe" }] },
    { ...answer(), availabilities: [{ candidate_id: "c1", availability: "unknown" }, answer().availabilities[1]] },
    { ...answer(), response_id: "guessed-response-id" },
  ];
  for (const payload of invalidAnswers) await submit(fixture, "event-one", capability(11), payload, 400);
  for (const rawBody of ["{", "null", "[]", "{}"]) {
    await request(fixture, responsePath("event-one"), { method: "POST", rawBody, headers: responseHeaders(capability(11)), status: 400 });
  }
  assert.deepEqual(await rowCounts(db), beforeResponses);
  console.log("PASS rejected response capabilities and incomplete candidate sets make no writes");

  const first = await submit(fixture, "event-one", capability(20), answer(), 201);
  const second = await submit(fixture, "event-one", capability(21), answer(), 201);
  assert.notEqual(first.json.response_id, second.json.response_id);
  const storedResponse = await db.prepare("SELECT response_capability_hash FROM responses WHERE id = ?1").bind(first.json.response_id).first();
  assert.equal(storedResponse.response_capability_hash, createHash("sha256").update(capability(20)).digest("hex"));
  const beforeReplay = await rowCounts(db);
  const retry = await submit(fixture, "event-one", capability(20), {
    ...answer(), availabilities: [...answer().availabilities].reverse(),
  }, 200);
  assert.deepEqual(retry.json, first.json);
  await submit(fixture, "event-one", capability(20), answer("別の名前"), 200);
  await submit(fixture, "event-one", capability(20), {
    ...answer(), availabilities: answer().availabilities.map((choice) => ({ ...choice, availability: "unavailable" })),
  }, 200);
  await submit(fixture, "event-two", capability(20), answer(), 409);
  const edited = await request(fixture, responsePath("event-one"), { headers: organizerHeaders(), status: 200 });
  const editedResponse = edited.json.responses.find((response) => response.response_id === first.json.response_id);
  assert.equal(editedResponse.respondent_name, answer().respondent_name);
  assert.deepEqual(canonical(editedResponse.availabilities), canonical(answer().availabilities.map((choice) => ({ ...choice, availability: "unavailable" }))));
  assert.deepEqual(await rowCounts(db), beforeReplay);
  console.log("PASS per-response ownership, capability updates, and cross-event rejection");

  await request(fixture, responsePath("event-one"), { status: 403 });
  await request(fixture, responsePath("event-one"), { headers: organizerHeaders(capability(99)), status: 403 });
  const list = await request(fixture, responsePath("event-one"), { headers: organizerHeaders(), status: 200 });
  assertPublicPayload(list.json);
  assert.equal(list.json.responses.length, 2);
  for (const response of list.json.responses) {
    assert.equal(response.respondent_name, answer().respondent_name);
    const expected = response.response_id === first.json.response_id
      ? answer().availabilities.map((choice) => ({ ...choice, availability: "unavailable" }))
      : answer().availabilities;
    assert.deepEqual(canonical(response.availabilities), canonical(expected));
  }
  console.log("PASS organizer-only response projection excludes capabilities and hashes");

  const beforeParallel = await rowCounts(db);
  const same = await Promise.all(Array.from({ length: 6 }, () => submit(fixture, "event-one", capability(30), answer("再送"))));
  assert.deepEqual(same.map((result) => result.status).sort(), [200, 200, 200, 200, 200, 201]);
  assert.equal(new Set(same.map((result) => result.json.response_id)).size, 1);
  const competing = [
    answer("競合A"),
    { respondent_name: "競合B", availabilities: answer().availabilities.map((choice) => ({ ...choice, availability: "unavailable" })) },
  ];
  const raced = await Promise.all(competing.map((payload) => submit(fixture, "event-one", capability(31), payload)));
  assert.deepEqual(raced.map((result) => result.status).sort(), [200, 201]);
  const current = await request(fixture, responsePath("event-one"), { headers: organizerHeaders(), status: 200 });
  const editedConcurrent = current.json.responses.find((response) => response.response_id === raced[0].json.response_id);
  assert(editedConcurrent.respondent_name === competing[0].respondent_name || editedConcurrent.respondent_name === competing[1].respondent_name);
  assert.deepEqual(await rowCounts(db), {
    ...beforeParallel, responses: beforeParallel.responses + 2, answers: beforeParallel.answers + 4,
  });
  console.log("PASS concurrent retries create one complete response and never mix conflicting payloads");

  const beforeRollback = await rowCounts(db);
  await db.prepare("CREATE TRIGGER reject_second_answer BEFORE INSERT ON answers WHEN NEW.candidate_id = 'c2' BEGIN SELECT RAISE(ABORT, 'sensitive-sql-probe'); END").run();
  try {
    const rejected = await submit(fixture, "event-one", capability(40), answer("rollback"), 500);
    assert.deepEqual(rejected.json, { error: { code: "internal_error" } });
    assert(!rejected.text.includes("sensitive-sql-probe"));
    assert.deepEqual(await rowCounts(db), beforeRollback);
  } finally {
    await db.prepare("DROP TRIGGER reject_second_answer").run();
  }
  await db.prepare("CREATE TRIGGER reject_second_candidate BEFORE INSERT ON candidates WHEN NEW.event_id = 'rollback-event' AND NEW.id = 'c2' BEGIN SELECT RAISE(ABORT, 'sensitive-event-probe'); END").run();
  try {
    const rejected = await request(fixture, "/api/events", { method: "POST", payload: event("rollback-event"), status: 500 });
    assert.deepEqual(rejected.json, { error: { code: "internal_error" } });
    assert.deepEqual(await rowCounts(db), beforeRollback);
  } finally {
    await db.prepare("DROP TRIGGER reject_second_candidate").run();
  }
  console.log("PASS failed D1 batches roll back all rows and hide internal diagnostics");

  await createEvent(fixture, "delete-event");
  await submit(fixture, "delete-event", capability(50), answer("削除対象"), 201);
  await request(fixture, "/api/events/delete-event", {
    method: "DELETE", headers: organizerHeaders(capability(51)), status: 403,
  });
  const deleted = await request(fixture, "/api/events/delete-event", {
    method: "DELETE", headers: organizerHeaders(), status: 200,
  });
  assert.deepEqual(deleted.json, { deleted: true });
  await request(fixture, "/api/events/delete-event", { status: 404 });
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM candidates WHERE event_id='delete-event'").first()).count, 0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM responses WHERE event_id='delete-event'").first()).count, 0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM answers WHERE event_id='delete-event'").first()).count, 0);
  console.log("PASS organizer-only event deletion removes the complete event graph");

  const unconfiguredDatabase = await pool.create({ database: false });
  const failure = await request(unconfiguredDatabase, "/api/events/missing", { status: 500 });
  assert.deepEqual(failure.json, { error: { code: "internal_error" } });
  await unconfiguredDatabase.close();
  await fixture.close();
}

async function checkVisibility(pool) {
  const fixture = await pool.create();
  fixture.organizer = await login(fixture);
  const { db } = fixture;
  await createEvent(fixture, "event-one");
  const publicEvent = await dispatch(fixture, "/api/events/event-one", { status: 200 });
  const guest = await login(fixture, identity(bob));
  const item = "/api/events/event-one";
  const listPath = item + "/responses";
  const creation = { method: "POST", origin: APP_ORIGIN, payload: event("event-one") };
  await dispatch(fixture, "/api/events", { ...creation, headers: guest, status: 409 });
  await dispatch(fixture, "/api/events", { ...creation, headers: { ...fixture.organizer, cookie: guest.cookie }, status: 403 });
  await dispatch(fixture, listPath, { headers: organizerHeaders(), status: 401 });
  const anonymous = { method: "POST", headers: responseHeaders(capability(71)), payload: answer("架空の名前") };
  const sent = await dispatch(fixture, listPath, { ...anonymous, origin: APP_ORIGIN, status: 201 });
  const revokePath = listPath + "/" + sent.json.response_id + "/capability";
  for (const path of [listPath, item, revokePath]) {
    const method = path === listPath ? "GET" : "DELETE";
    await dispatch(fixture, path, { method, origin: APP_ORIGIN, headers: { ...guest, ...organizerHeaders() }, status: 403 });
    if (method === "DELETE") for (const origin of [undefined, "null", "https://foreign.example"]) {
      await request(fixture, path, { method, origin, headers: organizerHeaders(), status: 403 });
    }
  }
  for (const origin of [undefined, "null", "https://foreign.example"]) {
    await request(fixture, "/api/events", { ...creation, origin, status: 403 });
    await dispatch(fixture, listPath, { ...anonymous, origin, status: 403 });
  }
  await dispatch(fixture, listPath, { ...anonymous, payload: answer("訂正"), origin: APP_ORIGIN, status: 200 });
  const confirmed = await request(fixture, listPath, { headers: organizerHeaders(), status: 200 });
  assert.equal(confirmed.json.responses[0].respondent_name, "訂正");
  assert.deepEqual((await dispatch(fixture, item, { status: 200 })).json, publicEvent.json);
  // Simulate a pre-pilot graph with the same candidate set and a working edit key.
  await db.prepare("UPDATE events SET owner_hash=NULL WHERE id='event-one'").run();
  await dispatch(fixture, item, { status: 404 });
  await dispatch(fixture, listPath, { ...anonymous, origin: APP_ORIGIN, status: 404 });
  await dispatch(fixture, listPath, { ...anonymous, headers: responseHeaders(capability(72)), origin: APP_ORIGIN, status: 404 });
  await request(fixture, listPath, { headers: organizerHeaders(), status: 403 });
  await request(fixture, "/api/events", { ...creation, status: 409 });
  assert.equal((await db.prepare("SELECT respondent_name FROM responses").all()).results.length, 1);
  assert.equal((await db.prepare("SELECT respondent_name FROM responses").first()).respondent_name, "訂正");
  await fixture.close();
  console.log("PASS exact owner plus key, anonymous edits, protected operations and legacy isolation");
}

async function checkMigration(pool) {
  const fixture = await pool.create({ initialize: false });
  const { db } = fixture;
  const schema = await readFile(new URL("../schema.sql", import.meta.url), "utf8");
  const legacy = schema.split("CREATE TABLE organizer_sessions")[0].replace(/^    owner_hash TEXT.*$/m, "");
  const migration = await readFile(new URL("../migrate-invited.sql", import.meta.url), "utf8");
  const apply = async sql => {
    for (const query of sql.split(";").map(s => s.trim()).filter(Boolean)) await db.prepare(query).run();
  };
  await apply(legacy);
  await db.prepare("INSERT INTO events(id,name,time_zone,organizer_capability_hash,creation_payload_hash) VALUES('old','private','UTC',?,?)")
    .bind(capability(82), capability(83)).run();
  await apply(migration);
  assert.deepEqual(await db.prepare("SELECT name,owner_hash FROM events WHERE id='old'").first(),
    { name: "private", owner_hash: null });
  await dispatch(fixture, "/api/events/old", { status: 404 });
  fixture.organizer = await login(fixture);
  await createEvent(fixture, "new");
  await dispatch(fixture, "/api/events/new", { status: 200 });
  await fixture.close();
  console.log("PASS additive staging migration preserves old rows without publishing them");
}

async function checkSessionRace(pool) {
  const fixture = await pool.create();
  const { db } = fixture;
  fixture.organizer = await login(fixture);
  await createEvent(fixture, "race");
  const sent = await submit(fixture, "race", capability(91), answer("非公開"), 201);
  const item = "/api/events/race";
  const before = await rowCounts(db);
  // Simulate a logout committed between ingress authorization and the handler.
  for (const action of ["INSERT", "UPDATE"]) {
    await db.prepare(`CREATE TRIGGER stop_${action} AFTER ${action} ON rate_limits WHEN NEW.route!='login'
      BEGIN UPDATE organizer_sessions SET revoked=1; END`).run();
  }
  for (const [path, method, payload] of [
    ["/api/events", "POST", event("late")],
    [item + "/responses", "GET"],
    [item + "/responses/" + sent.json.response_id + "/capability", "DELETE"],
    [item, "DELETE"],
  ]) {
    fixture.organizer = await login(fixture);
    const reply = await request(fixture, path, { method, payload, headers: organizerHeaders(), status: 401 });
    assert(!reply.text.includes("非公開"));
    assert.deepEqual(await rowCounts(db), before);
    assert.equal((await db.prepare("SELECT revoked_at FROM responses").first()).revoked_at, null);
  }
  await fixture.close();
  console.log("PASS session revoked before D1 operation blocks creation, listing, key revocation and deletion");
}
