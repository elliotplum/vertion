use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder,
};
use walkdir::WalkDir;

#[cfg(windows)]
use std::process::Command;
#[cfg(windows)]
use winreg::{enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE}, RegKey};

mod db;
mod watcher;

const EXPORT_FOLDER_STATE_KEY: &str = "export_folder";

struct WatcherState(Mutex<Option<PathBuf>>);

/// The app's one SQLite connection, opened and migrated once at startup. Each query locks it
/// briefly; the Mutex makes sure only one thread (UI command or export watcher) uses it at a time.
struct Database(Mutex<rusqlite::Connection>);

fn database(app: &AppHandle) -> Result<std::sync::MutexGuard<'_, rusqlite::Connection>, String> {
    app.state::<Database>()
        .inner()
        .0
        .lock()
        .map_err(|_| "The app database lock was poisoned.".to_string())
}

#[derive(Deserialize)]
struct StoredProject {
    name: String,
    path: Option<String>,
    #[serde(rename = "lastModifiedAt")]
    last_modified_at: Option<i64>,
}

#[derive(Clone, Serialize)]
struct VersionRecordedEvent {
    version: db::Version,
}

#[cfg(windows)]
struct SingleInstanceGuard(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
fn acquire_single_instance() -> Result<Option<SingleInstanceGuard>, String> {
    use windows_sys::Win32::{
        Foundation::{GetLastError, SetLastError, ERROR_ALREADY_EXISTS},
        System::Threading::CreateMutexW,
    };

    let name: Vec<u16> = "Local\\VertionAppInstance\0".encode_utf16().collect();
    unsafe { SetLastError(0) };
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
    if handle.is_null() {
        return Err(format!("Could not create the single-instance mutex (Windows error {}).", unsafe {
            GetLastError()
        }));
    }
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(handle);
        }
        return Ok(None);
    }
    Ok(Some(SingleInstanceGuard(handle)))
}

#[derive(Serialize, Deserialize, Debug)]
pub struct MediaFile {
    pub name: String,
    pub path: String,
    pub file_type: String,
    pub size: u64,
    pub modified: u64,
    pub created: u64,
}

// `(async)` runs the command on a worker thread. A plain #[tauri::command] runs on the main
// thread, so a slow directory walk would freeze the window until it finished.
#[tauri::command(async)]
fn scan_bounce_folder(folder_path: String) -> Result<Vec<MediaFile>, String> {
    collect_media_files(Path::new(&folder_path), false)
}

fn is_in_samples_folder(path: &Path) -> bool {
    path.components().any(|component| component.as_os_str().to_string_lossy().eq_ignore_ascii_case("samples"))
}

/// Recursively lists Ableton projects and audio files under `root`.
/// `skip_sample_audio` leaves out audio inside "Samples" folders (Ableton's own sample copies).
fn collect_media_files(root: &Path, skip_sample_audio: bool) -> Result<Vec<MediaFile>, String> {
    let mut files = Vec::new();

    if !root.exists() || !root.is_dir() {
        return Err("The provided path is not a valid directory.".into());
    }

    for entry in WalkDir::new(root).into_iter().filter_map(|e| e.ok()) {
        if entry.file_type().is_file() {
            if let Some(ext) = entry.path().extension().and_then(|e| e.to_str()) {
                let ext_lower = ext.to_lowercase();
                let file_type = match ext_lower.as_str() {
                    "als" => "project",
                    "wav" | "mp3" | "flac" | "aif" | "aiff" => "audio",
                    _ => continue,
                };
                if skip_sample_audio && file_type == "audio" && is_in_samples_folder(entry.path()) {
                    continue;
                }

                let metadata = entry.metadata().ok();
                let size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
                
                let modified = metadata.as_ref()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);

                let created = metadata.as_ref()
                    .and_then(|m| m.created().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(modified);

                files.push(MediaFile {
                    name: entry.file_name().to_string_lossy().into_owned(),
                    path: entry.path().to_string_lossy().into_owned(),
                    file_type: file_type.to_string(),
                    size,
                    modified,
                    created,
                });
            }
        }
    }

    Ok(files)
}

