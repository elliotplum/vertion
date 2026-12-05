import { useState, useEffect, useRef, useCallback, useMemo, type CSSProperties } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { readFile } from '@tauri-apps/plugin-fs';
import { open } from '@tauri-apps/plugin-dialog';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { ProjectDashboard } from './ProjectDashboard';
import { ExportNotePopup } from './components/ExportNotePopup';
import { RichTextEditor } from './components/RichTextEditor';
import { useDashboardProjects, type ImportedProject } from './hooks/useDashboardProjects';
import type { Project } from './Types';
import type { RecordedVersion, VersionRecordedEvent } from './types/version';
import './App.css';

type AppView = 'explorer' | 'dashboard' | 'project-history' | 'universal-recent';

const DASHBOARD_VIEWS: AppView[] = ['dashboard', 'project-history'];

interface MediaFile {
  name: string;
  path: string;
  file_type: 'project' | 'audio';
  size: number;
  modified: number;
  created: number;
}

function getProjectFolder(filePath: string): string {
  const pathParts = filePath.split(/[/\\]/);
  const parentIndex = pathParts.length - 2;
  if (pathParts[parentIndex]?.toLowerCase() === 'backup') {
    return pathParts[parentIndex - 1] || 'Other Files';
  }
  return pathParts[parentIndex] || 'Other Files';
}

