import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Project, ProgressionStatus } from '../Types';

const STORAGE_KEY = 'vertion.dashboard-projects.v1';
// Typing in notes changes the projects on every keystroke. Saving waits until typing pauses
// for this long, so a burst of keystrokes becomes one save instead of one per key.
// Closing the window only hides it (the page keeps running), so a waiting save still runs.
const SAVE_DELAY_MS = 400;

export interface ImportedProject {
  id: string;
  name: string;
  path: string;
  lastModified: string;
  lastModifiedAt?: number;
  createdAt?: number;
  fileSize: string;
}

function isBackupDirectory(path: string | undefined): boolean {
  const pathParts = path?.split(/[\\/]/).filter(Boolean) ?? [];
  return pathParts[pathParts.length - 1]?.toLowerCase() === 'backup';
}

function parseProjects(parsed: unknown): Project[] {
  if (!Array.isArray(parsed)) return [];

  const storedProjects = parsed.filter((project): project is Project & { trackNotes?: Record<string, string> } => {
    if (!project || typeof project !== 'object') return false;
    const candidate = project as Partial<Project>;
    return typeof candidate.id === 'string'
      && typeof candidate.name === 'string'
      && typeof candidate.status === 'string'
      && ['in_progress', 'ideas', 'unreleased', 'released', 'archived'].includes(candidate.status)
      && typeof candidate.lastModified === 'string'
      && typeof candidate.fileSize === 'string'
      && !(candidate.status === 'archived' && isBackupDirectory(candidate.path));
  });

  return storedProjects.map((project) => {
    const { trackNotes, ...currentProject } = project;
    const normalizedProject = {
      ...currentProject,
      dashboardOrder: Number.isFinite(currentProject.dashboardOrder) ? currentProject.dashboardOrder : undefined,
    };
    if (normalizedProject.notes || !trackNotes) return normalizedProject;
    const migratedNotes = Object.entries(trackNotes)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && Boolean(entry[1].trim()))
      .map(([trackPath, note]) => `${trackPath.split(/[\\/]/).pop()}: ${note}`)
      .join('\n\n');
    return migratedNotes ? { ...normalizedProject, notes: migratedNotes } : normalizedProject;
  });
}

function loadLegacyProjects(): Project[] {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (!stored) return [];
    return parseProjects(JSON.parse(stored));
  } catch {
    return [];
  }
}

