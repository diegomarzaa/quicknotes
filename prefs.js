import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    PINNED_STYLES,
    STYLE_LABELS,
    buildDesktopPreview,
    buildStylePickerRow,
    buildTabBarPreview,
} from './lib/prefsPreview.js';

const POSITIONS = ['left', 'center', 'right'];
const POSITION_LABELS = ['Left', 'Center', 'Right'];
const DROP_ACTIONS = ['ask', 'beside', 'replace', 'insert-link', 'new-tab'];
const DROP_ACTION_LABELS = [
    'Always ask',
    'Open beside as pinned note',
    'Link to target note (replace)',
    'Insert clickable link',
    'Add as new panel tab',
];
const NEW_TAB_COLORS = [
    '#3584e4', '#2ec27e', '#e66100', '#9141ac', '#e01b24', '#2190a4', '#c64600', '#c88800',
];

export default class QuickNotesPreferences extends ExtensionPreferences {

    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const styleManager = Adw.StyleManager.get_default();
        const settingsSignals = [];
        const connectSetting = (signal, cb) => {
            settingsSignals.push(settings.connect(signal, cb));
        };
        window.set_default_size(600, 720);

        let desktopPreview = null;
        let stylePicker = null;
        let tabPreview = null;

        const styleDarkId = styleManager.connect('notify::dark', () => {
            desktopPreview?.queueDraw();
            stylePicker?.queueDraw();
            tabPreview?.queueDraw();
        });
        window.connect('destroy', () => {
            for (const id of settingsSignals)
                settings.disconnect(id);
            settingsSignals.length = 0;
            styleManager.disconnect(styleDarkId);
        });

