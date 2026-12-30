import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';

import { LinkedNote } from './linkedNote.js';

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
        this._focusTarget = null;
        this._isMutating = false;

        // Notes stored in the user's own files, keyed by tab ID
        this._linkedNotes = new Map();
        this._linkedBar = null;
        this._renderSerial = 0;

        // Undo / redo stacks keyed by tab ID
        this._undoStacks = {};
        this._redoStacks = {};
        this._undoTimer = null;

        // Pre-compile markdown regexes once
        this._mdRules = [
            { re: /^(#{1,3})\s+(.+)$/gm,                       type: 'heading' },
            { re: /\*\*(.+?)\*\*/g,                             type: 'bold' },
            { re: /(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g,       type: 'italic' },
            { re: /`([^`]+)`/g,                                 type: 'code' },
            { re: /~~(.+?)~~/g,                                 type: 'strike' },
        ];

        this._setupStorage();
        this._data = { activeTabId: '1', content: {} };
        this._buildPanel();
        this._renderUI();
        this._loadData().then(() => this._renderUI());

        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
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

        if (this._data) this._saveSync();
        for (const note of new Set(this._linkedNotes.values())) note.close();
        this._linkedNotes.clear();
        this._linkedBar = null;
        this._renderSerial++;

        this._indicator?.destroy();
        this._indicator = null;
        this._focusTarget = null;
        this._notesTextActor = null;
        this._settings = null;
        this._data = null;
        this._undoStacks = null;
        this._redoStacks = null;
        this._mdRules = null;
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
                    new LinkedNote(path, () => this._refreshLinkedBar());
                this._linkedNotes.set(tab.id, note);
            }
            if (previous.get(tab.id) !== this._linkedNotes.get(tab.id))
                this._clearUndo(tab.id);
        }

        const inUse = new Set(this._linkedNotes.values());
        for (const note of new Set(previous.values()))
            if (!inUse.has(note)) note.close();
    }

    _saveLinkedNotes() {
        for (const note of new Set(this._linkedNotes.values())) note.save();
    }

    _clearUndo(tabId) {
        delete this._undoStacks[tabId];
        delete this._redoStacks[tabId];
    }

    async _buildLinkedView(tab) {
        const serial = this._renderSerial;
        const note = this._linkedNotes.get(tab.id);
        const changed = await note.load();

        // The tab was switched or the extension disabled meanwhile
        if (serial !== this._renderSerial) return;

        // Undoing past an external change would silently revert it
        if (changed) this._clearUndo(tab.id);

        this._linkedBar = new St.BoxLayout({ vertical: true, x_expand: true });
        this._contentArea.add_child(this._linkedBar);
        this._refreshLinkedBar();

        if (note.ready) {
            this._buildTextView(tab);
            this._scheduleFocus();
        }
    }

    /** Show save errors and conflicts above the editor; empty otherwise. */
    _refreshLinkedBar() {
        if (!this._linkedBar) return;
        this._linkedBar.destroy_all_children();

        const note = this._linkedNotes.get(this._activeTab().id);
        if (!note?.conflict && !note?.error) return;

        const label = new St.Label({
            text: note.conflict
                ? 'This note was also changed in another program.'
                : `${note.path}\n${note.error}`,
            style: 'color: #e5a50a; padding-bottom: 6px;',
        });
        label.clutter_text.line_wrap = true;
        label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._linkedBar.add_child(label);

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
        this._linkedBar.add_child(buttons);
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

        const menuItem = new PopupMenu.PopupBaseMenuItem({
            reactive: true, can_focus: false, activate: false,
        });

        this._mainBox = new St.BoxLayout({
            vertical: true,
            style: 'width: 350px; min-height: 250px;',
        });

        this._headerBar = new St.BoxLayout({ x_expand: true, style: 'padding-bottom: 6px;' });
        this._tabBar = new St.BoxLayout({ x_expand: true });

        const gear = new St.Button({
            child: new St.Icon({
                icon_name: 'emblem-system-symbolic', icon_size: 14, style: 'color: #aaa;',
            }),
            style: 'padding: 4px 2px;',
        });
        gear.connect('clicked', () => {
            this._indicator.menu.close();
            this.openPreferences();
        });

        this._headerBar.add_child(this._tabBar);
        this._headerBar.add_child(gear);

        this._contentArea = new St.BoxLayout({
            vertical: true,
            x_expand: true, y_expand: true,
        });

        this._mainBox.add_child(this._headerBar);
        this._mainBox.add_child(this._contentArea);
        menuItem.add_child(this._mainBox);
        this._indicator.menu.addMenuItem(menuItem);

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
            'changed::data-version', async () => {
                await this._loadData();
                this._renderUI();
            },
            this
        );
        this._indicator.menu.connectObject(
            'open-state-changed', async (_m, open) => {
                if (open) {
                    this._raiseIMEPopup();
                    await this._loadData();
                    this._renderUI();
                } else {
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

        // Notes tab: direct reference to our stored Clutter.Text
        if (this._notesTextActor && focused === this._notesTextActor)
            return focused;

        // Tasks tab: St.Entry has a .clutter_text accessor
        if (focused instanceof St.Entry)
            return focused.clutter_text;

        if (focused instanceof Clutter.Text)
            return focused;

        return null;
    }

    /** Normalise cursor position: -1 means "end of text". */
    _cursorPos(ct) {
        const pos = ct.get_cursor_position();
        return pos < 0 ? (ct.get_text() || '').length : pos;
    }

    _handleClipboard(event) {
        const state = event.get_state();
        const ctrl = state & Clutter.ModifierType.CONTROL_MASK;
        if (!ctrl) return Clutter.EVENT_PROPAGATE;

        const ct = this._getFocusedClutterText();
        if (!ct) return Clutter.EVENT_PROPAGATE;

        const sym = event.get_key_symbol();
        const shift = state & Clutter.ModifierType.SHIFT_MASK;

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
                const current = ct.get_text() || '';
                const pos = this._cursorPos(ct);
                const updated =
                    current.slice(0, pos) + text + current.slice(pos);
                ct.set_text(updated);
                ct.set_cursor_position(pos + text.length);

                this._isMutating = false;
                this._syncAfterMutation();
            });
        return Clutter.EVENT_STOP;
    }

    _clipSelectAll(ct) {
        ct.set_selection(0, (ct.get_text() || '').length);
        return Clutter.EVENT_STOP;
    }

    // ==========================================
    //  UNDO / REDO
    // ==========================================

    /** Return the active tab definition. */
    _activeTab() {
        const tabs = this._getTabDefs();
        return tabs.find(t => t.id === this._data.activeTabId) || tabs[0];
    }

    /** Capture current state and push onto the undo stack. */
    _pushUndo() {
        const tab = this._activeTab();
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

    /** Schedule an undo snapshot after a brief typing pause (300 ms). */
    _scheduleUndoCapture() {
        if (this._undoTimer) GLib.source_remove(this._undoTimer);
        this._undoTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._undoTimer = null;
            this._pushUndo();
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
            this._contentArea.destroy_all_children();
            this._buildTasksView(tab);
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
    //  UI RENDERING
    // ==========================================

    _renderUI() {
        this._focusTarget = null;
        this._notesTextActor = null;
        this._linkedBar = null;
        this._renderSerial++;
        this._tabBar.destroy_all_children();
        this._contentArea.destroy_all_children();

        const useTabs = this._settings.get_boolean('enable-tabs');
        const tabDefs = this._getTabDefs();
        this._syncLinkedNotes(tabDefs);
        const active = tabDefs.find(t => t.id === this._data.activeTabId) || tabDefs[0];

        if (useTabs) {
            for (const tab of tabDefs) {
                const isActive = tab.id === active.id;
                const color = tab.color || '#808080';
                const btn = new St.Button({
                    label: tab.title,
                    style: isActive
                        ? `padding: 4px 12px; margin-right: 4px; border-radius: 4px;
                           background-color: ${color}; color: #fff; font-weight: bold;`
                        : `padding: 4px 12px; margin-right: 4px; border-radius: 4px;
                           background-color: ${this._hexToRgba(color, 0.25)};
                           color: ${color};`,
                });
                btn.connect('clicked', () => {
                    this._data.activeTabId = tab.id;
                    this._queueSave();
                    this._renderUI();
                });
                this._tabBar.add_child(btn);
            }
        }

        this._contentArea.set_style(
            `background-color: ${this._hexToRgba(active.color, 0.1)};
             border-radius: 8px; padding: 8px;`);

        if (active.type === 'tasks')
            this._buildTasksView(active);
        else if (this._linkedNotes.has(active.id))
            this._buildLinkedView(active);
        else
            this._buildTextView(active);

        // Always schedule focus after rendering so tab switches
        // and menu opens both result in a visible, active cursor.
        this._scheduleFocus();
    }

    _scheduleFocus() {
        if (this._focusTimer) GLib.source_remove(this._focusTimer);
        this._focusTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._focusTimer = null;
            this._focusTarget?.grab_key_focus();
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
        ct.insert_text('\n', rawPos);
        ct.set_cursor_position(rawPos < 0 ? -1 : rawPos + 1);
        return Clutter.EVENT_STOP;
    }

    // ==========================================
    //  TEXT VIEW — Clutter.Text (activatable:false → Enter = newline)
    // ==========================================

    _buildTextView(tab) {
        const content = this._getContent(tab.id, 'text');

        const scroll = new St.ScrollView({ x_expand: true, y_expand: true });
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
            x_expand: true,
        });

        // Apply proper theme-derived colors once the actor is mapped,
        // and also after a short delay as a reliability fallback.
        textActor.connect('notify::mapped', () => {
            if (textActor.mapped)
                this._applyThemeColors(textActor, this._contentArea);
        });
        if (this._themeTimer) GLib.source_remove(this._themeTimer);
        this._themeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this._themeTimer = null;
            if (textActor.mapped)
                this._applyThemeColors(textActor, this._contentArea);
            return GLib.SOURCE_REMOVE;
        });

        textActor.connect('text-changed', () => {
            if (this._isMutating) return;
            content.text = textActor.get_text();
            this._queueSave();
            this._isMutating = true;
            this._applyMarkdown(textActor);
            this._isMutating = false;
            this._scheduleUndoCapture();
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

        if (content.text) this._applyMarkdown(textActor);

        this._focusTarget = textActor;
        this._notesTextActor = textActor;

        box.add_child(textActor);
        scroll.add_child(box);
        this._contentArea.add_child(scroll);
    }

    // ==========================================
    //  MARKDOWN RENDERING (Pango attributes)
    // ==========================================

    _applyMarkdown(textActor) {
        try {
            const text = textActor.get_text();
            if (!text) {
                textActor.set_attributes(null);
                return;
            }

            const attrs = new Pango.AttrList();
            const bm = this._buildByteMap(text);
            const scales = [1.4, 1.2, 1.1];

            for (const rule of this._mdRules) {

                for (const m of text.matchAll(rule.re)) {
                    const bStart = bm[m.index];
                    const bEnd = bm[m.index + m[0].length];

                    switch (rule.type) {
                        case 'heading': {
                            const bold = Pango.attr_weight_new(Pango.Weight.BOLD);
                            bold.start_index = bStart;
                            bold.end_index = bEnd;
                            attrs.insert(bold);
                            const scale = Pango.attr_scale_new(
                                scales[m[1].length - 1]);
                            scale.start_index = bStart;
                            scale.end_index = bEnd;
                            attrs.insert(scale);
                            break;
                        }
                        case 'bold': {
                            const a = Pango.attr_weight_new(Pango.Weight.BOLD);
                            a.start_index = bStart;
                            a.end_index = bEnd;
                            attrs.insert(a);
                            break;
                        }
                        case 'italic': {
                            const a = Pango.attr_style_new(Pango.Style.ITALIC);
                            a.start_index = bStart;
                            a.end_index = bEnd;
                            attrs.insert(a);
                            break;
                        }
                        case 'code': {
                            const a = Pango.attr_family_new('monospace');
                            a.start_index = bStart;
                            a.end_index = bEnd;
                            attrs.insert(a);
                            break;
                        }
                        case 'strike': {
                            const a = Pango.attr_strikethrough_new(true);
                            a.start_index = bStart;
                            a.end_index = bEnd;
                            attrs.insert(a);
                            break;
                        }
                    }
                }
            }

            textActor.set_attributes(attrs);
        } catch (e) {
            console.warn(`QuickNotes: Markdown error — ${e}`);
        }
    }

    _buildByteMap(text) {
        const map = new Array(text.length + 1);
        let bytePos = 0;
        for (let i = 0; i < text.length; i++) {
            map[i] = bytePos;
            const cp = text.codePointAt(i);
            if (cp > 0xFFFF) {
                bytePos += 4;
                i++;
                map[i] = bytePos;
            } else if (cp > 0x7FF) {
                bytePos += 3;
            } else if (cp > 0x7F) {
                bytePos += 2;
            } else {
                bytePos += 1;
            }
        }
        map[text.length] = bytePos;
        return map;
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
        } catch (e) {
            console.warn(`QuickNotes: Theme colors unavailable — ${e}`);
        }
    }

    // ==========================================
    //  TASKS VIEW
    // ==========================================

    _buildTasksView(tab) {
        this._notesTextActor = null;
        const content = this._getContent(tab.id, 'tasks');

        const scroll = new St.ScrollView({
            x_expand: true, y_expand: true, style: 'min-height: 180px;',
        });
        const list = new St.BoxLayout({
            vertical: true,
        });

        const renderTasks = (focusIdx = -1) => {
            list.destroy_all_children();
            let firstEntry = null;

            content.tasks.forEach((task, i) => {
                const row = new St.BoxLayout({ style: 'padding: 4px 0;', reactive: true });

                row.add_child(new St.Icon({
                    icon_name: 'media-record-symbolic', icon_size: 12,
                    style: 'margin-right: 8px; margin-top: 4px;',
                }));

                const entry = new St.Entry({
                    text: task, can_focus: true, x_expand: true,
                    style: 'background: transparent; border: none; padding: 0;',
                });

                if (!firstEntry) firstEntry = entry;

                // Raise IME candidate popup when focus enters a task entry
                entry.connect('key-focus-in', () => this._raiseIMEPopup());

                entry.clutter_text.connect('text-changed', () => {
                    if (this._isMutating) return;
                    content.tasks[i] = entry.get_text();
                    this._queueSave();
                    this._scheduleUndoCapture();
                });

                entry.clutter_text.connect('activate', () => {
                    this._pushUndo();
                    content.tasks.splice(i + 1, 0, '');
                    this._queueSave();
                    renderTasks(i + 1);
                });

                entry.clutter_text.connect('key-press-event', (_a, event) => {
                    if (event.get_key_symbol() === Clutter.KEY_BackSpace
                        && entry.get_text() === ''
                        && content.tasks.length > 1) {
                        this._pushUndo();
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
                    this._pushUndo();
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
            this._focusTarget = firstEntry;

            const addBtn = new St.Button({
                label: '+ Add Task',
                style: 'color: #888; font-size: 0.9em; padding-top: 8px;',
            });
            addBtn.connect('clicked', () => {
                this._pushUndo();
                content.tasks.push('');
                this._queueSave();
                renderTasks(content.tasks.length - 1);
            });
            list.add_child(addBtn);
        };

        renderTasks();
        scroll.add_child(list);
        this._contentArea.add_child(scroll);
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