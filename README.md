# QuickNotes Markdown

Quick notes and tasks in the GNOME top bar, with live Markdown formatting and tabs linked to local files, such as notes in an Obsidian vault.

This is a fork of [QuickNotes](https://gitlab.gnome.org/josechu/quicknotes) by Jose (josechu).

![The panel open, with two tabs pinned on the desktop](images/pinned.png)

## Features

### Notes and tasks

![A note with live Markdown](images/panel.png) ![A task list](images/tasks.png)

- **Live Markdown:** headings, bullet lists, bold, italic, code and strikethrough are styled as you type. Only the look changes: the file keeps plain Markdown.
- **Task lists:** check a task to mark it as done and keep it in place, or delete it with the trash button.
- **Automatic saving**, half a second after you stop typing.

### Tabs

![Choosing what to add](images/add.png)

- **+** adds a tab: an existing local note, a new one, a quick note kept inside the extension, or a task list.
- **Local notes** edit a `.md` or `.txt` file directly.
- Drag a tab sideways to reorder it, and double-click it to rename it.
- When the tabs do not fit, scroll them with the mouse wheel.

### Pin one tab

![Dragging a tab out of the panel and resizing it](images/drag-out.gif)

- **Drag a tab out of the panel** to keep that note above all windows. If you prefer a button, enable **Pin Button on Tabs** in the settings.
- You can pin several tabs. Each one has its own size and position, which are remembered.
- Move a pinned note by its name or its pin, in the top right corner, and resize it from any border or corner, like a window.
- In the panel, a pinned tab is replaced by a small pin of its color. To bring the tab back, click that pin or the one in the note, or drop the note on that pin (on the top bar icon if the panel is there). The pin lights up and the note fades when releasing it would bring it back.
- The last note you touched stays above the others.

![Dropping a note back on its pin](images/drag-back.gif)

### Pin the whole panel

![The whole panel floating](images/floating.png)

The pin next to the settings button makes the panel float with all its tabs. Click it again to put it back in the top bar.

Move it by its top bar, buttons included.

The panel can also be resized from its borders and corners, floating or not. Its size and position are remembered.

### Settings

![The settings window](images/prefs.png)

Tab names, types, colors, linked files and minimum width, and export and import of your notes.

## Requirements

- GNOME Shell 46 (tested on Ubuntu 24.04)
- `zenity`, to choose files from the panel (included in Ubuntu)

## Installation

```bash
git clone https://github.com/diegomarzaa/quicknotes.git
cd quicknotes
./install.sh
```

Then restart GNOME Shell: on X11, press **Alt+F2**, type `r` and press Enter. On Wayland, log out and back in.

To update, run `git pull` and repeat the last two steps.

If the original QuickNotes is installed, the script disables it. Both use the same data, so your notes are kept.

To uninstall:

```bash
gnome-extensions uninstall quicknotes@diegomarzaa.github.io
```

## Keyboard shortcuts

| Key | Action |
|-----|--------|
| `Ctrl+B` | Bold |
| `Ctrl+I` | Italic |
| `Ctrl+E` | Code |
| `Ctrl+Shift+X` | Strikethrough |
| `Ctrl+Z` / `Ctrl+Shift+Z` | Undo / redo |
| `Enter` in a list | New item; on an empty item, end the list |
| `Enter` in a task | New task below |
| `Backspace` in an empty task | Delete it |

## How local notes are saved

- If another program changes a file, the note updates.
- If a file changes while you have unsaved text, nothing is overwritten: the panel asks which version to keep, and stores the other one in `~/.local/share/quicknotes/recovered/`.
- Notes are limited to 64 KB. GNOME Shell lays out and paints the whole note after each key, so notes over about 15 KB can already feel slow.
- Unlinking a file from a tab, or deleting the tab, does not delete the file.

Text of tabs without a file is stored in `~/.local/share/quicknotes/data.json`. The settings can export and import it; the contents of linked files are not included.

## Development

| File | Contents |
|------|----------|
| `extension.js` | Panel, tabs, editor and storage |
| `floating.js` | Floating boxes: moving, resizing and pinned notes |
| `linkedNote.js` | Reading and saving of local files |
| `markdown.js` | Markdown analysis, cached per line |
| `prefs.js` | Settings window |

Run `./install.sh` and restart GNOME Shell after each change. To see errors:

```bash
journalctl --user -b -o cat /usr/bin/gnome-shell | grep -i quicknotes
```

## License

[GNU General Public License v2.0 or later](COPYING). Original work by Jose — [cloudchitect.com](https://cloudchitect.com).
