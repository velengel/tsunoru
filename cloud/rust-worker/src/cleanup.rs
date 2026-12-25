//! Scheduled cleanup boundary.

use chrono::{DateTime, SecondsFormat};
use chrono_tz::Tz;

/// Retention SQL is kept with the scheduled cleanup responsibility.
pub(crate) const EVENT_RETENTION_SQL: &str =
    "DELETE FROM events WHERE created_at IS NOT NULL AND created_at < ?1";

/// The scheduled query uses a strict cutoff in whole seconds. At exactly
/// created_at + RETENTION_SECONDS the event does not qualify yet.
pub(crate) fn deletion_eligible_at(
    created_at: Option<&str>,
    time_zone: &str,
    now: u64,
) -> Option<String> {
    let created = created_at?.parse::<u64>().ok()?;
    if created == 0 || created > now {
        return None;
    }
    let first_second = created.checked_add(super::RETENTION_SECONDS + 1)?;
    let instant = DateTime::from_timestamp(first_second.try_into().ok()?, 0)?;
    let zone = time_zone.parse::<Tz>().ok()?;
    Some(
        instant
            .with_timezone(&zone)
            .to_rfc3339_opts(SecondsFormat::Secs, false),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eligibility_is_the_first_second_matching_the_scheduled_cutoff() {
        let created = 1_700_000_000;
        let value = deletion_eligible_at(Some("1700000000"), "Asia/Tokyo", created).unwrap();
        let first = DateTime::parse_from_rfc3339(&value).unwrap().timestamp() as u64;
        assert_eq!(first - 1 - crate::RETENTION_SECONDS, created);
        assert!(created < first - crate::RETENTION_SECONDS);
        assert_eq!(
            deletion_eligible_at(Some("1700000000"), "Asia/Tokyo", first + 1).as_ref(),
            Some(&value)
        );
    }

    #[test]
    fn unknown_creation_or_zone_does_not_invent_a_deadline() {
        for created in [None, Some("0"), Some("-1"), Some("123.4"), Some("101")] {
            assert_eq!(deletion_eligible_at(created, "UTC", 100), None);
        }
        assert_eq!(deletion_eligible_at(Some("1"), "invalid", 100), None);
        assert_eq!(
            deletion_eligible_at(Some("18446744073709551615"), "UTC", u64::MAX),
            None
        );
    }
}
