//! One event snapshot and one retention rule for public reads and scheduled cleanup.
use super::{RETENTION_SECONDS, api, capability_valid, hash, identifier_valid};
use chrono::{DateTime, TimeDelta};
use chrono_tz::Tz;
use serde::Deserialize;
use worker::{D1Database, Error, Result};

// Keep the order used by creation_hash. The extra candidate makes overfull
// sets invalid instead of silently accepting the first twenty.
const SNAPSHOT: &str = "
    json_object('id',e.id,'name',e.name,'organizer_note',e.organizer_note,
      'time_zone',e.time_zone,'owner_hash',e.owner_hash,
      'created_at',CASE WHEN typeof(e.created_at)='integer' THEN CAST(e.created_at AS TEXT) END,
      'creation_payload_hash',e.creation_payload_hash,
      'candidates',json((SELECT json_group_array(json_object(
          'id',id,'local_date',local_date,'local_time',local_time))
        FROM (SELECT id,local_date,local_time FROM candidates
              WHERE event_id=e.id ORDER BY id LIMIT 21))))";

#[derive(Deserialize)]
struct Row {
    id: String,
    snapshot: String,
}

// Never serialize this private projection. GET explicitly selects public fields.
#[derive(Deserialize)]
pub(super) struct Event {
    pub id: String,
    pub name: String,
    pub organizer_note: Option<String>,
    pub time_zone: String,
    pub candidates: Vec<api::Candidate>,
    created_at: Option<String>,
    owner_hash: String,
    creation_payload_hash: String,
}

impl Event {
    pub fn deadline(&self, now: u64) -> Option<DateTime<Tz>> {
        // Creation metadata is only an integrity check, not a second retention clock.
        let created = self.created_at.as_deref()?.parse::<u64>().ok()?;
        if !(1..=now).contains(&created)
            || !identifier_valid(&self.id)
            || !capability_valid(&self.owner_hash)
            || !(1..=api::MAX_CANDIDATES).contains(&self.candidates.len())
            || api::creation_hash(
                &self.id,
                &self.name,
                &self.organizer_note,
                &self.time_zone,
                &self.candidates,
            )? != self.creation_payload_hash
        {
            return None;
        }
        let zone = self.time_zone.parse::<Tz>().ok()?;
        let mut latest = None;
        for candidate in &self.candidates {
            if !identifier_valid(&candidate.id) {
                return None;
            }
            let instant = api::candidate_instant(candidate, zone)?;
            latest = latest.max(Some(instant));
        }
        let deadline = latest?.checked_add_signed(TimeDelta::seconds(RETENTION_SECONDS as i64))?;
        // The public RFC 3339 field must still be readable by the browser.
        (1..=9999)
            .contains(&chrono::Datelike::year(&deadline))
            .then_some(deadline)
    }

    fn due(&self, now: u64) -> bool {
        self.deadline(now)
            .is_some_and(|deadline| deadline.timestamp() <= now as i64)
    }
}

pub(super) async fn event_for_display(db: &D1Database, id: &str) -> Result<Option<Event>> {
    let row = db
        .prepare(format!(
            "SELECT e.id,{SNAPSHOT} AS snapshot FROM events e
        WHERE e.id=?1 AND e.owner_hash IS NOT NULL"
        ))
        .bind(&[id.into()])?
        .first::<Row>(None)
        .await?;
    row.map(|row| {
        serde_json::from_str(&row.snapshot)
            .map_err(|_| Error::RustError("invalid event data".into()))
    })
    .transpose()
}

