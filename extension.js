import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';

import { PinnedNote, createFloat, dragBoxFrom, makeResizable, placeFloat, startMove } from './floating.js';
import { LinkedNote } from './linkedNote.js';
import { MarkdownParser } from './markdown.js';

const MIN_WIDTH = 250;
const MIN_HEIGHT = 150;
const TAB_COLORS = ['#3584e4', '#2ec27e', '#e66100', '#9141ac', '#c64600', '#e01b24'];

export default class QuickNotesExtension extends Extension {

    // ==========================================
    //  LIFECYCLE
    // ==========================================

    enable() {
        this._settings = this.getSettings();
        this._saveTimeout = null;
        this._focusTimer = null;
        this._themeTimer = null;
        this._taskFocusTimer = null;
        this._isMutating = false;

        // Notes stored in the user's own files, keyed by tab ID
        this._linkedNotes = new Map();
        this._changedNotes = new Set();

        // Panel interaction
        this._laters = new Set();
        this._drag = null;
        this._floatBox = null;
        this._lastPress = 0;
        this._lastTabClick = null;
        this._renamingTab = null;
        this._renameEntry = null;
        this._adding = false;
        this._chooser = null;

        // Undo / redo stacks keyed by tab ID
        this._undoStacks = {};
        this._redoStacks = {};
        this._undoTimer = null;

        // Tab contents are built once and then shown or hidden
        this._views = new Map();
        this._view = null;
        this._addView = null;
        this._shownTabId = null;

        // Tabs pinned on their own, keyed by tab ID. The size and position of
        // each one are remembered after unpinning it.
        this._pins = new Map();
        this._dropTab = null;
        this._clickWatch = null;
        this._pinData = this._loadPinData();
        this.pinGicon = Gio.FileIcon.new(
            this.dir.get_child('icons').get_child('quicknotes-pin-symbolic.svg'));

        this._setupStorage();
        this._data = { activeTabId: '1', content: {} };
        this._buildPanel();
        this._renderUI();
        this._reloadData();
        Main.layoutManager.connectObject('monitors-changed', () => {
            for (const box of [this._floatBox, ...[...this._pins.values()].map(p => p.box)])
                if (box) placeFloat(box, ...box.get_position());
        }, this);

        global.stage.connectObject('notify::key-focus', () => this._watchFocus(), this);

        Main.panel.addToStatusArea(this.uuid, this._indicator);

        // Also runs after unlocking the screen, which restarts extensions
        if (this._settings.get_boolean('detached')) this._detach();
    }

    disable() {
        this._drag?.end();
        this._chooser?.force_exit();
        this._chooser = null;
        for (const id of this._laters) GLib.source_remove(id);
        this._laters.clear();
        this._renameEntry = null;
        this._renamingTab = null;

        // Remove all tracked main-loop sources
        if (this._saveTimeout) {
            GLib.source_remove(this._saveTimeout);
            this._saveTimeout = null;
        }
        if (this._undoTimer) {
            GLib.source_remove(this._undoTimer);
            this._undoTimer = null;
        }
        if (this._focusTimer) {
            GLib.source_remove(this._focusTimer);
            this._focusTimer = null;
        }
        if (this._themeTimer) {
            GLib.source_remove(this._themeTimer);
            this._themeTimer = null;
        }
        if (this._taskFocusTimer) {
            GLib.source_remove(this._taskFocusTimer);
            this._taskFocusTimer = null;
        }

        // Disconnect all signals registered via connectObject
        this._settings?.disconnectObject(this);
        this._indicator?.menu?.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        global.stage.disconnectObject(this);
        this._stopWatchingClicks();

        if (this._data) this._saveSync();
        for (const note of new Set(this._linkedNotes.values())) note.close();
        this._linkedNotes.clear();

        for (const view of this._views.values()) view.dropped = true;
        for (const pin of this._pins.values()) pin.destroy();
        this._pins.clear();
        this._floatBox?.destroy();
        this._floatBox = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._views = null;
        this._view = null;
        this._addView = null;
        this._settings = null;
        this._data = null;
        this._undoStacks = null;
        this._redoStacks = null;
    }

