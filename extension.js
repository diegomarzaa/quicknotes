import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';

export default class QuickNotesExtension extends Extension {

    // ==========================================
    //  LIFECYCLE
    // ==========================================

    enable() {
        this._settings = this.getSettings();
        this._signals = [];
        this._saveTimeout = null;
        this._focusTarget = null;
        this._updatingMarkdown = false;

        this._setupStorage();
        this._loadData();
        this._buildPanel();
        this._renderUI();

        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        if (this._saveTimeout) {
            GLib.source_remove(this._saveTimeout);
            this._saveTimeout = null;
        }

        for (const { obj, id } of this._signals) {
            try { obj.disconnect(id); } catch (_) {}
        }
        this._signals = [];

        if (this._data) this._saveSync();

        this._indicator?.destroy();
        this._indicator = null;
        this._focusTarget = null;
        this._settings = null;
        this._data = null;
    }

    // ==========================================
    //  SIGNAL TRACKING
    // ==========================================

    _connect(obj, signal, handler) {
        const id = obj.connect(signal, handler);
        this._signals.push({ obj, id });
        return id;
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
        try {
            if (this._saveFile.query_exists(null)) {
                const [ok, raw] = this._saveFile.load_contents(null);
                if (ok) {
                    let parsed = JSON.parse(new TextDecoder().decode(raw));
                    parsed = this._migrate(parsed);
                    if (this._validate(parsed)) {
                        this._data = parsed;
                        return;
                    }
                }
            }
        } catch (e) {
            console.error(`QuickNotes: Load failed — ${e}`);
        }
        this._data = { activeTabId: '1', content: {} };
    }

