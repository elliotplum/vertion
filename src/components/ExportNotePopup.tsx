import { useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import type { Project } from '../Types';
import type { RecordedVersion, VersionRecordedEvent } from '../types/version';
import './ExportNotePopup.css';

function displayProjectName(name: string): string {
  return name.replace(/\s+Project$/i, '').trim();
}

function projectOptionName(project: Project, projects: Project[]): string {
  const label = displayProjectName(project.name);
  const matches = projects.filter((candidate) => (
    displayProjectName(candidate.name).toLowerCase() === label.toLowerCase()
  ));
  if (matches.length < 2 || !project.path) return label;
  const folder = project.path.split(/[\\/]/).filter(Boolean).pop();
  return folder ? `${label} — ${folder}` : label;
}

function projectKey(path: string): string {
  const projectFolder = /\.als$/i.test(path)
    ? path.replace(/[\\/][^\\/]+$/, '')
    : path;
  return projectFolder
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function findProject(value: string, version: RecordedVersion, projects: Project[]): Project | undefined {
  const enteredName = value.trim().toLowerCase();
  const matchingOption = projects.find(
    (project) => projectOptionName(project, projects).toLowerCase() === enteredName,
  );
  if (matchingOption) return matchingOption;
  if (version.project_key && version.project_name
    && enteredName === displayProjectName(version.project_name).toLowerCase()) {
    const linkedKey = projectKey(version.project_key);
    return projects.find((project) => project.path && projectKey(project.path) === linkedKey);
  }
  return undefined;
}

function nextVersionName(
  filename: string,
  versionId: number,
  linkedProjectKey: string | null,
  versions: RecordedVersion[],
): string {
  const stem = filename.replace(/\.[^.]+$/, '');
  const trailingNumber = stem.match(/(\d+)$/);
  if (trailingNumber) return `v${trailingNumber[1]}`;

  const existingNumbers = versions
    .filter((version) => (
      version.id !== versionId
      && (linkedProjectKey
        ? Boolean(version.project_key && projectKey(version.project_key) === linkedProjectKey)
        : version.project_id === null)
    ))
    .map((version) => Number(version.version_name.match(/^v(\d+)$/i)?.[1] || 0));
  return `v${Math.max(0, ...existingNumbers) + 1}`;
}

function parseProjects(value: unknown): Project[] {
  if (!Array.isArray(value)) return [];
  return value.filter((project): project is Project => (
    Boolean(project)
    && typeof project === 'object'
    && typeof (project as Project).id === 'string'
    && typeof (project as Project).name === 'string'
  ));
}

export function ExportNotePopup() {
  const [version, setVersion] = useState<RecordedVersion | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [allVersions, setAllVersions] = useState<RecordedVersion[]>([]);
  const [projectName, setProjectName] = useState('');
  const [noteText, setNoteText] = useState('');
  const [nextGoals, setNextGoals] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const projectsRef = useRef<Project[]>([]);
  const versionIdRef = useRef<number | null>(null);

  const loadVersion = (nextVersion: RecordedVersion) => {
    versionIdRef.current = nextVersion.id;
    setAllVersions((current) => [
      nextVersion,
      ...current.filter((item) => item.id !== nextVersion.id),
    ]);
    setVersion(nextVersion);
    const linkedProjectKey = nextVersion.project_key ? projectKey(nextVersion.project_key) : null;
    const linkedProject = nextVersion.project_key
      ? projectsRef.current.find((project) => project.path
        && projectKey(project.path) === linkedProjectKey)
      : undefined;
    setProjectName(linkedProject
      ? projectOptionName(linkedProject, projectsRef.current)
      : nextVersion.project_name ? displayProjectName(nextVersion.project_name) : '');
    setNoteText(nextVersion.note_text || '');
    setNextGoals(nextVersion.next_goals || '');
    setError(null);
  };

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen<VersionRecordedEvent>('version-recorded', (event) => {
      loadVersion(event.payload.version);
    }).then((stopListening) => {
      if (cancelled) stopListening();
      else unlisten = stopListening;
    }).catch((loadError: unknown) => {
      console.error('Could not listen for recorded exports:', loadError);
      setError('Export notifications are unavailable. Restart Vertion and try again.');
    });

    void Promise.all([
      invoke<unknown | null>('load_user_data', { key: 'projects' }),
      invoke<RecordedVersion[]>('list_versions'),
    ]).then(([storedProjects, versions]) => {
      if (cancelled) return;
      const currentProjects = parseProjects(storedProjects);
      projectsRef.current = currentProjects;
      setProjects(currentProjects);
      setAllVersions(versions);
      const newestVersion = versions[0];
      if (newestVersion && (versionIdRef.current === null || newestVersion.id > versionIdRef.current)) {
        loadVersion(newestVersion);
      }
    }).catch((loadError: unknown) => {
      console.error('Could not load the export note data:', loadError);
      if (!cancelled) setError('Could not load the export note. Close and reopen Vertion to retry.');
    });

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') void dismiss();
    };
    window.addEventListener('keydown', handleEscape);
    return () => {
      cancelled = true;
      unlisten?.();
      window.removeEventListener('keydown', handleEscape);
    };
  }, []);

  const dismiss = async () => {
    try {
      await invoke('dismiss_export_popup');
    } catch (dismissError) {
      console.error('Could not dismiss the export note window:', dismissError);
      setError('Could not close the export note window.');
    }
  };

  const handleProjectChange = (value: string) => {
    setProjectName(value);
    if (!version || /\d+$/.test(version.filename.replace(/\.[^.]+$/, ''))) return;
    const selectedProject = findProject(value, version, projects);
    const linkedKey = selectedProject?.path ? projectKey(selectedProject.path) : null;
    const versionName = nextVersionName(version.filename, version.id, linkedKey, allVersions);
    setVersion((current) => current ? { ...current, version_name: versionName } : current);
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!version) return;
    setSaving(true);
    setError(null);
    const selectedProject = findProject(projectName, version, projects);
    try {
      await invoke('save_version_note', {
        versionId: version.id,
        versionName: version.version_name,
        noteText,
        nextGoals,
        projectName: projectName.trim(),
        projectPath: selectedProject?.path ?? null,
      });
      await dismiss();
    } catch (saveError) {
      console.error('Could not save export notes:', saveError);
      setError('Could not save this note. Your text is still here; try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void handleSave(event);
    }
  };

  return (
    <main className="export-note-popup">
      <header className="export-note-header">
        <div>
          <span className="export-note-eyebrow">NEW EXPORT</span>
          <h1 title={version?.filename}>{version?.filename || 'Waiting for export…'}</h1>
        </div>
        <button type="button" className="export-note-close" onClick={() => void dismiss()} aria-label="Close and skip">×</button>
      </header>

      {version ? (
        <form className="export-note-form" onSubmit={(event) => void handleSave(event)} onKeyDown={handleKeyDown}>
          <label className="export-note-field">
            Project
            <input
              list="export-project-options"
              value={projectName}
              onChange={(event) => handleProjectChange(event.target.value)}
              placeholder="Unassigned"
            />
            <datalist id="export-project-options">
              {projects.map((project) => (
                <option key={project.id} value={projectOptionName(project, projects)} />
              ))}
            </datalist>
          </label>

          <div className="export-version-meta">
            <strong>{version.version_name}</strong>
            <time dateTime={version.exported_at}>
              {new Date(version.exported_at).toLocaleString()}
            </time>
          </div>

          <label className="export-note-field">
            What changed?
            <textarea
              value={noteText}
              onChange={(event) => setNoteText(event.target.value)}
              placeholder="Describe this version…"
              rows={5}
            />
          </label>

          <label className="export-note-field">
            Next?
            <input
              value={nextGoals}
              onChange={(event) => setNextGoals(event.target.value)}
              placeholder="What should happen next?"
            />
          </label>

          {error && <p className="export-note-error" role="alert">{error}</p>}
          <footer className="export-note-actions">
            <button type="button" className="export-note-skip" onClick={() => void dismiss()}>Skip</button>
            <button type="submit" className="export-note-save" disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </footer>
        </form>
      ) : (
        <p className="export-note-waiting">{error || 'A completed export will appear here.'}</p>
      )}
    </main>
  );
}
