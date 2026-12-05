# Tauri + React + Typescript

This template should help get you started developing with Tauri, React and Typescript in Vite.

## Export watcher

On first launch, Vertion asks you to choose the folder where Ableton writes exports. The folder is saved in Vertion's SQLite database under the Tauri app-data directory, so the setting is shared by development and packaged builds.

Vertion watches only the selected folder's top level for `.wav`, `.aif`, `.aiff`, `.mp3`, and `.flac` files. New files and re-exports are recorded after their non-zero file size stays unchanged for about three seconds. Existing files are not imported just because Vertion starts.

To test without Ableton:

1. Start Vertion and choose a test export folder.
2. After startup, copy an audio file with one of the supported extensions into that folder.
3. Wait at least three seconds. The export note popup should appear and the file should be listed in History.
4. Copy a new audio file over the same filename to test overwrite detection.

Each detection creates a row in the `versions` table in `vertion.sqlite` with its filename, full path, file modification timestamp, project link when confidently matched, and initially empty note and next-goal fields. The popup's **Skip** and close actions leave that row intact.

## Recommended IDE Setup

- [VS Code](https://code.visualstudio.com/) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)