    _migrate(data) {
        if (!Array.isArray(data?.tabs)) return data;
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
            this._saveTimeout = null;
            return GLib.SOURCE_REMOVE;
        });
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
        if (!this._data.content[tabId]) this._data.content[tabId] = {};
        const c = this._data.content[tabId];
        if (tabType === 'text' && c.text === undefined) c.text = '';
        if (tabType === 'tasks' && !Array.isArray(c.tasks)) c.tasks = [];
        return c;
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
            vertical: true, style: 'width: 350px; min-height: 250px;',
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
            vertical: true, x_expand: true, y_expand: true,
        });

        this._mainBox.add_child(this._headerBar);
        this._mainBox.add_child(this._contentArea);
        menuItem.add_child(this._mainBox);
        this._indicator.menu.addMenuItem(menuItem);

        // Clipboard: intercept Ctrl+C/V/X/A in capture phase
        // before the popup menu system swallows them
        this._mainBox.connect('captured-event', (_actor, event) => {
            if (event.type() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            return this._handleClipboard(event);
        });

        this._connect(this._settings, 'changed::enable-tabs', () => this._renderUI());
        this._connect(this._settings, 'changed::tab-definitions', () => this._renderUI());
        this._connect(this._settings, 'changed::data-version', () => {
            this._loadData();
            this._renderUI();
        });
        this._connect(this._indicator.menu, 'open-state-changed', (_m, open) => {
            if (open) this._scheduleFocus();
        });
    }

    // ==========================================
    //  CLIPBOARD (Ctrl+C / V / X / A)
    // ==========================================

    /**
     * Resolve the focused actor to its underlying Clutter.Text.
     * Works for both raw Clutter.Text (notes) and St.Entry (tasks).
     */
    _getFocusedClutterText() {
        const focused = global.stage.get_key_focus();
        if (!focused) return null;
        if (focused instanceof Clutter.Text) return focused;
        if (focused instanceof St.Entry) return focused.clutter_text;
        return null;
    }

    _handleClipboard(event) {
        const state = event.get_state();
        if (!(state & Clutter.ModifierType.CONTROL_MASK))
            return Clutter.EVENT_PROPAGATE;

        const ct = this._getFocusedClutterText();
        if (!ct) return Clutter.EVENT_PROPAGATE;

        const sym = event.get_key_symbol();
        const clipboard = St.Clipboard.get_default();

        switch (sym) {
            case Clutter.KEY_c:
            case Clutter.KEY_C:
                return this._clipCopy(ct, clipboard);

            case Clutter.KEY_x:
            case Clutter.KEY_X:
                return this._clipCut(ct, clipboard);

            case Clutter.KEY_v:
            case Clutter.KEY_V:
                return this._clipPaste(ct, clipboard);

            case Clutter.KEY_a:
            case Clutter.KEY_A:
                return this._clipSelectAll(ct);

            default:
                return Clutter.EVENT_PROPAGATE;
        }
    }

    _clipCopy(ct, clipboard) {
        const sel = ct.get_selection();
        if (sel) clipboard.set_text(St.ClipboardType.CLIPBOARD, sel);
        return Clutter.EVENT_STOP;
    }

    _clipCut(ct, clipboard) {
        const sel = ct.get_selection();
        if (sel) {
            clipboard.set_text(St.ClipboardType.CLIPBOARD, sel);
            ct.delete_selection();
        }
        return Clutter.EVENT_STOP;
    }

    _clipPaste(ct, clipboard) {
        clipboard.get_text(St.ClipboardType.CLIPBOARD, (_cb, text) => {
            if (!text) return;

            // Remove selection first (if any)
            ct.delete_selection();

            // Build new text with paste inserted at cursor
            const current = ct.get_text() || '';
            let pos = ct.get_cursor_position();
            if (pos < 0) pos = current.length;

            const updated = current.slice(0, pos) + text + current.slice(pos);
            ct.set_text(updated);
            ct.set_cursor_position(pos + text.length);
        });
        return Clutter.EVENT_STOP;
    }

    _clipSelectAll(ct) {
        const len = (ct.get_text() || '').length;
        ct.set_selection(0, len);
        return Clutter.EVENT_STOP;
    }

    // ==========================================
    //  UI RENDERING
    // ==========================================

    _renderUI() {
        this._focusTarget = null;
        this._tabBar.destroy_all_children();
        this._contentArea.destroy_all_children();

        const useTabs = this._settings.get_boolean('enable-tabs');
        const tabDefs = this._getTabDefs();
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
        else
            this._buildTextView(active);
    }

    _scheduleFocus() {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._focusTarget?.grab_key_focus();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ==========================================
    //  TEXT VIEW — Clutter.Text (activatable:false → Enter = newline)
    // ==========================================

    _buildTextView(tab) {
        const content = this._getContent(tab.id, 'text');

        const scroll = new St.ScrollView({ x_expand: true, y_expand: true });
        const box = new St.BoxLayout({ vertical: true, x_expand: true });

        const textActor = new Clutter.Text({
            text: content.text || '',
            editable: true,
            selectable: true,
            activatable: false,
            reactive: true,
            line_wrap: true,
            line_wrap_mode: Pango.WrapMode.WORD_CHAR,
            x_expand: true,
        });

        textActor.connect('notify::mapped', () => {
            if (textActor.mapped)
                this._applyThemeColors(textActor, this._contentArea);
        });

        textActor.connect('text-changed', () => {
            if (this._updatingMarkdown) return;
            content.text = textActor.get_text();
            this._queueSave();
            this._updatingMarkdown = true;
            this._applyMarkdown(textActor);
            this._updatingMarkdown = false;
        });

        if (content.text) this._applyMarkdown(textActor);

        this._focusTarget = textActor;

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

            // # Headers (h1–h3)
            for (const m of text.matchAll(/^(#{1,3})\s+(.+)$/gm)) {
                const bStart = bm[m.index];
                const bEnd = bm[m.index + m[0].length];
                const level = m[1].length;
                const scales = [1.4, 1.2, 1.1];

                const bold = Pango.attr_weight_new(Pango.Weight.BOLD);
                bold.start_index = bStart;
                bold.end_index = bEnd;
                attrs.insert(bold);

                const scale = Pango.attr_scale_new(scales[level - 1]);
                scale.start_index = bStart;
                scale.end_index = bEnd;
                attrs.insert(scale);
            }

            // **bold**
            for (const m of text.matchAll(/\*\*(.+?)\*\*/g)) {
                const bold = Pango.attr_weight_new(Pango.Weight.BOLD);
                bold.start_index = bm[m.index];
                bold.end_index = bm[m.index + m[0].length];
                attrs.insert(bold);
            }

            // *italic* (not inside **)
            for (const m of text.matchAll(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g)) {
                const italic = Pango.attr_style_new(Pango.Style.ITALIC);
                italic.start_index = bm[m.index];
                italic.end_index = bm[m.index + m[0].length];
                attrs.insert(italic);
            }

            // `code`
            for (const m of text.matchAll(/`([^`]+)`/g)) {
                const mono = Pango.attr_family_new('monospace');
                mono.start_index = bm[m.index];
                mono.end_index = bm[m.index + m[0].length];
                attrs.insert(mono);
            }

            // ~~strikethrough~~
            for (const m of text.matchAll(/~~(.+?)~~/g)) {
                const strike = Pango.attr_strikethrough_new(true);
                strike.start_index = bm[m.index];
                strike.end_index = bm[m.index + m[0].length];
                attrs.insert(strike);
            }

            textActor.set_attributes(attrs);
        } catch (e) {
            console.log(`QuickNotes: Markdown error — ${e}`);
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

            const sel = node.get_foreground_color();
            sel.alpha = 76;
            textActor.set_selection_color(sel);
            textActor.set_selected_text_color(node.get_foreground_color());
        } catch (e) {
            console.log(`QuickNotes: Theme colors unavailable — ${e}`);
        }
    }

    // ==========================================
    //  TASKS VIEW
    // ==========================================

    _buildTasksView(tab) {
        const content = this._getContent(tab.id, 'tasks');

        const scroll = new St.ScrollView({
            x_expand: true, y_expand: true, style: 'min-height: 180px;',
        });
        const list = new St.BoxLayout({ vertical: true });

        const renderTasks = (focusIdx = -1) => {
            list.destroy_all_children();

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

                entry.clutter_text.connect('text-changed', () => {
                    content.tasks[i] = entry.get_text();
                    this._queueSave();
                });

                entry.clutter_text.connect('activate', () => {
                    content.tasks.splice(i + 1, 0, '');
                    this._queueSave();
                    renderTasks(i + 1);
                });

                entry.clutter_text.connect('key-press-event', (_a, event) => {
                    if (event.get_key_symbol() === Clutter.KEY_BackSpace
                        && entry.get_text() === ''
                        && content.tasks.length > 1) {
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
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
                        entry.grab_key_focus();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            });

            const addBtn = new St.Button({
                label: '+ Add Task',
                style: 'color: #888; font-size: 0.9em; padding-top: 8px;',
            });
            addBtn.connect('clicked', () => {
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