export function useDashboardProjects() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [isLoaded, setIsLoaded] = useState(false);
  const [databaseReady, setDatabaseReady] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const savedProjects = await invoke<unknown | null>('load_user_data', { key: 'projects' });
        if (cancelled) return;

        const loadedProjects = savedProjects === null
          ? loadLegacyProjects()
          : parseProjects(savedProjects);
        setProjects(loadedProjects);

        if (savedProjects === null && loadedProjects.length > 0) {
          await invoke('save_user_data', { key: 'projects', data: loadedProjects });
          try {
            window.localStorage.removeItem(STORAGE_KEY);
          } catch (error) {
            console.error('Could not remove the migrated browser project data:', error);
          }
        }
        if (!cancelled) {
          setDatabaseReady(true);
          setIsLoaded(true);
        }
      } catch (error) {
        console.error('Could not load projects from the app database:', error);
        if (!cancelled) {
          setProjects(loadLegacyProjects());
          setStorageError('Project data could not be loaded from the app database. Changes are being saved in browser storage and may not transfer to future builds.');
          setIsLoaded(true);
        }
      }
    })();

    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!isLoaded) return;
    if (!databaseReady) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(projects));
      } catch (error) {
        console.error('Could not save the browser backup of project data:', error);
        setStorageError('Project data could not be saved to browser storage.');
      }
      return;
    }
    const timer = window.setTimeout(() => {
      saveQueue.current = saveQueue.current
        .catch(() => undefined)
        .then(() => invoke('save_user_data', { key: 'projects', data: projects }))
        .then(() => {
          setStorageError(null);
        })
        .catch((error: unknown) => {
          console.error('Could not save projects to the app database:', error);
          try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify(projects));
          } catch (fallbackError) {
            console.error('Could not save the browser backup of project data:', fallbackError);
          }
          setStorageError('Project changes could not be saved to the app database.');
        });
    }, SAVE_DELAY_MS);
    // A newer change replaces this one before it is written; only the latest state is saved.
    return () => window.clearTimeout(timer);
  }, [databaseReady, isLoaded, projects]);

  const addProject = useCallback((name: string, path?: string) => {
    const now = new Date().toLocaleString();
    const nowTimestamp = Date.now();
    const project: Project = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: name.trim(),
      path: path?.trim() || undefined,
      status: 'ideas',
      lastModified: now,
      lastModifiedAt: nowTimestamp,
      createdAt: nowTimestamp,
      fileSize: path ? 'Linked project' : 'Idea',
    };
    setProjects((current) => [...current, project]);
  }, []);

  const importProjects = useCallback((imports: ImportedProject[]) => {
    setProjects((current) => {
      const importedNames = new Set(imports.map((project) => project.name.trim().toLowerCase()));
      const retainedProjects = current.filter((project) => !(
        project.status === 'archived'
        && isBackupDirectory(project.path)
        && importedNames.has(project.name.trim().toLowerCase())
      ));
      const importsByPath = new Map(imports.map((project) => [project.path, project]));
      const refreshedProjects = retainedProjects.map((project) => {
        const scannedProject = project.path ? importsByPath.get(project.path) : undefined;
        if (!scannedProject || !scannedProject.lastModifiedAt) return project;

        return {
          ...project,
          lastModified: scannedProject.lastModified,
          lastModifiedAt: scannedProject.lastModifiedAt,
          createdAt: scannedProject.createdAt ?? project.createdAt,
          fileSize: scannedProject.fileSize,
        };
      });
      const existingPaths = new Set(refreshedProjects.map((project) => project.path).filter(Boolean));
      const additions = imports
        .filter((project) => !existingPaths.has(project.path))
        .map((project) => ({
          ...project,
          status: 'archived' as const,
        }));

      return additions.length > 0 || retainedProjects.length !== current.length || refreshedProjects.some((project, index) => project !== retainedProjects[index])
        ? [...refreshedProjects, ...additions]
        : current;
    });
  }, []);

  const updateProject = useCallback((projectId: string, changes: Partial<Pick<Project, 'name' | 'path' | 'status' | 'coverImage'>>) => {
    setProjects((current) => current.map((project) => (
      project.id === projectId
        ? { ...project, ...changes, lastModified: new Date().toLocaleString(), lastModifiedAt: Date.now() }
        : project
    )));
  }, []);

  const updateStatus = useCallback((projectId: string, status: ProgressionStatus) => {
    setProjects((current) => {
      const nextOrder = current.reduce((maxOrder, project) => (
        project.status === status
          && typeof project.dashboardOrder === 'number'
          && Number.isFinite(project.dashboardOrder)
          ? Math.max(maxOrder, project.dashboardOrder)
          : maxOrder
      ), -1) + 1;
      return current.map((project) => (
        project.id === projectId && project.status !== status
          ? { ...project, status, dashboardOrder: nextOrder }
          : project
      ));
    });
  }, []);

  const reorderProjects = useCallback((orders: { status: ProgressionStatus; projectIds: string[] }[]) => {
    const orderByProjectId = new Map<string, { status: ProgressionStatus; order: number }>();
    for (const { status, projectIds } of orders) {
      projectIds.forEach((projectId, order) => orderByProjectId.set(projectId, { status, order }));
    }

    setProjects((current) => current.map((project) => {
      const placement = orderByProjectId.get(project.id);
      if (!placement || (project.status === placement.status && project.dashboardOrder === placement.order)) return project;
      return { ...project, status: placement.status, dashboardOrder: placement.order };
    }));
  }, []);

  const updateNotes = useCallback((projectId: string, notes: string) => {
    setProjects((current) => current.map((project) => {
      if (project.id !== projectId) return project;
      return { ...project, notes };
    }));
  }, []);

  const removeProject = useCallback((projectId: string) => {
    setProjects((current) => current.filter((project) => project.id !== projectId));
  }, []);

  return { projects, isLoaded, storageError, addProject, importProjects, updateProject, updateStatus, reorderProjects, updateNotes, removeProject };
}