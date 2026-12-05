use rusqlite::{Connection, OptionalExtension, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct ProjectLink {
    pub name: String,
    pub key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Version {
    pub id: i64,
    pub project_id: Option<i64>,
    pub project_key: Option<String>,
    pub project_name: Option<String>,
    pub version_name: String,
    pub file_path: String,
    pub filename: String,
    pub note_text: String,
    pub next_goals: String,
    pub exported_at: String,
    pub timestamp: String,
}

/// Opens the database and brings its schema up to date. Called once at startup; the app then
/// reuses this one connection for every query instead of reopening the file each time.
pub fn init_db(db_path: &PathBuf) -> Result<Connection> {
    let conn = Connection::open(db_path)?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    // Write-ahead logging: a write appends to a log instead of rewriting pages through a rollback
    // journal, so commits are cheaper and reads never wait for writes. NORMAL sync is the
    // recommended pairing; a power cut can lose the last commit but never corrupts the file.
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "foreign_keys", "OFF")?;
    conn.execute_batch("BEGIN IMMEDIATE;")?;

    if table_exists(&conn, "projects")? && !table_has_column(&conn, "projects", "project_key")? {
        conn.execute_batch(
            "
            CREATE TABLE projects_migrated (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                project_key TEXT UNIQUE,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            INSERT INTO projects_migrated (id, name, created_at, updated_at)
                SELECT id, name, created_at, updated_at FROM projects;
            DROP TABLE projects;
            ALTER TABLE projects_migrated RENAME TO projects;
            ",
        )?;
    } else {
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS projects (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                project_key TEXT UNIQUE,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            ",
        )?;
    }

    if table_exists(&conn, "versions")? {
        let project_id_not_null = {
            let mut statement = conn.prepare("PRAGMA table_info(versions)")?;
            let rows = statement.query_map([], |row| {
                Ok((row.get::<_, String>(1)?, row.get::<_, i64>(3)?))
            })?;
            let mut is_not_null = false;
            for row in rows {
                let (name, not_null) = row?;
                is_not_null |= name == "project_id" && not_null != 0;
            }
            is_not_null
        };
        if project_id_not_null {
            let filename_expr = if table_has_column(&conn, "versions", "filename")? {
                "filename"
            } else {
                "file_path"
            };
            let exported_at_expr = if table_has_column(&conn, "versions", "exported_at")? {
                "COALESCE(exported_at, timestamp, CURRENT_TIMESTAMP)"
            } else {
                "COALESCE(timestamp, CURRENT_TIMESTAMP)"
            };
            conn.execute_batch(&format!(
                "
                CREATE TABLE versions_migrated (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
                    version_name TEXT NOT NULL,
                    file_path TEXT NOT NULL,
                    filename TEXT NOT NULL,
                    project_label TEXT,
                    note_text TEXT NOT NULL DEFAULT '',
                    next_goals TEXT NOT NULL DEFAULT '',
                    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                    exported_at TEXT NOT NULL
                );
                INSERT INTO versions_migrated
                    (id, project_id, version_name, file_path, filename, project_label, note_text, next_goals, timestamp, exported_at)
                    SELECT id, project_id, version_name, file_path, {filename_expr}, NULL,
                        COALESCE(note_text, ''), COALESCE(next_goals, ''),
                        COALESCE(timestamp, CURRENT_TIMESTAMP), {exported_at_expr}
                    FROM versions;
                DROP TABLE versions;
                ALTER TABLE versions_migrated RENAME TO versions;
                "
            ))?;
        }
    } else {
        conn.execute_batch(
            "
            CREATE TABLE versions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
                version_name TEXT NOT NULL,
                file_path TEXT NOT NULL,
                filename TEXT NOT NULL,
                project_label TEXT,
                note_text TEXT NOT NULL DEFAULT '',
                next_goals TEXT NOT NULL DEFAULT '',
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                exported_at TEXT NOT NULL
            );
            ",
        )?;
    }

    for (column, definition) in [
        ("filename", "TEXT NOT NULL DEFAULT ''"),
        ("exported_at", "TEXT NOT NULL DEFAULT ''"),
        ("project_label", "TEXT"),
    ] {
        if !table_has_column(&conn, "versions", column)? {
            conn.execute_batch(&format!(
                "ALTER TABLE versions ADD COLUMN {column} {definition};"
            ))?;
        }
    }

    conn.execute_batch(
        "
        CREATE INDEX IF NOT EXISTS idx_versions_proj ON versions(project_id);
        CREATE INDEX IF NOT EXISTS idx_versions_exported_at ON versions(exported_at DESC);
        CREATE INDEX IF NOT EXISTS idx_projects_updated ON projects(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_versions_file_exported ON versions(file_path, exported_at);
        CREATE TABLE IF NOT EXISTS waveforms (
            file_path TEXT PRIMARY KEY NOT NULL,
            file_size INTEGER NOT NULL,
            modified_ms INTEGER NOT NULL,
            duration REAL NOT NULL,
            rms_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS app_state (
            state_key TEXT PRIMARY KEY NOT NULL,
            state_json TEXT NOT NULL,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        ",
    )?;
    conn.execute_batch("COMMIT;")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    Ok(conn)
}

fn table_exists(conn: &Connection, table: &str) -> Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [table],
        |row| row.get(0),
    )
}

fn table_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool> {
    let mut statement = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
    for row in rows {
        if row? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn upsert_project(conn: &Connection, project: &ProjectLink) -> Result<i64> {
    conn.execute(
        "
        INSERT INTO projects (name, project_key, updated_at)
        VALUES (?1, ?2, CURRENT_TIMESTAMP)
        ON CONFLICT(project_key) DO UPDATE SET
            name = excluded.name,
            updated_at = CURRENT_TIMESTAMP
        ",
        [&project.name, &project.key],
    )?;
    conn.query_row(
        "SELECT id FROM projects WHERE project_key = ?1",
        [&project.key],
        |row| row.get(0),
    )
}

fn suggested_version_name(conn: &Connection, project_id: Option<i64>, filename: &str) -> Result<String> {
    let stem = filename.rsplit_once('.').map(|(name, _)| name).unwrap_or(filename);
    let trailing_digits = stem.chars().rev().take_while(|character| character.is_ascii_digit()).count();
    if trailing_digits > 0 {
        let number = &stem[stem.len() - trailing_digits..];
        return Ok(format!("v{number}"));
    }

    let mut statement = match project_id {
        Some(_) => conn.prepare("SELECT version_name FROM versions WHERE project_id = ?1")?,
        None => conn.prepare("SELECT version_name FROM versions WHERE project_id IS NULL")?,
    };
    let version_names = match project_id {
        Some(id) => statement
            .query_map([id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>>>()?,
        None => statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>>>()?,
    };
    let mut highest = 0_i64;
    for version_name in version_names {
        if let Some(number) = version_name
            .strip_prefix('v')
            .and_then(|value| value.parse::<i64>().ok())
        {
            highest = highest.max(number);
        }
    }
    Ok(format!("v{}", highest + 1))
}

pub fn record_version(
    conn: &mut Connection,
    project: Option<&ProjectLink>,
    file_path: &str,
    filename: &str,
    exported_at: &str,
) -> Result<Option<Version>> {
    let transaction = conn.transaction()?;

    let existing: Option<i64> = transaction
        .query_row(
            "SELECT id FROM versions WHERE file_path = ?1 AND exported_at = ?2",
            [file_path, exported_at],
            |row| row.get(0),
        )
        .optional()?;
    if existing.is_some() {
        return Ok(None);
    }

    let project_id = project.map(|link| upsert_project(&transaction, link)).transpose()?;
    let version_name = suggested_version_name(&transaction, project_id, filename)?;
    transaction.execute(
        "
        INSERT INTO versions
            (project_id, version_name, file_path, filename, note_text, next_goals, timestamp, exported_at)
        VALUES (?1, ?2, ?3, ?4, '', '', ?5, ?5)
        ",
        rusqlite::params![project_id, version_name, file_path, filename, exported_at],
    )?;
    let id = transaction.last_insert_rowid();
    transaction.commit()?;

    load_version(conn, id).map(Some)
}

pub fn load_version(conn: &Connection, id: i64) -> Result<Version> {
    conn.query_row(
        "
        SELECT v.id, v.project_id, p.project_key, COALESCE(p.name, v.project_label), v.version_name, v.file_path,
               v.filename, COALESCE(v.note_text, ''), COALESCE(v.next_goals, ''),
               v.exported_at, COALESCE(v.timestamp, v.exported_at)
        FROM versions v
        LEFT JOIN projects p ON p.id = v.project_id
        WHERE v.id = ?1
        ",
        [id],
        |row| {
            Ok(Version {
                id: row.get(0)?,
                project_id: row.get(1)?,
                project_key: row.get(2)?,
                project_name: row.get(3)?,
                version_name: row.get(4)?,
                file_path: row.get(5)?,
                filename: row.get(6)?,
                note_text: row.get(7)?,
                next_goals: row.get(8)?,
                exported_at: row.get(9)?,
                timestamp: row.get(10)?,
            })
        },
    )
}

pub fn list_versions(conn: &Connection) -> Result<Vec<Version>> {
    let mut statement = conn.prepare(
        "
        SELECT v.id, v.project_id, p.project_key, COALESCE(p.name, v.project_label), v.version_name, v.file_path,
               v.filename, COALESCE(v.note_text, ''), COALESCE(v.next_goals, ''),
               v.exported_at, COALESCE(v.timestamp, v.exported_at)
        FROM versions v
        LEFT JOIN projects p ON p.id = v.project_id
        ORDER BY v.exported_at DESC, v.id DESC
        ",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(Version {
            id: row.get(0)?,
            project_id: row.get(1)?,
            project_key: row.get(2)?,
            project_name: row.get(3)?,
            version_name: row.get(4)?,
            file_path: row.get(5)?,
            filename: row.get(6)?,
            note_text: row.get(7)?,
            next_goals: row.get(8)?,
            exported_at: row.get(9)?,
            timestamp: row.get(10)?,
        })
    })?;
    rows.collect()
}

pub fn save_version_note(
    conn: &mut Connection,
    id: i64,
    version_name: &str,
    note_text: &str,
    next_goals: &str,
    project_label: Option<&str>,
    project: Option<&ProjectLink>,
) -> Result<()> {
    let transaction = conn.transaction()?;
    let project_id = project.map(|link| upsert_project(&transaction, link)).transpose()?;
    let updated = transaction.execute(
        "
        UPDATE versions
        SET version_name = ?1, note_text = ?2, next_goals = ?3, project_id = ?4, project_label = ?5
        WHERE id = ?6
        ",
        rusqlite::params![version_name, note_text, next_goals, project_id, project_label, id],
    )?;
    if updated == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    transaction.commit()
}

pub fn load_app_state(conn: &Connection, key: &str) -> Result<Option<String>> {
    conn.query_row(
        "SELECT state_json FROM app_state WHERE state_key = ?1",
        [key],
        |row| row.get(0),
    )
    .optional()
}

pub fn save_app_state(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "
        INSERT INTO app_state (state_key, state_json, updated_at)
        VALUES (?1, ?2, CURRENT_TIMESTAMP)
        ON CONFLICT(state_key) DO UPDATE SET
            state_json = excluded.state_json,
            updated_at = CURRENT_TIMESTAMP
        ",
        [key, value],
    )?;
    Ok(())
}

/// A previously computed waveform, valid only while the file's size and modified time match.
pub fn load_waveform(conn: &Connection, file_path: &str, file_size: i64, modified_ms: i64) -> Result<Option<(f64, String)>> {
    conn.query_row(
        "SELECT duration, rms_json FROM waveforms WHERE file_path = ?1 AND file_size = ?2 AND modified_ms = ?3",
        rusqlite::params![file_path, file_size, modified_ms],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()
}

pub fn save_waveform(conn: &Connection, file_path: &str, file_size: i64, modified_ms: i64, duration: f64, rms_json: &str) -> Result<()> {
    conn.execute(
        "
        INSERT INTO waveforms (file_path, file_size, modified_ms, duration, rms_json)
        VALUES (?1, ?2, ?3, ?4, ?5)
        ON CONFLICT(file_path) DO UPDATE SET
            file_size = excluded.file_size,
            modified_ms = excluded.modified_ms,
            duration = excluded.duration,
            rms_json = excluded.rms_json
        ",
        rusqlite::params![file_path, file_size, modified_ms, duration, rms_json],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temporary_database(test_name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "vertion-{test_name}-{}-{}.sqlite",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    // WAL mode adds -wal and -shm files next to the database.
    fn remove_database(path: &PathBuf) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    #[test]
    fn records_unassigned_versions_and_deduplicates_path_and_timestamp() {
        let path = temporary_database("dedupe");
        let mut conn = init_db(&path).unwrap();
        let first = record_version(&mut conn, None, "C:/exports/mix-2.wav", "mix-2.wav", "2026-11-04T20:00:00.000Z")
            .unwrap()
            .unwrap();
        let duplicate = record_version(&mut conn, None, "C:/exports/mix-2.wav", "mix-2.wav", "2026-11-04T20:00:00.000Z")
            .unwrap();

        assert_eq!(first.version_name, "v2");
        assert_eq!(first.project_id, None);
        assert!(duplicate.is_none());

        save_version_note(
            &mut conn,
            first.id,
            &first.version_name,
            "Changed the chorus",
            "Tighten the bridge",
            Some("Draft project label"),
            None,
        )
        .unwrap();
        let versions = list_versions(&conn).unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].note_text, "Changed the chorus");
        assert_eq!(versions[0].next_goals, "Tighten the bridge");
        assert_eq!(versions[0].project_name.as_deref(), Some("Draft project label"));

        drop(conn);
        remove_database(&path);
    }

    #[test]
    fn cached_waveform_is_ignored_once_the_file_changes() {
        let path = temporary_database("waveform");
        let conn = init_db(&path).unwrap();
        save_waveform(&conn, "C:/exports/a.wav", 100, 5000, 12.5, "[0.5,1]").unwrap();
        assert_eq!(load_waveform(&conn, "C:/exports/a.wav", 100, 5000).unwrap(), Some((12.5, "[0.5,1]".to_string())));
        assert_eq!(load_waveform(&conn, "C:/exports/a.wav", 101, 5000).unwrap(), None);
        assert_eq!(load_waveform(&conn, "C:/exports/a.wav", 100, 6000).unwrap(), None);
        drop(conn);
        remove_database(&path);
    }

    #[test]
    fn migrates_existing_required_project_link_to_nullable() {
        let path = temporary_database("migration");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "
                CREATE TABLE projects (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL UNIQUE,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE versions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    version_name TEXT NOT NULL,
                    file_path TEXT NOT NULL,
                    note_text TEXT,
                    next_goals TEXT,
                    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                INSERT INTO projects (id, name) VALUES (7, 'Old project');
                INSERT INTO versions (id, project_id, version_name, file_path, note_text, next_goals)
                    VALUES (11, 7, 'v4', 'C:/exports/old.wav', 'kept note', 'kept goal');
                ",
            )
            .unwrap();
        }

        let mut conn = init_db(&path).unwrap();
        let project_id_nullable: i64 = conn.query_row(
            "SELECT \"notnull\" FROM pragma_table_info('versions') WHERE name = 'project_id'",
            [],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(project_id_nullable, 0);
        let migrated_note: String = conn.query_row(
            "SELECT note_text FROM versions WHERE id = 11",
            [],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(migrated_note, "kept note");

        let unassigned = record_version(&mut conn, None, "C:/exports/new.wav", "new.wav", "2026-11-04T21:00:00.000Z")
            .unwrap()
            .unwrap();
        assert_eq!(unassigned.project_id, None);

        drop(conn);
        remove_database(&path);
    }
}