pub(super) async fn delete_due(db: &D1Database, now: u64) -> Result<()> {
    // Explicit link retirement is an additive deployment. Never create or
    // migrate its table in a scheduled job.
    let retire_links = db
        .prepare(
            "SELECT 1 AS present FROM sqlite_master
        WHERE type='table' AND name='deleted_event_links'",
        )
        .first::<serde_json::Value>(None)
        .await?
        .is_some();
    let page = db.prepare(format!(
        "SELECT e.id,{SNAPSHOT} AS snapshot FROM events e
        WHERE e.owner_hash IS NOT NULL AND e.id>?1 ORDER BY e.id LIMIT 32"
    ));
    let mut cursor = String::new();
    loop {
        let rows = page
            .clone()
            .bind(&[cursor.clone().into()])?
            .all()
            .await?
            .results::<Row>()?;
        let Some(last) = rows.last() else { break };
        cursor.clone_from(&last.id);
        let mut batch = Vec::new();
        for row in rows {
            let Ok(event) = serde_json::from_str::<Event>(&row.snapshot) else {
                continue;
            };
            if !event.due(now) {
                continue;
            }
            // A deletion, replacement or damaged candidate between read and
            // batch invalidates the entire match, including dependent rows.
            for table in ["answers", "responses", "candidates"] {
                batch.push(
                    db.prepare(format!(
                        "DELETE FROM {table} WHERE event_id IN
                    (SELECT e.id FROM events e WHERE e.id=?1 AND {SNAPSHOT}=?2)"
                    ))
                    .bind(&[row.id.as_str().into(), row.snapshot.as_str().into()])?,
                );
            }
            // Keep adjacent: only a complete, nonempty candidate DELETE can
            // authorize the parent DELETE, and only that DELETE retires a link.
            batch.push(
                db.prepare("DELETE FROM events WHERE id=?1 AND changes()=?2")
                    .bind(&[
                        row.id.as_str().into(),
                        (event.candidates.len() as u32).into(),
                    ])?,
            );
            if retire_links {
                let marker = hash(&format!("deleted-event-link:v1\n{}", row.id));
                batch.push(
                    db.prepare(
                        "INSERT INTO deleted_event_links(id_hash)
                    SELECT ?1 WHERE changes()=1 ON CONFLICT(id_hash) DO NOTHING",
                    )
                    .bind(&[marker.into()])?,
                );
            }
        }
        if !batch.is_empty() {
            db.batch(batch).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(zone: &str, date: &str, time: &str) -> Event {
        let mut event: Event = serde_json::from_value(json!({
            "id":"test","name":"例","time_zone":zone,"owner_hash":"a".repeat(64),
            "created_at":"1","creation_payload_hash":"",
            "candidates":[
                {"id":"a","local_date":date,"local_time":time},
                {"id":"b","local_date":"2020-01-01","local_time":"12:00"}
            ]
        }))
        .unwrap();
        event.creation_payload_hash = api::creation_hash(
            &event.id,
            &event.name,
            &event.organizer_note,
            zone,
            &event.candidates,
        )
        .unwrap();
        event
    }

    #[test]
    fn unordered_candidates_use_the_last_instant_and_inclusive_boundary() {
        for (zone, date, time, expected) in [
            (
                "Asia/Kathmandu",
                "2024-01-31",
                "23:55",
                "2024-03-01T23:55:00+05:45",
            ),
            (
                "America/New_York",
                "2024-02-09",
                "02:00",
                "2024-03-10T03:00:00-04:00",
            ),
            (
                "America/New_York",
                "2024-10-04",
                "02:00",
                "2024-11-03T01:00:00-05:00",
            ),
        ] {
            let event = event(zone, date, time);
            let boundary = DateTime::parse_from_rfc3339(expected).unwrap().timestamp() as u64;
            assert_eq!(event.deadline(boundary).unwrap().to_rfc3339(), expected);
            assert!(!event.due(boundary - 1));
            assert!(event.due(boundary));
            assert!(event.due(boundary + 1));
        }
    }

    #[test]
    fn no_fallback_to_an_earlier_candidate_or_creation_date() {
        for (date, time) in [
            ("2024-03-10", "02:30"),
            ("2024-11-03", "01:30"),
            ("2024-02-30", "15:00"),
            ("2024-01-01", "24:00"),
            ("9999-12-31", "12:00"),
        ] {
            let broken = event("America/New_York", date, time);
            assert!(broken.deadline(2_000_000_000).is_none());
            assert!(!broken.due(2_000_000_000));
        }
    }
}
