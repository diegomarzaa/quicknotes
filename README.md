# QuickNotes Markdown

Quick notes and tasks in the GNOME top bar, with live Markdown formatting and tabs linked to local files, such as notes in an Obsidian vault.

This is a fork of [QuickNotes](https://gitlab.gnome.org/josechu/quicknotes) by Jose (josechu).

![The notes panel](screenshot.png)

## Features

- **Local notes:** a tab can edit a `.md` or `.txt` file directly. Other tabs keep their text inside the extension.
- **Live Markdown:** headings, bullet lists, bold, italic, code and strikethrough are styled as you type. The text itself is never changed.
- **Task lists** with quick add and delete.
- **Tabs:** add them with **+**, drag to reorder, double-click to rename. When they do not fit, scroll them with the mouse wheel.
- **Detachable:** the pin makes the panel float above all windows. Drag it from any area without text or buttons.
- **Resizable** from its bottom corner. Size and position are remembered.
- **Automatic saving**, half a second after you stop typing.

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

- If another program changes a file while the panel is visible, the panel updates.
- If a file changes while you have unsaved text, nothing is overwritten: the panel asks which version to keep, and stores the other one in `~/.local/share/quicknotes/recovered/`.
- Notes are limited to 64 KB. GNOME Shell lays out and paints the whole note after each key, so notes over about 15 KB can already feel slow.
- Unlinking a file from a tab, or deleting the tab, does not delete the file.

Text of tabs without a file is stored in `~/.local/share/quicknotes/data.json`. The settings can export and import it; the contents of linked files are not included.

## Development

| File | Contents |
|------|----------|
| `extension.js` | Panel, tabs, editor and storage |
| `linkedNote.js` | Reading and saving of local files |
| `markdown.js` | Markdown analysis, cached per line |
| `prefs.js` | Settings window |

Run `./install.sh` and restart GNOME Shell after each change. To see errors:

```bash
journalctl --user -b -o cat /usr/bin/gnome-shell | grep -i quicknotes
```

## License

[GNU General Public License v2.0 or later](COPYING). Original work by Jose — [cloudchitect.com](https://cloudchitect.com).
