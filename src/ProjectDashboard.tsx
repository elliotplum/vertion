import React, { useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { readFile } from '@tauri-apps/plugin-fs';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { RichTextEditor } from './components/RichTextEditor';
import './ProjectDashboard.css';
import type { Project, ProgressionStatus } from './Types';

interface ProjectDashboardProps {
  projects: Project[];
  getLatestBounce: (project: Project) => { path: string; name: string } | null;
  onToggleLatestBounce: (project: Project, bounce: { path: string; name: string }) => Promise<void>;
  activeAudioPath: string | null;
  isAudioPlaying: boolean;
  onUpdateStatus: (projectId: string, newStatus: ProgressionStatus) => void;
  onUpdateNotes: (projectId: string, notes: string) => void;
  onReorderProjects: (orders: { status: ProgressionStatus; projectIds: string[] }[]) => void;
  onAddProject: (name: string, path?: string) => void;
  onUpdateProject: (projectId: string, changes: Partial<Pick<Project, 'name' | 'path' | 'coverImage'>>) => void;
  onOpenInAbleton: (project: Project) => Promise<void>;
  onRemoveProject: (projectId: string) => void;
  selectedProjectId: string | null;
  onSelectProject: (project: Project | null) => void;
}

const STATUS_SECTIONS: { key: ProgressionStatus; label: string; accent: string }[] = [
  { key: 'unreleased', label: 'UNRELEASED', accent: '#c9c9c0' },
  { key: 'in_progress', label: 'IN PROGRESS', accent: '#39ff88' },
  { key: 'ideas', label: 'IDEAS', accent: '#c9a227' },
  { key: 'released', label: 'RELEASED', accent: '#ff7700' },
  { key: 'archived', label: 'ARCHIVE', accent: '#555555' },
];

/** The folder a bounce file sits in, shown as its location. */
const bounceFolder = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))) || path;

type ProjectSort ='modified' | 'created' | 'name-asc' | 'name-desc' | 'oldest' | 'random' | 'manual';

interface ProjectDrag {
  pointerId: number;
  projectId: string;
  startX: number;
  startY: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  active: boolean;
}