fn find_recs_folders(project_path: &str) -> Result<Vec<String>, String> {
    let path = Path::new(project_path);
    let start = if path.extension().and_then(|extension| extension.to_str())
        .map(|extension| extension.eq_ignore_ascii_case("als"))
        .unwrap_or(false)
    {
        path.parent().ok_or("The project file has no parent directory.")?
    } else {
        path
    };

    let mut recs_folders = Vec::new();
    for ancestor in start.ancestors() {
        let entries = fs::read_dir(ancestor)
            .map_err(|error| format!("Could not inspect {}: {error}", ancestor.display()))?;
        for entry in entries {
            let entry = entry.map_err(|error| format!("Could not inspect a folder in {}: {error}", ancestor.display()))?;
            if !entry.file_type()
                .map_err(|error| format!("Could not inspect {}: {error}", entry.path().display()))?
                .is_dir()
            {
                continue;
            }

            let folder_name = entry.file_name().to_string_lossy().trim_matches(|character: char| !character.is_alphanumeric()).to_string();
            if folder_name.eq_ignore_ascii_case("RECS") {
                recs_folders.push(entry.path().to_string_lossy().into_owned());
            }
        }
    }

    Ok(recs_folders)
}

fn find_ableton_sessions_root(project_path: &str) -> Result<Option<String>, String> {
    let path = Path::new(project_path);
    let start = if path.extension().and_then(|extension| extension.to_str())
        .map(|extension| extension.eq_ignore_ascii_case("als"))
        .unwrap_or(false)
    {
        path.parent().ok_or("The project file has no parent directory.")?
    } else {
        path
    };

    for ancestor in start.ancestors() {
        let Some(name) = ancestor.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let normalized_name: String = name
            .chars()
            .filter(|character| character.is_ascii_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect();
        if normalized_name == "abletonsessions" {
            return Ok(Some(ancestor.to_string_lossy().into_owned()));
        }
    }

    Ok(None)
}

/// The folder whose files belong to a project: an .als file's parent folder, or the path itself.
/// Mirrors getHistoryFolder in the frontend.
fn history_folder(path: &str) -> String {
    if path.to_ascii_lowercase().ends_with(".als") {
        let end = path.rfind(['/', '\\']).unwrap_or(0);
        path[..end].to_string()
    } else {
        path.trim_end_matches(['/', '\\']).to_string()
    }
}

fn comparable_path(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

#[derive(Serialize)]
struct HistoryScan {
    files: Vec<MediaFile>,
    folders_scanned: usize,
    folders_failed: usize,
    discovery_failed: bool,
}

/// Everything the History views need in one call. The frontend used to make one IPC call per
/// project to find RECS folders and one per folder to scan it, and because the Ableton Sessions
/// root contains every project folder, most files were walked and sent twice.
#[tauri::command(async)]
fn scan_history(
    scan_paths: Vec<String>,
    discovery_paths: Vec<String>,
    root_search_path: Option<String>,
) -> HistoryScan {
    let mut discovery_failed = false;
    let mut folders: Vec<String> = scan_paths;
    for project_path in &discovery_paths {
        match find_recs_folders(project_path) {
            Ok(recs_folders) => folders.extend(recs_folders),
            Err(error) => {
                eprintln!("Unable to discover nearby RECS folders: {error}");
                discovery_failed = true;
            }
        }
    }
    if let Some(search_path) = root_search_path {
        match find_ableton_sessions_root(&search_path) {
            Ok(Some(root)) => folders.push(root),
            Ok(None) => {}
            Err(error) => {
                eprintln!("Unable to discover Ableton Sessions root: {error}");
                discovery_failed = true;
            }
        }
    }

    let mut seen = HashSet::new();
    let folders: Vec<String> = folders
        .iter()
        .map(|folder| history_folder(folder))
        .filter(|folder| !folder.is_empty() && seen.insert(folder.clone()))
        .collect();
    let comparable: Vec<String> = folders.iter().map(|folder| comparable_path(folder)).collect();
    let is_folder: Vec<bool> = folders.iter().map(|folder| Path::new(folder).is_dir()).collect();

    let mut files = Vec::new();
    let mut folders_failed = 0;
    for (index, folder) in folders.iter().enumerate() {
        // Skip a folder that another listed folder will walk anyway (same folder listed twice
        // with different letter case, or a folder inside it). A missing folder still counts as
        // failed, so the History error messages are unchanged.
        let covered_by_another = comparable.iter().enumerate().any(|(other, other_path)| {
            other != index
                && is_folder[other]
                && (comparable[index].starts_with(&format!("{other_path}/"))
                    || (comparable[index] == *other_path && other < index))
        });
        if covered_by_another {
            if !is_folder[index] {
                folders_failed += 1;
            }
            continue;
        }
        match collect_media_files(Path::new(folder), true) {
            Ok(found) => files.extend(found),
            Err(error) => {
                eprintln!("Unable to scan project history at {folder}: {error}");
                folders_failed += 1;
            }
        }
    }

    HistoryScan {
        files,
        folders_scanned: folders.len(),
        folders_failed,
        discovery_failed,
    }
}

#[cfg(windows)]
fn ableton_executable_from_install_dir(path: &Path) -> Option<std::path::PathBuf> {
    if path.is_file()
        && path.extension().and_then(|extension| extension.to_str()) == Some("exe")
        && path.file_name().and_then(|name| name.to_str())
            .map(|name| name.to_lowercase().starts_with("ableton live"))
            .unwrap_or(false)
    {
        return Some(path.to_path_buf());
    }

    let directories = [path.to_path_buf(), path.join("Program")];
    for directory in directories {
        let Ok(entries) = fs::read_dir(directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let candidate = entry.path();
            if candidate.is_file()
                && candidate.extension().and_then(|extension| extension.to_str())
                    .map(|extension| extension.eq_ignore_ascii_case("exe"))
                    .unwrap_or(false)
                && candidate.file_name().and_then(|name| name.to_str())
                    .map(|name| name.to_lowercase().starts_with("ableton live"))
                    .unwrap_or(false)
            {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(windows)]
fn registered_ableton_executable() -> Option<std::path::PathBuf> {
    let mut install_candidates = Vec::new();
    let registry_roots = [
        RegKey::predef(HKEY_CURRENT_USER),
        RegKey::predef(HKEY_LOCAL_MACHINE),
    ];

    for root in &registry_roots {
        for key_path in [
            "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
            "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
            "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        ] {
            let Ok(key) = root.open_subkey(key_path) else {
                continue;
            };
            for subkey_name in key.enum_keys().flatten() {
                let Ok(subkey) = key.open_subkey(&subkey_name) else {
                    continue;
                };
                let name = subkey_name.to_lowercase();
                let display_name = subkey.get_value::<String, _>("DisplayName")
                    .unwrap_or_default()
                    .to_lowercase();
                if !name.contains("ableton live") && !display_name.contains("ableton live") {
                    continue;
                }

                for value_name in ["", "DisplayIcon", "InstallLocation"] {
                    if let Ok(value) = subkey.get_value::<String, _>(value_name) {
                        let candidate = value
                            .split(',')
                            .next()
                            .unwrap_or_default()
                            .trim()
                            .trim_matches('"');
                        if !candidate.is_empty() {
                            install_candidates.push(std::path::PathBuf::from(candidate));
                        }
                    }
                }
            }
        }
    }

    install_candidates.iter()
        .find_map(|candidate| ableton_executable_from_install_dir(candidate))
}

#[tauri::command(async)]
fn open_ableton_project(project_file: String) -> Result<(), String> {
    let project_path = Path::new(&project_file);
    if !project_path.is_file() || !project_path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.eq_ignore_ascii_case("als"))
        .unwrap_or(false)
    {
        return Err(format!("Ableton project file does not exist: {project_file}"));
    }

    #[cfg(windows)]
    {
        let executable = registered_ableton_executable().ok_or_else(|| {
            "Could not locate Ableton Live. Check that Ableton Live is installed, then try again.".to_string()
        })?;
        Command::new(&executable)
            .arg(project_path)
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("Could not start {}: {error}", executable.display()))
    }

    #[cfg(not(windows))]
    {
        Err("Opening Ableton projects is currently supported on Windows only.".into())
    }
}

fn app_database_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let app_data_dir = app.path().app_data_dir().map_err(|error| error.to_string())?;
    fs::create_dir_all(&app_data_dir)
        .map_err(|error| format!("Could not create app data directory: {error}"))?;
    Ok(app_data_dir.join("vertion.sqlite"))
}

fn validate_state_key(key: &str) -> Result<(), String> {
    match key {
        "projects" | "settings" => Ok(()),
        _ => Err("Unsupported app state key.".into()),
    }
}

#[tauri::command]
fn load_user_data(app: tauri::AppHandle, key: String) -> Result<Option<serde_json::Value>, String> {
    validate_state_key(&key)?;
    let stored = db::load_app_state(&*database(&app)?, &key)
        .map_err(|error| format!("Could not load {key} from app database: {error}"))?;
    stored
        .map(|json| serde_json::from_str(&json).map_err(|error| format!("Stored {key} data is invalid: {error}")))
        .transpose()
}

#[tauri::command]
fn save_user_data(app: tauri::AppHandle, key: String, data: serde_json::Value) -> Result<(), String> {
    validate_state_key(&key)?;
    let json = serde_json::to_string(&data)
        .map_err(|error| format!("Could not encode {key} data: {error}"))?;
    db::save_app_state(&*database(&app)?, &key, &json)
        .map_err(|error| format!("Could not save {key} to app database: {error}"))
}

fn stored_projects(app: &AppHandle) -> Result<Vec<StoredProject>, String> {
    let stored = db::load_app_state(&*database(app)?, "projects")
        .map_err(|error| format!("Could not load projects for export matching: {error}"))?;
    stored
        .map(|json| serde_json::from_str(&json)
            .map_err(|error| format!("Stored project data is invalid: {error}")))
        .transpose()
        .map(|projects| projects.unwrap_or_default())
}

fn normalized_project_key(project_path: &str) -> String {
    let path = Path::new(project_path);
    let folder = if path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.eq_ignore_ascii_case("als"))
        .unwrap_or(false)
    {
        path.parent().unwrap_or(path)
    } else {
        path
    };
    let normalized = folder.canonicalize().unwrap_or_else(|_| folder.to_path_buf());
    normalized.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase()
}

fn clean_match_name(value: &str) -> String {
    let without_extension = value.rsplit_once('.')
        .filter(|(_, extension)| {
            ["als", "wav", "mp3", "flac", "aiff", "aif"]
                .iter()
                .any(|supported| extension.eq_ignore_ascii_case(supported))
        })
        .map(|(stem, _)| stem)
        .unwrap_or(value);
    let mut cleaned = String::new();
    let mut skip_group = false;
    for character in without_extension.to_lowercase().chars() {
        if character == '[' {
            skip_group = true;
        } else if character == ']' {
            skip_group = false;
        } else if !skip_group {
            cleaned.push(if character.is_ascii_alphanumeric() { character } else { ' ' });
        }
    }
    cleaned
        .split_whitespace()
        .filter(|token| {
            !["backup", "project", "session", "mix", "master"].contains(token)
                && !(token.starts_with('v')
                    && token[1..].chars().all(|character| character.is_ascii_digit()))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn choose_export_project(
    app: &AppHandle,
    file_path: &Path,
    filename: &str,
    exported_at_millis: i64,
) -> Result<Option<db::ProjectLink>, String> {
    let projects = stored_projects(app)?;
    let audio_parent = file_path.parent()
        .map(|parent| normalized_project_key(&parent.to_string_lossy()))
        .unwrap_or_default();
    let audio_path = file_path.to_string_lossy().to_lowercase();
    let clean_audio = clean_match_name(filename);
    let mut best: Option<(i64, db::ProjectLink)> = None;
    let mut tied_best = false;

    for project in projects {
        let Some(project_path) = project.path.as_deref().filter(|path| !path.trim().is_empty()) else {
            continue;
        };
        let project_folder = normalized_project_key(project_path);
        let same_folder = audio_parent == project_folder || audio_path.contains(&project.name.to_lowercase());
        let clean_project = clean_match_name(&project.name);
        let similar_naming = !clean_audio.is_empty()
            && !clean_project.is_empty()
            && (clean_audio.contains(&clean_project) || clean_project.contains(&clean_audio));
        let project_modified = project.last_modified_at.unwrap_or_default() / 1000;
        let audio_modified = exported_at_millis / 1000;
        let time_diff = (audio_modified - project_modified).abs();
        let bounce_created_recently = time_diff < 30 * 24 * 60 * 60;
        let project_saved_recently = project_modified >= audio_modified
            && project_modified - audio_modified < 30 * 24 * 60 * 60;

        let confidence = (if same_folder { 20 } else { 0 })
            + (if similar_naming { 10 } else { 0 })
            + (if bounce_created_recently { 30 } else { 0 })
            + (if project_saved_recently { 40 } else { 0 });

        if confidence < 70 {
            continue;
        }
        let link = db::ProjectLink {
            name: project.name,
            key: project_folder,
        };
        match best.as_ref() {
            Some((best_score, _)) if confidence < *best_score => {}
            Some((best_score, _)) if confidence == *best_score => tied_best = true,
            _ => {
                best = Some((confidence, link));
                tied_best = false;
            }
        }
    }

    // Weak or ambiguous evidence must not silently attach an export to the wrong project.
    Ok(if tied_best { None } else { best.map(|(_, project)| project) })
}

pub fn record_finished_export(app: &AppHandle, path: &Path, exported_at: &str) -> Result<(), String> {
    let metadata = fs::metadata(path)
        .map_err(|error| format!("Could not inspect completed export {}: {error}", path.display()))?;
    let modified_millis = metadata.modified()
        .map_err(|error| format!("Could not read export timestamp {}: {error}", path.display()))?
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| format!("Export timestamp is invalid {}: {error}", path.display()))?
        .as_millis() as i64;
    let filename = path.file_name()
        .ok_or_else(|| format!("Export path has no filename: {}", path.display()))?
        .to_string_lossy()
        .into_owned();
    let matched_project = match choose_export_project(app, path, &filename, modified_millis) {
        Ok(project) => project,
        Err(error) => {
            // A corrupt or unavailable dashboard project list must not discard an otherwise finished export.
            eprintln!("Could not match export to a project; recording it as unassigned: {error}");
            None
        }
    };
    let recorded = db::record_version(
        &mut *database(app)?,
        matched_project.as_ref(),
        &path.to_string_lossy(),
        &filename,
        exported_at,
    )
    .map_err(|error| format!("Could not insert export version: {error}"))?;
    // The database lock was released at the end of the statement above, before notifying.
    if let Some(version) = recorded {
        app.emit("version-recorded", VersionRecordedEvent { version: version.clone() })
            .map_err(|error| format!("Could not notify the frontend about the export: {error}"))?;
        show_export_popup(app)?;
    }
    Ok(())
}

fn show_export_popup(app: &AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window("export-note") else {
        return Err("The export note window is not available.".into());
    };
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
        };
        let hwnd = window.hwnd().map_err(|error| format!("Could not access export note window: {error}"))?;
        let shown = unsafe {
            SetWindowPos(
                hwnd.0,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
            )
        };
        if shown == 0 {
            return Err(format!(
                "Could not show export note window without activating it (Windows error {}).",
                unsafe { windows_sys::Win32::Foundation::GetLastError() }
            ));
        }
    }
    #[cfg(not(windows))]
    window.show().map_err(|error| format!("Could not show export note window: {error}"))?;
    Ok(())
}

#[tauri::command]
fn get_export_folder(app: AppHandle) -> Result<Option<String>, String> {
    let saved = db::load_app_state(&*database(&app)?, EXPORT_FOLDER_STATE_KEY)
        .map_err(|error| format!("Could not load the export folder setting: {error}"))?;
    let folder = saved
        .map(|json| serde_json::from_str::<String>(&json)
            .map_err(|error| format!("Stored export folder setting is invalid: {error}")))
        .transpose()?;
    Ok(folder.filter(|path| Path::new(path).is_dir()))
}

#[tauri::command]
fn set_export_folder(app: AppHandle, folder_path: String, state: tauri::State<'_, WatcherState>) -> Result<(), String> {
    let path = PathBuf::from(&folder_path);
    if !path.is_dir() {
        return Err("The selected export folder does not exist or is not a directory.".into());
    }
    let canonical_path = path.canonicalize()
        .map_err(|error| format!("Could not resolve export folder: {error}"))?;
    let mut active_path = state.0.lock()
        .map_err(|_| "Export watcher state lock was poisoned.".to_string())?;
    if let Some(current) = active_path.as_ref() {
        if current == &canonical_path {
            return Ok(());
        }
        return Err("The export watcher is already running for another folder. Restart Vertion to change folders.".into());
    }

    let json = serde_json::to_string(&canonical_path.to_string_lossy().to_string())
        .map_err(|error| format!("Could not encode export folder setting: {error}"))?;
    db::save_app_state(&*database(&app)?, EXPORT_FOLDER_STATE_KEY, &json)
        .map_err(|error| format!("Could not save export folder setting: {error}"))?;
    watcher::start_watcher(app.clone(), canonical_path.clone());
    *active_path = Some(canonical_path);
    Ok(())
}

#[tauri::command]
fn list_versions(app: AppHandle) -> Result<Vec<db::Version>, String> {
    db::list_versions(&*database(&app)?)
        .map_err(|error| format!("Could not load recorded export versions: {error}"))
}

#[tauri::command]
fn save_version_note(
    app: AppHandle,
    version_id: i64,
    version_name: String,
    note_text: String,
    next_goals: String,
    project_name: String,
    project_path: Option<String>,
) -> Result<(), String> {
    let projects = stored_projects(&app)?;
    let has_project_path = project_path.is_some();
    let selected_project = project_path.as_deref().and_then(|selected_path| {
        projects.into_iter().find(|project| {
            project.path.as_deref()
                .map(|path| normalized_project_key(path) == normalized_project_key(selected_path))
                .unwrap_or(false)
        })
    });
    if has_project_path && selected_project.is_none() {
        return Err("The selected project is no longer available in the dashboard.".into());
    }
    let selected_project_path = selected_project.as_ref().and_then(|project| project.path.clone());
    let project_link = selected_project.and_then(|project| {
        project.path.map(|path| db::ProjectLink {
            name: project.name,
            key: normalized_project_key(&path),
        })
    });
    db::save_version_note(
        &mut *database(&app)?,
        version_id,
        &version_name,
        &note_text,
        &next_goals,
        (!project_name.trim().is_empty()).then_some(project_name.trim()),
        project_link.as_ref(),
    )
    .map_err(|error| format!("Could not save export notes: {error}"))?;
    if let Some(project_path) = selected_project_path {
        update_dashboard_project_activity(&app, &project_path)?;
    }
    let version = db::load_version(&*database(&app)?, version_id)
        .map_err(|error| format!("Could not reload the saved export note: {error}"))?;
    app.emit("version-updated", VersionRecordedEvent { version })
        .map_err(|error| format!("Could not notify the frontend about saved export notes: {error}"))?;
    Ok(())
}

fn update_dashboard_project_activity(app: &AppHandle, project_path: &str) -> Result<(), String> {
    // Held for the whole read-modify-write so no other save can slip in between.
    let conn = database(app)?;
    let Some(stored) = db::load_app_state(&conn, "projects")
        .map_err(|error| format!("Could not load projects for activity update: {error}"))?
    else {
        return Ok(());
    };
    let mut projects: serde_json::Value = serde_json::from_str(&stored)
        .map_err(|error| format!("Stored project data is invalid: {error}"))?;
    let now = chrono::Local::now();
    let key = normalized_project_key(project_path);
    if let Some(projects) = projects.as_array_mut() {
        for project in projects {
            let Some(path) = project.get("path").and_then(serde_json::Value::as_str) else {
                continue;
            };
            if normalized_project_key(path) == key {
                project["lastModified"] = serde_json::Value::String(now.format("%Y-%m-%d %H:%M").to_string());
                project["lastModifiedAt"] = serde_json::Value::Number(now.timestamp_millis().into());
            }
        }
    }
    let json = serde_json::to_string(&projects)
        .map_err(|error| format!("Could not encode updated project activity: {error}"))?;
    db::save_app_state(&conn, "projects", &json)
        .map_err(|error| format!("Could not save updated project activity: {error}"))
}

#[derive(Serialize)]
struct CachedWaveform {
    duration: f64,
    rms: Vec<f64>,
}

/// Size and modified time identify one version of a file; a re-export changes them.
fn file_fingerprint(path: &str) -> Result<(i64, i64), String> {
    let metadata = fs::metadata(path).map_err(|error| format!("Could not inspect {path}: {error}"))?;
    let modified_ms = metadata.modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);
    Ok((metadata.len() as i64, modified_ms))
}

