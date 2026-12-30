import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export default class QuickNotesPreferences extends ExtensionPreferences {

    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage({
            title: 'Settings',
            icon_name: 'preferences-system-symbolic',
        });
        window.add(page);

        // ── Helpers ──

        const loadTabs = () => {
            try {
                const arr = JSON.parse(settings.get_string('tab-definitions'));
                if (Array.isArray(arr) && arr.length) return arr;
            } catch (_) {}
            return [{ id: '1', title: 'Notes', color: '#808080', type: 'text' }];
        };

        let lastSaved = null;
        const saveTabs = (tabs) => {
            lastSaved = JSON.stringify(tabs);
            settings.set_string('tab-definitions', lastSaved);
        };

        const getDataFile = () =>
            Gio.File.new_for_path(`${GLib.get_user_data_dir()}/quicknotes/data.json`);

        const readDataFile = () => {
            try {
                const f = getDataFile();
                if (f.query_exists(null)) {
                    const [ok, raw] = f.load_contents(null);
                    if (ok) return JSON.parse(new TextDecoder().decode(raw));
                }
            } catch (_) {}
            return { activeTabId: '1', content: {} };
        };

        const writeDataFile = (data) => {
            const f = getDataFile();
            const dir = f.get_parent();
            if (!dir.query_exists(null)) dir.make_directory_with_parents(null);
            f.replace_contents(
                new TextEncoder().encode(JSON.stringify(data)),
                null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        };

        /** Pick a note, or create an empty one. Existing files are never emptied. */
        const chooseNote = (current, create, onChosen) => {
            const dialog = new Gtk.FileDialog({
                title: create ? 'Create note' : 'Link note',
            });
            if (current)
                dialog.set_initial_folder(Gio.File.new_for_path(current).get_parent());
            if (create) dialog.set_initial_name('Note.md');
            const filter = new Gtk.FileFilter();
            filter.add_pattern('*.md');
            filter.add_pattern('*.txt');
            filter.set_name('Notes (.md, .txt)');
            dialog.set_default_filter(filter);

            const done = (dlg, result) => {
                try {
                    const file = create ? dlg.save_finish(result) : dlg.open_finish(result);
                    if (create && !file.query_exists(null))
                        file.create(Gio.FileCreateFlags.NONE, null).close(null);
                    onChosen(file.get_path());
                } catch (e) {
                    if (!e.matches?.(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                        console.error(`QuickNotes: ${e}`);
                }
            };
            if (create) dialog.save(window, null, done);
            else dialog.open(window, null, done);
        };

        // ══════════════════════════════════════
        //  1. GENERAL
        // ══════════════════════════════════════

        const generalGroup = new Adw.PreferencesGroup({ title: 'General' });
        page.add(generalGroup);

        const enableRow = new Adw.SwitchRow({
            title: 'Enable Tabs',
            subtitle: 'Show a tab bar with multiple configurable tabs',
        });
        settings.bind('enable-tabs', enableRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        generalGroup.add(enableRow);

        const widthRow = Adw.SpinRow.new_with_range(30, 300, 5);
        widthRow.set_title('Minimum Tab Width');
        widthRow.set_subtitle('Tabs that do not fit are reached with the mouse wheel');
        settings.bind('tab-min-width', widthRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('enable-tabs', widthRow, 'visible', Gio.SettingsBindFlags.GET);
        generalGroup.add(widthRow);

        const pinsRow = new Adw.SwitchRow({
            title: 'Pin Button on Tabs',
            subtitle: 'Not needed: drag a tab out of the panel to pin it',
        });
        settings.bind('show-tab-pins', pinsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('enable-tabs', pinsRow, 'visible', Gio.SettingsBindFlags.GET);
        generalGroup.add(pinsRow);

        // ══════════════════════════════════════
        //  2. TAB CONFIGURATION (dynamic)
        // ══════════════════════════════════════

        const tabsGroup = new Adw.PreferencesGroup({
            title: 'Tab Configuration',
            description: 'Set each tab\'s name, type, linked file, and accent color. Use arrows to reorder.',
        });
        tabsGroup.visible = settings.get_boolean('enable-tabs');
        page.add(tabsGroup);

        let tabChildren = [];

        const rebuildTabs = () => {
            for (const child of tabChildren) {
                try { tabsGroup.remove(child); } catch (_) {}
            }
            tabChildren = [];

            const tabs = loadTabs();

            tabs.forEach((tab, idx) => {
                const expander = new Adw.ExpanderRow({
                    title: tab.title || 'Untitled',
                    subtitle: tab.type === 'tasks' ? 'Tasks' : 'Notes',
                });

                // ── Title ──
                const titleRow = new Adw.EntryRow({ title: 'Title' });
                titleRow.set_text(tab.title || '');
                titleRow.connect('changed', () => {
                    tab.title = titleRow.get_text();
                    expander.set_title(tab.title || 'Untitled');
                    saveTabs(tabs);
                });
                expander.add_row(titleRow);

                // ── Type ──
                const typeRow = new Adw.ComboRow({
                    title: 'Type',
                    model: Gtk.StringList.new(['Notes', 'Tasks']),
                });
                typeRow.set_selected(tab.type === 'tasks' ? 1 : 0);
                typeRow.connect('notify::selected', () => {
                    tab.type = typeRow.get_selected() === 1 ? 'tasks' : 'text';
                    expander.set_subtitle(tab.type === 'tasks' ? 'Tasks' : 'Notes');
                    fileRow.visible = tab.type !== 'tasks';
                    saveTabs(tabs);
                });
                expander.add_row(typeRow);

                // ── Linked file ──
                const fileRow = new Adw.ActionRow({
                    title: 'Linked file',
                    subtitle_lines: 2,
                    use_markup: false,
                    visible: tab.type !== 'tasks',
                });
                const fileButton = (icon_name, tooltip_text, onClick) => {
                    const btn = new Gtk.Button({
                        icon_name, tooltip_text, valign: Gtk.Align.CENTER,
                        css_classes: ['flat'],
                    });
                    btn.connect('clicked', onClick);
                    fileRow.add_suffix(btn);
                    return btn;
                };
                const setLinkedFile = (path) => {
                    if (path) tab.file = path;
                    else delete tab.file;
                    fileRow.set_subtitle(path || 'None: the text is kept inside QuickNotes');
                    unlinkBtn.visible = Boolean(path);
                };
                fileButton('document-open-symbolic', 'Link an existing note', () =>
                    chooseNote(tab.file, false, (path) => {
                        setLinkedFile(path);
                        saveTabs(tabs);
                    }));
                fileButton('document-new-symbolic', 'Create a note and link it', () =>
                    chooseNote(tab.file, true, (path) => {
                        setLinkedFile(path);
                        saveTabs(tabs);
                    }));
                const unlinkBtn = fileButton('edit-clear-symbolic',
                    'Unlink (the file is not deleted)', () => {
                        setLinkedFile(null);
                        saveTabs(tabs);
                    });
                setLinkedFile(tab.file);
                expander.add_row(fileRow);

                // ── Color ──
                const colorRow = new Adw.ActionRow({ title: 'Color' });
                const colorBtn = new Gtk.ColorDialogButton({
                    dialog: new Gtk.ColorDialog(),
                    valign: Gtk.Align.CENTER,
                });
                const rgba = new Gdk.RGBA();
                rgba.parse(tab.color || '#808080');
                colorBtn.set_rgba(rgba);
                colorBtn.connect('notify::rgba', () => {
                    tab.color = _rgbaToHex(colorBtn.get_rgba());
                    saveTabs(tabs);
                });
                colorRow.add_suffix(colorBtn);
                expander.add_row(colorRow);

                // ── Reorder (up/down arrows) ──
                if (tabs.length > 1) {
                    const reorderRow = new Adw.ActionRow({ title: 'Reorder' });
                    const btnBox = new Gtk.Box({ spacing: 4, valign: Gtk.Align.CENTER });

                    const upBtn = new Gtk.Button({
                        icon_name: 'go-up-symbolic',
                        sensitive: idx > 0,
                        tooltip_text: 'Move up',
                    });
                    upBtn.connect('clicked', () => {
                        [tabs[idx - 1], tabs[idx]] = [tabs[idx], tabs[idx - 1]];
                        saveTabs(tabs);
                        rebuildTabs();
                    });

                    const downBtn = new Gtk.Button({
                        icon_name: 'go-down-symbolic',
                        sensitive: idx < tabs.length - 1,
                        tooltip_text: 'Move down',
                    });
                    downBtn.connect('clicked', () => {
                        [tabs[idx], tabs[idx + 1]] = [tabs[idx + 1], tabs[idx]];
                        saveTabs(tabs);
                        rebuildTabs();
                    });

                    btnBox.append(upBtn);
                    btnBox.append(downBtn);
                    reorderRow.add_suffix(btnBox);
                    expander.add_row(reorderRow);
                }

                // ── Delete ──
                if (tabs.length > 1) {
                    const delRow = new Adw.ActionRow({ title: 'Delete this tab' });
                    const delBtn = new Gtk.Button({
                        icon_name: 'user-trash-symbolic',
                        valign: Gtk.Align.CENTER,
                        css_classes: ['destructive-action'],
                    });
                    delBtn.connect('clicked', () => {
                        tabs.splice(idx, 1);
                        saveTabs(tabs);
                        rebuildTabs();
                    });
                    delRow.add_suffix(delBtn);
                    expander.add_row(delRow);
                }

                tabsGroup.add(expander);
                tabChildren.push(expander);
            });

            // ── Add new tab ──
            const addRow = new Adw.ActionRow({ title: 'Add new tab' });
            const addBtn = new Gtk.Button({
                icon_name: 'list-add-symbolic',
                valign: Gtk.Align.CENTER,
                css_classes: ['suggested-action'],
            });
            addBtn.connect('clicked', () => {
                tabs.push({
                    id: String(Date.now()),
                    title: 'New Tab',
                    color: '#808080',
                    type: 'text',
                });
                saveTabs(tabs);
                rebuildTabs();
            });
            addRow.add_suffix(addBtn);
            tabsGroup.add(addRow);
            tabChildren.push(addRow);
        };

        settings.connect('changed::enable-tabs', () => {
            tabsGroup.visible = settings.get_boolean('enable-tabs');
        });

        // Tabs can also be added, renamed and reordered from the panel
        settings.connect('changed::tab-definitions', () => {
            if (settings.get_string('tab-definitions') !== lastSaved) rebuildTabs();
        });

        rebuildTabs();

        // ══════════════════════════════════════
        //  3. MARKDOWN HELP
        // ══════════════════════════════════════

        const mdGroup = new Adw.PreferencesGroup({
            title: 'Markdown',
            description: 'Text notes support live formatting while you type.',
        });
        page.add(mdGroup);

        const mdRows = [
            ['Headings',        '# H1 · ## H2 · ### H3'],
            ['Bullet list',     '- item'],
            ['Bold (Ctrl+B)',   '**bold text**'],
            ['Italic (Ctrl+I)', '*italic text*'],
            ['Inline code (Ctrl+E)', '`code`'],
            ['Strikethrough (Ctrl+Shift+X)', '~~crossed out~~'],
        ];
        for (const [title, subtitle] of mdRows) {
            mdGroup.add(new Adw.ActionRow({ title, subtitle }));
        }

        // ══════════════════════════════════════
        //  4. DATA — IMPORT / EXPORT
        // ══════════════════════════════════════

        const dataGroup = new Adw.PreferencesGroup({
            title: 'Data',
            description: 'Export or import your notes, tasks, and tab configuration.',
        });
        page.add(dataGroup);

        // ── Export ──
        const exportRow = new Adw.ActionRow({
            title: 'Export',
            subtitle: 'Save all notes and settings to a JSON file',
        });
        const exportBtn = new Gtk.Button({
            label: 'Export',
            valign: Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
        });
        exportBtn.connect('clicked', () => {
            const dialog = new Gtk.FileDialog({
                title: 'Export QuickNotes',
                initial_name: 'quicknotes-backup.json',
            });
            const filter = new Gtk.FileFilter();
            filter.add_pattern('*.json');
            filter.set_name('JSON');
            dialog.set_default_filter(filter);

            dialog.save(window, null, (dlg, result) => {
                try {
                    const file = dlg.save_finish(result);
                    const payload = {
                        version: 2,
                        settings: {
                            enableTabs: settings.get_boolean('enable-tabs'),
                            tabDefinitions: loadTabs(),
                        },
                        content: readDataFile(),
                    };
                    file.replace_contents(
                        new TextEncoder().encode(JSON.stringify(payload, null, 2)),
                        null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                } catch (_) { /* cancelled or error */ }
            });
        });
        exportRow.add_suffix(exportBtn);
        dataGroup.add(exportRow);

        // ── Import ──
        const importRow = new Adw.ActionRow({
            title: 'Import',
            subtitle: 'Restore from a QuickNotes backup file',
        });
        const importBtn = new Gtk.Button({
            label: 'Import',
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        importBtn.connect('clicked', () => {
            const dialog = new Gtk.FileDialog({
                title: 'Import QuickNotes',
            });
            const filter = new Gtk.FileFilter();
            filter.add_pattern('*.json');
            filter.set_name('JSON');
            dialog.set_default_filter(filter);

            dialog.open(window, null, (dlg, result) => {
                try {
                    const file = dlg.open_finish(result);
                    const [ok, raw] = file.load_contents(null);
                    if (!ok) return;

                    const imported = JSON.parse(new TextDecoder().decode(raw));

                    // Full backup format: { version, settings, content }
                    if (imported.version && imported.settings) {
                        if (typeof imported.settings.enableTabs === 'boolean')
                            settings.set_boolean('enable-tabs', imported.settings.enableTabs);
                        if (Array.isArray(imported.settings.tabDefinitions))
                            settings.set_string('tab-definitions',
                                JSON.stringify(imported.settings.tabDefinitions));
                        if (imported.content)
                            writeDataFile(imported.content);
                    }
                    // Raw data.json format: { activeTabId, content }
                    else if (imported.content && typeof imported.content === 'object') {
                        writeDataFile(imported);
                    }

                    // Trigger extension reload
                    settings.set_int('data-version',
                        settings.get_int('data-version') + 1);

                    // Refresh prefs UI
                    rebuildTabs();
                } catch (_) { /* cancelled or error */ }
            });
        });
        importRow.add_suffix(importBtn);
        dataGroup.add(importRow);
    }
}

/** Gdk.RGBA (0–1 floats) → #rrggbb hex */
function _rgbaToHex(rgba) {
    const r = Math.round(rgba.red * 255).toString(16).padStart(2, '0');
    const g = Math.round(rgba.green * 255).toString(16).padStart(2, '0');
    const b = Math.round(rgba.blue * 255).toString(16).padStart(2, '0');
    return `#${r}${g}${b}`;
}