interface DragPreviewPosition {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface DropPosition {
  status: ProgressionStatus;
  index: number;
}

const DEFAULT_SORT: Record<ProgressionStatus, ProjectSort> = {
  in_progress: 'modified',
  ideas: 'modified',
  unreleased: 'modified',
  released: 'modified',
  archived: 'modified',
};

const DEFAULT_COVER = '/covers/default_cover.jpg';
const SORT_STORAGE_KEY = 'vertion.dashboard-sorts.v1';
const GENERAL_NOTES_STORAGE_KEY = 'vertion.general-notes.v1';
const DROP_SLOT_HYSTERESIS_PX = 28;
const CARD_RESHUFFLE_DURATION_MS = 650;

function loadGeneralNotes(): { notes: string; error: string | null } {
  try {
    return {
      notes: window.localStorage.getItem(GENERAL_NOTES_STORAGE_KEY) ?? '',
      error: null,
    };
  } catch (error) {
    console.error('Could not load general notes:', error);
    return { notes: '', error: 'Notes could not be loaded from browser storage.' };
  }
}

function isProjectSort(value: unknown): value is ProjectSort {
  return ['modified', 'created', 'name-asc', 'name-desc', 'oldest', 'random', 'manual'].includes(String(value));
}

// One shared formatter instead of building a new one for every card on every render.
const projectDateFormatter = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

function formatProjectDate(project: Project): string {
  const timestamp = project.lastModifiedAt ?? Date.parse(project.lastModified);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return project.lastModified;
  return projectDateFormatter.format(new Date(timestamp));
}

function loadSortPreferences(): Record<ProgressionStatus, ProjectSort> {
  const preferences = { ...DEFAULT_SORT };
  try {
    const saved = window.localStorage.getItem(SORT_STORAGE_KEY);
    if (!saved) return preferences;
    const parsed: unknown = JSON.parse(saved);
    if (!parsed || typeof parsed !== 'object') return preferences;

    for (const section of STATUS_SECTIONS) {
      const sort = (parsed as Partial<Record<ProgressionStatus, unknown>>)[section.key];
      if (isProjectSort(sort)) preferences[section.key] = sort;
    }
  } catch (error) {
    console.error('Could not load dashboard sort preferences:', error);
  }
  return preferences;
}

function getDropPosition(
  clientX: number,
  clientY: number,
  draggedProjectId: string,
  currentPosition: DropPosition | null,
) {
  const target = document.elementFromPoint(clientX, clientY);
  const section = target instanceof Element ? target.closest<HTMLElement>('[data-status]') : null;
  if (!section) return null;

  const list = section.querySelector<HTMLElement>('.project-list');
  if (!list) return null;
  const listBounds = list.getBoundingClientRect();
  if (
    clientX < listBounds.left || clientX > listBounds.right
    || clientY < listBounds.top || clientY > listBounds.bottom
  ) return null;

  const cards = Array.from(section.querySelectorAll<HTMLElement>('[data-project-id]'))
    .filter((card) => card.dataset.projectId !== draggedProjectId);
  const placeholders = Array.from(list.querySelectorAll<HTMLElement>('[data-drop-index]'));
  const candidates = [
    ...cards.map((card, index) => {
      const bounds = card.getBoundingClientRect();
      return {
        index,
        x: bounds.left + bounds.width / 2,
        y: bounds.top + bounds.height / 2,
      };
    }),
    ...placeholders.map((placeholder) => {
      const bounds = placeholder.getBoundingClientRect();
      return {
        index: Number(placeholder.dataset.dropIndex),
        x: bounds.left + bounds.width / 2,
        y: bounds.top + bounds.height / 2,
      };
    }),
  ];

  const styles = getComputedStyle(list);
  const columnWidths = styles.gridTemplateColumns.split(/\s+/).map((width) => Number.parseFloat(width));
  const columnCount = Math.max(1, columnWidths.length);
  const firstCardBounds = cards[0]?.getBoundingClientRect();
  const paddingLeft = Number.parseFloat(styles.paddingLeft) || 0;
  const paddingTop = Number.parseFloat(styles.paddingTop) || 0;
  const columnGap = Number.parseFloat(styles.columnGap) || 0;
  const rowGap = Number.parseFloat(styles.rowGap) || 0;
  const cellWidth = firstCardBounds?.width ?? columnWidths[0] ?? listBounds.width;
  const cellHeight = firstCardBounds?.height ?? Number.parseFloat(styles.gridAutoRows) ?? 72;
  const endRow = Math.floor(cards.length / columnCount);
  const endColumn = cards.length % columnCount;
  candidates.push({
    index: cards.length,
    x: (firstCardBounds?.left ?? listBounds.left + paddingLeft) + endColumn * (cellWidth + columnGap) + cellWidth / 2,
    y: (firstCardBounds?.top ?? listBounds.top + paddingTop) + endRow * (cellHeight + rowGap) + cellHeight / 2,
  });

  const distanceToPointer = (candidate: { x: number; y: number }) => (
    Math.hypot(clientX - candidate.x, clientY - candidate.y)
  );
  let closestCandidate = candidates[0];
  let closestDistance = distanceToPointer(closestCandidate);
  for (const candidate of candidates) {
    const distance = distanceToPointer(candidate);
    if (distance < closestDistance) {
      closestCandidate = candidate;
      closestDistance = distance;
    }
  }

  if (currentPosition && currentPosition.status === section.dataset.status) {
    const currentPlaceholder = placeholders.find(
      (placeholder) => Number(placeholder.dataset.dropIndex) === currentPosition.index,
    );
    const currentBounds = currentPlaceholder?.getBoundingClientRect();
    const currentCandidate = currentBounds
      ? {
        index: currentPosition.index,
        x: currentBounds.left + currentBounds.width / 2,
        y: currentBounds.top + currentBounds.height / 2,
      }
      : candidates.find((candidate) => candidate.index === currentPosition.index);
    if (
      currentCandidate
      && distanceToPointer(currentCandidate) - closestDistance <= DROP_SLOT_HYSTERESIS_PX
    ) {
      closestCandidate = currentCandidate;
    }
  }

  return {
    status: section.dataset.status as ProgressionStatus,
    index: Math.min(Math.max(closestCandidate.index, 0), cards.length),
  };
}

function projectTimestamp(timestamp: number | undefined, displayDate: string): number {
  return timestamp ?? (Date.parse(displayDate) || 0);
}

function randomSortKey(id: string, seed: number): number {
  let hash = seed | 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = Math.imul(hash ^ id.charCodeAt(index), 16777619);
  }
  return hash >>> 0;
}

