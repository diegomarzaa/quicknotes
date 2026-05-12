# QuickNotes

A fast, lightweight notes and tasks extension for GNOME Shell.

![GNOME Shell](https://img.shields.io/badge/GNOME_Shell-45%20%7C%2046%20%7C%2047%20%7C%2048%20%7C%2049%20%7C%2050-blue?logo=gnome&logoColor=white)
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

### From extensions.gnome.org (recommended)

1. Visit [QuickNotes on extensions.gnome.org](https://extensions.gnome.org/)
2. Toggle the switch to install

### Manual installation

```bash
# Clone the repository
git clone https://gitlab.gnome.org/josechu/quicknotes.git
cd quicknotes

# Install to local extensions directory
mkdir -p ~/.local/share/gnome-shell/extensions/quicknotes@cloudchitect.com
cp -r extension.js prefs.js metadata.json schemas/ \
    ~/.local/share/gnome-shell/extensions/quicknotes@cloudchitect.com/

# Compile GSettings schemas
cd ~/.local/share/gnome-shell/extensions/quicknotes@cloudchitect.com
glib-compile-schemas schemas/

# Log out and back in (required on Wayland), then enable:
gnome-extensions enable quicknotes@cloudchitect.com
```

## File Structure

```
quicknotes@cloudchitect.com/
├── metadata.json          # Extension metadata (name, uuid, shell versions)
├── extension.js           # Main extension logic (panel menu, views, storage)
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
gnome-extensions prefs quicknotes@cloudchitect.com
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

## Building a Release ZIP

To create a ZIP suitable for uploading to [extensions.gnome.org](https://extensions.gnome.org/upload/):

```bash
cd ~/.local/share/gnome-shell/extensions/quicknotes@cloudchitect.com

# Make sure schemas are compiled
glib-compile-schemas schemas/

# Create the ZIP (include only required files)
zip -r quicknotes@cloudchitect.com.zip \
    metadata.json extension.js prefs.js \
    schemas/org.gnome.shell.extensions.quicknotes.gschema.xml \
    schemas/gschemas.compiled
```

> **Note:** Do not include `.git/`, `README.md`, `screenshots/`, or other non-essential files in the ZIP.

## Requirements

- GNOME Shell 45, 46, 47, 48, 49, or 50
- No additional dependencies

## License

This extension is distributed under the terms of the [GNU General Public License v2.0 or later](https://www.gnu.org/licenses/gpl-2.0.html).

## Contributing

Contributions are welcome! Please open an issue or merge request on [GitLab](https://gitlab.gnome.org/josechu/quicknotes).

## Author

Jose — [cloudchitect.com](https://cloudchitect.com)
