# QuickNotes Markdown

Quick notes and tasks in the GNOME top bar, with live Markdown formatting, local file sync (e.g. Obsidian vaults), drag-and-drop file linking, 8 customizable pinned note styles, search, zoom, and full GNOME Shell 45–51 compatibility.

This is a fork of [QuickNotes](https://gitlab.gnome.org/josechu/quicknotes) by Jose (josechu).

![Writing a note, pinning a tab, changing its style, color and opacity, dropping a file from Files, checking a task, floating the panel and dragging the notes back into it](images/demo.gif)

## Features

### Notes and tasks

![Typing Markdown with live formatting while the note scrolls along](images/write.gif)

![A task list in the panel](images/tasks.png)

- **Live Markdown:** headings (`#`–`######`), bullet lists, interactive checkboxes (`- [ ]` / `- [x]`), bold, italic, inline code, fenced code blocks, strikethrough, `==highlight==`, `> blockquotes`, horizontal rules, YAML frontmatter dimming, and `Ctrl+Click` links (`https://`, `[label](url)`, and Obsidian `[[WikiLinks]]`). Syntax markers are subtly dimmed while the underlying plain Markdown is preserved.
- **Task lists:** check off tasks in place, reorder with `Alt+Up`/`Alt+Down`, navigate with `Up`/`Down`, clear completed items, or link a Tasks tab directly to a local `.md` file (syncs `- [ ]` / `- [x]` lines while keeping surrounding content intact).
- **Large files:** files over 24 KB automatically open in **Section Mode** (split by `#`/`##` headings with `◀` / section menu / `▶` / `End` controls) so notes up to 2 MB stay fast inside GNOME Shell.
- **Inline search (`Ctrl+F`)** and **per-tab text zoom (`Ctrl+Wheel`, `Ctrl++`, `Ctrl+-`, `Ctrl+0`, context menu, or Preferences)**.
- **Automatic saving**, half a second after you stop typing.

### Tabs, drag-and-drop, and native integration

![Choosing what to add](images/add.png)

- **+** adds a tab: existing local note, new local note, quick note, or task list.
- **Right-click any tab** (or pinned note header) to rename in place, pick any color (no-color swatch, presets, live HSV/hex picker with Undo, and recent custom colors with clear button), set per-tab opacity (`0–100%` slider or global default), override the pinned note style per tab, adjust per-tab text size (`70–200%`), pin/unpin, link/unlink files, open the file or its folder in your default app, or delete the tab.
- Drag a tab sideways to reorder it, double-click to rename, and scroll with the mouse wheel when tabs overflow.
- **Drag and drop files & folders:** drop any local text/Markdown note, folder, binary file, web URL, or multiple items from Files/Nautilus or your browser onto a pinned note or the open panel. Open beside as a pinned note, link/replace the current tab, insert clickable Markdown links (`Ctrl+Click` to open), add as a panel tab, create a new note inside a dropped folder, or set a default action in Preferences (**Don't ask again**, hold `Shift` to always prompt).

![Dragging a Markdown file from Files onto a pinned note and opening it beside as another pinned note](images/drop-file.gif)

- **Native light & dark theme** via `stylesheet.css`, automatic accent color detection (GNOME 47+ `accent-color` and Ubuntu Yaru variants), WCAG tab contrast, top bar position (`left`/`center`/`right`), optional **global shortcut**, **middle-click** on the top bar icon to toggle floating notes, and automatic hiding in fullscreen and Activities Overview.
- **Native file picker:** uses the `org.freedesktop.portal.FileChooser` D-Bus portal (no `zenity` needed).

### Pin one tab & styles

![Switching the panel through all 8 note styles from the context menu](images/styles.gif)

- **Drag a tab out of the panel** to float it above all windows (or enable **Pin Button on Tabs** in Settings).
- Move a pinned note by its compact top header strip or **`Alt+Drag` anywhere on the note**, double-click the header to rename it in place, and resize from any border or corner with native window cursors.
- **Pinned note styles (8):**
  - `Subtle` *(default)* — quiet card with no bright top bar.
  - `Accent` — colored top accent strip matching the tab.
  - `Vivid` — full-color card with automatic WCAG ink contrast.
  - `Post-it` — realistic sticky paper with matte adhesive band, fiber grain, soft shadow, and folded dog-ear corner.
  - `Glass` — native live `Shell.BlurEffect` background blur (`BACKGROUND` mode) so wallpaper and windows show through clearly behind a translucent veil and specular rim, with scoped clipped-redraw handling to prevent motion ghosting.
  - `Notebook` — cream ruled paper aligned to real `Pango.Layout` text baselines and task rows, scrolling 1:1 with your content, plus a vertical margin rule in the tab color.
  - `HUD` — minimal translucent frame with a crisp 1.5 px border.
  - `Terminal` — dark monospace console theme.
- **Styles in the panel too:** the panel takes the style of its active tab, both in the menu and floating. Turn off **Use Style in Panel** in Settings to keep styles for pinned notes only.
- **Live customization:** every tab can override the global style, color, opacity, and text size right from its context menu without leaving the desktop.

![Live customization of style, color, and opacity from a pinned note menu](images/customize.gif)

![Dragging a tab out of the panel and resizing it](images/drag-out.gif)

- Positions snap softly to monitor work-area edges and stay within visible screens in multimonitor setups.
- Drop a pinned note back onto its chip (or top bar icon) to return it to the panel.

![Dropping a pinned note back onto its chip in the floating panel](images/drag-back.gif)

### Pin the whole panel

![The whole panel floating on the desktop](images/floating.png)

The pin next to the settings button floats the panel with all unpinned tabs. Click it again (or the top bar icon) to dock it back.

### Settings

![The settings window with Live Preview, appearance controls, and the visual style picker](images/prefs.png)

Organized into three pages (**General**, **Tabs**, **Data**) with interactive live previews:

- **General:** adaptive light/dark **Live Preview** (desktop, fullscreen, and overview scenes with hover-to-peek and integrated hide toggles), **Default Tab Color** (`auto`, no color, or hex), **Floating Opacity** slider, **Text Size (%)**, **4×2 (8-style) visual Pinned Note Style picker**, top bar position, global shortcut, and **File Drop Action**.
- **Tabs:** live tab bar preview, minimum tab width, optional pin button on tabs, and per-tab color, style, opacity, text size, and linked file settings (Notes & Tasks).
- **Data:** JSON backup export/import (v1/v2/v3) with toast feedback and a Markdown & shortcuts reference.

## Requirements

- **GNOME Shell 45, 46, 47, 48, 49, 50, or 51** (Ubuntu 23.10–26.10+, Fedora 39–45, Arch, Debian)
- `xdg-desktop-portal` (installed by default on GNOME desktops) for the in-panel file picker
- On X11, `gjs` and GTK 3 (installed by default on Ubuntu) to drop files onto notes

## Installation

```bash
git clone https://github.com/diegomarzaa/quicknotes.git
cd quicknotes
./install.sh
```

Then restart GNOME Shell: on X11, press **Alt+F2**, type `r` and press Enter. On Wayland, log out and back in.

If the original QuickNotes is installed, the script disables it. Existing notes, tasks, and settings are preserved.

To uninstall:

```bash
gnome-extensions uninstall quicknotes@diegomarzaa.github.io
```

## Keyboard shortcuts

| Key | Action |
|-----|--------|
| `Ctrl+B` / `Ctrl+I` / `Ctrl+E` | Bold / Italic / Inline code |
| `Ctrl+Shift+X` | Strikethrough |
| `Ctrl+L` | Toggle Markdown checkbox (`- [ ]` / `- [x]`) |
| `Ctrl+F` | Find in note |
| `Ctrl+Wheel` / `Ctrl++` / `Ctrl+-` / `Ctrl+0` | Zoom text in / out / reset |
| `Tab` / `Shift+Tab` | Indent / outdent lines |
| `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` | Undo / redo |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` / `Alt+1..9` | Switch tabs |
| `Ctrl+Click` on a link | Open URL or Obsidian `[[WikiLink]]` |
| `Alt+Drag` | Move floating panel or pinned note |
| `Double-click` pinned header | Rename pinned note in place |
| `Shift+Drop` file or folder | Always show the file drop action menu |
| `Middle-click` top bar icon | Show/hide all floating notes |
| `Enter` in a list | Continue list; on empty item, end list |
| `Up` / `Down` (`Alt+Up` / `Alt+Down`) in Tasks | Navigate (reorder) tasks |

## How local notes are saved

- External edits are detected via `Gio.FileMonitor` with etag verification (preserving `\r\n` vs `\n` line endings).
- If a file changes while you have unsaved edits, nothing is overwritten: the panel asks which version to keep and saves the other in `~/.local/share/quicknotes/recovered/`.
- Files over 24 KB open in lossless Section Mode; hard safety limit is 2 MB.
- Unlinking or deleting a tab never deletes the file on disk.

Internal notes are stored in `~/.local/share/quicknotes/data.json`.

## Development

| File | Contents |
|------|----------|
| `extension.js` | Extension lifecycle, panel, shortcuts, theme, drag-and-drop & chrome wiring |
| `stylesheet.css` | Theme-aware styling for light and dark shells |
| `lib/compat.js` | GNOME Shell 45–51 compatibility helpers & theme/accent detection |
| `lib/markdown.js` | Pure JS Markdown parser, section splitter, and tasks serializer |
| `lib/linkedNote.js` | Local file reader/writer with etag conflicts and CRLF preservation |
| `lib/fileChooser.js` | Native XDG Desktop Portal file chooser (D-Bus) |
| `lib/fileDrop.js` | External drag-and-drop monitor (`Meta.Dnd` + `Meta.Selection`), URI classification, and link helpers |
| `lib/dropShield.js` | X11 helper process that lets GTK 4 apps such as Files drop onto notes |
| `lib/storage.js` | `data.json`, GSettings tab/pin persistence, and orphan cleanup |
| `lib/floating.js` | Floating boxes and pinned notes: Alt+Drag, snapping and resizing |
| `lib/noteSurface.js` | Note styles (paper, glass, ruled lines and ink) shared by pinned notes and the panel |
| `lib/liquidGlass.js` | Native live `Shell.BlurEffect(BACKGROUND)` backdrop with scoped clipped-redraw control |
| `lib/editorView.js` | Markdown editor, bullets, checkboxes, links, search, zoom, sections |
| `lib/tasksView.js` | Tasks checklist view (internal or linked `.md` file) |
| `lib/tabBar.js` | Tab buttons, pinned chips, add view, and context menu overlays |
| `prefs.js` | GTK4 / Libadwaita preferences window |
| `lib/prefsPreview.js` | Cairo / PangoCairo live previews for Preferences (desktop/fullscreen/overview, style cards, tab bar) |

Run `./install.sh` and restart GNOME Shell after each change. To inspect logs:

```bash
journalctl --user -b -o cat /usr/bin/gnome-shell | grep -i quicknotes
```

## License

[GNU General Public License v2.0 or later](COPYING). Original work by Jose — [cloudchitect.com](https://cloudchitect.com).
