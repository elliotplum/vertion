export interface RecordedVersion {
  id: number;
  project_id: number | null;
  project_key: string | null;
  project_name: string | null;
  version_name: string;
  file_path: string;
  filename: string;
  note_text: string;
  next_goals: string;
  exported_at: string;
  timestamp: string;
}

export interface VersionRecordedEvent {
  version: RecordedVersion;
}
