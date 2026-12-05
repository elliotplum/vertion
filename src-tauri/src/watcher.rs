use notify_debouncer_mini::{new_debouncer, notify::RecursiveMode};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{mpsc::channel, Arc, Mutex},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::AppHandle;

const AUDIO_EXTENSIONS: &[&str] = &["wav", "aif", "aiff", "mp3", "flac"];
const REQUIRED_STABLE_FOR: Duration = Duration::from_secs(3);

fn modified_millis(path: &Path) -> Option<u128> {
    fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis())
}

fn initial_files(watch_dir: &Path) -> HashMap<PathBuf, u128> {
    let mut existing = HashMap::new();
    let Ok(entries) = fs::read_dir(watch_dir) else {
        return existing;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if is_audio_file(&path) {
            if let Some(modified) = modified_millis(&path) {
                existing.insert(path, modified);
            }
        }
    }
    existing
}

fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| AUDIO_EXTENSIONS.iter().any(|allowed| extension.eq_ignore_ascii_case(allowed)))
        .unwrap_or(false)
}

pub fn start_watcher(app_handle: AppHandle, watch_dir: PathBuf) {
    thread::spawn(move || {
        let started_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis())
            .unwrap_or_default();
        let (tx, rx) = channel();
        let mut debouncer = match new_debouncer(Duration::from_millis(300), tx) {
            Ok(debouncer) => debouncer,
            Err(error) => {
                eprintln!("Could not initialize export folder watcher: {error}");
                return;
            }
        };
        if let Err(error) = debouncer.watcher().watch(&watch_dir, RecursiveMode::NonRecursive) {
            eprintln!("Could not watch export folder {}: {error}", watch_dir.display());
            return;
        }
        // Register first so startup changes are not missed; the timestamp snapshot lets us ignore files that were already present.
        let startup_files = initial_files(&watch_dir);

        let pending = Arc::new(Mutex::new(HashSet::<PathBuf>::new()));
        let processed = Arc::new(Mutex::new(HashSet::<(PathBuf, u128)>::new()));

        for result in rx {
            match result {
                Ok(events) => {
                    for event in events {
                        let path = event.path;
                        if !is_audio_file(&path) {
                            continue;
                        }

                        let Some(modified) = modified_millis(&path) else {
                            continue;
                        };
                        if startup_files.get(&path) == Some(&modified)
                            && modified <= started_at
                        {
                            continue;
                        }

                        if let Ok(mut active) = pending.lock() {
                            if !active.insert(path.clone()) {
                                continue;
                            }
                        } else {
                            eprintln!("Export watcher state lock was poisoned.");
                            continue;
                        }

                        let app = app_handle.clone();
                        let pending_paths = Arc::clone(&pending);
                        let seen = Arc::clone(&processed);
                        thread::spawn(move || {
                            let Some((stable_modified, exported_at)) = wait_for_stable_file(&path) else {
                                if let Ok(mut active) = pending_paths.lock() {
                                    active.remove(&path);
                                }
                                return;
                            };

                            // Debounced notifications repeat during one write; path plus mtime prevents duplicate version rows.
                            let signature = (path.clone(), stable_modified);
                            let should_record = match seen.lock() {
                                Ok(mut entries) => entries.insert(signature.clone()),
                                Err(_) => {
                                    eprintln!("Export watcher de-duplication state lock was poisoned.");
                                    false
                                }
                            };
                            if should_record {
                                if let Err(error) = crate::record_finished_export(&app, &path, &exported_at) {
                                    eprintln!("Could not record completed export {}: {error}", path.display());
                                    if let Ok(mut entries) = seen.lock() {
                                        entries.remove(&signature);
                                    }
                                }
                            }
                            if let Ok(mut active) = pending_paths.lock() {
                                active.remove(&path);
                            }
                        });
                    }
                }
                Err(errors) => eprintln!("Export folder watch error: {errors:?}"),
            }
        }
    });
}

fn wait_for_stable_file(path: &Path) -> Option<(u128, String)> {
    let mut last_size = None;
    let mut stable_since = None;

    // Ableton writes bounces progressively, so only a non-empty file unchanged for three seconds is treated as finished.
    loop {
        let metadata = fs::metadata(path).ok()?;
        if !metadata.is_file() || metadata.len() == 0 {
            last_size = None;
            stable_since = None;
        } else if last_size == Some(metadata.len()) {
            let stable_at = stable_since.get_or_insert_with(std::time::Instant::now);
            if stable_at.elapsed() >= REQUIRED_STABLE_FOR {
                let modified = metadata.modified().ok()?;
                let modified_millis = modified.duration_since(UNIX_EPOCH).ok()?.as_millis();
                let exported_at = chrono::DateTime::<chrono::Utc>::from(modified)
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                return Some((modified_millis, exported_at));
            }
        } else {
            last_size = Some(metadata.len());
            stable_since = Some(std::time::Instant::now());
        }
        thread::sleep(Duration::from_millis(500));
    }
}