/// Returns the saved waveform for an audio file, if it was computed for this exact file version.
#[tauri::command(async)]
fn load_waveform(app: AppHandle, path: String) -> Result<Option<CachedWaveform>, String> {
    let (size, modified_ms) = file_fingerprint(&path)?;
    let cached = db::load_waveform(&*database(&app)?, &path, size, modified_ms)
        .map_err(|error| format!("Could not load the saved waveform: {error}"))?;
    Ok(cached.and_then(|(duration, rms_json)| {
        serde_json::from_str(&rms_json).ok().map(|rms| CachedWaveform { duration, rms })
    }))
}

#[tauri::command(async)]
fn save_waveform(app: AppHandle, path: String, duration: f64, rms: Vec<f64>) -> Result<(), String> {
    let (size, modified_ms) = file_fingerprint(&path)?;
    let rms_json = serde_json::to_string(&rms).map_err(|error| format!("Could not encode the waveform: {error}"))?;
    db::save_waveform(&*database(&app)?, &path, size, modified_ms, duration, &rms_json)
        .map_err(|error| format!("Could not save the waveform: {error}"))
}

#[tauri::command]
fn dismiss_export_popup(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("export-note") {
        window.hide()
            .map_err(|error| format!("Could not dismiss export note window: {error}"))?;
    }
    Ok(())
}