    /** Run something later, unless the extension stops first. */
    _later(callback, ms = 0) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._laters.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._laters.add(id);
    }



    // ==========================================
    //  STORAGE & DATA
    // ==========================================

    _setupStorage() {
        const dir = Gio.File.new_for_path(
            `${GLib.get_user_data_dir()}/quicknotes`);
        if (!dir.query_exists(null))
            dir.make_directory_with_parents(null);
        this._saveFile = dir.get_child('data.json');
    }

    async _reloadData() {
        await this._loadData();
        if (!this._settings) return;
        for (const id of [...this._views.keys()]) this._dropView(id);
        this._renderUI();
    }

    _loadData() {
        return new Promise((resolve) => {
            if (!this._saveFile.query_exists(null)) {
                this._data = { activeTabId: '1', content: {} };
                resolve();
                return;
            }

            this._saveFile.load_contents_async(null, (file, res) => {
                try {
                    const [ok, raw] = file.load_contents_finish(res);
                    if (ok) {
                        let parsed = JSON.parse(new TextDecoder().decode(raw));
                        parsed = this._migrate(parsed);
                        if (this._validate(parsed)) {
                            this._data = parsed;
                            resolve();
                            return;
                        }
                    }
                } catch (e) {
                    console.error(`QuickNotes: Load failed — ${e}`);
                }
                this._data = { activeTabId: '1', content: {} };
                resolve();
            });
        });
    }

    _migrate(data) {
        // If there's no tabs array, nothing to migrate
        if (!Array.isArray(data?.tabs)) return data;
        // If a separate content object already exists (macOS cross-platform format),
        // skip migration — the data is already in the correct shape
        if (data.content && typeof data.content === 'object' && Object.keys(data.content).length > 0)
            return data;
        // Legacy format: content was embedded inside each tab definition
        const migrated = { activeTabId: data.activeTabId || '1', content: {} };
        for (const tab of data.tabs) {
            if (tab.type === 'text')
                migrated.content[tab.id] = { text: tab.content || '' };
            else if (tab.type === 'tasks')
                migrated.content[tab.id] = { tasks: Array.isArray(tab.tasks) ? tab.tasks : [] };
        }
        return migrated;
    }

    _validate(data) {
        return data && typeof data === 'object' && typeof data.content === 'object';
    }

    _queueSave() {
        if (this._saveTimeout) GLib.source_remove(this._saveTimeout);
        this._saveTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._saveAsync();
            this._saveLinkedNotes();
            this._saveTimeout = null;
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Save now instead of waiting for the typing pause. */
    _flushSave() {
        if (!this._saveTimeout) return;
        GLib.source_remove(this._saveTimeout);
        this._saveTimeout = null;
        this._saveAsync();
        this._saveLinkedNotes();
    }

    _saveAsync() {
        try {
            const bytes = new TextEncoder().encode(JSON.stringify(this._data));
            this._saveFile.replace_contents_async(
                bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null,
                (file, res) => {
                    try { file.replace_contents_finish(res); }
                    catch (e) { console.error(`QuickNotes: Async save — ${e}`); }
                });
        } catch (e) {
            console.error(`QuickNotes: Save error — ${e}`);
        }
    }

    _saveSync() {
        try {
            const bytes = new TextEncoder().encode(JSON.stringify(this._data));
            this._saveFile.replace_contents(
                bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            console.error(`QuickNotes: Sync save — ${e}`);
        }
    }

    // ==========================================
    //  TAB DEFINITIONS (from GSettings)
    // ==========================================

    _getTabDefs() {
        try {
            const defs = JSON.parse(this._settings.get_string('tab-definitions'));
            if (Array.isArray(defs) && defs.length) return defs;
        } catch (e) {
            console.error(`QuickNotes: Bad tab-definitions — ${e}`);
        }
        return [{ id: '1', title: 'Notes', color: '#808080', type: 'text' }];
    }

    _saveTabDefs(defs) {
        this._settings.set_string('tab-definitions', JSON.stringify(defs));
    }

    _getContent(tabId, tabType) {
        // Linked notes expose the same `text` property as internal content
        if (tabType === 'text' && this._linkedNotes.has(tabId))
            return this._linkedNotes.get(tabId);
        if (!this._data.content[tabId]) this._data.content[tabId] = {};
        const c = this._data.content[tabId];
        if (tabType === 'text' && c.text === undefined) c.text = '';
        if (tabType === 'tasks' && !Array.isArray(c.tasks)) c.tasks = [];
        return c;
    }

    // ==========================================
    //  LINKED NOTES (tabs backed by a file on disk)
    // ==========================================

    /** Match the open notes to the files set in the tab definitions. */
    _syncLinkedNotes(tabDefs) {
        const previous = this._linkedNotes;
        this._linkedNotes = new Map();

        for (const tab of tabDefs) {
            const path = tab.type === 'text' ? tab.file : null;
            if (path) {
                // Tabs pointing to the same file share one note
                const note =
                    [...previous.values(), ...this._linkedNotes.values()]
                        .find(n => n.path === path) ??
                    this._openNote(path);
                this._linkedNotes.set(tab.id, note);
            }
            if (previous.get(tab.id) !== this._linkedNotes.get(tab.id))
                this._clearUndo(tab.id);
        }

        const inUse = new Set(this._linkedNotes.values());
        for (const note of new Set(previous.values()))
            if (!inUse.has(note)) note.close();
    }

    _openNote(path) {
        const note = new LinkedNote(path, () => this._refreshLinkedBars(note), () => {
            // Programs often touch a file several times per save
            if (this._changedNotes.has(note)) return;
            this._changedNotes.add(note);
            this._later(() => {
                this._changedNotes.delete(note);
                this._reloadNote(note);
            }, 300);
        });
        return note;
    }

    /** Show changes made by other programs. Notes not read yet can wait. */
    async _reloadNote(note) {
        if (!note.ready && !note.error) return;
        const changed = await note.load();
        const ids = [...this._linkedNotes].filter(([, n]) => n === note).map(([id]) => id);

        let dropped = false;
        for (const id of ids) {
            // Undoing past an external change would silently revert it
            if (changed) this._clearUndo(id);
            const view = this._views.get(id);
            if (!view) continue;
            if (Boolean(view.textActor) !== note.ready) {
                this._dropView(id);
                dropped = true;
            } else if (view.textActor) this._setViewText(view, note.text);
        }

        if (dropped) this._renderUI(false);
        else this._refreshLinkedBars(note);
    }

    _saveLinkedNotes() {
        for (const note of new Set(this._linkedNotes.values())) note.save();
    }

    _clearUndo(tabId) {
        delete this._undoStacks[tabId];
        delete this._redoStacks[tabId];
    }

    async _loadNote(note) {
        await note.load();
        if (this._settings) this._renderUI();
    }

    _refreshLinkedBars(note) {
        for (const view of this._views.values())
            if (view.note === note) this._refreshLinkedBar(view);
    }

    /** Show save errors and conflicts above the editor; empty otherwise. */
    _refreshLinkedBar({ bar, note }) {
        if (!bar) return;
        bar.destroy_all_children();
        if (!note.conflict && !note.error) return;

        const label = new St.Label({
            text: note.conflict
                ? 'This note was also changed in another program.'
                : `${note.path}\n${note.error}`,
            style: 'color: #e5a50a; padding-bottom: 6px;',
        });
        label.clutter_text.line_wrap = true;
        label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        bar.add_child(label);

        if (!note.conflict) return;
        const buttons = new St.BoxLayout({ style: 'padding-bottom: 6px;' });
        for (const [text, keepMine] of [['Keep mine', true], ['Use the other', false]]) {
            const btn = new St.Button({
                label: text,
                style: `padding: 4px 12px; margin-right: 4px; border-radius: 4px;
                        background-color: rgba(128,128,128,0.3);`,
            });
            btn.connect('clicked', () => {
                note.resolve(keepMine);
                if (!keepMine && !note.conflict) {
                    for (const [id, n] of this._linkedNotes)
                        if (n === note) this._clearUndo(id);
                }
                this._renderUI();
            });
            buttons.add_child(btn);
        }
        bar.add_child(buttons);
    }

    // ==========================================
    //  PANEL SKELETON (built once)
    // ==========================================

    _buildPanel() {
        this._indicator = new PanelMenu.Button(0.5, 'QuickNotes', false);
        this._indicator.add_child(new St.Icon({
            icon_name: 'document-edit-symbolic',
            style_class: 'system-status-icon',
        }));

        // The theme lightens hovered menu items, which here is the whole panel
        this._menuItem = new PopupMenu.PopupBaseMenuItem({
            reactive: true, can_focus: false, activate: false, hover: false,
        });
        this._menuItem.set_style('background-color: transparent;');

        this._mainBox = new St.BoxLayout({
            vertical: true, x_expand: true, y_expand: true,
        });

        this._headerBar = new St.BoxLayout({ x_expand: true, style: 'padding-bottom: 6px;' });
        this._tabBar = new St.BoxLayout();

        // Tabs that do not fit are reached with the mouse wheel
        const tabScroll = this._tabScroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            vscrollbar_policy: St.PolicyType.NEVER,
        });
        tabScroll.add_child(this._tabBar);
        tabScroll.connect('scroll-event', (_a, event) => {
            // X11 sends each wheel step twice, the second one emulated
            if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
                return Clutter.EVENT_STOP;
            const steps = {
                [Clutter.ScrollDirection.UP]: -1, [Clutter.ScrollDirection.LEFT]: -1,
                [Clutter.ScrollDirection.DOWN]: 1, [Clutter.ScrollDirection.RIGHT]: 1,
            };
            const direction = event.get_scroll_direction();
            const step = direction === Clutter.ScrollDirection.SMOOTH
                ? event.get_scroll_delta().reduce((a, b) => a + b, 0)
                : steps[direction] ?? 0;
            tabScroll.hadjustment.value += step * 40;
            return Clutter.EVENT_STOP;
        });

        const headerButton = (gicon, onClick, icon_size = 14) => {
            const icon = new St.Icon({
                gicon, icon_size, style: 'color: #aaa;', y_align: Clutter.ActorAlign.CENTER,
            });
            const btn = new St.Button({ child: icon, style: 'padding: 4px 3px;' });
            btn.connect('clicked', onClick);
            dragBoxFrom(btn, () => Boolean(this._floatBox), (event) => this._moveFloat(event));
            this._headerBar.add_child(btn);
            return icon;
        };

        this._headerBar.add_child(tabScroll);
        headerButton(new Gio.ThemedIcon({ name: 'list-add-symbolic' }), () => {
            this._adding = !this._adding;
            this._renderUI();
        });
        // Deferred: both move the button that is being clicked
        this._pinIcon = headerButton(this.pinGicon, () => this._later(() => {
            if (this._floatBox) this._attach();
            else this._detach();
        }), 16);
        headerButton(new Gio.ThemedIcon({ name: 'emblem-system-symbolic' }), () => {
            this._indicator.menu.close();
            this.openPreferences();
        });

        this._contentArea = new St.BoxLayout({
            vertical: true,
            x_expand: true, y_expand: true,
        });

        this._mainBox.add_child(this._headerBar);
        this._mainBox.add_child(this._contentArea);

        this._root = new St.Widget({
            layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true,
        });
        this._root.add_child(this._mainBox);
        makeResizable(this, this._indicator.menu.box, this._root, false,
            (side, event) => this._startResize(side, event));
        this._applyPanelSize();

        this._menuItem.add_child(this._root);
        this._indicator.menu.addMenuItem(this._menuItem);

        // While detached the menu is empty, so the icon brings the panel back
        this._indicator.connect('button-press-event', () => {
            if (!this._floatBox) return Clutter.EVENT_PROPAGATE;
            this._later(() => this._attach());
            return Clutter.EVENT_STOP;
        });

        // Clipboard: intercept Ctrl+C/V/X/A/Z in capture phase
        // before the popup menu system swallows them (for Tasks St.Entry)
        this._mainBox.connect('captured-event', (_actor, event) => {
            if (event.type() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            return this._handleClipboard(event);
        });

        this._settings.connectObject(
            'changed::enable-tabs', () => this._renderUI(),
            'changed::tab-definitions', () => this._renderUI(),
            'changed::tab-min-width', () => this._renderUI(),
            'changed::show-tab-pins', () => this._renderUI(),
            'changed::data-version', () => this._reloadData(),
            this
        );
        this._indicator.menu.connectObject(
            'open-state-changed', (_m, open) => {
                if (open) {
                    this._raiseIMEPopup();
                    this._renderUI();
                    // Shown at once; files are checked in the background
                    for (const note of new Set(this._linkedNotes.values()))
                        this._reloadNote(note);
                } else {
                    this._renamingTab = null;
                    this._adding = false;
                    // Leave files up to date for other programs right away
                    this._flushSave();
                }
            },
            this
        );
    }

    // ==========================================
    //  IME CANDIDATE POPUP Z-ORDER FIX
    // ==========================================

    /**
     * Locate the IBus/Fcitx candidate popup actor inside uiGroup, if present.
     */
    _findIMECandidatePopup() {
        for (const child of Main.layoutManager.uiGroup.get_children()) {
            if (child instanceof St.Widget &&
                child.has_style_class_name('candidate-popup-boxpointer'))
                return child;
        }
        return null;
    }

    /** Return true when the IME candidate popup is currently visible on screen. */
    _isIMEPopupVisible() {
        const popup = this._findIMECandidatePopup();
        return Boolean(popup && popup.visible);
    }

    /**
     * Raise IBus/Fcitx candidate popup above our panel menu popup.
     *
     * When a PanelMenu popup opens, its BoxPointer is raised above earlier
     * Main.layoutManager.uiGroup siblings. Any pre-existing IBus candidate
     * popup (style class 'candidate-popup-boxpointer') ends up below it,
     * making CJK input method candidate words obscured by the input box.
     */
    _raiseIMEPopup() {
        const popup = this._findIMECandidatePopup();
        const uiGroup = Main.layoutManager.uiGroup;
        if (popup && uiGroup.get_last_child() !== popup)
            uiGroup.set_child_above_sibling(popup, null);
    }

    // ==========================================
    //  CLIPBOARD & UNDO (Ctrl+C/V/X/A/Z)
    // ==========================================

    /**
     * Resolve the focused actor → underlying Clutter.Text.
     */
    _getFocusedClutterText() {
        const focused = global.stage.get_key_focus();
        if (!focused) return null;

        // Tasks tab: St.Entry has a .clutter_text accessor
        if (focused instanceof St.Entry)
            return focused.clutter_text;

        if (focused instanceof Clutter.Text)
            return focused;

        return null;
    }

    /** Character of the text at a point of the screen. */
    _charAt(ct, stageX, stageY) {
        const [, x, y] = ct.transform_stage_point(stageX, stageY);
        // Despite its name, this returns a byte offset
        const byte = ct.coords_to_position(x, y);
        const bytes = new TextEncoder().encode(ct.get_text());
        return [...new TextDecoder().decode(bytes.slice(0, byte))].length;
    }

    /** Normalise cursor position: -1 means "end of text". */
    _cursorPos(ct) {
        const pos = ct.get_cursor_position();
        // Clutter counts characters, JavaScript counts UTF-16 units (emoji: 2)
        return pos < 0 ? [...ct.get_text()].length : pos;
    }

    _handleClipboard(event) {
        const state = event.get_state();
        const ctrl = state & Clutter.ModifierType.CONTROL_MASK;
        if (!ctrl) return Clutter.EVENT_PROPAGATE;

        // The entry for renaming tabs handles its own shortcuts
        if (this._renameEntry) return Clutter.EVENT_PROPAGATE;

        const ct = this._getFocusedClutterText();
        if (!ct) return Clutter.EVENT_PROPAGATE;

        const sym = event.get_key_symbol();
        const shift = state & Clutter.ModifierType.SHIFT_MASK;

        if (ct._view) {
            const marks = {
                [Clutter.KEY_b]: '**', [Clutter.KEY_B]: '**',
                [Clutter.KEY_i]: '*', [Clutter.KEY_I]: '*',
                [Clutter.KEY_e]: '`', [Clutter.KEY_E]: '`',
            };
            const mark = shift && (sym === Clutter.KEY_x || sym === Clutter.KEY_X)
                ? '~~' : marks[sym];
            if (mark) return this._toggleMark(ct, mark);
        }

        switch (sym) {
            case Clutter.KEY_c:
            case Clutter.KEY_C:
                return this._clipCopy(ct);

            case Clutter.KEY_x:
            case Clutter.KEY_X:
                return this._clipCut(ct);

            case Clutter.KEY_v:
            case Clutter.KEY_V:
                return this._clipPaste(ct);

            case Clutter.KEY_a:
            case Clutter.KEY_A:
                return this._clipSelectAll(ct);

            case Clutter.KEY_z:
            case Clutter.KEY_Z:
                return shift ? this._redo() : this._undo();

            default:
                return Clutter.EVENT_PROPAGATE;
        }
    }

    _clipCopy(ct) {
        const sel = ct.get_selection();
        if (sel)
            St.Clipboard.get_default().set_text(
                St.ClipboardType.CLIPBOARD, sel);
        return Clutter.EVENT_STOP;
    }

    _clipCut(ct) {
        const sel = ct.get_selection();
        if (sel) {
            this._pushUndo();
            St.Clipboard.get_default().set_text(
                St.ClipboardType.CLIPBOARD, sel);
            this._isMutating = true;
            ct.delete_selection();
            this._isMutating = false;
            this._syncAfterMutation();
        }
        return Clutter.EVENT_STOP;
    }

    _clipPaste(ct) {
        St.Clipboard.get_default().get_text(
            St.ClipboardType.CLIPBOARD, (_cb, text) => {
                // Guard: actor may have been destroyed while async
                if (!text || !ct.get_parent()) return;

                this._pushUndo();
                this._isMutating = true;

                ct.delete_selection();
                const chars = [...ct.get_text()];
                const pos = this._cursorPos(ct);
                ct.set_text(
                    chars.slice(0, pos).join('') + text + chars.slice(pos).join(''));
                ct.set_cursor_position(pos + [...text].length);

                this._isMutating = false;
                this._syncAfterMutation();
            });
        return Clutter.EVENT_STOP;
    }

    /** Add or remove a Markdown mark around the selection or the cursor. */
    _toggleMark(ct, mark) {
        const chars = [...ct.get_text()];
        const cursor = this._cursorPos(ct);
        const bound = ct.get_selection_bound();
        const other = bound < 0 ? chars.length : bound;
        let [start, end] = [Math.min(cursor, other), Math.max(cursor, other)];

        // Marks next to spaces are not valid Markdown
        while (start < end && /\s/.test(chars[start])) start++;
        while (end > start && /\s/.test(chars[end - 1])) end--;

        const n = mark.length;
        const run = (from, step, limit) => {
            let count = 0;
            while (from !== limit && chars[from] === mark[0]) {
                count++;
                from += step;
            }
            return count;
        };
        // '*' is italic, '**' bold and '***' both
        const has = (count) => mark === '*' ? count % 2 === 1 : count >= n;

        if (has(run(start, 1, end)) && has(run(end - 1, -1, start - 1)) &&
            end - start > 2 * n) {
            // The marks are inside the selection
            chars.splice(end - n, n);
            chars.splice(start, n);
            end -= 2 * n;
        } else if (has(run(start - 1, -1, -1)) && has(run(end, 1, chars.length))) {
            // The marks are around the selection
            chars.splice(end, n);
            chars.splice(start - n, n);
            start -= n;
            end -= n;
        } else {
            chars.splice(end, 0, ...mark);
            chars.splice(start, 0, ...mark);
            start += n;
            end += n;
        }

        this._pushUndo();
        this._isMutating = true;
        ct.set_text(chars.join(''));
        ct.set_selection(end, start); // the first one is the cursor
        this._isMutating = false;
        this._syncAfterMutation();
        return Clutter.EVENT_STOP;
    }

    _clipSelectAll(ct) {
        ct.set_selection(0, (ct.get_text() || '').length);
        return Clutter.EVENT_STOP;
    }

    // ==========================================
    //  UNDO / REDO
    // ==========================================

    /** The tab being edited: a pinned one, or the active one in the panel. */
    _activeTab() {
        const tabs = this._getTabDefs();
        const focus = global.stage.get_key_focus();
        const id = [...this._views].find(
            ([, view]) => focus && view.actor.contains(focus))?.[0] ?? this._data.activeTabId;
        return tabs.find(t => t.id === id) || tabs[0];
    }

    /** Capture current state and push onto the undo stack. */
    _pushUndo(tab = this._activeTab()) {
        const id = tab.id;
        const content = this._getContent(id, tab.type);

        if (!this._undoStacks[id]) this._undoStacks[id] = [];
        const stack = this._undoStacks[id];

        let snapshot;
        if (tab.type === 'tasks') {
            snapshot = { type: 'tasks', tasks: content.tasks.map(t => t) };
        } else {
            const ct = this._getFocusedClutterText();
            const cursor = ct ? this._cursorPos(ct) : 0;
            snapshot = { type: 'text', text: content.text, cursor };
        }

        // Avoid duplicate consecutive snapshots
        if (stack.length) {
            const prev = stack[stack.length - 1];
            if (prev.type === 'text' && snapshot.type === 'text'
                && prev.text === snapshot.text) return;
            if (prev.type === 'tasks' && snapshot.type === 'tasks'
                && JSON.stringify(prev.tasks) ===
                   JSON.stringify(snapshot.tasks)) return;
        }

        stack.push(snapshot);
        if (stack.length > 50) stack.shift();

        // Any new change clears the redo stack
        if (!this._redoStacks[id]) this._redoStacks[id] = [];
        this._redoStacks[id].length = 0;
    }

    /**
     * Call before storing typed text: keeps the state previous to each burst
     * of typing, which ends after a brief pause (300 ms).
     */
    _captureTyping() {
        if (this._undoTimer) GLib.source_remove(this._undoTimer);
        else this._pushUndo();
        this._undoTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._undoTimer = null;
            return GLib.SOURCE_REMOVE;
        });
    }

    _undo() {
        const tab = this._activeTab();
        const id = tab.id;
        const stack = this._undoStacks[id];
        if (!stack || !stack.length) return Clutter.EVENT_STOP;

        // Save current state to redo before restoring
        const content = this._getContent(id, tab.type);
        if (!this._redoStacks[id]) this._redoStacks[id] = [];

        if (tab.type === 'tasks') {
            this._redoStacks[id].push({
                type: 'tasks', tasks: content.tasks.map(t => t),
            });
        } else {
            const ct = this._getFocusedClutterText();
            this._redoStacks[id].push({
                type: 'text', text: content.text,
                cursor: ct ? this._cursorPos(ct) : 0,
            });
        }

        this._restoreSnapshot(tab, content, stack.pop());
        return Clutter.EVENT_STOP;
    }

    _redo() {
        const tab = this._activeTab();
        const id = tab.id;
        const rStack = this._redoStacks[id];
        if (!rStack || !rStack.length) return Clutter.EVENT_STOP;

        // Save current state to undo before restoring
        const content = this._getContent(id, tab.type);
        if (!this._undoStacks[id]) this._undoStacks[id] = [];

        if (tab.type === 'tasks') {
            this._undoStacks[id].push({
                type: 'tasks', tasks: content.tasks.map(t => t),
            });
        } else {
            const ct = this._getFocusedClutterText();
            this._undoStacks[id].push({
                type: 'text', text: content.text,
                cursor: ct ? this._cursorPos(ct) : 0,
            });
        }

        this._restoreSnapshot(tab, content, rStack.pop());
        return Clutter.EVENT_STOP;
    }

    _restoreSnapshot(tab, content, snapshot) {
        this._isMutating = true;

        if (snapshot.type === 'tasks') {
            content.tasks = snapshot.tasks;
            this._queueSave();
            this._isMutating = false;
            // Re-render task list to reflect restored state
            this._dropView(tab.id);
            this._renderUI();
        } else {
            content.text = snapshot.text;
            this._queueSave();
            const ct = this._getFocusedClutterText();
            if (ct) {
                ct.set_text(snapshot.text);
                ct.set_cursor_position(
                    Math.min(snapshot.cursor, snapshot.text.length));
            }
            this._isMutating = false;
            if (ct) this._applyMarkdown(ct);
        }
    }

    /**
     * After a guarded mutation (paste/cut), sync the in-memory content,
     * queue a save, and re-apply markdown if we're in a text tab.
     */
    _syncAfterMutation() {
        const tab = this._activeTab();
        const content = this._getContent(tab.id, tab.type);

        if (tab.type === 'text') {
            const ct = this._getFocusedClutterText();
            if (ct) {
                content.text = ct.get_text() || '';
                this._applyMarkdown(ct);
            }
        }
        // Tasks sync themselves via their own text-changed handlers
        this._queueSave();
    }

    // ==========================================
    //  PANEL SIZE & DETACHING
    // ==========================================

    _applyPanelSize(
        width = this._settings.get_int('panel-width'),
        height = this._settings.get_int('panel-height')
    ) {
        // Without the menu around it, a long note would grow without limit
        if (!height && this._floatBox) height = 300;
        this._mainBox.set_style(
            `width: ${width}px; ${height ? `height: ${height}px;` : 'min-height: 250px;'}`);
    }

    get isDragging() {
        return Boolean(this._drag);
    }

    /** Follow the pointer until the button is released. */
    startDrag(actor, event, onMove, onEnd) {
        this._drag?.end();
        const [x0, y0] = event.get_coords();
        const grab = global.stage.grab(actor);
        const drag = {
            end: () => {
                if (this._drag !== drag) return;
                this._drag = null;
                actor.disconnect(id);
                grab.dismiss();
                onEnd();
            },
        };
        const id = actor.connect('captured-event', (_a, ev) => {
            switch (ev.type()) {
                case Clutter.EventType.MOTION: {
                    const [x, y] = ev.get_coords();
                    onMove(x - x0, y - y0, x, y);
                    return Clutter.EVENT_STOP;
                }
                case Clutter.EventType.BUTTON_RELEASE:
                    drag.end();
                    return Clutter.EVENT_STOP;
                default:
                    return Clutter.EVENT_PROPAGATE;
            }
        });
        this._drag = drag;
    }

    /** Resize the panel from one side: { x, y }, see `makeResizable`. */
    _startResize(side, event) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const monitor = Main.layoutManager.findMonitorForActor(this._root) ??
            Main.layoutManager.primaryMonitor;
        const { width: w0, height: h0 } = this._mainBox;

        const float = this._floatBox;
        const [x0, y0] = float?.get_position() ?? [];
        let widthFor = (dx) => w0 + side.x * dx;
        if (!float) {
            // The menu is centred on the icon until it hits the screen edge;
            // from there on it only grows to the left.
            const border = this._indicator.menu.actor.width - w0;
            const [iconX] = this._indicator.get_transformed_position();
            const right = monitor.x + monitor.width - iconX - this._indicator.width / 2;
            const total = w0 + border;
            const left0 = total / 2 <= right ? total / 2 : total - right;
            const isCentred = total / 2 <= right;
            widthFor = (dx) => {
                // At the screen edge the right border can only shrink the menu
                if (side.x > 0) return w0 + (isCentred ? 2 * dx : dx);
                const left = left0 - dx;
                return left + Math.min(left, right) - border;
            };
        }

        const clamp = (value, min, max) =>
            Math.round(Math.min(Math.max(value, min * scale), max) / scale);
        let size = null;
        this.startDrag(float ?? this._indicator.menu.box, event, (dx, dy) => {
            // The dimension that is not being changed keeps its setting
            size = [
                side.x ? clamp(widthFor(dx), MIN_WIDTH, monitor.width * 0.9) : undefined,
                side.y ? clamp(h0 + side.y * dy, MIN_HEIGHT, monitor.height * 0.85) : undefined,
            ];
            this._applyPanelSize(...size);
            // The opposite border stays in place
            float?.set_position(
                side.x < 0 ? Math.round(x0 + w0 - size[0] * scale) : x0,
                side.y < 0 ? Math.round(y0 + h0 - size[1] * scale) : y0);
        }, () => {
            if (size?.[0]) this._settings.set_int('panel-width', size[0]);
            if (size?.[1]) this._settings.set_int('panel-height', size[1]);
            if (float) this._saveFloatPosition();
        });
    }

    /** Move the panel out of the menu, floating above every window. */
    _detach() {
        if (this._floatBox) return;
        let [x, y] = this._settings.get_value('detached-position').deepUnpack();
        if (x < 0 || y < 0) [x, y] = this._root.get_transformed_position();

        this._indicator.menu.close();
        this._menuItem.remove_child(this._root);
        this._menuItem.hide(); // an empty menu does not open

        this._floatBox = createFloat('padding: 6px;', (event) => this._moveFloat(event));
        this._floatBox.add_child(this._root);
        makeResizable(this, this._floatBox, this._root, true,
            (side, event) => this._startResize(side, event));
        this._floatBox.connect('captured-event', (_a, event) => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS)
                this._lastPress = GLib.get_monotonic_time();
            return Clutter.EVENT_PROPAGATE;
        });
        Main.layoutManager.addChrome(this._floatBox);

        this._updateDetachedUI(true);
        placeFloat(this._floatBox, x, y);
        this._saveFloatPosition();
        this._renderUI();
    }

    _moveFloat(event) {
        startMove(this, this._floatBox, event, () => this._saveFloatPosition());
    }

    _saveFloatPosition() {
        this._settings.set_value('detached-position', new GLib.Variant(
            '(ii)', this._floatBox.get_position().map(Math.round)));
    }

    /** Put the panel back under its icon, and open it. */
    _attach() {
        if (!this._floatBox) return;
        this._drag?.end();
        this._floatBox.remove_child(this._root);
        this._floatBox.destroy();
        this._floatBox = null;

        this._menuItem.add_child(this._root);
        this._menuItem.show();
        this._updateDetachedUI(false);
        this._indicator.menu.open();
    }

    _updateDetachedUI(detached) {
        this._settings.set_boolean('detached', detached);
        this._pinIcon.set_style(`color: ${detached ? '#3584e4' : '#aaa'};`);
        this._applyPanelSize();
    }

    /**
     * On Wayland, clicking a window does not take the keyboard from the shell.
     * While a floating box has it, release it when clicking elsewhere.
     */
    _watchFocus() {
        const boxes = () =>
            [this._floatBox, ...[...this._pins.values()].map(p => p.box)].filter(Boolean);
        const isInside = (actor) => Boolean(actor && boxes().some(b => b.contains(actor)));

        if (!isInside(global.stage.get_key_focus())) {
            this._stopWatchingClicks();
        } else if (!this._clickWatch) {
            this._clickWatch = global.stage.connect('captured-event', (_a, event) => {
                if (event.type() === Clutter.EventType.BUTTON_PRESS &&
                    !isInside(global.stage.get_event_actor(event)))
                    global.stage.set_key_focus(null);
                return Clutter.EVENT_PROPAGATE;
            });
        }
    }

    _stopWatchingClicks() {
        if (this._clickWatch) global.stage.disconnect(this._clickWatch);
        this._clickWatch = null;
    }

    // ==========================================
    //  PINNED TABS (one floating box each)
    // ==========================================

    _loadPinData() {
        try {
            const data = JSON.parse(this._settings.get_string('pinned-tabs'));
            if (data && typeof data === 'object') return data;
        } catch (e) {
            console.error(`QuickNotes: Bad pinned-tabs — ${e}`);
        }
        return {};
    }

    _savePinData() {
        this._settings.set_string('pinned-tabs', JSON.stringify(this._pinData));
    }

    /**
     * Move a tab out of the panel into its own floating box.
     *
     * @param event if given, the tab is being dragged: put it under the
     *     pointer and keep moving it until the button is released
     */
    _pinTab(id, event = null) {
        const data = this._pinData[id] ??= {
            width: this._settings.get_int('panel-width') - 60, height: 180,
        };
        const [panelX, panelY] = this._root.get_transformed_position();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        if (event) {
            const [x, y] = event.get_coords();
            // Grabbed by its name, in the top right corner
            data.x = x - (data.width - 40) * scale;
            data.y = y - 10 * scale;
        } else if (data.x === undefined) {
            data.x = panelX - 40 * scale * (this._pins.size + 1);
            data.y = panelY + 40 * scale * (this._pins.size + 1);
        }
        data.pinned = true;

        // The open menu holds the pointer and covers the new box
        this._indicator.menu.close();
        this._renderUI(false);
        const pin = this._pins.get(id);
        if (event) pin.startMove(event);
        else pin.save();
    }

    _unpinTab(id) {
        this._drag?.end();
        if (this._pinData[id]) this._pinData[id].pinned = false;
        this._savePinData();
        this._data.activeTabId = id;
        this._queueSave();
        this._renderUI(this._indicator.menu.isOpen);
    }

    /**
     * Where a pinned note can be dropped to bring it back: its pin in the
     * floating panel or, if the panel is in the top bar, the icon there.
     */
    _dropActor(id) {
        return this._floatBox
            ? this._tabBar.get_children().find(child => child._tabId === id)
            : this._indicator;
    }

    _isOverDrop(id, x, y) {
        const actor = this._dropActor(id);
        if (!actor?.mapped) return false;
        const [left, top] = actor.get_transformed_position();
        const margin = 5;
        return x >= left - margin && x <= left + actor.width + margin &&
            y >= top - margin && y <= top + actor.height + margin;
    }

    /** Show that releasing the button now would bring the note back. */
    _setDropTarget(id, isOver) {
        if (isOver === (this._dropTab === id)) return;
        this._dropTab = isOver ? id : null;
        const pin = this._pins.get(id);
        if (pin) pin.box.opacity = isOver ? 90 : 255;

        const actor = this._dropActor(id);
        if (actor === this._indicator) {
            if (isOver) actor.add_style_pseudo_class('active');
            else actor.remove_style_pseudo_class('active');
        } else {
            actor?._showDrop?.(isOver);
        }
    }

    /** Create, update and remove the boxes to match the pinned tabs. */
    _renderPins(tabDefs) {
        for (const [id, pin] of [...this._pins]) {
            if (tabDefs.some(t => t.id === id) && this._pinData[id]?.pinned) continue;
            // Its view, if it still exists, goes back to the panel
            const view = this._views.get(id);
            if (view) this._moveView(view, this._contentArea);
            this._pins.delete(id);
            pin.destroy();
        }

        for (const tab of tabDefs) {
            if (!this._pinData[tab.id]?.pinned) continue;
            let pin = this._pins.get(tab.id);
            if (!pin) {
                pin = new PinnedNote(this, this._pinData[tab.id], {
                    onChanged: () => this._savePinData(),
                    onUnpin: () => this._later(() => this._unpinTab(tab.id)),
                    onMove: (x, y) => this._setDropTarget(tab.id, this._isOverDrop(tab.id, x, y)),
                    onDrop: () => {
                        const isDropped = this._dropTab === tab.id;
                        this._setDropTarget(tab.id, false);
                        if (isDropped) this._later(() => this._unpinTab(tab.id));
                        return isDropped;
                    },
                });
                // Shortcuts in task entries, as in the panel
                pin.content.connect('captured-event', (_a, event) =>
                    event.type() === Clutter.EventType.KEY_PRESS
                        ? this._handleClipboard(event) : Clutter.EVENT_PROPAGATE);
                this._pins.set(tab.id, pin);
                Main.layoutManager.addChrome(pin.box);
            }
            pin.update(tab.title, this._hexToRgba(tab.color || '#808080', 0.1));

            const view = this._ensureView(tab);
            if (!view) continue;
            this._moveView(view, pin.content);
            this._refreshView(tab, view);
        }
    }

    _moveView(view, parent) {
        const current = view.actor.get_parent();
        if (current === parent) return;
        current.remove_child(view.actor);
        parent.add_child(view.actor);
    }

    /** What the panel shows for a pinned tab: an icon that brings it back. */
    _buildPinnedChip(tab) {
        const color = tab.color || '#808080';
        const box = new St.BoxLayout();
        box.add_child(new St.Icon({ gicon: this.pinGicon, icon_size: 12 }));
        const name = new St.Label({
            text: tab.title, visible: false, style: 'padding-left: 4px;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(name);
        const chip = new St.Button({ child: box });
        let isDrop = false;
        const restyle = () => {
            name.visible = chip.hover || isDrop;
            chip.set_style(`padding: 4px 7px; margin-right: 4px; border-radius: 4px;
                border: 1px solid ${isDrop ? '#fff' : this._hexToRgba(color, 0.4)};
                ${isDrop ? `background-color: ${color}; color: #fff;` : `color: ${color};`}`);
        };
        chip._showDrop = (value) => {
            isDrop = value;
            restyle();
        };
        const hoverId = chip.connect('notify::hover', restyle);
        restyle();
        chip.connect('destroy', () => chip.disconnect(hoverId));
        chip.connect('clicked', () => this._later(() => this._unpinTab(tab.id)));
        return chip;
    }

    // ==========================================
    //  TABS: BUTTONS, RENAMING, REORDERING, ADDING
    // ==========================================

    _buildTabButton(tab, isActive) {
        const color = tab.color || '#808080';
        const label = new St.Label({
            text: tab.title, x_expand: true,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
        });
        const content = new St.BoxLayout({ x_expand: true });
        content.add_child(label);
        const hasPin = isActive && this._settings.get_boolean('show-tab-pins');
        if (hasPin) {
            const pin = new St.Button({
                child: new St.Icon({ gicon: this.pinGicon, icon_size: 11 }),
                style: 'padding: 0 0 0 6px;', opacity: 190,
            });
            pin.connect('clicked', () => this._later(() => this._pinTab(tab.id)));
            content.add_child(pin);
        }
        const btn = new St.Button({ child: content });
        const base = `padding: 4px ${hasPin ? 7 : 12}px 4px 12px; margin-right: 4px; border-radius: 4px;
                      min-width: ${this._settings.get_int('tab-min-width')}px;`;
        const restyle = () => btn.set_style(isActive
            ? `${base} background-color: ${color}; color: #fff; font-weight: bold;`
            : `${base}
               background-color: ${this._hexToRgba(color, btn.hover ? 0.32 : 0.25)};
               color: ${color};`);
        const hoverId = btn.connect('notify::hover', restyle);
        btn.connect('destroy', () => btn.disconnect(hoverId));
        restyle();

        // Drag to reorder: swap with a neighbour when passing its centre
        let pressX = null;
        let dragged = false;
        btn.connect('button-press-event', (_a, event) => {
            pressX = event.get_coords()[0];
            dragged = false;
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('motion-event', (_a, event) => {
            if (pressX === null) return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();

            // Dragged out of the tab bar: pin it, and keep dragging
            const top = this._headerBar.get_transformed_position()[1];
            const margin = this._headerBar.height;
            if (y < top - margin || y > top + 2 * margin) {
                pressX = null;
                dragged = true;
                this._pinTab(tab.id, event);
                return Clutter.EVENT_STOP;
            }

            if (!dragged && Math.abs(x - pressX) < 8) return Clutter.EVENT_PROPAGATE;
            dragged = true;

            const siblings = this._tabBar.get_children();
            const index = siblings.indexOf(btn);
            // Added up by hand: positions are stale until the next layout
            let edge = this._tabBar.get_transformed_position()[0];
            const centres = siblings.map(child => {
                const centre = edge + child.width / 2;
                edge += child.width;
                return centre;
            });
            if (index > 0 && x < centres[index - 1])
                this._tabBar.set_child_at_index(btn, index - 1);
            else if (index < siblings.length - 1 && x > centres[index + 1])
                this._tabBar.set_child_at_index(btn, index + 1);
            return Clutter.EVENT_STOP;
        });
        btn.connect('button-release-event', () => {
            if (pressX === null) return Clutter.EVENT_PROPAGATE;
            pressX = null;
            if (!dragged) return Clutter.EVENT_PROPAGATE;
            const order = this._tabBar.get_children().map(child => child._tabId);
            this._later(() => this._saveTabDefs(this._getTabDefs().sort(
                (a, b) => order.indexOf(a.id) - order.indexOf(b.id))));
            return Clutter.EVENT_PROPAGATE;
        });

        btn.connect('clicked', () => {
            if (dragged) return;
            const now = GLib.get_monotonic_time();
            const last = this._lastTabClick;
            this._lastTabClick = { id: tab.id, time: now };
            if (last?.id === tab.id && now - last.time < 400000) {
                this._lastTabClick = null;
                this._renamingTab = tab.id;
            } else if (isActive && !this._adding) {
                return;
            }
            this._adding = false;
            this._data.activeTabId = tab.id;
            this._queueSave();
            this._renderUI();
        });
        return btn;
    }

    _buildRenameEntry(tab) {
        const entry = new St.Entry({
            text: tab.title, can_focus: true,
            style: 'width: 110px; padding: 2px 6px; margin-right: 4px;',
        });
        const finish = (save) => {
            if (this._renameEntry !== entry) return;
            const title = entry.get_text().trim();
            this._renameEntry = null;
            this._renamingTab = null;
            // Deferred: rendering destroys this entry
            this._later(() => {
                const defs = this._getTabDefs();
                const def = defs.find(t => t.id === tab.id);
                if (save && title && def && title !== def.title) {
                    def.title = title;
                    this._saveTabDefs(defs);
                } else {
                    this._renderUI();
                }
            });
        };
        entry.clutter_text.connect('activate', () => finish(true));
        entry.clutter_text.connect('key-focus-in', () =>
            entry.clutter_text.set_selection(0, -1));
        // Closing the menu (Escape) cancels; clicking elsewhere saves
        entry.clutter_text.connect('key-focus-out', () =>
            finish(Boolean(this._floatBox) || this._indicator.menu.isOpen));
        entry.clutter_text.connect('key-press-event', (_a, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            finish(false);
            return Clutter.EVENT_STOP;
        });
        return entry;
    }

    _buildAddView() {
        const box = new St.BoxLayout({ vertical: true, x_expand: true });
        const option = (label, onClick) => {
            const btn = new St.Button({
                label, x_align: Clutter.ActorAlign.START,
                style: `padding: 6px 12px; margin-bottom: 6px; border-radius: 4px;
                        background-color: rgba(128,128,128,0.2);`,
            });
            btn.connect('clicked', onClick);
            box.add_child(btn);
        };
        option('Local note…', () => this._chooseFile(false));
        option('New local note…', () => this._chooseFile(true));
        option('Quick note', () => this._addTab({ title: 'Notes', type: 'text' }));
        option('Task list', () => this._addTab({ title: 'Tasks', type: 'tasks' }));
        this._addView = box;
        this._contentArea.add_child(box);
    }

    _addTab(tab) {
        const defs = this._getTabDefs();
        const used = defs.map(t => t.color);
        tab.id = String(Date.now());
        tab.color = TAB_COLORS.find(c => !used.includes(c)) ??
            TAB_COLORS[defs.length % TAB_COLORS.length];

        this._adding = false;
        this._data.activeTabId = tab.id;
        this._queueSave();
        // Local notes are named after their file; the others need a name
        if (!tab.file) this._renamingTab = tab.id;
        this._settings.set_boolean('enable-tabs', true);
        this._saveTabDefs([...defs, tab]);
    }

    /** The shell has no file dialog of its own, so zenity shows it. */
    _chooseFile(create) {
        const last = this._getTabDefs().map(t => t.file).filter(Boolean).pop();
        const dir = last ? GLib.path_get_dirname(last) : GLib.get_home_dir();
        const argv = [
            'zenity', '--file-selection',
            `--title=${create ? 'Create note' : 'Link note'}`,
            `--filename=${dir}/${create ? 'Note.md' : ''}`,
            '--file-filter=Notes (.md, .txt) | *.md *.txt',
        ];
        if (create) argv.push('--save');

        const inMenu = !this._floatBox;
        this._indicator.menu.close(); // it would block the dialog
        this._chooser?.force_exit();
        try {
            const proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            this._chooser = proc;
            proc.communicate_utf8_async(null, null, (_p, res) => {
                if (this._chooser !== proc) return;
                this._chooser = null;
                try {
                    const [, out] = proc.communicate_utf8_finish(res);
                    let path = out?.replace(/\n$/, '');
                    if (!path) return; // cancelled
                    if (create) {
                        if (!/\.(md|txt)$/i.test(path)) path += '.md';
                        // An existing file is linked as is, never emptied
                        const file = Gio.File.new_for_path(path);
                        if (!file.query_exists(null))
                            file.create(Gio.FileCreateFlags.NONE, null).close(null);
                    }
                    this._lastPress = GLib.get_monotonic_time();
                    this._addTab({
                        title: GLib.path_get_basename(path).replace(/\.(md|txt)$/i, ''),
                        type: 'text', file: path,
                    });
                    if (inMenu && !this._floatBox) this._indicator.menu.open();
                } catch (e) {
                    Main.notifyError('QuickNotes', e.message);
                }
            });
        } catch (e) {
            Main.notifyError('QuickNotes', `Could not open the file dialog: ${e.message}`);
        }
    }

    // ==========================================
    //  UI RENDERING
    // ==========================================

    _renderUI(takeFocus = true) {
        // Only the open menu takes the keyboard by itself. A floating panel
        // must not steal it from other windows.
        const focus = global.stage.get_key_focus();
        const mayFocus = takeFocus && (this._floatBox
            ? Boolean(focus && this._floatBox.contains(focus)) ||
                GLib.get_monotonic_time() - this._lastPress < 1000000
            : this._indicator.menu.isOpen);

        this._renameEntry = null;
        this._tabBar.destroy_all_children();
        this._addView?.destroy();
        this._addView = null;

        const useTabs = this._settings.get_boolean('enable-tabs');
        const tabDefs = this._getTabDefs();
        this._syncLinkedNotes(tabDefs);
        const isPinned = (tab) => Boolean(this._pinData[tab.id]?.pinned);
        const inPanel = tabDefs.filter(t => !isPinned(t));
        // Undefined if all the tabs are pinned
        const active = inPanel.find(t => t.id === this._data.activeTabId) ?? inPanel[0];

        if (useTabs || inPanel.length < tabDefs.length) {
            for (const tab of tabDefs) {
                let child;
                if (isPinned(tab))
                    child = this._buildPinnedChip(tab);
                else if (tab.id === this._renamingTab)
                    child = this._renameEntry = this._buildRenameEntry(tab);
                else
                    child = this._buildTabButton(tab, tab === active);
                child._tabId = tab.id;
                this._tabBar.add_child(child);
            }
        }

        this._contentArea.set_style(
            `background-color: ${this._hexToRgba(active?.color, 0.1)};
             border-radius: 8px; padding: 8px;`);

        // Forget the contents of removed or changed tabs
        for (const [id, view] of [...this._views]) {
            const tab = tabDefs.find(t => t.id === id);
            if (view.type !== tab?.type || view.note !== this._linkedNotes.get(id))
                this._dropView(id);
        }

        this._renderPins(tabDefs);

        if (this._adding) {
            this._showView(null, null);
            this._buildAddView();
        } else if (!active) {
            this._showView(null, null);
            this._addView = new St.Label({ text: 'All tabs are pinned', style: 'color: #888;' });
            this._contentArea.add_child(this._addView);
        } else {
            this._showView(active, this._ensureView(active));
        }

        if (active && active.id !== this._shownTabId) {
            this._shownTabId = active.id;
            this._later(() => this._scrollToTab(active.id), 50); // after the layout
        }

        // Always schedule focus after rendering so tab switches
        // and menu opens both result in a visible, active cursor.
        if (mayFocus) this._scheduleFocus();
    }

    _scrollToTab(id) {
        const btn = this._tabBar.get_children().find(child => child._tabId === id);
        if (!btn) return;
        const { x1, x2 } = btn.get_allocation_box();
        const adjustment = this._tabScroll.hadjustment;
        if (x1 < adjustment.value) adjustment.value = x1;
        else if (x2 > adjustment.value + adjustment.page_size)
            adjustment.value = x2 - adjustment.page_size;
    }

    /** The contents of a tab, or null while its file is being read. */
    _ensureView(tab) {
        const view = this._views.get(tab.id);
        if (view) return view;
        const note = this._linkedNotes.get(tab.id);
        if (note && !note.ready && !note.error) {
            this._loadNote(note);
            return null;
        }
        return this._createView(tab, note);
    }

    _createView(tab, note) {
        const view = {
            type: tab.type, note,
            actor: new St.BoxLayout({ vertical: true, x_expand: true, y_expand: true }),
            bar: null, textActor: null, focusTarget: null,
        };
        this._views.set(tab.id, view);
        this._contentArea.add_child(view.actor);

        if (note) {
            view.bar = new St.BoxLayout({ vertical: true, x_expand: true });
            view.actor.add_child(view.bar);
        }
        if (tab.type === 'tasks') this._buildTasksView(tab, view);
        else if (!note || note.ready) this._buildTextView(tab, view);
        return view;
    }

    /** Show a view in the panel, hiding the others that are there. */
    _showView(tab, view) {
        for (const [id, other] of this._views)
            other.actor.visible = other === view || this._pins.has(id);
        this._view = view;
        if (view) this._refreshView(tab, view);
    }

    _refreshView(tab, view) {
        view.actor.show();
        this._refreshLinkedBar(view);
        // Another tab may show the same note
        if (view.textActor) this._setViewText(view, this._getContent(tab.id, 'text').text);
    }

    _dropView(id) {
        const view = this._views.get(id);
        if (!view) return;
        this._views.delete(id);
        if (this._view === view) this._view = null;
        view.dropped = true;
        view.actor.destroy();
    }

    /** Replace the text without treating it as typed by the user. */
    _setViewText(view, text) {
        const ct = view.textActor;
        if (ct.get_text() === text) return;
        const pos = ct.get_cursor_position();
        this._isMutating = true;
        ct.set_text(text);
        ct.set_cursor_position(pos);
        this._applyMarkdown(ct);
        this._isMutating = false;
    }

    _scheduleFocus() {
        if (this._focusTimer) GLib.source_remove(this._focusTimer);
        this._focusTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._focusTimer = null;
            (this._renameEntry ?? this._view?.focusTarget)?.grab_key_focus();
            this._raiseIMEPopup();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Insert a newline at the current cursor position, replacing any selection. */
    _insertNewline(ct) {
        if (ct.get_selection())
            this._pushUndo();
        ct.delete_selection();
        const rawPos = ct.get_cursor_position();

        // Continue lists; Enter on an empty item ends the list
        const chars = [...ct.get_text()];
        const pos = this._cursorPos(ct);
        const lineStart = chars.lastIndexOf('\n', pos - 1) + 1;
        const before = pos ? chars.slice(lineStart, pos).join('') : '';
        const item = before.match(/^(\s*)(?:([-*+])|(\d+)([.)]))(\s+)(\[[ xX]\]\s+)?/);
        const atLineEnd = pos === chars.length || chars[pos] === '\n';
        if (item && item[0] === before && atLineEnd) {
            this._pushUndo();
            ct.delete_text(lineStart, pos);
            return Clutter.EVENT_STOP;
        }

        let text = '\n';
        if (item) {
            const [, indent, bullet, number, dot, space, box] = item;
            text += indent + (bullet ?? `${Number(number) + 1}${dot}`) + space +
                (box ? '[ ] ' : '');
        }
        ct.insert_text(text, rawPos);
        ct.set_cursor_position(rawPos < 0 ? -1 : rawPos + text.length);
        return Clutter.EVENT_STOP;
    }

    // ==========================================
    //  TEXT VIEW — Clutter.Text (activatable:false → Enter = newline)
    // ==========================================

    _buildTextView(tab, view) {
        const content = this._getContent(tab.id, 'text');

        const scroll = new St.ScrollView({
            x_expand: true, y_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
        });
        const box = new St.BoxLayout({
            vertical: true, x_expand: true,
        });

        const textActor = new Clutter.Text({
            text: content.text || '',
            editable: true,
            selectable: true,
            activatable: false,
            single_line_mode: false,
            reactive: true,
            line_wrap: true,
            line_wrap_mode: Pango.WrapMode.WORD_CHAR,
            x_expand: true, y_expand: true,
            // Laying out a long note is slow, and by default it is done five
            // times per key. The panel sets the width, so do not measure it;
            // the height is set in _fitHeight()…
            min_width: 1, natural_width: this._settings.get_int('panel-width'),
        });
        // …and with a layout already queued, edits skip two more measurements
        for (const signal of ['insert-text', 'delete-text'])
            textActor.connect(signal, () => textActor.queue_relayout());

        // Apply proper theme-derived colors once the actor is mapped,
        // and also after a short delay as a reliability fallback.
        textActor.connect('notify::mapped', () => {
            if (!view.dropped && textActor.mapped)
                this._applyThemeColors(textActor, this._contentArea);
        });
        if (this._themeTimer) GLib.source_remove(this._themeTimer);
        this._themeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this._themeTimer = null;
            if (!view.dropped && textActor.mapped)
                this._applyThemeColors(textActor, this._contentArea);
            return GLib.SOURCE_REMOVE;
        });

        textActor.connect('text-changed', () => {
            if (this._isMutating) return;
            this._captureTyping();
            content.text = textActor.get_text();
            this._queueSave();
            this._isMutating = true;
            this._applyMarkdown(textActor);
            this._isMutating = false;
            // The same note may be visible in another box
            for (const other of this._views.values())
                if (other !== view && other.note && other.note === view.note && other.textActor)
                    this._setViewText(other, content.text);
        });

        // Handle Ctrl+shortcuts and Enter/Shift+Enter directly on Clutter.Text.
        // In GNOME 48+, raw Clutter actors may not participate in the
        // captured-event phase on ancestor St widgets, and in GNOME 51
        // Clutter.Text inside a PopupMenu may not insert newlines on Return.
        textActor.connect('key-press-event', (_actor, event) => {
            const state = event.get_state();
            if (state & Clutter.ModifierType.CONTROL_MASK)
                return this._handleClipboard(event);

            const sym = event.get_key_symbol();
            if ((sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) &&
                !(state & (Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SUPER_MASK)) &&
                !this._isIMEPopupVisible()) {
                return this._insertNewline(textActor);
            }

            return Clutter.EVENT_PROPAGATE;
        });

        // Raise IME candidate popup when focus enters the text editor
        textActor.connect('key-focus-in', () => this._raiseIMEPopup());

        // Bullets are drawn over the text: the note keeps its original '-'
        const host = new St.Widget({
            layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true,
            reactive: true,
        });
        // Clutter.Text ignores clicks below its last line
        host.connect('button-press-event', (_a, event) => {
            const anchor = this._charAt(textActor, ...event.get_coords());
            textActor.grab_key_focus();
            textActor.set_selection(anchor, anchor);
            this.startDrag(host, event, (_dx, _dy, x, y) =>
                textActor.set_selection(this._charAt(textActor, x, y), anchor), () => {});
            return Clutter.EVENT_STOP;
        });
        // Without expanding, the layout would centre the bullets
        const bulletLayer = new Clutter.Actor({ x_expand: true, y_expand: true });
        host.add_child(textActor);
        host.add_child(bulletLayer);

        Object.assign(view, {
            textActor, scroll, bulletLayer, focusTarget: textActor,
            parser: new MarkdownParser(), bullets: [],
        });
        textActor._view = view;
        if (content.text) this._applyMarkdown(textActor);

        let queued = false;
        const queueBullets = () => {
            if (queued || view.dropped) return;
            queued = true;
            this._later(() => {
                queued = false;
                if (view.dropped) return;
                this._fitHeight(textActor);
                this._updateBullets(view);
            });
        };
        textActor.connect('notify::allocation', queueBullets);
        textActor.connect('notify::mapped', queueBullets);
        scroll.vadjustment.connect('notify::value', queueBullets);
        scroll.vadjustment.connect('notify::page-size', queueBullets);

        // Keep the cursor in view while writing or moving it
        let cursorMoved = false; // by the keyboard: notes open at the top
        for (const signal of ['key-press-event', 'insert-text'])
            textActor.connect(signal, () => { cursorMoved = true; });
        const showCursor = () => {
            if (view.dropped || !cursorMoved) return;
            const [ok, , y, lineHeight] =
                textActor.position_to_coords(textActor.get_cursor_position());
            if (!ok) return;
            const adjustment = scroll.vadjustment;
            if (y < adjustment.value)
                adjustment.value = y;
            else if (y + lineHeight > adjustment.value + adjustment.page_size)
                adjustment.value = y + lineHeight - adjustment.page_size;
        };
        textActor.connect('cursor-changed', showCursor);
        scroll.vadjustment.connect('notify::upper', showCursor);

        box.add_child(host);
        scroll.add_child(box);
        view.actor.add_child(scroll);
    }

    // ==========================================
    //  MARKDOWN RENDERING (Pango attributes)
    // ==========================================

    _applyMarkdown(textActor) {
        const view = textActor._view;
        try {
            const { spans, bullets } = view.parser.parse(textActor.get_text());
            view.bullets = bullets;

            const attrs = new Pango.AttrList();
            const add = (attr, start, end) => {
                attr.start_index = start;
                attr.end_index = end;
                attrs.insert(attr);
            };

            for (const { type, level, start, end } of spans) {
                switch (type) {
                    case 'heading':
                        add(Pango.attr_weight_new(Pango.Weight.BOLD), start, end);
                        add(this._headingSize(textActor, level), start, end);
                        break;
                    case 'bold':
                        add(Pango.attr_weight_new(Pango.Weight.BOLD), start, end);
                        break;
                    case 'italic':
                        add(Pango.attr_style_new(Pango.Style.ITALIC), start, end);
                        break;
                    case 'code':
                        add(Pango.attr_family_new('monospace'), start, end);
                        break;
                    case 'strike':
                        add(Pango.attr_strikethrough_new(true), start, end);
                        break;
                }
            }
            // Hide list markers. Nearly transparent: 0 would mean "not set"
            for (const { byte } of bullets) {
                add(Pango.attr_foreground_new(0, 0, 0), byte, byte + 1);
                add(Pango.attr_foreground_alpha_new(1), byte, byte + 1);
            }

            textActor.set_attributes(attrs);
            this._fitHeight(textActor);
            this._updateBullets(view);
        } catch (e) {
            console.warn(`QuickNotes: Markdown error — ${e}`);
        }
    }

    /** Set the height from the same layout that is painted afterwards. */
    _fitHeight(textActor) {
        if (!textActor.mapped || textActor.get_allocation_box().get_width() <= 1) return;
        const [ok, , y, lineHeight] = textActor.position_to_coords(-1);
        if (ok) textActor.height = Math.ceil(y + lineHeight);
    }

    /** Pango applies scale attributes to the whole note, so use real sizes. */
    _headingSize(textActor, level) {
        // Not get_font_description(): GJS frees its result and crashes the shell
        const font = Pango.FontDescription.from_string(textActor.font_name);
        const size = Math.round(font.get_size() * [1.5, 1.3, 1.15][level - 1]);
        return font.get_size_is_absolute()
            ? Pango.attr_size_new_absolute(size) : Pango.attr_size_new(size);
    }

    /** Place a • over each hidden list marker in the visible part of the note. */
    _updateBullets(view) {
        const { textActor, bulletLayer, scroll, bullets } = view;
        let visible = [];
        if (bullets.length && textActor.mapped) {
            const { value, page_size: height } = scroll.vadjustment;
            // Despite its name, this returns a byte offset
            const first = textActor.coords_to_position(0, value);
            const last = textActor.coords_to_position(textActor.width, value + height);
            visible = bullets.filter(({ byte }) => byte >= first && byte <= last);
        }

        while (bulletLayer.get_n_children() < visible.length)
            bulletLayer.add_child(new Clutter.Text({ text: '•' }));

        bulletLayer.get_children().forEach((dot, i) => {
            const [ok, x, y] = i < visible.length
                ? textActor.position_to_coords(visible[i].char) : [false];
            dot.visible = ok;
            if (!ok) return;
            dot.set_color(textActor.get_color());
            dot.set_position(x, y);
        });
    }

    // ==========================================
    //  THEME COLORS
    // ==========================================

    _applyThemeColors(textActor, stWidget) {
        try {
            const node = stWidget.get_theme_node();
            const fg = node.get_foreground_color();
            textActor.set_color(fg);
            textActor.set_cursor_color(fg);

            const sel = fg.copy();
            sel.alpha = 76;
            textActor.set_selection_color(sel);
            textActor.set_selected_text_color(fg);
            this._updateBullets(textActor._view);
        } catch (e) {
            console.warn(`QuickNotes: Theme colors unavailable — ${e}`);
        }
    }

    // ==========================================
    //  TASKS VIEW
    // ==========================================

    _buildTasksView(tab, view) {
        const content = this._getContent(tab.id, 'tasks');

        const scroll = new St.ScrollView({
            x_expand: true, y_expand: true, style: 'min-height: 180px;',
        });
        const list = new St.BoxLayout({
            vertical: true,
        });

        // Completed tasks are stored with this mark before their text
        const DONE = '[x] ';
        const isDone = (task) => task.startsWith(DONE);

        const renderTasks = (focusIdx = -1) => {
            list.destroy_all_children();
            let firstEntry = null;

            content.tasks.forEach((task, i) => {
                const row = new St.BoxLayout({ style: 'padding: 4px 0;', reactive: true });

                const check = new St.Button({
                    child: new St.Icon({ icon_size: 16 }),
                    style: 'padding: 0 8px 0 2px;', y_align: Clutter.ActorAlign.CENTER,
                });
                const entry = new St.Entry({
                    text: isDone(task) ? task.slice(DONE.length) : task,
                    can_focus: true, x_expand: true,
                });
                const showState = () => {
                    const done = isDone(content.tasks[i]);
                    check.child.icon_name = done
                        ? 'checkbox-checked-symbolic' : 'checkbox-symbolic';
                    entry.opacity = done ? 130 : 255;
                    entry.set_style(`background: transparent; border: none; padding: 0;
                        text-decoration: ${done ? 'line-through' : 'none'};`);
                };
                showState();
                check.connect('clicked', () => {
                    this._pushUndo(tab);
                    content.tasks[i] = (isDone(content.tasks[i]) ? '' : DONE) + entry.get_text();
                    this._queueSave();
                    showState();
                });
                row.add_child(check);

                if (!firstEntry) firstEntry = entry;

                // Raise IME candidate popup when focus enters a task entry
                entry.connect('key-focus-in', () => this._raiseIMEPopup());

                entry.clutter_text.connect('text-changed', () => {
                    if (this._isMutating) return;
                    this._captureTyping();
                    content.tasks[i] = (isDone(content.tasks[i]) ? DONE : '') + entry.get_text();
                    this._queueSave();
                });

                entry.clutter_text.connect('activate', () => {
                    this._pushUndo(tab);
                    content.tasks.splice(i + 1, 0, '');
                    this._queueSave();
                    renderTasks(i + 1);
                });

                entry.clutter_text.connect('key-press-event', (_a, event) => {
                    if (event.get_key_symbol() === Clutter.KEY_BackSpace
                        && entry.get_text() === ''
                        && content.tasks.length > 1) {
                        this._pushUndo(tab);
                        content.tasks.splice(i, 1);
                        this._queueSave();
                        renderTasks(Math.max(0, i - 1));
                        return Clutter.EVENT_STOP;
                    }
                    return Clutter.EVENT_PROPAGATE;
                });

                const trash = new St.Button({
                    child: new St.Icon({ icon_name: 'user-trash-symbolic', icon_size: 14 }),
                    opacity: 0,
                });
                trash.connect('clicked', () => {
                    this._pushUndo(tab);
                    content.tasks.splice(i, 1);
                    this._queueSave();
                    renderTasks();
                });

                row.connect('enter-event', () => { trash.opacity = 255; return Clutter.EVENT_PROPAGATE; });
                row.connect('leave-event', () => { trash.opacity = 0; return Clutter.EVENT_PROPAGATE; });

                row.add_child(entry);
                row.add_child(trash);
                list.add_child(row);

                if (i === focusIdx) {
                    if (this._taskFocusTimer) GLib.source_remove(this._taskFocusTimer);
                    this._taskFocusTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
                        this._taskFocusTimer = null;
                        entry.grab_key_focus();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            });

            // Set focus target to first entry for auto-focus on popup open
            view.focusTarget = firstEntry;

            const addBtn = new St.Button({
                label: '+ Add Task',
                style: 'color: #888; font-size: 0.9em; padding-top: 8px;',
            });
            addBtn.connect('clicked', () => {
                this._pushUndo(tab);
                content.tasks.push('');
                this._queueSave();
                renderTasks(content.tasks.length - 1);
            });
            list.add_child(addBtn);
        };

        renderTasks();
        scroll.add_child(list);
        view.actor.add_child(scroll);
    }

    // ==========================================
    //  UTILITIES
    // ==========================================

    _hexToRgba(hex, alpha) {
        if (!hex || hex.length < 4) return `rgba(128,128,128,${alpha})`;
        let r = 0, g = 0, b = 0;
        if (hex.length === 4) {
            r = parseInt(hex[1] + hex[1], 16);
            g = parseInt(hex[2] + hex[2], 16);
            b = parseInt(hex[3] + hex[3], 16);
        } else if (hex.length === 7) {
            r = parseInt(hex.substring(1, 3), 16);
            g = parseInt(hex.substring(3, 5), 16);
            b = parseInt(hex.substring(5, 7), 16);
        }
        return `rgba(${r},${g},${b},${alpha})`;
    }
}