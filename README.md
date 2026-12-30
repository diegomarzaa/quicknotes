# QuickNotes (Diego's fork)

Personal fork of [QuickNotes](https://gitlab.gnome.org/josechu/quicknotes) by Jose. Changes from the original:

- Note tabs can be linked to a local `.md` or `.txt` file, such as a note in an Obsidian vault.
- Works on GNOME 46 (the original's current code needs 48 or later).

## Linking a note

Open the settings (gear icon), enable tabs, expand a tab of type *Notes* and use the buttons in **Linked file** to link an existing note, create one, or unlink it.

- The file is read each time the panel opens, and saved half a second after you stop typing and when the panel closes.
- If another program changed the file while you had unsaved text, nothing is overwritten: the panel asks which version to keep. The other one goes to `~/.local/share/quicknotes/recovered/`.
- The limit is 64 KB per note, because the editor runs inside GNOME Shell and a large note could freeze the desktop.
- Text the tab had before linking stays in QuickNotes and comes back if you unlink it.
- Export does not include the contents of linked files.

A fast, lightweight notes and tasks extension for GNOME Shell.

![GNOME Shell](https://img.shields.io/badge/GNOME_Shell-46-blue?logo=gnome&logoColor=white)
![License](https://img.shields.io/badge/License-GPL--2.0--or--later-green)

## Features

- 📝 **Multi-line text notes** with live Markdown formatting
- ✅ **Task lists** with quick add (Enter), delete (Backspace on empty), and hover-to-reveal trash
- 🏷️ **Configurable tabs** — name, type (notes/tasks), and accent color per tab
- 🎨 **Theme-aware** — text and selection colors adapt to your GNOME Shell theme
- 💾 **Persistent storage** — debounced async saves; synchronous save on shutdown guarantees no data loss
- ↕️ **Tab reordering** from the preferences window
- 📦 **Import / Export** — full backup and restore of notes, tasks, and settings
- ⚙️ **Quick access** to preferences via a gear icon in the panel menu

### Markdown Support

Text notes render formatting live as you type:

| Syntax | Result |
|---|---|
| `# Heading` | **Large bold heading** (h1–h3) |
| `**bold**` | **bold** |
| `*italic*` | *italic* |
| `` `code` `` | `monospace` |
| `~~strike~~` | ~~strikethrough~~ |

## Screenshots

![Panel menu](screenshot.png)
<!-- ![Preferences](screenshots/prefs.png) -->

## Installation

```bash
cd ~/Documents/Github/Professional/quicknotes
./install.sh
```

Then restart GNOME Shell: press **Alt+F2**, type `r` and press Enter (X11), or log out and back in (Wayland).

Run the same two steps after every code change. The script installs into `~/.local/share/gnome-shell/extensions/quicknotes@diego.local` and enables it in place of the original `quicknotes@cloudchitect.com`. Notes and settings are shared with the original, so nothing is lost when switching.

To uninstall: `gnome-extensions uninstall quicknotes@diego.local`. Your notes are kept.

If the icon does not show up: `journalctl --user -b -o cat /usr/bin/gnome-shell | grep -i quicknotes`

## File Structure

```
quicknotes@diego.local/
├── metadata.json          # Extension metadata (name, uuid, shell versions)
├── extension.js           # Main extension logic (panel menu, views, storage)
├── linkedNote.js          # Reads and saves the files linked to tabs
├── prefs.js               # Preferences window (tabs config, import/export)
└── schemas/
    └── org.gnome.shell.extensions.quicknotes.gschema.xml
```

## Data Storage

| What | Where |
|------|-------|
| **Notes & tasks content** | `~/.local/share/quicknotes/data.json` |
| **Tab configuration** | GSettings: `org.gnome.shell.extensions.quicknotes` |

The data file uses a simple JSON format:

```json
{
  "activeTabId": "1",
  "content": {
    "1": { "text": "Your notes here..." },
    "2": { "tasks": ["Task one", "Task two"] }
  }
}
```

Tab structure (title, type, color) is stored separately in GSettings under the `tab-definitions` key, keeping content portable and configuration resettable.

## Configuration

Open preferences via the ⚙️ gear icon in the panel menu, or:

```bash
gnome-extensions prefs quicknotes@diego.local
```

### Options

- **Enable Tabs** — toggle the multi-tab interface (disabled by default)
- **Tab Configuration** (when tabs enabled):
  - Title, type (Notes / Tasks), accent color per tab
  - Reorder tabs with up/down arrows
  - Add or delete tabs
- **Import / Export** — full backup to a JSON file, or restore from one

## Keyboard Shortcuts

| Context | Key | Action |
|---------|-----|--------|
| Text notes | `Enter` | New line |
| Task list | `Enter` | Create new task below |
| Task list | `Backspace` (empty task) | Delete task, focus previous |

## Requirements

- GNOME Shell 46
- No additional dependencies

## License

This extension is distributed under the terms of the [GNU General Public License v2.0 or later](https://www.gnu.org/licenses/gpl-2.0.html).

## Contributing

Contributions are welcome! Please open an issue or merge request on [GitLab](https://gitlab.gnome.org/josechu/quicknotes).

## Author

Jose — [cloudchitect.com](https://cloudchitect.com)