fn build_export_popup(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let window = WebviewWindowBuilder::new(
        app,
        "export-note",
        WebviewUrl::App("index.html?popup=1".into()),
    )
    .title("Vertion Export Note")
    .inner_size(380.0, 460.0)
    .min_inner_size(340.0, 420.0)
    .decorations(false)
    .resizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(false)
    .build()?;

    if let Some(monitor) = window.current_monitor()? {
        let position = monitor.position();
        let size = monitor.size();
        let scale = monitor.scale_factor();
        let width = (380.0 * scale).round() as i32;
        let height = (460.0 * scale).round() as i32;
        let x = position.x + size.width as i32 - width - 18;
        let y = position.y + size.height as i32 - height - 48;
        window.set_position(PhysicalPosition::new(x.max(position.x), y.max(position.y)))?;
    }
    Ok(())
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Vertion", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut tray = TrayIconBuilder::new().menu(&menu).on_menu_event(|app, event| {
        match event.id().as_ref() {
            "open" => {
                if let Some(window) = app.get_webview_window("main") {
                    if let Err(error) = window.show().and_then(|_| window.unminimize()).and_then(|_| window.set_focus()) {
                        eprintln!("Could not open Vertion from the system tray: {error}");
                    }
                }
            }
            "quit" => app.exit(0),
            _ => {}
        }
    });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    let _single_instance_guard = match acquire_single_instance() {
        Ok(Some(guard)) => guard,
        Ok(None) => return,
        Err(error) => {
            eprintln!("{error}");
            return;
        }
    };

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init()) // This enables the FS plugin
        .manage(WatcherState(Mutex::new(None)))
        .setup(|app| {
            let database_path = app_database_path(app.handle())
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::Other, error))?;
            let connection = db::init_db(&database_path)?;
            let saved_export_folder = db::load_app_state(&connection, EXPORT_FOLDER_STATE_KEY)?;
            app.manage(Database(Mutex::new(connection)));
            build_export_popup(app)?;
            build_tray(app)?;

            if let Some(saved) = saved_export_folder {
                let folder: String = serde_json::from_str(&saved)?;
                let path = PathBuf::from(folder);
                if path.is_dir() {
                    if let Some(state) = app.try_state::<WatcherState>() {
                        if let Ok(mut active) = state.0.lock() {
                            *active = Some(path.clone());
                        }
                    }
                    watcher::start_watcher(app.handle().clone(), path);
                } else {
                    eprintln!("The configured export folder is unavailable; choose a new folder in Vertion.");
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" || window.label() == "export-note" {
                    api.prevent_close();
                    if let Err(error) = window.hide() {
                        eprintln!("Could not hide {} window: {error}", window.label());
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            scan_bounce_folder,
            scan_history,
            open_ableton_project,
            load_user_data,
            save_user_data,
            get_export_folder,
            set_export_folder,
            list_versions,
            save_version_note,
            load_waveform,
            save_waveform,
            dismiss_export_popup
        ]);
    if let Err(error) = app.run(tauri::generate_context!()) {
        eprintln!("Vertion encountered a fatal application error: {error}");
    }
}