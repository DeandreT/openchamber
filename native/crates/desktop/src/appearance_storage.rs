//! App-local, non-secret appearance snapshots with locked compare-and-swap writes.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::appearance::AppearancePreferences;

// Native's encoded snapshot budget is independent of browser storage quotas.
// Runtime namespaces are retained; oversized aggregates are refused intact.
const MAX_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AppearanceError {
    Unavailable,
    Invalid,
    Changed,
    Locked,
}

impl From<std::io::Error> for AppearanceError {
    fn from(_: std::io::Error) -> Self {
        Self::Unavailable
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct AppearanceSnapshot {
    version: u32,
    revision: u64,
    pub(crate) preferences: AppearancePreferences,
}

impl AppearanceSnapshot {
    pub(crate) fn parse(bytes: &[u8]) -> Result<Self, AppearanceError> {
        if bytes.len() as u64 > MAX_BYTES {
            return Err(AppearanceError::Invalid);
        }
        let snapshot: Self = serde_json::from_slice(bytes).map_err(|_| AppearanceError::Invalid)?;
        if snapshot.version != 1 {
            return Err(AppearanceError::Invalid);
        }
        snapshot.preferences.validate()?;
        Ok(snapshot)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct AppearanceStore {
    path: PathBuf,
}

impl AppearanceStore {
    pub(crate) fn new(directory: &Path) -> Self {
        Self {
            path: directory.join("appearance.json"),
        }
    }

    /// Missing grants first-write authority; malformed and unreadable files do not.
    pub(crate) fn load(&self) -> Result<Option<AppearanceSnapshot>, AppearanceError> {
        self.load_with_limit(MAX_BYTES)
    }

    fn load_with_limit(&self, limit: u64) -> Result<Option<AppearanceSnapshot>, AppearanceError> {
        let mut file = match File::open(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        if !file.metadata()?.is_file() {
            return Err(AppearanceError::Invalid);
        }
        let mut bytes = Vec::new();
        Read::by_ref(&mut file)
            .take(limit + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > limit {
            return Err(AppearanceError::Invalid);
        }
        AppearanceSnapshot::parse(&bytes).map(Some)
    }

    pub(crate) fn save(
        &self,
        expected: Option<&AppearanceSnapshot>,
        preferences: &AppearancePreferences,
    ) -> Result<AppearanceSnapshot, AppearanceError> {
        self.save_with_limit(expected, preferences, MAX_BYTES as usize)
    }

    fn save_with_limit(
        &self,
        expected: Option<&AppearanceSnapshot>,
        preferences: &AppearancePreferences,
        limit: usize,
    ) -> Result<AppearanceSnapshot, AppearanceError> {
        preferences.validate()?;
        let parent = self.path.parent().ok_or(AppearanceError::Unavailable)?;
        let mut directories = fs::DirBuilder::new();
        directories.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            directories.mode(0o700);
        }
        directories.create(parent)?;
        let lock = private_options()
            .create(true)
            .truncate(false)
            .open(parent.join("appearance.lock"))?;
        lock.try_lock().map_err(|_| AppearanceError::Locked)?;
        if self.load()?.as_ref() != expected {
            return Err(AppearanceError::Changed);
        }
        let next = AppearanceSnapshot {
            version: 1,
            revision: expected
                .map_or(Some(1), |old| old.revision.checked_add(1))
                .ok_or(AppearanceError::Invalid)?,
            preferences: preferences.clone(),
        };
        let bytes = encode_snapshot(&next, limit)?;
        AppearanceSnapshot::parse(&bytes)?;
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| AppearanceError::Unavailable)?
            .as_nanos();
        let temporary = parent.join(format!(
            "appearance.json.partial-{}-{nonce}",
            std::process::id()
        ));
        let mut output = private_options().create_new(true).open(&temporary)?;
        let result = (|| {
            output.write_all(&bytes)?;
            output.sync_all()?;
            fs::rename(&temporary, &self.path)?;
            #[cfg(unix)]
            File::open(parent)?.sync_all()?;
            Ok::<_, std::io::Error>(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        result?;
        Ok(next)
    }
}

/// Serialization stops at the encoded-byte budget, before a temporary output
/// file exists. Size refusals remain Invalid; filesystem I/O keeps its existing
/// Unavailable classification and cleanup cannot replace the original failure.
fn encode_snapshot(
    snapshot: &AppearanceSnapshot,
    limit: usize,
) -> Result<Vec<u8>, AppearanceError> {
    let mut output = SnapshotBuffer {
        bytes: Vec::new(),
        limit,
    };
    serde_json::to_writer_pretty(&mut output, snapshot).map_err(|_| AppearanceError::Invalid)?;
    Ok(output.bytes)
}

struct SnapshotBuffer {
    bytes: Vec<u8>,
    limit: usize,
}

impl Write for SnapshotBuffer {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > self.limit.saturating_sub(self.bytes.len()) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::FileTooLarge,
                "appearance snapshot exceeds its encoded size limit",
            ));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoded_budget_is_exact_and_the_writer_never_retains_an_oversized_chunk() {
        assert_eq!(
            MAX_BYTES,
            64 * 1024 * 1024,
            "approved public snapshot budget"
        );
        let snapshot = AppearanceSnapshot {
            version: 1,
            revision: 1,
            preferences: AppearancePreferences::default(),
        };
        let expected = serde_json::to_vec_pretty(&snapshot).expect("reference encoding");
        assert_eq!(
            encode_snapshot(&snapshot, expected.len()),
            Ok(expected.clone())
        );
        assert_eq!(
            encode_snapshot(&snapshot, expected.len() + 1),
            Ok(expected.clone())
        );
        assert_eq!(
            encode_snapshot(&snapshot, expected.len() - 1),
            Err(AppearanceError::Invalid)
        );
        let mut buffer = SnapshotBuffer {
            bytes: Vec::new(),
            limit: 8,
        };
        buffer.write_all(b"12345").expect("within budget");
        let error = buffer.write_all(b"6789").expect_err("oversized chunk");
        assert_eq!(error.kind(), std::io::ErrorKind::FileTooLarge);
        assert_eq!(buffer.bytes, b"12345");
        buffer.write_all(b"678").expect("exactly at budget");
        assert_eq!(buffer.bytes, b"12345678");
        assert_eq!(
            AppearanceError::from(std::io::Error::other("disk fixture")),
            AppearanceError::Unavailable
        );
    }

    #[test]
    fn bounded_io_refuses_oversize_without_publishing_or_overwriting_the_snapshot() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let directory =
            std::env::temp_dir().join(format!("appearance-budget-{}-{nonce}", std::process::id()));
        let store = AppearanceStore::new(&directory);
        let baseline = store
            .save(None, &AppearancePreferences::default())
            .expect("baseline");
        let bytes = fs::read(&store.path).expect("baseline bytes");
        assert_eq!(
            store.load_with_limit(bytes.len() as u64),
            Ok(Some(baseline.clone()))
        );
        assert_eq!(
            store.load_with_limit(bytes.len() as u64 + 1),
            Ok(Some(baseline.clone()))
        );
        assert_eq!(
            store.load_with_limit(bytes.len() as u64 - 1),
            Err(AppearanceError::Invalid)
        );
        assert_eq!(
            fs::read(&store.path).expect("read refusal preserves disk"),
            bytes
        );
        let mut edited = baseline.preferences.clone();
        edited.dark_theme_id = "x".repeat(10_000).into();
        edited.locale = "ar".into();
        assert_eq!(
            store.save_with_limit(None, &edited, bytes.len()),
            Err(AppearanceError::Changed),
            "stale CAS remains the first refusal"
        );
        assert_eq!(
            store.save_with_limit(Some(&baseline), &edited, bytes.len()),
            Err(AppearanceError::Invalid)
        );
        assert_eq!(
            fs::read(&store.path).expect("serialization refusal preserves disk"),
            bytes
        );
        assert_eq!(edited.dark_theme_id.len(), 10_000);
        assert_eq!(edited.locale, "ar");
        let mut entries: Vec<_> = fs::read_dir(&directory)
            .expect("fixture directory")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        entries.sort();
        assert_eq!(
            entries,
            vec![
                std::ffi::OsString::from("appearance.json"),
                std::ffi::OsString::from("appearance.lock")
            ]
        );
        assert_eq!(store.load(), Ok(Some(baseline.clone())));
        store
            .save(Some(&baseline), &edited)
            .expect("explicit save under the public budget");
        fs::remove_dir_all(directory).expect("remove owned fixture");
    }

    #[test]
    fn long_theme_ids_keep_runtime_copies_cas_and_unrelated_appearance_edits_writable() {
        use openchamber_native_core::theme_document::JsString;
        let ascii = JsString::from("x".repeat(10_000));
        let escaped = JsString::from_units([65, 0xd800, 0x0000, 0x0001, 34, 92, 66].repeat(2_000));
        for id in [ascii, escaped] {
            let nonce = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos();
            let directory = std::env::temp_dir()
                .join(format!("appearance-long-id-{}-{nonce}", std::process::id()));
            let store = AppearanceStore::new(&directory);
            let baseline = store
                .save(None, &AppearancePreferences::default())
                .expect("small baseline snapshot");
            let mut preferences = baseline.preferences.clone();
            preferences.dark_theme_id = id.clone();
            let runtime = format!(
                r#"{{"mode":"dark","lightThemeId":"openchamber-light","darkThemeId":{}}}"#,
                id.json(),
            );
            preferences.runtime_themes = serde_json::from_str(&format!(
                r#"{{"runtime-a":{runtime},"runtime-b":{runtime}}}"#,
            ))
            .expect("exact runtime-scoped identity copies");
            preferences.runtime_theme_pending = serde_json::from_str(
                r#"{"runtime-a":{"mode":true,"light":false,"dark":true},"runtime-b":{"mode":false,"light":false,"dark":true}}"#,
            ).expect("pending runtime edits");
            preferences
                .validate()
                .expect("canonical accepted selection");
            // Retain the old 16 KiB refusal as a deterministic red-case check.
            assert_eq!(
                store.save_with_limit(Some(&baseline), &preferences, 16 * 1024),
                Err(AppearanceError::Invalid),
            );
            assert_eq!(store.load(), Ok(Some(baseline.clone())));
            let selected = store
                .save(Some(&baseline), &preferences)
                .expect("accepted long theme selection must remain persistable");
            assert_eq!(
                store.load().expect("reload long IDs"),
                Some(selected.clone())
            );
            assert_eq!(selected.preferences.dark_theme_id.units(), id.units());
            let selected_bytes = fs::read(&store.path).expect("saved selection bytes");
            assert!(
                selected_bytes.len() > 16 * 1024,
                "regression exceeds the old snapshot limit"
            );
            let retained_runtimes = preferences.runtime_themes.clone();
            let retained_pending = preferences.runtime_theme_pending.clone();
            preferences.locale = "ar".into();
            preferences.ui_font = "inter".into();
            preferences.mono_font = "jetbrains-mono".into();
            preferences.font_size = 125;
            assert_eq!(
                store.save(Some(&baseline), &preferences),
                Err(AppearanceError::Changed)
            );
            assert_eq!(
                fs::read(&store.path).expect("CAS preserves disk"),
                selected_bytes
            );
            assert_eq!(
                preferences.dark_theme_id.units(),
                id.units(),
                "CAS preserves caller identity"
            );
            assert_eq!(preferences.locale, "ar", "CAS preserves caller edits");
            let edited = store
                .save(Some(&selected), &preferences)
                .expect("font, locale and size edits remain writable with long theme IDs");
            assert_eq!(
                store.load().expect("reload edited preferences"),
                Some(edited.clone())
            );
            assert_eq!(edited.preferences, preferences);
            assert_eq!(edited.preferences.runtime_themes, retained_runtimes);
            assert_eq!(edited.preferences.runtime_theme_pending, retained_pending);
            fs::remove_dir_all(directory).expect("remove owned fixture");
        }
    }

    #[test]
    fn surrogate_selections_roundtrip_and_failed_cas_preserves_both_snapshots() {
        use openchamber_native_core::theme_document::JsString;
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let directory =
            std::env::temp_dir().join(format!("appearance-utf16-{}-{nonce}", std::process::id()));
        let store = AppearanceStore::new(&directory);
        let mut preferences = AppearancePreferences {
            dark_theme_id: JsString::from_units(vec![65, 0xd800, 66]),
            ..Default::default()
        };
        let first = store.save(None, &preferences).expect("save exact units");
        assert_eq!(store.load().expect("reload"), Some(first.clone()));
        let bytes = fs::read(&store.path).expect("saved bytes");
        assert!(
            String::from_utf8(bytes.clone())
                .expect("JSON UTF-8")
                .contains("\\ud800")
        );
        preferences.dark_theme_id = "A�B".into();
        assert_eq!(
            store.save(None, &preferences),
            Err(AppearanceError::Changed)
        );
        assert_eq!(preferences.dark_theme_id, "A�B");
        assert_eq!(fs::read(&store.path).expect("unchanged bytes"), bytes);
        assert_eq!(first.preferences.dark_theme_id.units(), &[65, 0xd800, 66]);
        let second = store
            .save(Some(&first), &preferences)
            .expect("explicit retry");
        assert_eq!(store.load().expect("latest"), Some(second));
        fs::remove_dir_all(directory).expect("remove owned fixture");
    }

    #[test]
    fn validated_v1_roundtrip_rejects_future_versions_and_invalid_fields() {
        let snapshot = AppearanceSnapshot {
            version: 1,
            revision: 1,
            preferences: AppearancePreferences::default(),
        };
        let bytes = serde_json::to_vec(&snapshot).expect("serialize preferences");
        assert_eq!(AppearanceSnapshot::parse(&bytes), Ok(snapshot));
        let value: serde_json::Value = serde_json::from_slice(&bytes).expect("valid JSON");
        for (pointer, bad) in [
            ("/version", serde_json::json!(2)),
            ("/preferences/mode", serde_json::json!("auto")),
            ("/preferences/locale", serde_json::json!("xx")),
            (
                "/preferences/lightThemeId",
                serde_json::json!("openchamber-dark"),
            ),
            ("/preferences/fontSize", serde_json::json!(201)),
            ("/preferences/uiFont", serde_json::json!("unregistered")),
        ] {
            let mut invalid = value.clone();
            *invalid.pointer_mut(pointer).expect("existing field") = bad;
            assert_eq!(
                AppearanceSnapshot::parse(&serde_json::to_vec(&invalid).expect("JSON")),
                Err(AppearanceError::Invalid),
                "reject {pointer}"
            );
        }
        assert_eq!(
            AppearanceSnapshot::parse(b"{}"),
            Err(AppearanceError::Invalid)
        );
    }

    #[test]
    fn cas_distinguishes_missing_and_refuses_conflicts_and_invalid_snapshots() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let directory =
            std::env::temp_dir().join(format!("appearance-test-{}-{nonce}", std::process::id()));
        let store = AppearanceStore::new(&directory);
        assert_eq!(store.load(), Ok(None));
        let mut draft = AppearancePreferences::default();
        let saved = store.save(None, &draft).expect("first save");
        assert_eq!(store.load(), Ok(Some(saved.clone())));
        draft.locale = "ar".to_owned();
        assert_eq!(store.save(None, &draft), Err(AppearanceError::Changed));
        assert_eq!(draft.locale, "ar", "CAS failure preserves caller edits");
        assert_eq!(store.load(), Ok(Some(saved.clone())));
        let second = store
            .save(Some(&saved), &draft)
            .expect("ordered second save");
        assert_eq!(second.revision, 2);
        fs::write(&store.path, b"invalid snapshot").expect("write invalid fixture");
        assert_eq!(
            store.save(Some(&second), &draft),
            Err(AppearanceError::Invalid)
        );
        assert_eq!(
            fs::read(&store.path).expect("read fixture"),
            b"invalid snapshot"
        );
        fs::remove_dir_all(directory).expect("remove owned fixture");
    }
}