function getProjectDirectory(filePath: string): string {
  return filePath.substring(0, Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')));
}

function getHistoryFolder(projectPath: string): string {
  if (/\.als$/i.test(projectPath)) return getProjectDirectory(projectPath);
  return projectPath.replace(/[\\/]+$/, '');
}

function normalizePath(filePath: string): string {
  return filePath
    .replace(/^\\\\\?\\/, '')
    .replace(/^\/\/\?\//, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function areMediaFileListsEqual(left: MediaFile[], right: MediaFile[]): boolean {
  if (left.length !== right.length) return false;
  const rightByPath = new Map(right.map((file) => [normalizePath(file.path), file]));
  return left.every((file) => {
    const other = rightByPath.get(normalizePath(file.path));
    return other !== undefined
      && file.name === other.name
      && file.file_type === other.file_type
      && file.size === other.size
      && file.modified === other.modified
      && file.created === other.created;
  });
}

// Tokenising a name runs several regexes. The same few thousand filenames and project
// names are compared over and over, so each name is tokenised once and remembered.
const nameTokenCache = new Map<string, string[]>();

function projectNameTokens(value: string): string[] {
  const cached = nameTokenCache.get(value);
  if (cached) return cached;
  const tokens = value
    .replace(/\.(als|wav|mp3|flac|aif|aiff)$/i, '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((token) => token
      && !['project', 'session', 'version', 'ver'].includes(token)
      && !/^v\d+$/.test(token)
      && !/^\d+$/.test(token));
  nameTokenCache.set(value, tokens);
  return tokens;
}

function matchesProjectName(filename: string, projectName: string): boolean {
  const projectTokens = projectNameTokens(projectName);
  const fileTokens = projectNameTokens(filename);
  if (projectTokens.length === 0 || fileTokens.length === 0) return false;
  if (projectTokens.length === 1 && projectTokens[0].length < 3) return false;
  return fileTokens.some((_, start) => (
    projectTokens.every((token, offset) => fileTokens[start + offset] === token)
  ));
}

// toLocaleDateString(locale, options) builds a new formatter on every call, which cost ~0.3 ms
// each and added up to hundreds of ms for the activity list. One shared formatter gives
// exactly the same text.
const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

function formatDate(timestampSecs: number): string {
  if (!timestampSecs) return 'Unknown';
  return dateTimeFormatter.format(new Date(timestampSecs * 1000));
}

function recordedVersionToFile(version: RecordedVersion): MediaFile {
  const exportedAtSecs = Math.floor(Date.parse(version.exported_at) / 1000);
  return {
    name: version.filename,
    path: version.file_path,
    file_type: 'audio',
    size: 0,
    modified: exportedAtSecs,
    created: exportedAtSecs,
  };
}

function isBackupProjectFile(filePath: string): boolean {
  const pathParts = filePath.split(/[/\\]/).filter(Boolean);
  return pathParts[pathParts.length - 2]?.toLowerCase() === 'backup';
}

function isInBackupFolder(filePath: string): boolean {
  return filePath.split(/[/\\]/).filter(Boolean).some((part) => part.toLowerCase() === 'backup');
}

function isInSamplesFolder(filePath: string): boolean {
  return filePath.split(/[/\\]/).filter(Boolean).some((part) => part.toLowerCase() === 'samples');
}

function buildImportedProjects(files: MediaFile[]): ImportedProject[] {
  const importedByPath = new Map<string, ImportedProject>();

  files
    .filter((file) => file.file_type === 'project' && !isBackupProjectFile(file.path))
    .forEach((file) => {
      const path = getProjectDirectory(file.path);
      if (!path) return;

      const modifiedAt = file.modified ? file.modified * 1000 : undefined;
      const createdAt = file.created ? file.created * 1000 : undefined;
      const existing = importedByPath.get(path);

      if (!existing) {
        importedByPath.set(path, {
          id: `scan:${path}`,
          name: getProjectFolder(file.path),
          path,
          lastModified: modifiedAt ? new Date(modifiedAt).toLocaleString() : 'Unknown',
          lastModifiedAt: modifiedAt,
          createdAt,
          fileSize: `${file.size} bytes`,
        });
        return;
      }

      if (modifiedAt && (!existing.lastModifiedAt || modifiedAt > existing.lastModifiedAt)) {
        existing.lastModified = new Date(modifiedAt).toLocaleString();
        existing.lastModifiedAt = modifiedAt;
        existing.fileSize = `${file.size} bytes`;
      }
      if (createdAt && (!existing.createdAt || createdAt < existing.createdAt)) {
        existing.createdAt = createdAt;
      }
    });

  return Array.from(importedByPath.values());
}

interface ScoredAudioFile {
  file: MediaFile;
  confidence: number;
  signals: {
    projectSavedRecently: boolean;
    bounceCreatedRecently: boolean;
    sameFolder: boolean;
    similarNaming: boolean;
  };
  tier: 'auto' | 'confirm' | 'manual';
  isInternalSample: boolean;
}

interface ProjectGroup {
  id: string;
  projectName: string;
  mainProjects: MediaFile[];
  backups: MediaFile[];
  activeAudioFiles: ScoredAudioFile[];
  archivedAudioFiles: ScoredAudioFile[];
  totalSize: number;
  lastModified: number;
  created: number;
}

interface CommentItem {
  id: string;
  timestampSecs: number;
  timeStr: string;
  text: string;
}

interface WaveformData {
  bars: { top: number; bottom: number }[];
  duration: number;
}

interface AppSettings {
  scannedPath: string | null;
  audioOverrides: { [projectId: string]: { [path: string]: 'active' | 'archived' } };
  trackComments: { [path: string]: CommentItem[] };
}

const waveformCache = new Map<string, Promise<WaveformData>>();
const audioFileCache = new Map<string, Promise<Uint8Array>>();
let activeAudioElement: HTMLAudioElement | null = null;
let lastAudioElement: HTMLAudioElement | null = null;
let activeAudioTitle = '';
let activeAudioCoverImage = '';
let dashboardBounceAudio: { path: string; audio: HTMLAudioElement; url: string } | null = null;
const DEFAULT_COVER = '/covers/default_cover.jpg';

function notifyAudioPlaybackChange() {
  window.dispatchEvent(new Event('vertion:audio-playback-change'));
}

function pauseOtherAudioElements(audio: HTMLAudioElement) {
  const otherAudioElements = new Set([
    lastAudioElement,
    activeAudioElement,
    ...Array.from(document.querySelectorAll('audio')),
  ]);
  otherAudioElements.forEach((candidate) => {
    if (candidate && candidate !== audio && !candidate.paused) {
      candidate.pause();
    }
  });
}

function setActiveAudio(audio: HTMLAudioElement, title: string, coverImage: string) {
  pauseOtherAudioElements(audio);
  activeAudioElement = audio;
  lastAudioElement = audio;
  activeAudioTitle = title;
  activeAudioCoverImage = coverImage;
  notifyAudioPlaybackChange();
}

function formatPlaybackTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = Math.floor(seconds % 60);
  return `${minutes}:${remainingSeconds < 10 ? '0' : ''}${remainingSeconds}`;
}

// Compute RMS (Root Mean Square) waveform from AudioBuffer for accurate visualization
function computeRmsWaveform(audioBuffer: AudioBuffer, numBars: number = 120): number[] {
  const rawData = audioBuffer.getChannelData(0); // Grab the first audio channel (mono/left)
  const samplesPerBar = Math.floor(rawData.length / numBars);
  const rmsValues: number[] = [];

  for (let i = 0; i < numBars; i++) {
    let sumSquares = 0;
    const start = i * samplesPerBar;
    const end = Math.min(start + samplesPerBar, rawData.length);
    const count = end - start;

    if (count === 0) {
      rmsValues.push(0);
      continue;
    }

    // Calculate sum of squares for RMS
    for (let j = start; j < end; j++) {
      const sample = rawData[j];
      sumSquares += sample * sample;
    }

    // Take square root of the mean
    const rms = Math.sqrt(sumSquares / count);
    rmsValues.push(rms);
  }

  // Global Normalization: Find the absolute loudest part of the ENTIRE song
  const maxRms = Math.max(...rmsValues, 0.0001); // Prevent division by zero

  // Scale every bar relative to that global maximum (so drop = 100%, breakdown scales down)
  return rmsValues.map((val) => val / maxRms);
}

// SoundCloud-Style High-Detail Waveform & Robust Blob Playback Component
function InteractiveWaveform({ 
  audioPath, 
  coverImage = DEFAULT_COVER,
  active, 
  comments, 
  onAddComment,
  onDeleteComment,
  loadWaveform,
  preloadOnly = false,
  lazyLoad = false,
}: { 
  audioPath: string; 
  coverImage?: string;
  active?: boolean;
  comments: CommentItem[];
  onAddComment: (timestampSecs: number, text: string) => void;
  onDeleteComment: (commentId: string) => void;
  loadWaveform: boolean;
  preloadOnly?: boolean;
  lazyLoad?: boolean;
}) {
  const [selectedTimeSecs, setSelectedTimeSecs] = useState<number>(0);
  const [totalDurationSecs, setTotalDurationSecs] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [commentText, setCommentText] = useState('');
  const [bars, setBars] = useState<{ top: number; bottom: number }[]>([]);
  const [isNearViewport, setIsNearViewport] = useState(false);

  const waveformContainerRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const blobUrlRef = useRef<string | null>(null);

  useEffect(() => {
    if (!lazyLoad || isNearViewport || !waveformContainerRef.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setIsNearViewport(true);
        observer.disconnect();
      }
    }, { rootMargin: '200px' });
    observer.observe(waveformContainerRef.current);
    return () => observer.disconnect();
  }, [isNearViewport, lazyLoad]);

  // Loading is opt-in from the selected project, so unselected projects do no audio work.
  useEffect(() => {
    let isMounted = true;
    if (!audioPath || !loadWaveform || (lazyLoad && !isNearViewport)) return;

    const loadAudio = async () => {
      setIsLoading(true);
      setErrorMsg(null);
      setIsPlaying(false);
      setBars([]);

      try {
        let filePromise = audioFileCache.get(audioPath);
        if (!filePromise) {
          filePromise = readFile(audioPath);
          audioFileCache.set(audioPath, filePromise);
        }
        const contents = await filePromise;
        const audioBuffer = new ArrayBuffer(contents.byteLength);
        new Uint8Array(audioBuffer).set(contents);
        if (!preloadOnly) {
          const blob = new Blob([audioBuffer], { type: 'audio/mpeg' });

          if (blobUrlRef.current) {
            URL.revokeObjectURL(blobUrlRef.current);
          }

          const url = URL.createObjectURL(blob);
          blobUrlRef.current = url;

          if (audioRef.current && isMounted) {
            audioRef.current.src = url;
            audioRef.current.load();
          }
        }

        let waveformPromise = waveformCache.get(audioPath);
        if (!waveformPromise) {
          waveformPromise = (async () => {
            const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
            try {
              const decodedAudio = await audioContext.decodeAudioData(audioBuffer.slice(0));
              const rmsValues = computeRmsWaveform(decodedAudio, 180);

              return {
                bars: rmsValues.map((rmsValue) => ({
                  top: Math.max(12, Math.floor(rmsValue * 92)),
                  bottom: Math.max(8, Math.floor(rmsValue * 75)),
                })),
                duration: decodedAudio.duration,
              };
            } finally {
              await audioContext.close();
            }
          })();
          waveformCache.set(audioPath, waveformPromise);
        }

        const waveform = await waveformPromise;
        if (isMounted && !preloadOnly) {
          setBars(waveform.bars);
          setTotalDurationSecs(waveform.duration);
        }
      } catch (err: any) {
        console.error('Failed to load audio file:', err);
        audioFileCache.delete(audioPath);
        waveformCache.delete(audioPath);
        if (isMounted) {
          setErrorMsg(err.message || 'Could not load audio file');
        }
      } finally {
        if (isMounted) setIsLoading(false);
      }
    };

    loadAudio();

    return () => {
      isMounted = false;
      if (activeAudioElement === audioRef.current) {
        audioRef.current?.pause();
        activeAudioElement = null;
        activeAudioTitle = '';
        activeAudioCoverImage = '';
        notifyAudioPlaybackChange();
      }
      if (lastAudioElement === audioRef.current) lastAudioElement = null;
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
      }
    };
  }, [audioPath, isNearViewport, lazyLoad, loadWaveform, preloadOnly]);

  const togglePlayPause = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!audioRef.current || isLoading) return;

    lastAudioElement = audioRef.current;
    if (isPlaying) {
      audioRef.current.pause();
      setIsPlaying(false);
    } else {
      if (activeAudioElement && activeAudioElement !== audioRef.current) {
        activeAudioElement.pause();
      }
      setActiveAudio(
        audioRef.current,
        audioPath.split(/[\\/]/).pop() || 'Audio',
        coverImage,
      );
      audioRef.current.play().then(() => {
        setIsPlaying(true);
      }).catch(err => {
        console.error("Playback error:", err);
        setErrorMsg('Playback error');
      });
    }
  };

  // Bars are now computed from actual audio RMS analysis in the loadAudio effect above

  const formatTime = (secs: number) => {
    if (isNaN(secs)) return '0:00';
    const mins = Math.floor(secs / 60);
    const remainingSecs = Math.floor(secs % 60);
    return `${mins}:${remainingSecs < 10 ? '0' : ''}${remainingSecs}`;
  };

  const handleWaveformClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const percentage = Math.max(0, Math.min(1, clickX / rect.width));
    const durationToUse = totalDurationSecs > 0 ? totalDurationSecs : (audioRef.current?.duration || 1);
    const newSecs = percentage * durationToUse;
    
    lastAudioElement = audioRef.current;
    setSelectedTimeSecs(newSecs);
    if (audioRef.current) {
      audioRef.current.currentTime = newSecs;
    }
  };

  const handleCommentSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!commentText.trim()) return;
    onAddComment(selectedTimeSecs, commentText.trim());
    setCommentText('');
  };

  const playFromComment = (timestampSecs: number) => {
    const audio = audioRef.current;
    if (!audio || isLoading) return;

    lastAudioElement = audio;
    setSelectedTimeSecs(timestampSecs);
    audio.currentTime = timestampSecs;
    if (isPlaying) return;

    if (activeAudioElement && activeAudioElement !== audio) {
      activeAudioElement.pause();
    }
    setActiveAudio(audio, audioPath.split(/[\\/]/).pop() || 'Audio', coverImage);
    audio.play().then(() => {
      setIsPlaying(true);
    }).catch((error: unknown) => {
      console.error('Playback error:', error);
      setErrorMsg('Playback error');
    });
  };

  const durationToCalc = totalDurationSecs > 0 ? totalDurationSecs : (audioRef.current?.duration || 1);
  const playheadPercent = durationToCalc > 0 ? (selectedTimeSecs / durationToCalc) * 100 : 0;

  if (preloadOnly) return null;

  return (
    <div className="waveform-widget-container" ref={waveformContainerRef}>
      <audio 
        ref={audioRef}
        data-audio-path={audioPath}
        data-track-title={audioPath.split(/[\\/]/).pop() || 'Audio'}
        data-cover-image={coverImage}
        onPlay={() => {
          setIsPlaying(true);
          if (audioRef.current) {
            setActiveAudio(
              audioRef.current,
              audioPath.split(/[\\/]/).pop() || 'Audio',
              coverImage,
            );
          }
        }}
        onTimeUpdate={() => {
          if (audioRef.current) {
            setSelectedTimeSecs(audioRef.current.currentTime);
            if (activeAudioElement === audioRef.current) notifyAudioPlaybackChange();
          }
        }}
        onPause={() => {
          setIsPlaying(false);
          if (activeAudioElement === audioRef.current) notifyAudioPlaybackChange();
        }}
        onLoadedMetadata={() => {
          if (audioRef.current && !isNaN(audioRef.current.duration)) {
            setTotalDurationSecs(audioRef.current.duration);
            if (activeAudioElement === audioRef.current) notifyAudioPlaybackChange();
          }
        }}
        onEnded={() => {
          setIsPlaying(false);
          if (activeAudioElement === audioRef.current) notifyAudioPlaybackChange();
        }}
        onVolumeChange={() => {
          if (activeAudioElement === audioRef.current) notifyAudioPlaybackChange();
        }}
      />

      <div
        className={`waveform-wrapper-large ${active ? 'active' : 'archived'}`}
        onClick={handleWaveformClick}
        title="Click anywhere on the waveform to seek"
      >
        <div className="waveform-center-line" />
        <div className="waveform-playhead" style={{ left: `${playheadPercent}%` }} />
        
        {comments.map(c => {
          const leftPct = durationToCalc > 0 ? (c.timestampSecs / durationToCalc) * 100 : 0;
          return (
            <div 
              key={c.id} 
              className="waveform-comment-marker" 
              style={{ left: `${leftPct}%` }}
              title={`[${c.timeStr}] ${c.text}`}
            />
          );
        })}

        <div className="waveform-bars-container">
          {bars.map((bar, idx) => (
            <div key={idx} className="waveform-bar-column">
              <div className="waveform-bar-top" style={{ height: `${bar.top}%` }} />
              <div className="waveform-bar-bottom" style={{ height: `${bar.bottom}%` }} />
            </div>
          ))}
        </div>
      </div>

      <div className="waveform-footer-row">
        <div className="waveform-playback-controls">
          <button 
            className={`play-pause-btn ${isPlaying ? 'playing' : ''}`}
            onClick={togglePlayPause}
            disabled={isLoading}
            title={isPlaying ? 'Pause' : 'Play'}
          >
            {isLoading ? '⏳' : isPlaying ? '⏸' : '▶'}
          </button>
          <span className="current-time-indicator">
            {isLoading ? 'Loading...' : errorMsg ? errorMsg : `${formatTime(selectedTimeSecs)} / ${formatTime(totalDurationSecs)}`}
          </span>
        </div>
        
        <form onSubmit={handleCommentSubmit} className="waveform-comment-form">
          <input 
            type="text" 
            placeholder={`Comment at ${formatTime(selectedTimeSecs)}...`}
            value={commentText}
            onChange={(e) => setCommentText(e.target.value)}
            className="waveform-comment-input"
            onClick={(e) => e.stopPropagation()}
          />
          <button type="submit" className="waveform-comment-btn" onClick={(e) => e.stopPropagation()}>
            Post
          </button>
        </form>
      </div>

      {comments.length > 0 && (
        <div className="comments-list">
          {comments.map(c => (
            <div 
              key={c.id} 
              className="comment-pill" 
              onClick={() => {
                lastAudioElement = audioRef.current;
                setSelectedTimeSecs(c.timestampSecs);
                if (audioRef.current) audioRef.current.currentTime = c.timestampSecs;
              }}
            >
              <button
                type="button"
                className="comment-timestamp"
                title={`Play from ${c.timeStr}`}
                aria-label={`Play ${audioPath.split(/[\\/]/).pop() || 'audio'} from ${c.timeStr}`}
                disabled={isLoading}
                onClick={(event) => {
                  event.stopPropagation();
                  playFromComment(c.timestampSecs);
                }}
              >
                {c.timeStr}
              </button>
              <span className="comment-text">{c.text}</span>
              <button
                type="button"
                className="comment-delete-btn"
                title="Delete comment"
                aria-label={`Delete comment at ${c.timeStr}: ${c.text}`}
                onClick={(event) => {
                  event.stopPropagation();
                  if (window.confirm(`Delete this comment at ${c.timeStr}?`)) {
                    onDeleteComment(c.id);
                  }
                }}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M3 4h10M6 4V2.5h4V4m2 0-.6 9H4.6L4 4m2.5 2v5m3-5v5" />
                </svg>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function GlobalAudioPlayer({ onOpenTrack }: { onOpenTrack: (audioPath: string) => void }) {
  const [playbackTrack, setPlaybackTrack] = useState<{
    audio: HTMLAudioElement;
    title: string;
    coverImage: string;
  } | null>(null);
  const [, setPlaybackRevision] = useState(0);

  useEffect(() => {
    const updatePlaybackTrack = () => {
      setPlaybackTrack(activeAudioElement
        ? {
          audio: activeAudioElement,
          title: activeAudioTitle,
          coverImage: activeAudioCoverImage || DEFAULT_COVER,
        }
        : null);
    };
    const handleNativePlay = (event: Event) => {
      const audio = event.target;
      if (!(audio instanceof HTMLAudioElement)) return;
      setActiveAudio(
        audio,
        audio.dataset.trackTitle || audio.currentSrc.split(/[\\/]/).pop() || 'Audio',
        audio.dataset.coverImage || DEFAULT_COVER,
      );
      setPlaybackTrack({
        audio,
        title: activeAudioTitle,
        coverImage: activeAudioCoverImage,
      });
    };
    window.addEventListener('vertion:audio-playback-change', updatePlaybackTrack);
    document.addEventListener('play', handleNativePlay, true);
    updatePlaybackTrack();
    return () => {
      window.removeEventListener('vertion:audio-playback-change', updatePlaybackTrack);
      document.removeEventListener('play', handleNativePlay, true);
    };
  }, []);

  const audio = playbackTrack?.audio;
  useEffect(() => {
    if (!audio) return;
    const updatePlaybackState = () => setPlaybackRevision((revision) => revision + 1);
    const events = ['durationchange', 'loadedmetadata', 'ended', 'play', 'pause', 'seeking', 'seeked', 'timeupdate', 'volumechange'];
    events.forEach((eventName) => audio.addEventListener(eventName, updatePlaybackState));
    return () => {
      events.forEach((eventName) => audio.removeEventListener(eventName, updatePlaybackState));
    };
  }, [audio]);

  const duration = audio && Number.isFinite(audio.duration) ? audio.duration : 0;
  const currentTime = audio && Number.isFinite(audio.currentTime) ? audio.currentTime : 0;

  return (
    <section className="global-audio-player" aria-label="Audio playback controls">
      <div className="global-audio-controls">
      <img
        className="global-audio-cover"
        src={playbackTrack?.coverImage || DEFAULT_COVER}
        alt={playbackTrack ? `${playbackTrack.title} cover art` : ''}
      />
      <div className="global-audio-track">
        <span className="global-audio-eyebrow">{playbackTrack ? 'NOW PLAYING' : 'NOT PLAYING'}</span>
        <button
          className="global-audio-track-title"
          type="button"
          title={playbackTrack?.audio.dataset.audioPath ? 'Open this track in its project' : playbackTrack?.title || 'Nothing playing'}
          disabled={!playbackTrack?.audio.dataset.audioPath}
          onClick={() => {
            const audioPath = playbackTrack?.audio.dataset.audioPath;
            if (audioPath) onOpenTrack(audioPath);
          }}
        >
          {playbackTrack?.title || 'Nothing playing'}
        </button>
        {playbackTrack && <span className="global-audio-artist">ELTEC</span>}
      </div>
          <div className="global-audio-timeline">
            <span className="global-audio-time">{formatPlaybackTime(currentTime)}</span>
            <input
              className="global-audio-seek"
              type="range"
              aria-label="Seek audio"
              min={0}
              max={duration}
              step={0.1}
              value={Math.min(currentTime, duration)}
              disabled={duration <= 0}
              style={{ '--range-progress': `${duration > 0 ? (currentTime / duration) * 100 : 0}%` } as CSSProperties}
              onChange={(event) => {
                if (!audio) return;
                audio.currentTime = Number(event.target.value);
                notifyAudioPlaybackChange();
              }}
            />
            <span className="global-audio-time">{formatPlaybackTime(duration)}</span>
          </div>
          <button
            className="global-audio-play-btn"
            type="button"
            aria-label={audio ? (audio.paused ? 'Play' : 'Pause') : 'Play'}
            title={audio ? (audio.paused ? 'Play' : 'Pause') : 'Nothing selected'}
            disabled={!audio}
            onClick={() => {
              if (!audio) return;
              lastAudioElement = audio;
              if (audio.paused) {
                void audio.play().catch((error: unknown) => {
                  console.error('Could not resume audio playback:', error);
                });
              } else {
                audio.pause();
              }
            }}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              {!audio || audio.paused
                ? <path d="M7 4.75a.75.75 0 0 1 1.14-.64l7.1 4.25a.75.75 0 0 1 0 1.28l-7.1 4.25A.75.75 0 0 1 7 13.25z" />
                : <path d="M6.5 5.25a.75.75 0 0 1 .75-.75h1a.75.75 0 0 1 .75.75v9.5a.75.75 0 0 1-.75.75h-1a.75.75 0 0 1-.75-.75zm5.5 0a.75.75 0 0 1 .75-.75h1a.75.75 0 0 1 .75.75v9.5a.75.75 0 0 1-.75.75h-1a.75.75 0 0 1-.75-.75z" />}
            </svg>
          </button>
          <button
            className="global-audio-mute-btn"
            type="button"
            aria-label={!audio || audio.muted ? 'Unmute' : 'Mute'}
            title={!audio || audio.muted ? 'Unmute' : 'Mute'}
            disabled={!audio}
            onClick={() => {
              if (!audio) return;
              audio.muted = !audio.muted;
              notifyAudioPlaybackChange();
            }}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M3 8v4h3l4 3V5L6 8z" />
              {!audio || audio.muted || audio.volume === 0
                ? <path d="m13 8 4 4m0-4-4 4" />
                : <path d="M13 7a4 4 0 0 1 0 6m2-8a7 7 0 0 1 0 10" />}
            </svg>
          </button>
          <input
            className="global-audio-volume"
            type="range"
            aria-label="Volume"
            min={0}
            max={1}
            step={0.01}
            value={audio?.volume ?? 1}
            disabled={!audio}
            style={{ '--range-progress': `${(audio?.volume ?? 1) * 100}%` } as CSSProperties}
            onChange={(event) => {
              if (!audio) return;
              audio.volume = Number(event.target.value);
              audio.muted = false;
              notifyAudioPlaybackChange();
            }}
          />
      </div>
    </section>
  );
}

function MainApp() {
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [settingsDatabaseReady, setSettingsDatabaseReady] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [isMaximized, setIsMaximized] = useState(false);
  const [files, setFiles] = useState<MediaFile[]>([]);
  const [loading, setLoading] = useState(false);
  const [currentView, setCurrentView] = useState<AppView>('dashboard');
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [expandedProjectId, setExpandedProjectId] = useState<string | null>(null);
  const [scannedPath, setScannedPath] = useState<string | null>(null);
  const [historyFiles, setHistoryFiles] = useState<MediaFile[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyRefreshRequest, setHistoryRefreshRequest] = useState(0);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyArtworkError, setHistoryArtworkError] = useState<string | null>(null);
  const [historyFolderError, setHistoryFolderError] = useState<string | null>(null);
  const [historyAbletonError, setHistoryAbletonError] = useState<string | null>(null);
  const [historyBackupsExpanded, setHistoryBackupsExpanded] = useState(false);
  const [recordedVersions, setRecordedVersions] = useState<RecordedVersion[]>([]);
  const [exportFolderError, setExportFolderError] = useState<string | null>(null);
  
  const [audioOverrides, setAudioOverrides] = useState<{ [projectId: string]: { [path: string]: 'active' | 'archived' } }>({});
  const [trackComments, setTrackComments] = useState<{ [path: string]: CommentItem[] }>({});
  const [pendingHistoryTrackPath, setPendingHistoryTrackPath] = useState<string | null>(null);
  const settingsSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const initialHistoryScanStarted = useRef(false);
  const lastHistoryRefreshRequest = useRef(0);

  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<'name' | 'size' | 'modified'>('modified');
  const dashboardProjects = useDashboardProjects();
  const [activePlayback, setActivePlayback] = useState<{ path: string | null; isPlaying: boolean }>({
    path: null,
    isPlaying: false,
  });
  useEffect(() => {
    // Called on every audio progress tick; only re-render the app when the track or
    // play/pause state actually changes.
    const syncPlayback = () => {
      const path = activeAudioElement?.dataset.audioPath || null;
      const isPlaying = Boolean(activeAudioElement && !activeAudioElement.paused && !activeAudioElement.ended);
      setActivePlayback((current) => (
        current.path === path && current.isPlaying === isPlaying ? current : { path, isPlaying }
      ));
    };
    document.addEventListener('pause', syncPlayback, true);
    document.addEventListener('ended', syncPlayback, true);
    window.addEventListener('vertion:audio-playback-change', syncPlayback);
    syncPlayback();
    return () => {
      document.removeEventListener('pause', syncPlayback, true);
      document.removeEventListener('ended', syncPlayback, true);
      window.removeEventListener('vertion:audio-playback-change', syncPlayback);
    };
  }, []);
  useEffect(() => () => {
    if (dashboardBounceAudio) {
      dashboardBounceAudio.audio.pause();
      dashboardBounceAudio.audio.remove();
      URL.revokeObjectURL(dashboardBounceAudio.url);
      if (activeAudioElement === dashboardBounceAudio.audio) {
        activeAudioElement = null;
        activeAudioTitle = '';
        activeAudioCoverImage = '';
        notifyAudioPlaybackChange();
      }
      dashboardBounceAudio = null;
    }
  }, []);
  const selectedDashboardProject = dashboardProjects.projects.find(
    (project) => project.id === selectedProjectId,
  );
  const handleSelectDashboardProject = useCallback((project: Project | null) => {
    setSelectedProjectId(project?.id ?? null);
  }, []);

  const chooseExportFolder = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: 'Choose Vertion export folder',
      });
      if (typeof selected !== 'string') {
        setExportFolderError('No export folder selected. Vertion will not detect exports until one is chosen.');
        return;
      }
      await invoke('set_export_folder', { folderPath: selected });
      setExportFolderError(null);
    } catch (error) {
      console.error('Could not configure the export folder watcher:', error);
      setExportFolderError('Vertion could not start watching the export folder. Choose a valid folder and try again.');
    }
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const exportFolder = await invoke<string | null>('get_export_folder');
        if (!exportFolder) {
          await chooseExportFolder();
          return;
        }
        if (!cancelled) setExportFolderError(null);
      } catch (error) {
        console.error('Could not configure the export folder watcher:', error);
        if (!cancelled) {
          setExportFolderError('Vertion could not start watching the export folder. Choose a valid folder and restart the app.');
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // The event listeners below need the latest projects, but re-subscribing whenever projects
  // change (every notes keystroke) cost 4 IPC calls plus a full versions reload each time.
  // They subscribe once and read the latest values through this ref instead.
  const latestDashboardProjects = useRef(dashboardProjects);
  latestDashboardProjects.current = dashboardProjects;

  useEffect(() => {
    let cancelled = false;
    let unlistenRecorded: (() => void) | undefined;
    let unlistenUpdated: (() => void) | undefined;
    const refreshVersions = () => {
      void invoke<RecordedVersion[]>('list_versions')
        .then((versions) => {
          if (!cancelled) setRecordedVersions(versions);
        })
        .catch((error: unknown) => {
          console.error('Could not refresh recorded exports:', error);
        });
    };
    void invoke<RecordedVersion[]>('list_versions')
      .then((versions) => {
        if (!cancelled) setRecordedVersions(versions);
      })
      .catch((error: unknown) => {
        console.error('Could not load recorded exports:', error);
      });
    void listen<VersionRecordedEvent>('version-recorded', refreshVersions)
      .then((dispose) => {
        if (cancelled) dispose();
        else unlistenRecorded = dispose;
      })
      .catch((error: unknown) => console.error('Could not listen for recorded exports:', error));
    void listen<VersionRecordedEvent>('version-updated', (event) => {
      const { version } = event.payload;
      setRecordedVersions((current) => current.map((item) => item.id === version.id ? version : item));
      const { projects: currentProjects, isLoaded, updateProject } = latestDashboardProjects.current;
      const matchingProject = currentProjects.find((project) => (
        project.path
        && version.project_key
        && normalizePath(getHistoryFolder(project.path)) === normalizePath(version.project_key)
      ));
      if (matchingProject && isLoaded) {
        updateProject(matchingProject.id, {});
      }
      refreshVersions();
    })
      .then((dispose) => {
        if (cancelled) dispose();
        else unlistenUpdated = dispose;
      })
      .catch((error: unknown) => console.error('Could not listen for export note updates:', error));
    return () => {
      cancelled = true;
      unlistenRecorded?.();
      unlistenUpdated?.();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const storedSettings = await invoke<AppSettings | null>('load_user_data', { key: 'settings' });
        if (cancelled) return;
        if (storedSettings) {
          setScannedPath(storedSettings.scannedPath ?? null);
          setAudioOverrides(storedSettings.audioOverrides ?? {});
          setTrackComments(storedSettings.trackComments ?? {});
        } else {
          const legacySettings = window.localStorage.getItem('vertion.app-settings.v1');
          if (legacySettings) {
            const parsed = JSON.parse(legacySettings) as Partial<AppSettings>;
            setScannedPath(parsed.scannedPath ?? null);
            setAudioOverrides(parsed.audioOverrides ?? {});
            setTrackComments(parsed.trackComments ?? {});
          } else {
            setScannedPath(window.localStorage.getItem('vertion.history-scan-root'));
          }
        }
        if (!cancelled) {
          setSettingsDatabaseReady(true);
          setSettingsLoaded(true);
        }
      } catch (error) {
        console.error('Could not load settings from the app database:', error);
        if (!cancelled) {
          try {
            const legacySettings = window.localStorage.getItem('vertion.app-settings.v1');
            if (legacySettings) {
              const parsed = JSON.parse(legacySettings) as Partial<AppSettings>;
              setScannedPath(parsed.scannedPath ?? null);
              setAudioOverrides(parsed.audioOverrides ?? {});
              setTrackComments(parsed.trackComments ?? {});
            } else {
              setScannedPath(window.localStorage.getItem('vertion.history-scan-root'));
            }
          } catch (fallbackError) {
            console.error('Could not load the browser backup of app settings:', fallbackError);
            setScannedPath(window.localStorage.getItem('vertion.history-scan-root'));
          }
          setSettingsError('App settings could not be loaded from the app database. Changes are being saved in browser storage and may not transfer to future builds.');
          setSettingsLoaded(true);
        }
      }
    })();

    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!settingsLoaded) return;
    const settings: AppSettings = { scannedPath, audioOverrides, trackComments };
    if (!settingsDatabaseReady) {
      try {
        window.localStorage.setItem('vertion.app-settings.v1', JSON.stringify(settings));
      } catch (error) {
        console.error('Could not save the browser backup of app settings:', error);
        setSettingsError('App settings could not be saved to browser storage.');
      }
      return;
    }
    settingsSaveQueue.current = settingsSaveQueue.current
      .catch(() => undefined)
      .then(() => invoke('save_user_data', { key: 'settings', data: settings }))
      .then(() => {
        setSettingsError(null);
        try {
          window.localStorage.removeItem('vertion.app-settings.v1');
          window.localStorage.removeItem('vertion.history-scan-root');
        } catch (error) {
          console.error('Could not remove the migrated browser settings:', error);
        }
      })
      .catch((error: unknown) => {
        console.error('Could not save settings to the app database:', error);
        try {
          window.localStorage.setItem('vertion.app-settings.v1', JSON.stringify(settings));
        } catch (fallbackError) {
          console.error('Could not save the browser backup of app settings:', fallbackError);
        }
        setSettingsError('App settings could not be saved to the app database.');
      });
  }, [settingsDatabaseReady, settingsLoaded, scannedPath, audioOverrides, trackComments]);

  useEffect(() => {
    const appWindow = getCurrentWindow();
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    const syncMaximizedState = async () => {
      try {
        const maximized = await appWindow.isMaximized();
        if (!cancelled) setIsMaximized(maximized);
      } catch {
        // The window state is only available in the Tauri runtime.
      }
    };

    void syncMaximizedState();
    void appWindow.onResized(() => void syncMaximizedState()).then((dispose) => {
      if (cancelled) dispose();
      else unlisten = dispose;
    });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const isFormControl = target instanceof HTMLInputElement
        || target instanceof HTMLSelectElement
        || target instanceof HTMLTextAreaElement
        || target.isContentEditable;

      if (e.key === 'Tab' && !isFormControl) {
        e.preventDefault();
        const currentIndex = DASHBOARD_VIEWS.indexOf(currentView);
        const direction = e.shiftKey ? -1 : 1;
        const nextIndex = (currentIndex + direction + DASHBOARD_VIEWS.length) % DASHBOARD_VIEWS.length;
        setCurrentView(DASHBOARD_VIEWS[nextIndex]);
      }

      if (e.key === 'Escape' && selectedProjectId) {
        setSelectedProjectId(null);
      }

      if (e.code === 'Space' && !isFormControl && lastAudioElement) {
        e.preventDefault();
        if (lastAudioElement.paused) {
          if (activeAudioElement && activeAudioElement !== lastAudioElement) {
            activeAudioElement.pause();
          }
          activeAudioElement = lastAudioElement;
          lastAudioElement.play().catch(() => undefined);
        } else {
          lastAudioElement.pause();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentView, selectedProjectId]);

  useEffect(() => {
    if (!settingsLoaded || !dashboardProjects.isLoaded) return;

    const isInitialLoad = !initialHistoryScanStarted.current;
    if (!isInitialLoad && historyRefreshRequest === lastHistoryRefreshRequest.current) return;
    initialHistoryScanStarted.current = true;
    lastHistoryRefreshRequest.current = historyRefreshRequest;

    const projectPaths = selectedDashboardProject
      ? selectedDashboardProject.path ? [selectedDashboardProject.path] : []
      : dashboardProjects.projects
          .map((project) => project.path)
          .filter((path): path is string => Boolean(path));
    if (scannedPath) projectPaths.push(scannedPath);

    const scanPaths = Array.from(new Set(projectPaths.map(getHistoryFolder).filter(Boolean)));
    if (scanPaths.length === 0) {
      setHistoryFiles([]);
      setHistoryLoading(false);
      setHistoryError(null);
      return;
    }

    setHistoryLoading(true);
    void (async () => {
      let recsFolders: string[] = [];
      let libraryRoots: string[] = [];
      let discoveryError: unknown = null;
      const linkedProjectPaths = dashboardProjects.projects
        .map((project) => project.path)
        .filter((path): path is string => Boolean(path));
      const discoveryPaths = selectedDashboardProject
        ? selectedDashboardProject.path ? [selectedDashboardProject.path] : []
        : linkedProjectPaths;
      const recsDiscoveries = await Promise.allSettled(discoveryPaths.map((projectPath) => (
        invoke<string[]>('find_recs_folders', { projectPath })
      )));
      recsDiscoveries.forEach((discovery) => {
        if (discovery.status === 'fulfilled') recsFolders.push(...discovery.value);
        else {
          discoveryError = discovery.reason;
          console.error('Unable to discover nearby RECS folders:', discovery.reason);
        }
      });

      const rootSearchPath = selectedDashboardProject?.path
        ?? discoveryPaths[0]
        ?? scannedPath;
      if (rootSearchPath) {
        try {
          const libraryRoot = await invoke<string | null>('find_ableton_sessions_root', {
            projectPath: rootSearchPath,
          });
          if (libraryRoot) libraryRoots = [libraryRoot];
        } catch (error) {
          discoveryError = error;
          console.error('Unable to discover Ableton Sessions root:', error);
        }
      }

      const allScanPaths = Array.from(new Set([...scanPaths, ...recsFolders, ...libraryRoots].map(getHistoryFolder).filter(Boolean)));
      const results = await Promise.all(allScanPaths.map(async (folderPath) => {
        try {
          const files = await invoke<MediaFile[]>('scan_bounce_folder', { folderPath });
          return { folderPath, files, error: null };
        } catch (error) {
          console.error(`Unable to scan project history at ${folderPath}:`, error);
          return { folderPath, files: [], error };
        }
      }));
      const uniqueFiles = new Map<string, MediaFile>();
      results.forEach((result) => {
        result.files.forEach((file) => uniqueFiles.set(normalizePath(file.path), file));
      });
      const scannedFiles = Array.from(uniqueFiles.values()).sort((a, b) => b.modified - a.modified);
      setHistoryFiles((current) => areMediaFileListsEqual(current, scannedFiles) ? current : scannedFiles);
      const failedScans = results.filter((result) => result.error !== null);
      let scanError: string | null = null;
      if (failedScans.length === results.length && !discoveryError) {
        scanError = 'Could not load history. Check that the selected or linked folders are available.';
      } else if (discoveryError) {
        scanError = 'Could not discover all Ableton folders; showing results from the folders that were scanned.';
      } else if (failedScans.length > 0) {
        scanError = `Some linked folders could not be scanned; showing results from the ${results.length - failedScans.length} available ${results.length - failedScans.length === 1 ? 'folder' : 'folders'}.`;
      }
      setHistoryError(scanError);
    })().catch((error) => {
      console.error('Unable to load project history:', error);
      setHistoryError('Could not load project history.');
    }).finally(() => {
      setHistoryLoading(false);
    });
  }, [settingsLoaded, dashboardProjects.isLoaded, historyRefreshRequest]);

  const handleSelectFolder = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: "Select Ableton Project / Bounce Directory",
      });

      if (selected && typeof selected === 'string') {
        setLoading(true);
        setScannedPath(selected);
        
        const results: MediaFile[] = await invoke('scan_bounce_folder', { 
          folderPath: selected 
        });

        setFiles(results);
        dashboardProjects.importProjects(buildImportedProjects(results));
        setAudioOverrides({});
      }
    } catch (error) {
      console.error("Error scanning folder:", error);
    } finally {
      setLoading(false);
    }
  };

  const handleSelectHistoryFolder = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: 'Choose folder for recent Ableton activity',
      });
      if (typeof selected === 'string') setScannedPath(selected);
    } catch (error) {
      console.error('Error selecting recent history folder:', error);
      setHistoryError('Could not select the folder for recent activity.');
    }
  };

  const handleChooseHistoryArtwork = async () => {
    if (!selectedDashboardProject) return;
    setHistoryArtworkError(null);
    try {
      const selected = await open({
        multiple: false,
        title: 'Choose project artwork',
        filters: [{ name: 'Image', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
      });
      if (typeof selected !== 'string') return;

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
      if (!context) {
        image.close();
        throw new Error('Could not prepare the selected artwork.');
      }
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      image.close();
      dashboardProjects.updateProject(selectedDashboardProject.id, {
        coverImage: canvas.toDataURL('image/jpeg', 0.82),
      });
    } catch (error) {
      console.error('Error loading History project artwork:', error);
      setHistoryArtworkError('Could not load that image. Choose a supported image file and try again.');
    }
  };

  const handleResetHistoryArtwork = () => {
    if (!selectedDashboardProject) return;
    dashboardProjects.updateProject(selectedDashboardProject.id, { coverImage: undefined });
    setHistoryArtworkError(null);
  };

  const handleOpenProjectFolder = async () => {
    if (!selectedDashboardProject?.path) return;
    setHistoryFolderError(null);
    try {
      await revealItemInDir(selectedDashboardProject.path);
    } catch (error) {
      console.error('Error opening project folder in File Explorer:', error);
      setHistoryFolderError('Could not open this project location in File Explorer.');
    }
  };

  const toggleAudioStatus = (projectId: string, audioPath: string, targetStatus: 'active' | 'archived') => {
    setAudioOverrides(prev => ({
      ...prev,
      [projectId]: {
        ...(prev[projectId] || {}),
        [audioPath]: targetStatus
      }
    }));
  };

  const toggleExpand = (projectId: string) => {
    setExpandedProjectId(prev => (prev === projectId ? null : projectId));
  };

  const addCommentToTrack = (audioPath: string, timestampSecs: number, text: string) => {
    const mins = Math.floor(timestampSecs / 60);
    const secs = Math.floor(timestampSecs % 60);
    const timeStr = `${mins}:${secs < 10 ? '0' : ''}${secs}`;
    const newComment: CommentItem = {
      id: Math.random().toString(36).substring(2, 9),
      timestampSecs,
      timeStr,
      text
    };

    setTrackComments(prev => ({
      ...prev,
      [audioPath]: [...(prev[audioPath] || []), newComment]
    }));
  };

  const deleteCommentFromTrack = (audioPath: string, commentId: string) => {
    setTrackComments((current) => ({
      ...current,
      [audioPath]: (current[audioPath] || []).filter((comment) => comment.id !== commentId),
    }));
  };

  const cleanName = (str: string) => {
    return str
      .replace(/\s*\[.*?\]/g, '')
      .replace(/\.(als|wav|mp3|flac|aiff)$/i, '')
      .replace(/^backup[-_\s]*/i, '')
      .replace(/\b(project|session|mix|master|v\d+)\b/gi, '')
      .replace(/[-_]/g, ' ')
      .toLowerCase()
      .trim();
  };

  const handleOpenInAbleton = useCallback(async (project: Project) => {
    if (!project.path) throw new Error('Link an Ableton project file or folder first.');

    let abletonFilePath = project.path;
    if (!/\.als$/i.test(abletonFilePath)) {
      const files = await invoke<MediaFile[]>('scan_bounce_folder', { folderPath: project.path });
      const projectFiles = files
        .filter((file) => file.file_type === 'project'
          && /\.als$/i.test(file.name)
          && !isInBackupFolder(file.path));
      const matchingFiles = projectFiles.filter((file) => matchesProjectName(file.name, project.name));
      const candidates = matchingFiles.length > 0
        ? matchingFiles
        : projectFiles.length === 1 ? projectFiles : [];
      const projectFile = candidates.sort((a, b) => b.modified - a.modified)[0];
      if (!projectFile) {
        throw new Error(`Could not find an Ableton project file for "${project.name}" in the linked location.`);
      }
      abletonFilePath = projectFile.path;
    }

    await invoke('open_ableton_project', { projectFile: abletonFilePath });
  }, []);

  const formatSize = (bytes: number) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };


  const scoreAudioAssociation = (
    audio: MediaFile, 
    projName: string, 
    projLastModified: number, 
    projFolderPath: string
  ): ScoredAudioFile => {
    let score = 0;
    const oneDaySecs = 86400;

    const lowerPath = audio.path.toLowerCase();
    const isInternalSample = lowerPath.includes('\\samples\\') || lowerPath.includes('/samples/');

    const audioDir = audio.path.substring(0, Math.max(audio.path.lastIndexOf('/'), audio.path.lastIndexOf('\\')));
    const sameFolder = audioDir.toLowerCase() === projFolderPath.toLowerCase() || lowerPath.includes(projName.toLowerCase());
    if (sameFolder) score += 20;

    const cleanProj = cleanName(projName);
    const cleanAudio = cleanName(audio.name);
    const similarNaming = cleanAudio.length > 0 && cleanProj.length > 0 && (
      cleanAudio.includes(cleanProj) || 
      cleanProj.includes(cleanAudio) ||
      cleanAudio === cleanProj
    );
    if (similarNaming) score += 10;

    const timeDiffSecs = Math.abs(audio.modified - projLastModified);
    const bounceCreatedRecently = timeDiffSecs < oneDaySecs * 30;
    if (bounceCreatedRecently) score += 30;

    const projectSavedRecently = projLastModified - audio.modified < oneDaySecs * 30 && projLastModified >= audio.modified;
    if (projectSavedRecently) score += 40;

    const finalScore = Math.min(score, 100);

    let tier: 'auto' | 'confirm' | 'manual' = 'manual';
    if (finalScore >= 95) tier = 'auto';
    else if (finalScore >= 70) tier = 'confirm';
    else tier = 'manual';

    return {
      file: audio,
      confidence: finalScore,
      signals: { projectSavedRecently, bounceCreatedRecently, sameFolder, similarNaming },
      tier,
      isInternalSample,
    };
  };

  const groupedProjects: ProjectGroup[] = (() => {
    const projectMap: { [key: string]: { mainProjects: MediaFile[]; backups: MediaFile[]; audioFiles: ScoredAudioFile[]; folderPath: string } } = {};
    const rawProjects: { name: string; file: MediaFile; isBackup: boolean; folderContext: string }[] = [];

    files.forEach((file) => {
      const isBackup = file.path.toLowerCase().includes('\\backup\\') || file.path.toLowerCase().includes('/backup/');
      const pathParts = file.path.split(/[/\\]/);
      let folderContext = pathParts.length >= 2 ? pathParts[pathParts.length - 2] : "Uncategorized";
      if (folderContext.toLowerCase() === 'backup' && pathParts.length >= 3) {
        folderContext = pathParts[pathParts.length - 3];
      }

      if (file.file_type === 'project') {
        const cleaned = cleanName(file.name);
        rawProjects.push({ name: cleaned, file, isBackup, folderContext });
      }
    });

    const distinctProjectNames = Array.from(new Set(rawProjects.map(p => p.folderContext)));

    distinctProjectNames.forEach(projName => {
      const sampleProj = rawProjects.find(p => p.folderContext === projName);
      const projDir = sampleProj 
        ? sampleProj.file.path.substring(0, Math.max(sampleProj.file.path.lastIndexOf('/'), sampleProj.file.path.lastIndexOf('\\')))
        : '';
      projectMap[projName] = { mainProjects: [], backups: [], audioFiles: [], folderPath: projDir };
    });

    if (!projectMap["Other Files"]) {
      projectMap["Other Files"] = { mainProjects: [], backups: [], audioFiles: [], folderPath: "" };
    }

    files.forEach((file) => {
      const isBackup = file.path.toLowerCase().includes('\\backup\\') || file.path.toLowerCase().includes('/backup/');
      const pathParts = file.path.split(/[/\\]/);
      let folderContext = pathParts.length >= 2 ? pathParts[pathParts.length - 2] : "Other Files";
      if (folderContext.toLowerCase() === 'backup' && pathParts.length >= 3) {
        folderContext = pathParts[pathParts.length - 3];
      }

      if (file.file_type === 'project') {
        if (projectMap[folderContext]) {
          if (isBackup) projectMap[folderContext].backups.push(file);
          else projectMap[folderContext].mainProjects.push(file);
        } else {
          projectMap["Other Files"].mainProjects.push(file);
        }
      }
    });

    files.forEach((file) => {
      if (file.file_type === 'audio') {
        let bestMatch = "Other Files";
        let highestScore = -1;
        let bestScoredAudio: ScoredAudioFile | null = null;

        for (const projName of distinctProjectNames) {
          const groupData = projectMap[projName];
          const mockLastModified = groupData.mainProjects.reduce((max, f) => Math.max(max, f.modified), file.modified);
          const scored = scoreAudioAssociation(file, projName, mockLastModified, groupData.folderPath);

          if (scored.confidence > highestScore) {
            highestScore = scored.confidence;
            bestMatch = projName;
            bestScoredAudio = scored;
          }
        }

        if (bestScoredAudio && highestScore >= 10) {
          projectMap[bestMatch].audioFiles.push(bestScoredAudio);
        } else {
          const fallbackScored = scoreAudioAssociation(file, "Other Files", file.modified, "");
          projectMap["Other Files"].audioFiles.push(fallbackScored);
        }
      }
    });

    return Object.keys(projectMap)
      .filter(name => {
        const group = projectMap[name];
        return group.mainProjects.length > 0 || group.backups.length > 0 || group.audioFiles.length > 0;
      })
      .map(name => {
        const projOverrides = audioOverrides[name] || {};
        
        const activeAudioFiles: ScoredAudioFile[] = [];
        const archivedAudioFiles: ScoredAudioFile[] = [];

        projectMap[name].audioFiles.forEach(scored => {
          const override = projOverrides[scored.file.path];
          const isArchivedByDefault = scored.isInternalSample;
          const shouldBeActive = override ? override === 'active' : !isArchivedByDefault;

          if (shouldBeActive) activeAudioFiles.push(scored);
          else archivedAudioFiles.push(scored);
        });

        const groupFiles = [
          ...projectMap[name].mainProjects,
          ...projectMap[name].backups,
          ...activeAudioFiles.map(a => a.file),
        ];

        const totalSize = groupFiles.reduce((sum, f) => sum + f.size, 0);
        const lastModified = groupFiles.reduce((max, f) => Math.max(max, f.modified), 0);
        const validCreatedTimes = groupFiles.map(f => f.created).filter(t => t > 0);
        const created = validCreatedTimes.length > 0 ? Math.min(...validCreatedTimes) : lastModified;

        return {
          id: name,
          projectName: name,
          mainProjects: projectMap[name].mainProjects,
          backups: projectMap[name].backups,
          activeAudioFiles,
          archivedAudioFiles,
          totalSize,
          lastModified,
          created,
        };
      });
  })();

  const filteredProjects = groupedProjects.filter(group =>
    group.projectName.toLowerCase().includes(searchQuery.toLowerCase())
  );

  // Derived History data. Each value below is rebuilt only when the data it comes from
  // changes, instead of on every render (audio progress, typing, hovering, ...).
  const projects = dashboardProjects.projects;

  // Lookup table: "normalized path|modified seconds" -> recorded version (first match wins).
  const versionByFile = useMemo(() => {
    const versions = new Map<string, RecordedVersion>();
    recordedVersions.forEach((version) => {
      const key = `${normalizePath(version.file_path)}|${Math.floor(Date.parse(version.exported_at) / 1000)}`;
      if (!versions.has(key)) versions.set(key, version);
    });
    return versions;
  }, [recordedVersions]);
  const versionForFile = useCallback(
    (file: MediaFile) => versionByFile.get(`${normalizePath(file.path)}|${file.modified}`),
    [versionByFile],
  );

  const projectFolders = useMemo(() => projects
    .filter((project) => project.path)
    .map((project) => ({ project, folderPrefix: `${normalizePath(getHistoryFolder(project.path!))}/` })), [projects]);

  const projectForHistoryFile = useCallback((file: MediaFile) => {
    const recordedProjectName = versionForFile(file)?.project_name;
    const normalizedFilePath = normalizePath(file.path);
    return (
      (recordedProjectName
        ? projects.find((project) => matchesProjectName(recordedProjectName, project.name))
        : undefined)
      ?? projectFolders.find(({ folderPrefix }) => normalizedFilePath.startsWith(folderPrefix))?.project
      ?? projects.find((project) => matchesProjectName(file.name, project.name))
    );
  }, [projectFolders, projects, versionForFile]);

  const recordedBounceFiles = useMemo(() => recordedVersions.map(recordedVersionToFile), [recordedVersions]);

  const {
    currentProjectFile,
    projectBackupFiles,
    projectRecordedVersions,
    historyAudioFiles,
    recentHistoryFiles,
  } = useMemo(() => {
    const projectSaveFiles = historyFiles
      .filter((file) => file.file_type === 'project'
        && (!selectedDashboardProject || matchesProjectName(file.name, selectedDashboardProject.name)));
    const currentProjectFile = projectSaveFiles
      .filter((file) => !isInBackupFolder(file.path))
      .sort((a, b) => b.modified - a.modified)[0];
    const projectBackupFiles = projectSaveFiles
      .filter((file) => isInBackupFolder(file.path))
      .sort((a, b) => b.modified - a.modified);
    const projectRecordedVersions = selectedDashboardProject
      ? recordedVersions.filter((version) => (
        Boolean(version.project_key && selectedDashboardProject.path
          && normalizePath(version.project_key) === normalizePath(getHistoryFolder(selectedDashboardProject.path)))
        || (version.project_name?.toLowerCase() === selectedDashboardProject.name.toLowerCase())
      ))
      : [];
    const scannedHistoryAudioFiles = Array.from(new Map(historyFiles
      .filter((file) => (
        file.file_type === 'audio'
        && !isInSamplesFolder(file.path)
        && (selectedDashboardProject
          ? matchesProjectName(file.name, selectedDashboardProject.name)
          : projects.some((project) => matchesProjectName(file.name, project.name)))
      ))
      .map((file) => [normalizePath(file.path), file])).values())
      .sort((a, b) => b.modified - a.modified);
    const projectRecordedPaths = new Set(projectRecordedVersions.map((version) => normalizePath(version.file_path)));
    const historyAudioFiles = [
      ...scannedHistoryAudioFiles.filter((file) => !projectRecordedPaths.has(normalizePath(file.path))),
      ...projectRecordedVersions.map(recordedVersionToFile),
    ].sort((a, b) => b.modified - a.modified);
    const historyAudioPaths = new Set(historyAudioFiles.map((file) => normalizePath(file.path)));
    const scannedRecentHistoryFiles = historyFiles.filter((file) => (
      file.file_type === 'project' || historyAudioPaths.has(normalizePath(file.path))
    ));
    const recordedAudioPaths = new Set(recordedVersions.map((version) => normalizePath(version.file_path)));
    const recentHistoryFiles = [
      ...scannedRecentHistoryFiles.filter((file) => (
        file.file_type !== 'audio' || !recordedAudioPaths.has(normalizePath(file.path))
      )),
      ...recordedVersions.map(recordedVersionToFile),
    ].sort((a, b) => b.modified - a.modified);
    return { currentProjectFile, projectBackupFiles, projectRecordedVersions, historyAudioFiles, recentHistoryFiles };
  }, [historyFiles, projects, recordedVersions, selectedDashboardProject]);

  const openTrackInProject = (audioPath: string) => {
    const normalizedPath = normalizePath(audioPath);
    const file = [
      ...historyFiles.filter((historyFile) => historyFile.file_type === 'audio'),
      ...recordedBounceFiles,
    ].find((candidate) => normalizePath(candidate.path) === normalizedPath);
    const project = file
      ? projectForHistoryFile(file)
      : projects.find((candidate) => matchesProjectName(audioPath.split(/[\\/]/).pop() || '', candidate.name));
    if (project) setSelectedProjectId(project.id);
    setPendingHistoryTrackPath(audioPath);
    setCurrentView('project-history');
  };
  useEffect(() => {
    if (currentView !== 'project-history' || !selectedDashboardProject || !pendingHistoryTrackPath) return;
    if (!historyAudioFiles.some((file) => normalizePath(file.path) === normalizePath(pendingHistoryTrackPath))) return;
    const target = Array.from(document.querySelectorAll<HTMLElement>('[data-history-audio-path]'))
      .find((element) => normalizePath(element.dataset.historyAudioPath || '') === normalizePath(pendingHistoryTrackPath));
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setPendingHistoryTrackPath(null);
  }, [currentView, historyAudioFiles, pendingHistoryTrackPath, selectedDashboardProject]);

  // Every dashboard card shows its project's newest bounce. Working that out per card on every
  // render cost cards x files x projects comparisons; here each file is matched to its project
  // once, and the cards just look the answer up.
  const latestBounceByProject = useMemo(() => {
    const latest = new Map<string, MediaFile>();
    const candidates = [
      ...historyFiles.filter((file) => file.file_type === 'audio' && !isInSamplesFolder(file.path)),
      ...recordedBounceFiles,
    ];
    candidates.forEach((file) => {
      const project = projectForHistoryFile(file);
      if (!project) return;
      const current = latest.get(project.id);
      if (!current || file.modified > current.modified) latest.set(project.id, file);
    });
    return latest;
  }, [historyFiles, projectForHistoryFile, recordedBounceFiles]);
  const getLatestBounce = useCallback((project: Project) => {
    const latestBounce = latestBounceByProject.get(project.id);
    return latestBounce ? { path: latestBounce.path, name: latestBounce.name } : null;
  }, [latestBounceByProject]);
  // Only touches module-level audio state, so one stable function is enough; a new function
  // on every render would make the memoised dashboard re-render too.
  const toggleLatestBounce = useCallback(async (
    project: Project,
    bounce: { path: string; name: string },
  ) => {
    let audio: HTMLAudioElement;
    if (dashboardBounceAudio?.path === bounce.path) {
      audio = dashboardBounceAudio.audio;
    } else {
      if (dashboardBounceAudio) {
        dashboardBounceAudio.audio.pause();
        dashboardBounceAudio.audio.remove();
        URL.revokeObjectURL(dashboardBounceAudio.url);
        dashboardBounceAudio = null;
      }
      const contents = await readFile(bounce.path);
      const audioBuffer = new Uint8Array(contents).buffer;
      const extension = bounce.path.split('.').pop()?.toLowerCase();
      const mimeType = extension === 'wav' ? 'audio/wav'
        : extension === 'flac' ? 'audio/flac'
          : extension === 'aif' || extension === 'aiff' ? 'audio/aiff'
            : 'audio/mpeg';
      const url = URL.createObjectURL(new Blob([audioBuffer], { type: mimeType }));
      audio = new Audio(url);
      audio.dataset.audioPath = bounce.path;
      audio.dataset.trackTitle = bounce.name;
      audio.dataset.coverImage = project.coverImage || DEFAULT_COVER;
      audio.hidden = true;
      audio.setAttribute('aria-hidden', 'true');
      document.body.appendChild(audio);
      dashboardBounceAudio = { path: bounce.path, audio, url };
    }

    if (activeAudioElement && activeAudioElement !== audio) {
      activeAudioElement.pause();
    }
    if (audio.paused) {
      await audio.play();
      if (!audio.paused && dashboardBounceAudio?.audio === audio) {
        setActiveAudio(audio, bounce.name, project.coverImage || DEFAULT_COVER);
      }
    } else {
      audio.pause();
      notifyAudioPlaybackChange();
    }
  }, []);

  filteredProjects.sort((a, b) => {
    if (sortBy === 'name') return a.projectName.localeCompare(b.projectName);
    else if (sortBy === 'size') return b.totalSize - a.totalSize;
    else if (sortBy === 'modified') return b.lastModified - a.lastModified;
    return 0;
  });

  return (
    <div className="app-container">
      <div className="window-titlebar">
        <div
          className="window-titlebar-brand"
          onMouseDown={(event) => {
            if (event.button === 0) void getCurrentWindow().startDragging();
          }}
          onDoubleClick={() => void getCurrentWindow().toggleMaximize()}
        >
          <span className="window-titlebar-mark" aria-hidden="true">V</span>
          <span>VERTION</span>
        </div>
        <div
          className="window-titlebar-drag-space"
          onMouseDown={(event) => {
            if (event.button === 0) void getCurrentWindow().startDragging();
          }}
          onDoubleClick={() => void getCurrentWindow().toggleMaximize()}
        />
        <div className="window-controls">
          <button
            className="window-control"
            type="button"
            aria-label="Minimize window"
            title="Minimize"
            onClick={() => void getCurrentWindow().minimize()}
          >
            <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 8.5h8" /></svg>
          </button>
          <button
            className="window-control"
            type="button"
            aria-label={isMaximized ? 'Restore window' : 'Maximize window'}
            title={isMaximized ? 'Restore' : 'Maximize'}
            onClick={() => void getCurrentWindow().toggleMaximize()}
          >
            {isMaximized
              ? <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5h5v5" /><path d="M7.5 4.5v5h-5v-5z" /></svg>
              : <svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2.5" y="2.5" width="7" height="7" /></svg>}
          </button>
          <button
            className="window-control window-control-close"
            type="button"
            aria-label="Close window"
            title="Close"
            onClick={() => void getCurrentWindow().close()}
          >
            <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m3 3 6 6m0-6L3 9" /></svg>
          </button>
        </div>
      </div>
      <div className="top-bar">
        <div className="top-bar-actions">
          <button className={currentView === 'dashboard' ? 'top-nav-btn active' : 'top-nav-btn'} onClick={() => setCurrentView('dashboard')}>Dashboard</button>
          <button className={currentView === 'project-history' ? 'top-nav-btn active' : 'top-nav-btn'} onClick={() => setCurrentView('project-history')}>
            {selectedDashboardProject ? 'Project' : 'Activity'}
          </button>
        </div>
      </div>

      <div className="content">
        {(dashboardProjects.storageError || settingsError) && (
          <p className="persistence-warning" role="alert">
            {dashboardProjects.storageError || settingsError}
          </p>
        )}
        {exportFolderError && (
          <p className="persistence-warning" role="alert">
            {exportFolderError}
            <button type="button" className="scan-btn" onClick={() => void chooseExportFolder()}>
              Choose export folder
            </button>
          </p>
        )}
        <div style={{ display: currentView === 'dashboard' ? undefined : 'none' }}>
          <ProjectDashboard
            projects={dashboardProjects.projects}
            getLatestBounce={getLatestBounce}
            onToggleLatestBounce={toggleLatestBounce}
            activeAudioPath={activePlayback.path}
            isAudioPlaying={activePlayback.isPlaying}
            onAddProject={dashboardProjects.addProject}
            onUpdateProject={dashboardProjects.updateProject}
            onUpdateStatus={dashboardProjects.updateStatus}
            onUpdateNotes={dashboardProjects.updateNotes}
            onReorderProjects={dashboardProjects.reorderProjects}
            onOpenInAbleton={handleOpenInAbleton}
            onRemoveProject={dashboardProjects.removeProject}
            selectedProjectId={selectedProjectId}
            onSelectProject={handleSelectDashboardProject}
          />
        </div>

        {currentView === 'explorer' && (
          <div className="view-section">
            <div className="header-row">
              <div>
                <h2>Active Projects & Versions</h2>
                <p className="subtitle">Overview of project sizes, confidence-scored bounces, and assets.</p>
              </div>
              <button className="scan-btn" onClick={handleSelectFolder} disabled={loading}>
                {loading ? 'Scanning Directory...' : 'Select Folder to Scan'}
              </button>
            </div>

            {scannedPath && (
              <div className="path-container">
                <span className="path-label">Target:</span>
                <code className="path-text">{scannedPath}</code>
              </div>
            )}

            {files.length > 0 && (
              <div className="toolbar">
                <input 
                  type="text" 
                  placeholder="Search projects..." 
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="search-input"
                />
                <div className="sort-container">
                  <span className="sort-label">Sort by:</span>
                  <select 
                    value={sortBy} 
                    onChange={(e) => setSortBy(e.target.value as 'name' | 'size' | 'modified')}
                    className="sort-select"
                  >
                    <option value="modified">Last Modified</option>
                    <option value="size">Total Size</option>
                    <option value="name">Project Name</option>
                  </select>
                </div>
              </div>
            )}

            <div className="file-list-container">
              {filteredProjects.length === 0 ? (
                <div className="empty-state">
                  <p>{files.length === 0 ? 'No project folders loaded yet.' : 'No projects matching your search.'}</p>
                  {files.length === 0 && <p className="hint-text">Click "Select Folder to Scan" to analyze your Ableton library.</p>}
                </div>
              ) : (
                <div className="project-grid">
                  {filteredProjects.map((group) => {
                    const isExpanded = expandedProjectId === group.id;
                    const isSelected = group.id === selectedProjectId;
                    return (
                      <div 
                        key={group.id} 
                        className={`project-group-card ${isSelected ? 'selected' : ''} ${isExpanded ? 'expanded' : ''}`}
                        onClick={() => setSelectedProjectId(group.id)}
                      >
                        <div 
                          className="group-header clickable" 
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedProjectId(group.id);
                            toggleExpand(group.id);
                          }}
                        >
                          <div className="header-title-row">
                            <span className="expand-icon">{isExpanded ? '▼' : '▶'}</span>
                            <h3>🎵 {group.projectName}</h3>
                          </div>
                          <div className="header-details-row">
                            <span className="group-counts">
                              {group.mainProjects.length} Proj | {group.activeAudioFiles.length} Bounces | {group.archivedAudioFiles.length} Archived
                            </span>
                            <span className="group-meta-summary">
                              Size: <strong>{formatSize(group.totalSize)}</strong> | {formatDate(group.lastModified)}
                            </span>
                          </div>
                        </div>

                        {isExpanded && (
                          <div className="group-body">
                            {group.mainProjects.length > 0 && (
                              <div className="sub-section">
                                <span className="sub-title">Main Project Files</span>
                                {group.mainProjects.map((file, fIdx) => (
                                  <div key={fIdx} className="file-item project">
                                    <span className="badge project">ALS</span>
                                    <div className="file-info-col">
                                      <span className="file-name" title={file.path}>{file.name}</span>
                                      <span className="file-meta">Modified: {formatDate(file.modified)} | Size: {formatSize(file.size)}</span>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}

                            {group.activeAudioFiles.length > 0 && (
                              <div className="sub-section">
                                <span className="sub-title">Matched Bounces & Exports</span>
                                {group.activeAudioFiles.map((scored, fIdx) => (
                                  <div key={fIdx} className="file-item audio stacked">
                                    <div className="file-top-row">
                                      <span className={`badge ${scored.tier}`}>
                                        {scored.confidence}% {scored.tier === 'auto' ? 'AUTO' : scored.tier === 'confirm' ? 'CONFIRM' : 'CHOOSE'}
                                      </span>
                                      <div className="file-info-col">
                                        <span className="file-name" title={scored.file.path}>{scored.file.name}</span>
                                        <span className="file-meta">
                                          Modified: {formatDate(scored.file.modified)} | Size: {formatSize(scored.file.size)}
                                        </span>
                                      </div>
                                      <button 
                                        className="action-btn remove" 
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          toggleAudioStatus(group.id, scored.file.path, 'archived');
                                        }}
                                      >
                                        Remove
                                      </button>
                                    </div>
                                    <InteractiveWaveform 
                                      audioPath={scored.file.path}
                                      coverImage={dashboardProjects.projects.find((project) => matchesProjectName(group.projectName, project.name))?.coverImage}
                                      active={true}
                                      loadWaveform={isSelected && isExpanded}
                                      preloadOnly={true}
                                      comments={trackComments[scored.file.path] || []}
                                      onAddComment={(ts, txt) => addCommentToTrack(scored.file.path, ts, txt)}
                                      onDeleteComment={(commentId) => deleteCommentFromTrack(scored.file.path, commentId)}
                                    />
                                  </div>
                                ))}
                              </div>
                            )}

                            {group.archivedAudioFiles.map((scored) => (
                              <InteractiveWaveform
                                key={`preload-${scored.file.path}`}
                                audioPath={scored.file.path}
                                active={false}
                                loadWaveform={isSelected && isExpanded}
                                preloadOnly={true}
                                comments={[]}
                                onAddComment={() => undefined}
                                onDeleteComment={() => undefined}
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        <div
          className="view-section"
          style={{ display: currentView === 'project-history' ? undefined : 'none' }}
        >
            <div className="history-heading-row">
              <div>
                <h2>{selectedDashboardProject ? `${selectedDashboardProject.name} History` : 'Recent Ableton Activity'}</h2>
                <p className="subtitle">
                  {selectedDashboardProject
                    ? 'Saved project versions and audio bounces for this dashboard project.'
                    : 'Recent project saves and audio exports across linked folders.'}
                </p>
              </div>
              <div className="history-actions">
                <button
                  className="scan-btn"
                  type="button"
                  onClick={() => setHistoryRefreshRequest((request) => request + 1)}
                  disabled={historyLoading}
                >
                  {historyLoading ? 'Refreshing…' : 'Refresh'}
                </button>
                {!selectedDashboardProject && (
                  <button className="scan-btn" type="button" onClick={() => void handleSelectHistoryFolder()}>
                    Choose Folder
                  </button>
                )}
              </div>
            </div>

            {historyLoading && (
              <p className="hint-text">
                {historyFiles.length > 0 ? 'Checking for updated files…' : 'Loading file history…'}
              </p>
            )}
            {historyError && <p className="history-error" role="alert">{historyError}</p>}
            {selectedDashboardProject ? (
              <>
                <section className="history-project-overview">
                  <div className="history-project-artwork">
                    <img
                      className="history-project-cover"
                      src={selectedDashboardProject.coverImage || DEFAULT_COVER}
                      alt={`${selectedDashboardProject.name} cover art`}
                    />
                    <details className="history-artwork-menu">
                      <summary aria-label="Edit cover image" title="Edit cover image">
                        <svg viewBox="0 0 16 16" aria-hidden="true">
                          <path d="m9.8 3.2 3 3M2.5 13.5l3.2-.7 7.6-7.6a1.4 1.4 0 0 0-2-2l-7.6 7.6-.7 2.7Z" />
                        </svg>
                      </summary>
                      <div className="history-artwork-menu-options">
                        <button
                          type="button"
                          onClick={(event) => {
                            event.currentTarget.closest('details')?.removeAttribute('open');
                            void handleChooseHistoryArtwork();
                          }}
                        >
                          Change image
                        </button>
                        {selectedDashboardProject.coverImage && (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.currentTarget.closest('details')?.removeAttribute('open');
                              handleResetHistoryArtwork();
                            }}
                          >
                            Remove image
                          </button>
                        )}
                      </div>
                    </details>
                  </div>
                  <div className="history-project-details">
                    <span className="detail-eyebrow">PROJECT OVERVIEW</span>
                    <h3>{selectedDashboardProject.name}</h3>
                    <p><span>Status</span>{selectedDashboardProject.status.replace('_', ' ')}</p>
                    <p><span>Last updated</span>{selectedDashboardProject.lastModified}</p>
                    {selectedDashboardProject.path && (
                      <p className="history-project-path">
                        <span>Location</span>
                        <button
                          type="button"
                          className="history-project-path-link"
                          title={selectedDashboardProject.path}
                          onClick={() => void handleOpenProjectFolder()}
                        >
                          {selectedDashboardProject.path}
                        </button>
                      </p>
                    )}
                    {historyAbletonError && <p className="history-artwork-error" role="alert">{historyAbletonError}</p>}
                    {historyArtworkError && <p className="history-artwork-error" role="alert">{historyArtworkError}</p>}
                    {historyFolderError && <p className="history-artwork-error" role="alert">{historyFolderError}</p>}
                  </div>
                  {selectedDashboardProject.path && (
                    <button
                      type="button"
                      className="history-open-ableton-btn"
                      onClick={() => {
                        setHistoryAbletonError(null);
                        void handleOpenInAbleton(selectedDashboardProject).catch((error: unknown) => {
                          console.error('Could not open the project in Ableton:', error);
                          setHistoryAbletonError(String(error));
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
                </section>

                <section className="history-project-notes">
                  <div>
                    <h3>{selectedDashboardProject.status === 'ideas' ? 'Idea Notes' : 'Project Notes'}</h3>
                    <p className="subtitle">
                      {selectedDashboardProject.status === 'ideas'
                        ? 'Capture the concept, lyrics, references, and next steps for this idea.'
                        : 'Notes for this project are saved with its Dashboard entry.'}
                    </p>
                  </div>
                  <RichTextEditor
                    className="history-project-notes-input"
                    ariaLabel={`Notes for ${selectedDashboardProject.name}`}
                    value={selectedDashboardProject.notes || ''}
                    onChange={(notes) => dashboardProjects.updateNotes(
                      selectedDashboardProject.id,
                      notes,
                    )}
                    placeholder={selectedDashboardProject.status === 'ideas'
                      ? 'What is the idea? Describe the sound, lyrics, references, or anything you want to remember...'
                      : 'Write notes about this project...'}
                  />
                </section>

                <section className="history-bounces">
                  <h3>Bounces & Exports</h3>
                  {historyAudioFiles.length > 0 ? (
                    historyAudioFiles.map((file) => (
                      <article
                        className="history-bounce"
                        key={`${file.path}-${file.modified}`}
                        data-history-audio-path={file.path}
                      >
                        <div className="activity-info">
                          <strong>{file.name}</strong>
                          <span>
                            {formatDate(file.modified)}
                            {!versionForFile(file) && ` · ${formatSize(file.size)}`}
                          </span>
                          {versionForFile(file) && (
                            <span className="history-export-note">
                              {versionForFile(file)?.version_name}
                              {versionForFile(file)?.note_text && ` · ${versionForFile(file)?.note_text}`}
                              {versionForFile(file)?.next_goals && ` · Next: ${versionForFile(file)?.next_goals}`}
                            </span>
                          )}
                        </div>
                        <InteractiveWaveform
                          audioPath={file.path}
                          coverImage={selectedDashboardProject.coverImage}
                          active={true}
                          comments={trackComments[file.path] || []}
                          onAddComment={(timestampSecs, text) => addCommentToTrack(file.path, timestampSecs, text)}
                          onDeleteComment={(commentId) => deleteCommentFromTrack(file.path, commentId)}
                          loadWaveform={true}
                          lazyLoad={true}
                        />
                      </article>
                    ))
                  ) : (
                    <p className="empty-text">
                      {selectedDashboardProject.path
                        ? 'No matching audio bounces found in the linked project or scanned library folders.'
                        : 'No folder is linked yet. You can still build out this idea and write notes here; link an Ableton folder whenever it is ready.'}
                    </p>
                  )}
                </section>

                <section className="history-versions">
                  <h3>Current Saved Project</h3>
                  {currentProjectFile ? (
                    <div className="activity-list">
                        <article className="activity-item" key={currentProjectFile.path}>
                          <span className="activity-kind project">CURRENT</span>
                          <div className="activity-info">
                            <strong>{currentProjectFile.name}</strong>
                            <span>{formatDate(currentProjectFile.modified)} · {currentProjectFile.path}</span>
                          </div>
                        </article>
                    </div>
                  ) : (
                    <p className="empty-text">No saved Ableton project file found outside the Backup folder.</p>
                  )}
                  {projectRecordedVersions.length > 0 && (
                    <div className="activity-list history-recorded-versions">
                      {projectRecordedVersions.map((version) => (
                        <article className="activity-item" key={version.id}>
                          <span className="activity-kind audio">{version.version_name}</span>
                          <div className="activity-info">
                            <strong>{version.filename}</strong>
                            <span>{new Date(version.exported_at).toLocaleString()} · {version.file_path}</span>
                            {(version.note_text || version.next_goals) && (
                              <span className="history-export-note">
                                {version.note_text || 'No note added.'}
                                {version.next_goals && ` · Next: ${version.next_goals}`}
                              </span>
                            )}
                          </div>
                        </article>
                      ))}
                    </div>
                  )}
                </section>

                <section className="history-backups">
                  <button
                    className="history-backups-toggle"
                    type="button"
                    aria-expanded={historyBackupsExpanded}
                    onClick={() => setHistoryBackupsExpanded((expanded) => !expanded)}
                  >
                    <span className="expand-icon">{historyBackupsExpanded ? '▼' : '▶'}</span>
                    <span>Ableton Backups</span>
                    <span className="section-count">{projectBackupFiles.length}</span>
                  </button>
                  {historyBackupsExpanded && (
                    projectBackupFiles.length > 0 ? (
                      <div className="activity-list history-backups-list">
                      {projectBackupFiles.map((file) => (
                        <article className="activity-item" key={file.path}>
                          <span className="activity-kind project">BACKUP</span>
                          <div className="activity-info">
                            <strong>{file.name}</strong>
                            <span>{formatDate(file.modified)} · {file.path}</span>
                          </div>
                        </article>
                      ))}
                      </div>
                    ) : (
                      <p className="empty-text history-backups-empty">No project backups found.</p>
                    )
                  )}
                </section>
              </>
            ) : recentHistoryFiles.length > 0 ? (
              <div className="activity-list">
                {recentHistoryFiles.map((file) => {
                  const matchedProject = projectForHistoryFile(file);
                  return (
                    <article className="activity-item" key={`${file.path}-${file.modified}`}>
                      <span className={`activity-kind ${file.file_type}`}>
                        {file.file_type === 'project' ? 'SAVED' : 'EXPORTED'}
                      </span>
                      <div className="activity-details">
                        <div className="activity-info">
                          <strong>{file.name}</strong>
                          <span>{formatDate(file.modified)} · {file.path}</span>
                          {file.file_type === 'audio' && versionForFile(file) && (
                            <span className="history-export-note">
                              {versionForFile(file)?.version_name}
                              {versionForFile(file)?.note_text && ` · ${versionForFile(file)?.note_text}`}
                              {versionForFile(file)?.next_goals && ` · Next: ${versionForFile(file)?.next_goals}`}
                            </span>
                          )}
                        </div>
                        {file.file_type === 'audio' && (
                          <InteractiveWaveform
                            audioPath={file.path}
                            coverImage={matchedProject?.coverImage}
                            active={true}
                            comments={trackComments[file.path] || []}
                            onAddComment={(timestampSecs, text) => addCommentToTrack(file.path, timestampSecs, text)}
                            onDeleteComment={(commentId) => deleteCommentFromTrack(file.path, commentId)}
                            loadWaveform={true}
                            lazyLoad={true}
                          />
                        )}
                      </div>
                      <div className="activity-project-cell">
                        <span className="activity-project">
                          {matchedProject?.name ?? versionForFile(file)?.project_name ?? 'Linked folder'}
                        </span>
                        {matchedProject && (
                          <button
                            className="history-open-project-btn"
                            type="button"
                            onClick={() => setSelectedProjectId(matchedProject.id)}
                          >
                            Open project history
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : !historyLoading && !historyError ? (
              <div className="empty-state">
                <p>{selectedDashboardProject ? 'No saved versions or bounces found.' : 'No recent Ableton files found yet.'}</p>
                <p className="hint-text">
                  {selectedDashboardProject
                    ? 'Supported .als project files and audio exports will appear here.'
                    : 'Link project folders on the Dashboard or choose a folder to scan for recent saves and exports.'}
                </p>
              </div>
            ) : null}
          </div>

        {currentView === 'universal-recent' && (
          <div className="view-section">
            <h2>Recent Bounces (Global)</h2>
            <p className="subtitle">Recent changes across your entire scanned workspace.</p>
            <div className="empty-state">
              <p>Global feed of recent project modifications and audio bounces.</p>
              <p className="hint-text">Press [TAB] to return to Project Explorer.</p>
            </div>
          </div>
        )}
      </div>

      <GlobalAudioPlayer onOpenTrack={openTrackInProject} />
    </div>
  );
}

function App() {
  return new URLSearchParams(window.location.search).has('popup')
    ? <ExportNotePopup />
    : <MainApp />;
}

export default App;