export const ProjectDashboard = React.memo(function ProjectDashboard({
  projects,
  getLatestBounce,
  onToggleLatestBounce,
  activeAudioPath,
  isAudioPlaying,
  onUpdateStatus,
  onUpdateNotes,
  onReorderProjects,
  onAddProject,
  onUpdateProject,
  onOpenInAbleton,
  onRemoveProject,
  selectedProjectId,
  onSelectProject,
}: ProjectDashboardProps) {
  const [isComposerOpen, setIsComposerOpen] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftPath, setDraftPath] = useState('');
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [detailProject, setDetailProject] = useState<Project | null>(null);
  const [artworkError, setArtworkError] = useState<string | null>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [abletonError, setAbletonError] = useState<string | null>(null);
  const [sortByStatus, setSortByStatus] = useState(loadSortPreferences);
  const [generalNotes, setGeneralNotes] = useState(loadGeneralNotes);
  const [draggedProjectId, setDraggedProjectId] = useState<string | null>(null);
  const projectDragRef = React.useRef<ProjectDrag | null>(null);
  const [dragPreviewPosition, setDragPreviewPosition] = useState<DragPreviewPosition | null>(null);
  const cardPositionsRef = React.useRef(new Map<string, DOMRect>());
  const settledDropPositionRef = React.useRef<DropPosition | null>(null);
  const suppressClickRef = React.useRef(false);
  const [dragOverStatus, setDragOverStatus] = useState<ProgressionStatus | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [randomSeeds, setRandomSeeds] = useState<Record<ProgressionStatus, number>>({
    in_progress: 0,
    ideas: 0,
    unreleased: 0,
    released: 0,
    archived: 0,
  });

  const updateGeneralNotes = (notes: string) => {
    let errorMessage: string | null = null;
    try {
      window.localStorage.setItem(GENERAL_NOTES_STORAGE_KEY, notes);
    } catch (error) {
      console.error('Could not save general notes:', error);
      errorMessage = 'Notes could not be saved to browser storage.';
    }
    setGeneralNotes({ notes, error: errorMessage });
  };

  React.useEffect(() => {
    try {
      window.localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify(sortByStatus));
    } catch (error) {
      console.error('Could not save dashboard sort preferences:', error);
    }
  }, [sortByStatus]);

  React.useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDetailProject(null);
        onSelectProject(null);
      }
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [onSelectProject]);

  React.useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => {
      const drag = projectDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;

      if (!drag.active && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 6) return;
      if (!drag.active) {
        drag.active = true;
        setDraggedProjectId(drag.projectId);
      }

      event.preventDefault();
      setDragPreviewPosition({
        left: event.clientX - drag.offsetX,
        top: event.clientY - drag.offsetY,
        width: drag.width,
        height: drag.height,
      });
      const position = getDropPosition(
        event.clientX,
        event.clientY,
        drag.projectId,
        settledDropPositionRef.current,
      );
      if (!position) {
        settledDropPositionRef.current = null;
        setDragOverStatus(null);
        setDragOverIndex(null);
        return;
      }

      const settledPosition = settledDropPositionRef.current;
      if (position.status !== settledPosition?.status || position.index !== settledPosition.index) {
        cardPositionsRef.current = new Map(
          Array.from(document.querySelectorAll<HTMLElement>('[data-project-id]'))
            .filter((card) => card.dataset.projectId)
            .map((card) => [card.dataset.projectId as string, card.getBoundingClientRect()]),
        );
        settledDropPositionRef.current = position;
        setDragOverStatus(position.status);
        setDragOverIndex(position.index);
      }
    };

    const handlePointerUp = (event: PointerEvent) => {
      const drag = projectDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;

      if (drag.active) {
        const position = settledDropPositionRef.current;
        const project = projects.find((candidate) => candidate.id === drag.projectId);
        if (project && position) {
          const sectionElements = Array.from(document.querySelectorAll<HTMLElement>('[data-status]'));
          const getProjectIds = (status: ProgressionStatus) => {
            const sourceSection = sectionElements.find((element) => element.dataset.status === status);
            return sourceSection
              ? Array.from(sourceSection.querySelectorAll<HTMLElement>('[data-project-id]'))
                .map((card) => card.dataset.projectId)
                .filter((id): id is string => Boolean(id && id !== project.id))
              : [];
          };
          const targetProjectIds = getProjectIds(position.status);
          targetProjectIds.splice(Math.min(position.index, targetProjectIds.length), 0, project.id);
          const orders = [{ status: position.status, projectIds: targetProjectIds }];
          if (project.status !== position.status) {
            orders.push({ status: project.status, projectIds: getProjectIds(project.status) });
          }
          onReorderProjects(orders);
          setSortByStatus((current) => ({
            ...current,
            [project.status]: 'manual',
            [position.status]: 'manual',
          }));
        }
        suppressClickRef.current = true;
        window.setTimeout(() => { suppressClickRef.current = false; }, 0);
      }

      settledDropPositionRef.current = null;
      projectDragRef.current = null;
      setDraggedProjectId(null);
      setDragPreviewPosition(null);
      setDragOverStatus(null);
      setDragOverIndex(null);
    };

    const handlePointerCancel = (event: PointerEvent) => {
      if (projectDragRef.current?.pointerId !== event.pointerId) return;
      settledDropPositionRef.current = null;
      projectDragRef.current = null;
      setDraggedProjectId(null);
      setDragPreviewPosition(null);
      setDragOverStatus(null);
      setDragOverIndex(null);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
    };
  }, [onReorderProjects, projects]);

  React.useLayoutEffect(() => {
    const previousPositions = cardPositionsRef.current;
    if (previousPositions.size === 0) return;
    cardPositionsRef.current = new Map();

    const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-project-id]'));
    for (const card of cards) {
      const projectId = card.dataset.projectId;
      const previous = projectId ? previousPositions.get(projectId) : undefined;
      if (!previous) continue;

      const current = card.getBoundingClientRect();
      const offsetX = previous.left - current.left;
      const offsetY = previous.top - current.top;
      if (offsetX === 0 && offsetY === 0) continue;

      card.getAnimations().forEach((animation) => animation.cancel());
      card.animate(
        [
          { transform: `translate(${offsetX}px, ${offsetY}px)` },
          { transform: 'translate(0, 0)' },
        ],
        { duration: CARD_RESHUFFLE_DURATION_MS, easing: 'cubic-bezier(0.2, 0.75, 0.25, 1)' },
      );
    }
  }, [dragOverIndex, dragOverStatus]);

  const changeSort = (status: ProgressionStatus, sort: ProjectSort) => {
    setSortByStatus((current) => ({ ...current, [status]: sort }));
    if (sort === 'random') {
      setRandomSeeds((current) => ({ ...current, [status]: Math.floor(Math.random() * 2 ** 31) }));
    }
  };

  const submitProject = (event: React.FormEvent) => {
    event.preventDefault();
    const name = draftName.trim();
    if (!name) return;

    if (editingProject) {
      onUpdateProject(editingProject.id, { name, path: draftPath.trim() || undefined });
    } else {
      onAddProject(name, draftPath.trim() || undefined);
    }
    setDraftName('');
    setDraftPath('');
    setEditingProject(null);
    setIsComposerOpen(false);
  };

  const startEditing = (project: Project) => {
    setEditingProject(project);
    setDraftName(project.name);
    setDraftPath(project.path || '');
    setIsComposerOpen(true);
  };

  const closeComposer = () => {
    setDraftName('');
    setDraftPath('');
    setEditingProject(null);
    setIsComposerOpen(false);
  };

  const startNewIdea = () => {
    setDraftName('');
    setDraftPath('');
    setEditingProject(null);
    setIsComposerOpen(true);
  };

  const choosePath = async (directory: boolean) => {
    const selected = await open({
      directory,
      multiple: false,
      title: directory ? 'Choose project folder' : 'Choose project file',
    });
    if (typeof selected === 'string') setDraftPath(selected);
  };

  const chooseArtwork = async () => {
    setArtworkError(null);
    try {
      const selected = await open({
        multiple: false,
        title: 'Choose project artwork',
        filters: [{ name: 'Image', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
      });
      if (typeof selected !== 'string' || !detailProject) return;

      const extension = selected.split('.').pop()?.toLowerCase();
      const mimeType = extension === 'png' ? 'image/png'
        : extension === 'webp' ? 'image/webp'
          : 'image/jpeg';
      const bytes = await readFile(selected);
      const imageBlob = new Blob([new Uint8Array(bytes).buffer], { type: mimeType });
      const image = await createImageBitmap(imageBlob);
      const maxDimension = 512;
      const scale = Math.min(1, maxDimension / Math.max(image.width, image.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Could not prepare the selected artwork.');
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      image.close();

      const coverImage = canvas.toDataURL('image/jpeg', 0.82);
      onUpdateProject(detailProject.id, { coverImage });
      setDetailProject((current) => current ? { ...current, coverImage } : current);
    } catch (error) {
      console.error('Error loading project artwork:', error);
      setArtworkError('Could not load that image. Choose a supported image file and try again.');
    }
  };

  const clearArtwork = () => {
    if (!detailProject) return;
    onUpdateProject(detailProject.id, { coverImage: undefined });
    setDetailProject((current) => current ? { ...current, coverImage: undefined } : current);
    setArtworkError(null);
  };

  return (
    <div className="view-section dashboard-container">
      <div className="dashboard-header header-row">
        <div>
          <h2 className="dashboard-title">
            <strong>Dashboard</strong>
            <span>- Drag projects into a category to move them, or open details to change status</span>
          </h2>
        </div>
      </div>

      <section className="general-notes" aria-labelledby="general-notes-title">
        <div className="general-notes-header">
          <h3 id="general-notes-title">GENERAL NOTES</h3>
          <span className="general-notes-save-status" aria-live="polite">
            {generalNotes.error ?? 'RICH TEXT · AUTO-SAVED'}
          </span>
        </div>
        <RichTextEditor
          className="general-notes-editor"
          ariaLabel="General notes about music, projects, and quick ideas"
          value={generalNotes.notes}
          onChange={updateGeneralNotes}
          placeholder={'MUSIC\n- Sounds, references, things to try\n\nPROJECTS / IDEAS\n- Non-project-specific thoughts'}
        />
      </section>

      {isComposerOpen && (
        <form className="project-composer" onSubmit={submitProject}>
          <div className="composer-heading">
            <div>
              <h3>{editingProject ? 'Edit project' : 'Add an idea'}</h3>
              <p className="subtitle">Ideas can start without a linked folder.</p>
            </div>
            <button type="button" className="close-btn" onClick={closeComposer} aria-label="Close project form">×</button>
          </div>
          <div className="composer-fields">
            <label>
              Project name
              <input autoFocus value={draftName} onChange={(event) => setDraftName(event.target.value)} placeholder="e.g. Night Drive" />
            </label>
            <label>
              Path <span className="optional-label">optional</span>
              <div className="path-picker-row">
                <input value={draftPath} onChange={(event) => setDraftPath(event.target.value)} placeholder="Link a folder or .als file" />
                <button type="button" className="icon-btn" onClick={() => choosePath(true)}>Folder</button>
                <button type="button" className="icon-btn" onClick={() => choosePath(false)}>File</button>
              </div>
            </label>
          </div>
          <div className="composer-footer">
            <button type="button" className="dashboard-secondary-btn" onClick={closeComposer}>Cancel</button>
            <button type="submit" className="dashboard-primary-btn" disabled={!draftName.trim()}>{editingProject ? 'Save Changes' : 'Add Idea'}</button>
          </div>
        </form>
      )}

      <div className="dashboard-sections">
        {STATUS_SECTIONS.map(section => {
          const sectionProjects = projects
            .filter(project => project.status === section.key)
            .sort((a, b) => {
              switch (sortByStatus[section.key]) {
                case 'created':
                  return projectTimestamp(b.createdAt, b.lastModified) - projectTimestamp(a.createdAt, a.lastModified);
                case 'name-asc':
                  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
                case 'name-desc':
                  return b.name.localeCompare(a.name, undefined, { sensitivity: 'base' });
                case 'oldest':
                  return projectTimestamp(a.lastModifiedAt, a.lastModified) - projectTimestamp(b.lastModifiedAt, b.lastModified);
                case 'random':
                  return randomSortKey(a.id, randomSeeds[section.key]) - randomSortKey(b.id, randomSeeds[section.key]);
                case 'manual':
                  return (a.dashboardOrder ?? Number.MAX_SAFE_INTEGER) - (b.dashboardOrder ?? Number.MAX_SAFE_INTEGER);
                case 'modified':
                default:
                  return projectTimestamp(b.lastModifiedAt, b.lastModified) - projectTimestamp(a.lastModifiedAt, a.lastModified);
              }
            });

          return (
            <section
              key={section.key}
              data-status={section.key}
              className={`status-section status-${section.key} ${dragOverStatus === section.key ? 'drop-target' : ''}`}
            >
              <div className="column-header" style={{ borderColor: section.accent }}>
                <span className="section-label" style={{ color: section.accent }}>{section.label}</span>
                <span className="section-count">{sectionProjects.length}</span>
                {sectionProjects.length > 6 && <span className="section-scroll-hint">SCROLL TO BROWSE</span>}
                <label className="section-sort-control">
                  <span>Sort</span>
                  <select
                    aria-label={`Sort ${section.label.toLowerCase()} projects`}
                    value={sortByStatus[section.key]}
                    onChange={(event) => changeSort(section.key, event.target.value as ProjectSort)}
                  >
                    <option value="modified">Last modified</option>
                    <option value="created">Date created</option>
                    <option value="oldest">Oldest modified</option>
                    <option value="name-asc">Name A–Z</option>
                    <option value="name-desc">Name Z–A</option>
                    <option value="random">Random</option>
                    <option value="manual">Manual</option>
                  </select>
                </label>
                {section.key === 'ideas' && (
                  <button type="button" className="dashboard-primary-btn new-idea-btn" onClick={startNewIdea}>
                    + New Idea
                  </button>
                )}
              </div>

              <div className="project-list" aria-label={`${section.label} projects`}>
                {sectionProjects.length === 0 && draggedProjectId === null ? (
                  <div className="empty-slot">-- NO PROJECTS --</div>
                ) : (
                  <>
                    {sectionProjects
                      .filter((project) => project.id !== draggedProjectId)
                      .map((project, index) => (
                        <React.Fragment key={project.id}>
                          {dragOverStatus === section.key && dragOverIndex === index && (
                            <div className="project-drop-placeholder" data-drop-index={index} aria-hidden="true" />
                          )}
                          <div
                            data-project-id={project.id}
                            className={`project-item ${selectedProjectId === project.id ? 'selected' : ''}`}
                            title="Hold and drag to move to another category"
                            onPointerDown={(event) => {
                              if (event.button !== 0) return;
                              const bounds = event.currentTarget.getBoundingClientRect();
                              projectDragRef.current = {
                                pointerId: event.pointerId,
                                projectId: project.id,
                                startX: event.clientX,
                                startY: event.clientY,
                                offsetX: event.clientX - bounds.left,
                                offsetY: event.clientY - bounds.top,
                                width: bounds.width,
                                height: bounds.height,
                                active: false,
                              };
                            }}
                          >
                            <button
                              type="button"
                              className="project-card-open"
                              aria-label={`Open details for ${project.name}`}
                              onClick={() => {
                                if (suppressClickRef.current) {
                                  suppressClickRef.current = false;
                                  return;
                                }
                                if (selectedProjectId === project.id) {
                                  setDetailProject(project);
                                } else {
                                  onSelectProject(project);
                                }
                              }}
                            >
                              {project.status !== 'archived' && (
                                <span className="project-cover-wrap">
                                  <img
                                    className="project-cover"
                                    src={project.coverImage || DEFAULT_COVER}
                                    alt=""
                                  />
                                </span>
                              )}
                              <span className="project-card-copy">
                                <span className="project-name">{project.name}</span>
                                <span className="project-meta">{formatProjectDate(project)}</span>
                              </span>
                            </button>
                            {project.status !== 'archived' && (() => {
                              const latestBounce = getLatestBounce(project);
                              if (!latestBounce) return null;
                              const isPlaying = activeAudioPath === latestBounce.path && isAudioPlaying;
                              return (
                                <button
                                  type="button"
                                  className="project-cover-play-btn"
                                  aria-label={`${isPlaying ? 'Pause' : 'Play'} latest bounce for ${project.name}`}
                                  title={`${isPlaying ? 'Pause' : 'Play'} latest bounce: ${latestBounce.name}`}
                                  onPointerDown={(event) => event.stopPropagation()}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    setPlaybackError(null);
                                    void onToggleLatestBounce(project, latestBounce).catch((error: unknown) => {
                                      console.error('Could not play the latest project bounce:', error);
                                      setPlaybackError(`Could not play the latest bounce: ${String(error)}`);
                                    });
                                  }}
                                >
                                  {isPlaying ? (
                                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 3.5h2v9h-2zm5 0h2v9h-2z" /></svg>
                                  ) : (
                                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.5a.75.75 0 0 1 1.14-.64l6.1 3.65a.75.75 0 0 1 0 1.28l-6.1 3.65A.75.75 0 0 1 5 10.8z" /></svg>
                                  )}
                                </button>
                              );
                            })()}
                          </div>
                        </React.Fragment>
                      ))}
                    {dragOverStatus === section.key && dragOverIndex === sectionProjects.filter((project) => project.id !== draggedProjectId).length && (
                      <div
                        className="project-drop-placeholder"
                        data-drop-index={sectionProjects.filter((project) => project.id !== draggedProjectId).length}
                        aria-hidden="true"
                      />
                    )}
                  </>
                )}
              </div>
            </section>
          );
        })}
      </div>

      {draggedProjectId && dragPreviewPosition && (() => {
        const project = projects.find((candidate) => candidate.id === draggedProjectId);
        if (!project) return null;
        return (
          <div
            className="project-item project-drag-preview"
            style={{
              left: dragPreviewPosition.left,
              top: dragPreviewPosition.top,
              width: dragPreviewPosition.width,
              height: dragPreviewPosition.height,
            }}
            aria-hidden="true"
          >
            {project.status !== 'archived' && (
              <img className="project-cover" src={project.coverImage || DEFAULT_COVER} alt="" />
            )}
            <span className="project-card-copy">
              <span className="project-name">{project.name}</span>
              <span className="project-meta">{formatProjectDate(project)}</span>
            </span>
          </div>
        );
      })()}

      {detailProject && (
        <div className="dashboard-modal-backdrop" onClick={() => setDetailProject(null)}>
          <section className="project-detail-modal" onClick={(event) => event.stopPropagation()}>
            <div className="composer-heading">
              <div>
                <span className="detail-eyebrow">PROJECT DETAILS</span>
                <h3>{detailProject.name}</h3>
              </div>
              {(() => {
                const latestBounce = getLatestBounce(detailProject);
                const isPlaying = Boolean(
                  latestBounce
                  && activeAudioPath === latestBounce.path
                  && isAudioPlaying,
                );
                return (
                  <button
                    type="button"
                    className="detail-play-bounce-btn"
                    disabled={!latestBounce}
                    aria-label={isPlaying ? `Pause latest bounce for ${detailProject.name}` : `Play latest bounce for ${detailProject.name}`}
                    title={latestBounce ? `${isPlaying ? 'Pause' : 'Play'} latest bounce: ${latestBounce.name}` : 'No bounce found for this project'}
                    onClick={() => {
                      if (!latestBounce) return;
                      setPlaybackError(null);
                      void onToggleLatestBounce(detailProject, latestBounce).catch((error: unknown) => {
                        console.error('Could not play the latest project bounce:', error);
                        setPlaybackError(`Could not play the latest bounce: ${String(error)}`);
                      });
                    }}
                  >
                    {isPlaying ? (
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 3.5h2v9h-2zm5 0h2v9h-2z" /></svg>
                    ) : (
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.5a.75.75 0 0 1 1.14-.64l6.1 3.65a.75.75 0 0 1 0 1.28l-6.1 3.65A.75.75 0 0 1 5 10.8z" /></svg>
                    )}
                    {isPlaying ? 'Pause bounce' : 'Play latest bounce'}
                  </button>
                );
              })()}
              {detailProject.path && (
                <button
                  type="button"
                  className="detail-open-ableton-btn"
                  onClick={() => {
                    setAbletonError(null);
                    void onOpenInAbleton(detailProject).catch((error: unknown) => {
                      console.error('Could not open the project in Ableton:', error);
                      setAbletonError(String(error));
                    });
                  }}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M2.5 5.5v8h8" />
                    <path d="M6 2.5h7.5V10M13.2 2.8 6.5 9.5" />
                  </svg>
                  Open in Ableton
                </button>
              )}
              <button className="close-btn" onClick={() => setDetailProject(null)} aria-label="Close project details">×</button>
            </div>
            <div className="detail-grid">
              <label htmlFor="detail-project-status">Status</label>
              <select
                id="detail-project-status"
                aria-label={`Status for ${detailProject.name}`}
                className="detail-status"
                value={detailProject.status}
                onChange={(event) => {
                  const status = event.target.value as ProgressionStatus;
                  onUpdateStatus(detailProject.id, status);
                  setDetailProject((current) => current ? { ...current, status } : current);
                }}
              >
                {STATUS_SECTIONS.map((section) => (
                  <option key={section.key} value={section.key}>{section.label}</option>
                ))}
              </select>
              <span>Path</span>
              {detailProject.path ? (
                <button
                  type="button"
                  className="detail-path-link"
                  title={detailProject.path}
                  onClick={() => revealItemInDir(detailProject.path!).catch((error: unknown) => {
                    console.error('Could not reveal project path:', error);
                    setAbletonError(String(error));
                  })}
                >
                  {detailProject.path}
                </button>
              ) : (
                <strong className="detail-path">No linked path</strong>
              )}
              <span>Bounce</span>
              {(() => {
                const latestBounce = getLatestBounce(detailProject);
                if (!latestBounce) return <strong className="detail-path">No bounce found</strong>;
                return (
                  <button
                    type="button"
                    className="detail-path-link"
                    title={latestBounce.path}
                    onClick={() => revealItemInDir(latestBounce.path).catch((error: unknown) => {
                      console.error('Could not reveal bounce location:', error);
                      setAbletonError(String(error));
                    })}
                  >
                    {bounceFolder(latestBounce.path)}
                  </button>
                );
              })()}
              <span>Last updated</span><strong>{detailProject.lastModified}</strong>
            </div>
            <section className="dashboard-project-notes">
              <h4>{detailProject.status === 'ideas' ? 'Idea Notes' : 'Project Notes'}</h4>
              <RichTextEditor
                ariaLabel={`Notes for ${detailProject.name}`}
                value={projects.find((project) => project.id === detailProject.id)?.notes || ''}
                onChange={(notes) => onUpdateNotes(detailProject.id, notes)}
                placeholder={detailProject.status === 'ideas'
                  ? 'What is the idea? Describe the sound, lyrics, references, or anything you want to remember...'
                  : 'Write notes about this project...'}
              />
            </section>
            {detailProject.status !== 'archived' && (
              <div className="detail-artwork">
                <span className="detail-artwork-label">Artwork</span>
                <div className="detail-artwork-image">
                  <img
                    className="detail-artwork-preview"
                    src={detailProject.coverImage || DEFAULT_COVER}
                    alt={`${detailProject.name} artwork`}
                  />
                  <details className="detail-artwork-menu">
                    <summary aria-label="Edit cover image" title="Edit cover image">
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="m9.8 3.2 3 3M2.5 13.5l3.2-.7 7.6-7.6a1.4 1.4 0 0 0-2-2l-7.6 7.6-.7 2.7Z" />
                      </svg>
                    </summary>
                    <div className="detail-artwork-menu-options">
                      <button
                        type="button"
                        onClick={(event) => {
                          event.currentTarget.closest('details')?.removeAttribute('open');
                          void chooseArtwork();
                        }}
                      >
                        Change image
                      </button>
                      {detailProject.coverImage && (
                        <button
                          type="button"
                          onClick={(event) => {
                            event.currentTarget.closest('details')?.removeAttribute('open');
                            clearArtwork();
                          }}
                        >
                          Remove image
                        </button>
                      )}
                    </div>
                  </details>
                </div>
                {artworkError && <p className="artwork-error" role="alert">{artworkError}</p>}
              </div>
            )}
            <div className="composer-footer">
              <button className="dashboard-secondary-btn" onClick={() => startEditing(detailProject)}>Edit</button>
              <button className="danger-btn" onClick={() => {
                if (window.confirm(`Remove ${detailProject.name} from the dashboard?`)) {
                  onRemoveProject(detailProject.id);
                  setDetailProject(null);
                }
              }}>Remove</button>
            </div>
            {abletonError && <p className="artwork-error" role="alert">{abletonError}</p>}
            {playbackError && <p className="artwork-error" role="alert">{playbackError}</p>}
          </section>
        </div>
      )}
    </div>
  );
});