        const generalPage = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'preferences-system-symbolic',
        });
        const tabsPage = new Adw.PreferencesPage({
            title: 'Tabs',
            icon_name: 'view-list-symbolic',
        });
        const dataPage = new Adw.PreferencesPage({
            title: 'Data',
            icon_name: 'document-save-symbolic',
        });
        window.add(generalPage);
        window.add(tabsPage);
        window.add(dataPage);

        const showToast = (title) => {
            if (typeof window.add_toast === 'function')
                window.add_toast(new Adw.Toast({ title, timeout: 4 }));
        };

        // ── Helpers ──

        const loadTabs = () => {
            try {
                const arr = JSON.parse(settings.get_string('tab-definitions'));
                if (Array.isArray(arr) && arr.length) return arr;
            } catch (_) { /* default below */ }
            return [{ id: '1', title: 'Notes', color: '#808080', type: 'text' }];
        };

        let lastSaved = null;
        const saveTabs = (tabs) => {
            lastSaved = JSON.stringify(tabs);
            settings.set_string('tab-definitions', lastSaved);
            tabPreview?.queueDraw();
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
            } catch (_) { /* fallback below */ }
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

        const chooseNote = (current, create, onChosen) => {
            const dialog = new Gtk.FileDialog({
                title: create ? 'Create note' : 'Link note',
            });
            if (current) {
                const expanded = current.startsWith('~/')
                    ? `${GLib.get_home_dir()}${current.slice(1)}` : current;
                const parent = Gio.File.new_for_path(expanded).get_parent();
                if (parent?.query_exists(null))
                    dialog.set_initial_folder(parent);
            }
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
                        showToast(`File dialog error: ${e.message}`);
                }
            };
            if (create) dialog.save(window, null, done);
            else dialog.open(window, null, done);
        };

        const confirmDeleteTab = (title, onConfirm) => {
            if (Adw.AlertDialog) {
                const dlg = new Adw.AlertDialog({
                    heading: `Delete “${title || 'Untitled'}”?`,
                    body: 'Internal notes in this tab will be removed. Linked local files on disk are never deleted.',
                });
                dlg.add_response('cancel', 'Cancel');
                dlg.add_response('delete', 'Delete');
                dlg.set_response_appearance('delete', Adw.ResponseAppearance.DESTRUCTIVE);
                dlg.set_default_response('cancel');
                dlg.set_close_response('cancel');
                dlg.connect('response', (_d, resp) => {
                    if (resp === 'delete') onConfirm();
                });
                dlg.present(window);
                return;
            }
            // Libadwaita < 1.5 fallback (GNOME 45)
            const dlg = new Adw.MessageDialog({
                transient_for: window,
                modal: true,
                heading: `Delete “${title || 'Untitled'}”?`,
                body: 'Internal notes in this tab will be removed. Linked local files on disk are never deleted.',
            });
            dlg.add_response('cancel', 'Cancel');
            dlg.add_response('delete', 'Delete');
            dlg.set_response_appearance('delete', Adw.ResponseAppearance.DESTRUCTIVE);
            dlg.connect('response', (_d, resp) => {
                if (resp === 'delete') onConfirm();
            });
            dlg.present();
        };

        const makeColorDot = (hex) => {
            const area = new Gtk.DrawingArea({
                content_width: 12,
                content_height: 12,
                valign: Gtk.Align.CENTER,
                margin_end: 4,
            });
            let currentHex = hex || '';
            const rgba = new Gdk.RGBA();
            rgba.parse(currentHex || '#808080');
            area.set_draw_func((_w, cr, width, height) => {
                const cx = width / 2;
                const cy = height / 2;
                const r = Math.min(width, height) / 2 - 1;
                if (!currentHex) {
                    cr.arc(cx, cy, r, 0, Math.PI * 2);
                    cr.setSourceRGBA(0.55, 0.55, 0.55, 0.18);
                    cr.fillPreserve();
                    cr.setSourceRGBA(0.6, 0.6, 0.6, 0.65);
                    cr.setLineWidth(1);
                    cr.stroke();
                    cr.save();
                    cr.arc(cx, cy, r, 0, Math.PI * 2);
                    cr.clip();
                    cr.moveTo(cx - r * 0.85, cy + r * 0.85);
                    cr.lineTo(cx + r * 0.85, cy - r * 0.85);
                    cr.setSourceRGB(0.88, 0.11, 0.14);
                    cr.setLineWidth(1.6);
                    cr.stroke();
                    cr.restore();
                } else {
                    cr.arc(cx, cy, r + 1, 0, Math.PI * 2);
                    cr.setSourceRGBA(rgba.red, rgba.green, rgba.blue, rgba.alpha);
                    cr.fill();
                }
            });
            return {
                widget: area,
                setColor: (nextHex) => {
                    currentHex = nextHex || '';
                    rgba.parse(currentHex || '#808080');
                    area.queue_draw();
                },
            };
        };

        const recordShortcut = (onCaptured) => {
            const dlg = new Gtk.Window({
                transient_for: window,
                modal: true,
                title: 'Set Toggle Shortcut',
                default_width: 360,
                default_height: 150,
                resizable: false,
            });
            const box = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 12,
                margin_top: 24,
                margin_bottom: 24,
                margin_start: 24,
                margin_end: 24,
                valign: Gtk.Align.CENTER,
            });
            const label = new Gtk.Label({
                label: 'Press a key combination (e.g. Super+Shift+N)\nPress Escape to cancel, BackSpace to clear.',
                justify: Gtk.Justification.CENTER,
            });
            box.append(label);
            dlg.set_child(box);

            const keyCtrl = new Gtk.EventControllerKey();
            keyCtrl.connect('key-pressed', (_ctrl, keyval, _keycode, state) => {
                const mask = state & Gtk.accelerator_get_default_mod_mask();
                if (mask === 0 && keyval === Gdk.KEY_Escape) {
                    dlg.close();
                    return true;
                }
                if (mask === 0 && keyval === Gdk.KEY_BackSpace) {
                    onCaptured([]);
                    dlg.close();
                    return true;
                }
                if (mask === 0) return false;
                if ([Gdk.KEY_Shift_L, Gdk.KEY_Shift_R, Gdk.KEY_Control_L, Gdk.KEY_Control_R,
                    Gdk.KEY_Alt_L, Gdk.KEY_Alt_R, Gdk.KEY_Super_L, Gdk.KEY_Super_R].includes(keyval))
                    return false;
                const accel = Gtk.accelerator_name(keyval, mask);
                if (accel) {
                    onCaptured([accel]);
                    dlg.close();
                    return true;
                }
                return false;
            });
            dlg.add_controller(keyCtrl);
            dlg.present();
        };

        // ══════════════════════════════════════
        //  PAGE 1: GENERAL
        // ══════════════════════════════════════

        const previewGroup = new Adw.PreferencesGroup({ title: 'Live Preview' });
        desktopPreview = buildDesktopPreview({
            settings,
            styleManager,
            onSampleChange: () => stylePicker?.queueDraw(),
        });
        previewGroup.add(desktopPreview.widget);
        generalPage.add(previewGroup);

        const appearanceGroup = new Adw.PreferencesGroup({ title: 'Appearance' });
        generalPage.add(appearanceGroup);

        stylePicker = buildStylePickerRow({
            settings,
            styleManager,
            getPreviewColor: () => desktopPreview.getPreviewColor(),
            onStylePicked: () => {
                desktopPreview.setScene('desktop');
                stylePicker.queueDraw();
            },
        });
        appearanceGroup.add(stylePicker.row);

        const panelStyleRow = new Adw.SwitchRow({
            title: 'Use Style in Panel',
            subtitle: 'The panel takes the note style of its active tab',
        });
        settings.bind('style-in-panel', panelStyleRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        appearanceGroup.add(panelStyleRow);

        let syncingDefaultColor = false;
        const defaultColorRow = new Adw.ActionRow({ title: 'Default Tab Color' });
        const noDefDot = makeColorDot('');
        const noDefColorBtn = new Gtk.Button({
            child: noDefDot.widget,
            tooltip_text: 'No color for new tabs',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        noDefColorBtn.connect('clicked', () => {
            settings.set_string('default-tab-color', 'none');
        });
        const defColorBtn = new Gtk.ColorDialogButton({
            dialog: new Gtk.ColorDialog(),
            valign: Gtk.Align.CENTER,
        });
        defColorBtn.connect('notify::rgba', () => {
            if (syncingDefaultColor) return;
            settings.set_string('default-tab-color', _rgbaToHex(defColorBtn.get_rgba()));
        });
        const resetDefColorBtn = new Gtk.Button({
            icon_name: 'edit-undo-symbolic',
            tooltip_text: 'Reset to automatic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        resetDefColorBtn.connect('clicked', () => {
            settings.set_string('default-tab-color', 'auto');
        });
        const syncDefaultColorRow = () => {
            const val = (settings.get_string('default-tab-color') || 'auto').trim();
            if (val === 'none') {
                defaultColorRow.set_subtitle('New tabs start without a color');
                resetDefColorBtn.visible = true;
            } else if (/^#[0-9a-f]{6}$/i.test(val)) {
                const lower = val.toLowerCase();
                defaultColorRow.set_subtitle(`New tabs start with ${lower}`);
                resetDefColorBtn.visible = true;
                syncingDefaultColor = true;
                const rgba = new Gdk.RGBA();
                rgba.parse(lower);
                defColorBtn.set_rgba(rgba);
                syncingDefaultColor = false;
            } else {
                defaultColorRow.set_subtitle('New tabs cycle palette colors automatically');
                resetDefColorBtn.visible = false;
                syncingDefaultColor = true;
                const rgba = new Gdk.RGBA();
                rgba.parse('#3584e4');
                defColorBtn.set_rgba(rgba);
                syncingDefaultColor = false;
            }
        };
        defaultColorRow.add_suffix(noDefColorBtn);
        defaultColorRow.add_suffix(defColorBtn);
        defaultColorRow.add_suffix(resetDefColorBtn);
        syncDefaultColorRow();
        appearanceGroup.add(defaultColorRow);

        let syncingOpacity = false;
        const opacityRow = new Adw.ActionRow({
            title: 'Floating Opacity',
            subtitle: 'Default opacity for the floating panel and pinned notes',
        });
        const opacityScale = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, 0, 100, 1);
        opacityScale.set_draw_value(false);
        opacityScale.set_size_request(150, -1);
        opacityScale.set_valign(Gtk.Align.CENTER);
        opacityScale.set_value(settings.get_int('pinned-opacity'));
        const opacityValLabel = new Gtk.Label({
            label: `${settings.get_int('pinned-opacity')}%`,
            width_chars: 4,
            xalign: 1,
            valign: Gtk.Align.CENTER,
            css_classes: ['dim-label'],
        });
        opacityScale.connect('value-changed', () => {
            const val = Math.round(opacityScale.get_value());
            opacityValLabel.set_label(`${val}%`);
            if (syncingOpacity) return;
            settings.set_int('pinned-opacity', val);
        });
        opacityRow.add_suffix(opacityScale);
        opacityRow.add_suffix(opacityValLabel);
        appearanceGroup.add(opacityRow);

        const fontRow = Adw.SpinRow.new_with_range(70, 200, 10);
        fontRow.set_title('Text Size (%)');
        fontRow.set_subtitle('Also adjustable with Ctrl+Wheel, Ctrl++, Ctrl+- and Ctrl+0');
        settings.bind('font-scale', fontRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        appearanceGroup.add(fontRow);

        const panelGroup = new Adw.PreferencesGroup({ title: 'Panel and Behavior' });
        generalPage.add(panelGroup);

        let syncingPos = false;
        const posRow = new Adw.ComboRow({
            title: 'Top Bar Position',
            subtitle: 'Area of the top bar where QuickNotes appears',
            model: Gtk.StringList.new(POSITION_LABELS),
        });
        const curPos = POSITIONS.indexOf(settings.get_string('panel-position'));
        posRow.set_selected(curPos >= 0 ? curPos : 2);
        posRow.connect('notify::selected', () => {
            if (syncingPos) return;
            settings.set_string('panel-position', POSITIONS[posRow.get_selected()] ?? 'right');
        });
        panelGroup.add(posRow);

        const shortcutRow = new Adw.ActionRow({
            title: 'Global Shortcut',
            subtitle: 'Open or focus QuickNotes from anywhere',
        });
        const shortcutLabel = new Gtk.Label({
            valign: Gtk.Align.CENTER,
            css_classes: ['dim-label'],
            margin_end: 6,
        });
        const updateShortcutLabel = () => {
            const arr = settings.get_strv('toggle-shortcut');
            shortcutLabel.set_label(arr[0] || 'Disabled');
        };
        updateShortcutLabel();
        const setShortcutBtn = new Gtk.Button({
            label: 'Set…',
            valign: Gtk.Align.CENTER,
        });
        setShortcutBtn.connect('clicked', () => {
            recordShortcut((accels) => {
                settings.set_strv('toggle-shortcut', accels);
                updateShortcutLabel();
            });
        });
        const clearShortcutBtn = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            tooltip_text: 'Disable shortcut',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        clearShortcutBtn.connect('clicked', () => {
            settings.set_strv('toggle-shortcut', []);
            updateShortcutLabel();
        });
        shortcutRow.add_suffix(shortcutLabel);
        shortcutRow.add_suffix(setShortcutBtn);
        shortcutRow.add_suffix(clearShortcutBtn);
        panelGroup.add(shortcutRow);

        const fsRow = new Adw.SwitchRow({
            title: 'Hide Floating Notes in Fullscreen',
            subtitle: 'Keep videos and presentations unobstructed',
        });
        settings.bind('hide-in-fullscreen', fsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(fsRow);

        const ovRow = new Adw.SwitchRow({
            title: 'Hide Floating Notes in Overview',
            subtitle: 'Hide pinned boxes while Activities Overview is open',
        });
        settings.bind('hide-in-overview', ovRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(ovRow);

        let syncingDrop = false;
        const dropRow = new Adw.ComboRow({
            title: 'File Drop Action',
            subtitle: 'When dragging a file or folder onto a note (hold Shift to always ask)',
            model: Gtk.StringList.new(DROP_ACTION_LABELS),
        });
        const curDrop = DROP_ACTIONS.indexOf(settings.get_string('drop-file-action'));
        dropRow.set_selected(curDrop >= 0 ? curDrop : 0);
        dropRow.connect('notify::selected', () => {
            if (syncingDrop) return;
            settings.set_string('drop-file-action', DROP_ACTIONS[dropRow.get_selected()] ?? 'ask');
        });
        panelGroup.add(dropRow);

        // Smart preview reactivity
        connectSetting('changed::hide-in-fullscreen', () => desktopPreview.setScene('fullscreen'));
        connectSetting('changed::hide-in-overview', () => desktopPreview.setScene('overview'));
        connectSetting('changed::pinned-style', () => {
            stylePicker.syncFromSettings();
            stylePicker.queueDraw();
            desktopPreview.setScene('desktop');
            for (const fn of styleRowRefreshers) fn();
        });
        connectSetting('changed::pinned-opacity', () => {
            const val = settings.get_int('pinned-opacity');
            syncingOpacity = true;
            opacityScale.set_value(val);
            opacityValLabel.set_label(`${val}%`);
            syncingOpacity = false;
            desktopPreview.setScene('desktop');
        });
        connectSetting('changed::font-scale', () => desktopPreview.setScene('desktop'));
        connectSetting('changed::default-tab-color', () => {
            syncDefaultColorRow();
            desktopPreview.syncDefaultColor();
            desktopPreview.setScene('desktop');
            stylePicker.queueDraw();
        });
        connectSetting('changed::panel-position', () => {
            const idx = POSITIONS.indexOf(settings.get_string('panel-position'));
            syncingPos = true;
            posRow.set_selected(idx >= 0 ? idx : 2);
            syncingPos = false;
            desktopPreview.setScene('desktop');
        });
        connectSetting('changed::drop-file-action', () => {
            const idx = DROP_ACTIONS.indexOf(settings.get_string('drop-file-action'));
            syncingDrop = true;
            dropRow.set_selected(idx >= 0 ? idx : 0);
            syncingDrop = false;
        });

        // ══════════════════════════════════════
        //  PAGE 2: TABS
        // ══════════════════════════════════════

        const tabPreviewGroup = new Adw.PreferencesGroup({ title: 'Live Preview' });
        tabPreview = buildTabBarPreview({ settings, loadTabs, styleManager });
        tabPreviewGroup.add(tabPreview.widget);
        tabsPage.add(tabPreviewGroup);

        const tabBarGroup = new Adw.PreferencesGroup({ title: 'Tab Bar' });
        tabsPage.add(tabBarGroup);

        const enableRow = new Adw.SwitchRow({
            title: 'Enable Tabs',
            subtitle: 'Show a tab bar with multiple configurable tabs',
        });
        settings.bind('enable-tabs', enableRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        tabBarGroup.add(enableRow);

        const widthRow = Adw.SpinRow.new_with_range(30, 300, 5);
        widthRow.set_title('Minimum Tab Width');
        widthRow.set_subtitle('Tabs that do not fit are reached with the mouse wheel');
        settings.bind('tab-min-width', widthRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('enable-tabs', widthRow, 'visible', Gio.SettingsBindFlags.GET);
        tabBarGroup.add(widthRow);

        const pinsRow = new Adw.SwitchRow({
            title: 'Pin Button on Tabs',
            subtitle: 'Not needed: drag a tab out of the panel to pin it',
        });
        settings.bind('show-tab-pins', pinsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('enable-tabs', pinsRow, 'visible', Gio.SettingsBindFlags.GET);
        tabBarGroup.add(pinsRow);

        const tabsGroup = new Adw.PreferencesGroup({
            title: 'Tab Configuration',
            description: 'Set each tab\'s name, type, linked file, and accent color. Both Notes and Tasks can link a local .md file.',
        });
        tabsGroup.visible = settings.get_boolean('enable-tabs');
        tabsPage.add(tabsGroup);

        let tabChildren = [];
        let styleRowRefreshers = [];

        const rebuildTabs = () => {
            for (const child of tabChildren) {
                try { tabsGroup.remove(child); } catch (_) { /* ignore */ }
            }
            tabChildren = [];
            styleRowRefreshers = [];

            const tabs = loadTabs();

            tabs.forEach((tab, idx) => {
                const formatTabSubtitle = () => {
                    const stylePart = tab.style && STYLE_LABELS[tab.style]
                        ? ` · ${STYLE_LABELS[tab.style]}` : '';
                    return `${tab.type === 'tasks' ? 'Tasks' : 'Notes'}${tab.file ? ' · Linked' : ''}${stylePart}`;
                };

                const expander = new Adw.ExpanderRow({
                    title: tab.title || 'Untitled',
                    subtitle: formatTabSubtitle(),
                    use_markup: false,
                });

                const dot = makeColorDot(tab.color || '');
                expander.add_prefix(dot.widget);

                const linkBadge = new Gtk.Image({
                    icon_name: 'text-x-generic-symbolic',
                    tooltip_text: tab.file || '',
                    visible: Boolean(tab.file),
                    valign: Gtk.Align.CENTER,
                    css_classes: ['dim-label'],
                });
                expander.add_suffix(linkBadge);

                const refreshSubtitle = () => {
                    expander.set_subtitle(formatTabSubtitle());
                    linkBadge.visible = Boolean(tab.file);
                    linkBadge.tooltip_text = tab.file || '';
                };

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
                    const isText = tab.type !== 'tasks';
                    customFontRow.set_visible(isText);
                    tabFontRow.set_visible(isText && customFontRow.get_active());
                    refreshSubtitle();
                    saveTabs(tabs);
                });
                expander.add_row(typeRow);

                // ── Linked file (available for both Notes & Tasks!) ──
                const fileRow = new Adw.ActionRow({
                    title: 'Linked file',
                    subtitle_lines: 2,
                    use_markup: false,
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
                    fileRow.set_subtitle(
                        path || (tab.type === 'tasks'
                            ? 'None (links sync - [ ] / - [x] lines in .md files)'
                            : 'None: the text is kept inside QuickNotes'));
                    unlinkBtn.visible = Boolean(path);
                    refreshSubtitle();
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
                const clearColorBtn = new Gtk.Button({
                    icon_name: 'edit-clear-symbolic',
                    tooltip_text: 'No color (default)',
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat'],
                    visible: Boolean(tab.color),
                });
                const colorBtn = new Gtk.ColorDialogButton({
                    dialog: new Gtk.ColorDialog(),
                    valign: Gtk.Align.CENTER,
                });
                const rgba = new Gdk.RGBA();
                rgba.parse(tab.color || '#808080');
                colorBtn.set_rgba(rgba);
                colorBtn.connect('notify::rgba', () => {
                    tab.color = _rgbaToHex(colorBtn.get_rgba());
                    dot.setColor(tab.color);
                    clearColorBtn.visible = true;
                    saveTabs(tabs);
                });
                clearColorBtn.connect('clicked', () => {
                    tab.color = '';
                    dot.setColor('');
                    clearColorBtn.visible = false;
                    saveTabs(tabs);
                });
                colorRow.add_suffix(clearColorBtn);
                colorRow.add_suffix(colorBtn);
                expander.add_row(colorRow);

                // ── Per-tab pinned style (defaults to global pinned style) ──
                const TAB_STYLE_VALUES = [null, 'subtle', 'default', 'vivid', 'postit', 'glass', 'notebook', 'outline', 'terminal'];
                const TAB_STYLE_LABELS = ['Use Global', 'Subtle', 'Accent', 'Vivid', 'Post-it', 'Glass', 'Notebook', 'HUD', 'Terminal'];
                const tabStyleRow = new Adw.ComboRow({
                    title: 'Pinned Style',
                    model: Gtk.StringList.new(TAB_STYLE_LABELS),
                });
                const initialStyleIdx = TAB_STYLE_VALUES.indexOf(
                    PINNED_STYLES.includes(tab.style) ? tab.style : null);
                tabStyleRow.set_selected(initialStyleIdx >= 0 ? initialStyleIdx : 0);
                const refreshStyleRow = () => {
                    if (tab.style && STYLE_LABELS[tab.style]) {
                        tabStyleRow.set_subtitle('Custom style for this tab');
                    } else {
                        const globalStyle = settings.get_string('pinned-style');
                        const globalLabel = STYLE_LABELS[globalStyle] ?? 'Subtle';
                        tabStyleRow.set_subtitle(`Uses global style (${globalLabel})`);
                    }
                };
                refreshStyleRow();
                styleRowRefreshers.push(refreshStyleRow);
                tabStyleRow.connect('notify::selected', () => {
                    const chosen = TAB_STYLE_VALUES[tabStyleRow.get_selected()] ?? null;
                    if (chosen) tab.style = chosen;
                    else delete tab.style;
                    refreshStyleRow();
                    refreshSubtitle();
                    saveTabs(tabs);
                });
                expander.add_row(tabStyleRow);

                // ── Per-tab opacity (defaults to global floating opacity) ──
                const hasCustomOpacity = typeof tab.opacity === 'number';
                const customOpacityRow = new Adw.SwitchRow({
                    title: 'Custom Opacity',
                    subtitle: 'Off: uses global floating opacity',
                    active: hasCustomOpacity,
                });
                const tabOpacityRow = new Adw.ActionRow({
                    title: 'Tab Opacity',
                    visible: hasCustomOpacity,
                });
                const initialTabOpacity = hasCustomOpacity
                    ? tab.opacity : settings.get_int('pinned-opacity');
                const tabOpacityScale = Gtk.Scale.new_with_range(
                    Gtk.Orientation.HORIZONTAL, 0, 100, 1);
                tabOpacityScale.set_draw_value(false);
                tabOpacityScale.set_size_request(150, -1);
                tabOpacityScale.set_valign(Gtk.Align.CENTER);
                tabOpacityScale.set_value(initialTabOpacity);
                const tabOpacityLabel = new Gtk.Label({
                    label: `${initialTabOpacity}%`,
                    width_chars: 4,
                    xalign: 1,
                    valign: Gtk.Align.CENTER,
                    css_classes: ['dim-label'],
                });
                tabOpacityRow.add_suffix(tabOpacityScale);
                tabOpacityRow.add_suffix(tabOpacityLabel);

                customOpacityRow.connect('notify::active', () => {
                    const enabled = customOpacityRow.get_active();
                    tabOpacityRow.set_visible(enabled);
                    if (enabled) {
                        const val = Math.round(tabOpacityScale.get_value());
                        tab.opacity = val;
                    } else {
                        delete tab.opacity;
                    }
                    saveTabs(tabs);
                });
                tabOpacityScale.connect('value-changed', () => {
                    const val = Math.round(tabOpacityScale.get_value());
                    tabOpacityLabel.set_label(`${val}%`);
                    if (!customOpacityRow.get_active()) return;
                    tab.opacity = val;
                    saveTabs(tabs);
                });
                expander.add_row(customOpacityRow);
                expander.add_row(tabOpacityRow);

                // ── Per-tab text size (Notes tabs only; defaults to global text size) ──
                const hasCustomFont = typeof tab.fontScale === 'number';
                const customFontRow = new Adw.SwitchRow({
                    title: 'Custom Text Size',
                    subtitle: 'Off: uses global text size',
                    active: hasCustomFont,
                    visible: tab.type !== 'tasks',
                });
                const tabFontRow = Adw.SpinRow.new_with_range(70, 200, 10);
                tabFontRow.set_title('Tab Text Size (%)');
                tabFontRow.set_value(hasCustomFont ? tab.fontScale : settings.get_int('font-scale'));
                tabFontRow.set_visible(tab.type !== 'tasks' && hasCustomFont);
                customFontRow.connect('notify::active', () => {
                    const enabled = customFontRow.get_active();
                    tabFontRow.set_visible(tab.type !== 'tasks' && enabled);
                    if (enabled) tab.fontScale = Math.round(tabFontRow.get_value());
                    else delete tab.fontScale;
                    saveTabs(tabs);
                });
                tabFontRow.connect('notify::value', () => {
                    if (!customFontRow.get_active()) return;
                    tab.fontScale = Math.round(tabFontRow.get_value());
                    saveTabs(tabs);
                });
                expander.add_row(customFontRow);
                expander.add_row(tabFontRow);

                // ── Reorder ──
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

                // ── Delete (with confirmation) ──
                if (tabs.length > 1) {
                    const delRow = new Adw.ActionRow({ title: 'Delete this tab' });
                    const delBtn = new Gtk.Button({
                        icon_name: 'user-trash-symbolic',
                        valign: Gtk.Align.CENTER,
                        css_classes: ['destructive-action'],
                    });
                    delBtn.connect('clicked', () => {
                        confirmDeleteTab(tab.title, () => {
                            tabs.splice(idx, 1);
                            saveTabs(tabs);
                            rebuildTabs();
                        });
                    });
                    delRow.add_suffix(delBtn);
                    expander.add_row(delRow);
                }

                tabsGroup.add(expander);
                tabChildren.push(expander);
            });

            const addRow = new Adw.ActionRow({ title: 'Add new tab' });
            const addBtn = new Gtk.Button({
                icon_name: 'list-add-symbolic',
                valign: Gtk.Align.CENTER,
                css_classes: ['suggested-action'],
            });
            addBtn.connect('clicked', () => {
                const defColor = (settings.get_string('default-tab-color') || 'auto').trim();
                let nextColor;
                if (defColor === 'none') {
                    nextColor = '';
                } else if (/^#[0-9a-f]{6}$/i.test(defColor)) {
                    nextColor = defColor.toLowerCase();
                } else {
                    const used = tabs.map(t => t.color);
                    nextColor = NEW_TAB_COLORS.find(c => !used.includes(c)) ??
                        NEW_TAB_COLORS[tabs.length % NEW_TAB_COLORS.length];
                }
                tabs.push({
                    id: GLib.uuid_string_random().slice(0, 8),
                    title: 'New Tab',
                    color: nextColor,
                    type: 'text',
                });
                saveTabs(tabs);
                rebuildTabs();
            });
            addRow.add_suffix(addBtn);
            tabsGroup.add(addRow);
            tabChildren.push(addRow);
        };

        connectSetting('changed::enable-tabs', () => {
            tabsGroup.visible = settings.get_boolean('enable-tabs');
            tabPreview.queueDraw();
        });
        connectSetting('changed::tab-min-width', () => tabPreview.queueDraw());
        connectSetting('changed::show-tab-pins', () => tabPreview.queueDraw());
        connectSetting('changed::tab-definitions', () => {
            if (settings.get_string('tab-definitions') !== lastSaved) rebuildTabs();
            tabPreview.queueDraw();
        });
        rebuildTabs();

        // ══════════════════════════════════════
        //  PAGE 3: DATA
        // ══════════════════════════════════════

        const dataGroup = new Adw.PreferencesGroup({
            title: 'Backup',
            description: 'Export or import your notes, tasks, tab layout, and preferences. Linked file contents stay on disk.',
        });
        dataPage.add(dataGroup);

        const exportRow = new Adw.ActionRow({
            title: 'Export',
            subtitle: 'Save notes and all settings to a JSON backup file',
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
                        version: 3,
                        settings: {
                            enableTabs: settings.get_boolean('enable-tabs'),
                            tabDefinitions: loadTabs(),
                            tabMinWidth: settings.get_int('tab-min-width'),
                            showTabPins: settings.get_boolean('show-tab-pins'),
                            fontScale: settings.get_int('font-scale'),
                            pinnedOpacity: settings.get_int('pinned-opacity'),
                            panelPosition: settings.get_string('panel-position'),
                            hideInFullscreen: settings.get_boolean('hide-in-fullscreen'),
                            hideInOverview: settings.get_boolean('hide-in-overview'),
                            panelWidth: settings.get_int('panel-width'),
                            panelHeight: settings.get_int('panel-height'),
                            recentColors: settings.get_strv('recent-colors'),
                            pinnedStyle: settings.get_string('pinned-style'),
                            styleInPanel: settings.get_boolean('style-in-panel'),
                            defaultTabColor: settings.get_string('default-tab-color'),
                            dropFileAction: settings.get_string('drop-file-action'),
                        },
                        content: readDataFile(),
                    };
                    file.replace_contents(
                        new TextEncoder().encode(JSON.stringify(payload, null, 2)),
                        null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                    showToast('Backup exported successfully');
                } catch (e) {
                    if (!e.matches?.(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                        showToast(`Export failed: ${e.message}`);
                }
            });
        });
        exportRow.add_suffix(exportBtn);
        dataGroup.add(exportRow);

        const importRow = new Adw.ActionRow({
            title: 'Import',
            subtitle: 'Restore from a QuickNotes JSON backup (v1, v2, or v3)',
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
                    if (!ok) {
                        showToast('Import failed: could not read file');
                        return;
                    }
                    const imported = JSON.parse(new TextDecoder().decode(raw));
                    const s = imported.settings;

                    if (imported.version && s) {
                        if (typeof s.enableTabs === 'boolean')
                            settings.set_boolean('enable-tabs', s.enableTabs);
                        if (Array.isArray(s.tabDefinitions))
                            settings.set_string('tab-definitions', JSON.stringify(s.tabDefinitions));
                        if (typeof s.tabMinWidth === 'number')
                            settings.set_int('tab-min-width', Math.max(30, Math.min(300, s.tabMinWidth)));
                        if (typeof s.showTabPins === 'boolean')
                            settings.set_boolean('show-tab-pins', s.showTabPins);
                        if (typeof s.fontScale === 'number')
                            settings.set_int('font-scale', Math.max(70, Math.min(200, s.fontScale)));
                        if (typeof s.pinnedOpacity === 'number')
                            settings.set_int('pinned-opacity', Math.max(0, Math.min(100, s.pinnedOpacity)));
                        if (typeof s.panelPosition === 'string' && POSITIONS.includes(s.panelPosition))
                            settings.set_string('panel-position', s.panelPosition);
                        if (typeof s.hideInFullscreen === 'boolean')
                            settings.set_boolean('hide-in-fullscreen', s.hideInFullscreen);
                        if (typeof s.hideInOverview === 'boolean')
                            settings.set_boolean('hide-in-overview', s.hideInOverview);
                        if (typeof s.panelWidth === 'number')
                            settings.set_int('panel-width', s.panelWidth);
                        if (typeof s.panelHeight === 'number')
                            settings.set_int('panel-height', s.panelHeight);
                        if (Array.isArray(s.recentColors))
                            settings.set_strv('recent-colors', s.recentColors.filter(c => typeof c === 'string').slice(0, 7));
                        if (typeof s.pinnedStyle === 'string' && PINNED_STYLES.includes(s.pinnedStyle)) {
                            settings.set_string('pinned-style', s.pinnedStyle);
                        } else if (typeof s.subtlePinnedNotes === 'boolean') {
                            settings.set_string('pinned-style', s.subtlePinnedNotes ? 'subtle' : 'default');
                        }
                        if (typeof s.styleInPanel === 'boolean')
                            settings.set_boolean('style-in-panel', s.styleInPanel);
                        if (typeof s.defaultTabColor === 'string' &&
                            (s.defaultTabColor === 'auto' || s.defaultTabColor === 'none' || /^#[0-9a-f]{6}$/i.test(s.defaultTabColor))) {
                            settings.set_string('default-tab-color', s.defaultTabColor === 'auto' || s.defaultTabColor === 'none'
                                ? s.defaultTabColor : s.defaultTabColor.toLowerCase());
                        }
                        if (typeof s.dropFileAction === 'string' && DROP_ACTIONS.includes(s.dropFileAction))
                            settings.set_string('drop-file-action', s.dropFileAction);
                        if (imported.content)
                            writeDataFile(imported.content);
                    } else if (imported.content && typeof imported.content === 'object') {
                        writeDataFile(imported);
                    } else {
                        showToast('Import failed: unrecognized backup format');
                        return;
                    }

                    settings.set_int('data-version', settings.get_int('data-version') + 1);
                    rebuildTabs();
                    syncDefaultColorRow();
                    stylePicker.syncFromSettings();
                    stylePicker.queueDraw();
                    desktopPreview.syncDefaultColor();
                    tabPreview.queueDraw();
                    showToast('Backup imported successfully');
                } catch (e) {
                    if (!e.matches?.(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                        showToast(`Import failed: ${e.message}`);
                }
            });
        });
        importRow.add_suffix(importBtn);
        dataGroup.add(importRow);

        const mdGroup = new Adw.PreferencesGroup({
            title: 'Markdown and Shortcuts',
            description: 'Live syntax formatting keeps the underlying Markdown intact.',
        });
        dataPage.add(mdGroup);

        const mdRows = [
            ['Headings', '# H1 … ###### H6'],
            ['Lists and Checkboxes', '- item · - [ ] task (click box or Ctrl+L)'],
            ['Emphasis', '**bold** (Ctrl+B) · *italic* (Ctrl+I) · ~~strike~~ (Ctrl+Shift+X)'],
            ['Code and Highlight', '`code` (Ctrl+E) · ```block``` · ==highlight=='],
            ['Quotes and Links', '> quote · [label](url) · [[WikiLink]] (Ctrl+Click to open)'],
            ['Navigation and Edit', 'Tab/Shift+Tab indent · Ctrl+F find · Ctrl+Y redo · Ctrl+Tab tabs · Alt+Drag move'],
            ['Zoom', 'Ctrl+Wheel · Ctrl++ / Ctrl+- / Ctrl+0'],
        ];
        for (const [title, subtitle] of mdRows)
            mdGroup.add(new Adw.ActionRow({ title, subtitle, use_markup: false }));
    }
}

function _rgbaToHex(rgba) {
    const r = Math.round(rgba.red * 255).toString(16).padStart(2, '0');
    const g = Math.round(rgba.green * 255).toString(16).padStart(2, '0');
    const b = Math.round(rgba.blue * 255).toString(16).padStart(2, '0');
    return `#${r}${g}${b}`;
}
