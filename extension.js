import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {
    closeMenu,
    detectAccentHex,
    getScrollAdjustments,
    isDarkTheme,
    safeWorkAreaForPoint,
    setScrollChild,
    verticalBox,
} from './lib/compat.js';
import { buildEditorView, cursorPos, setCaret } from './lib/editorView.js';
import { PortalFileChooser } from './lib/fileChooser.js';
import {
    FileDropMonitor,
    VALID_DROP_ACTIONS,
    createUniqueNoteInFolder,
    formatFilePaths,
    formatMarkdownLinks,
    listNotesInFolder,
} from './lib/fileDrop.js';
import {
    PinnedNote,
    createFloat,
    dragBoxFrom,
    makeResizable,
    placeFloat,
    startMove,
} from './lib/floating.js';
import { LinkedNote, expandPath } from './lib/linkedNote.js';
import { PanelSurface } from './lib/noteSurface.js';
import { Storage } from './lib/storage.js';
import {
    COLOR_PRESETS,
    TAB_COLORS,
    buildAddView,
    buildPinnedChip,
    buildRenameEntry,
    buildTabButton,
    showPopupOverlay,
} from './lib/tabBar.js';
import { buildTasksView } from './lib/tasksView.js';

const MIN_WIDTH = 250;
const MIN_HEIGHT = 150;
const VALID_PINNED_STYLES = ['subtle', 'default', 'vivid', 'postit', 'glass', 'notebook', 'outline', 'terminal'];

export default class QuickNotesExtension extends Extension {

    // ==========================================
    //  LIFECYCLE
    // ==========================================

    enable() {
        this._settings = this.getSettings();
        this._interfaceSettings = null;
        try {
            this._interfaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
        } catch (_) {
            // Optional fallback
        }

        this._storage = new Storage(this._settings);
        this._chooser = new PortalFileChooser();
        this._isMutating = false;
        this._hiddenFloats = false;
        this._inOverview = Boolean(Main.overview.visible);
        this._keybindingActive = false;

        this._linkedNotes = new Map();
        this._changedNotes = new Set();

        this._laters = new Set();
        this._focusTimer = null;
        this._fontScaleSaveTimer = null;
        this._pendingFontScales = new Map();
        this._drag = null;
        this._floatBox = null;
        this._contextMenu = null;
        this._lastPress = 0;
        this._lastTabClick = null;
        this._renamingTab = null;
        this._renameEntry = null;
        this._adding = false;

        this._undoStacks = {};
        this._redoStacks = {};

        this._views = new Map();
        this._view = null;
        this._addView = null;
        this._shownTabId = null;
        this._lastTabStructureKey = null;

        this._pins = new Map();
        this._dropTab = null;
        this._clickWatch = null;

        this._accentHex = detectAccentHex(this._interfaceSettings);
        this._isDark = isDarkTheme(null, this._interfaceSettings);

        this.pinGicon = Gio.FileIcon.new(
            this.dir.get_child('icons').get_child('quicknotes-pin-symbolic.svg'));

        this._buildPanel();
        this._attachIndicator();
        this._connectGlobalSignals();
        this._bindShortcut();
        this._renderUI();
        this._reloadData();

        if (this._settings.get_boolean('detached'))
            this._detach();

        this._fileDrop = new FileDropMonitor({
            findTarget: (x, y) => this._findDropTarget(x, y),
            getDropBoxes: () => [
                ...[...this._pins.values()].map(p => p.box),
                this._floatBox,
                this._indicator?.menu?.isOpen ? this._root : null,
            ].filter(box => box?.visible && box.mapped),
            onHoverChange: (target, items) => this._onDropHover(target, items),
            onDrop: (target, items, x, y, shiftHeld) =>
                this._handleExternalDrop(target, items, x, y, shiftHeld),
        });
    }

    disable() {
        // Synchronous cleanup required by GNOME Shell 51
        this._fileDrop?.destroy();
        this._fileDrop = null;
        this._contextMenu?.close();
        this._contextMenu = null;
        this._drag?.end();
        this._chooser?.cancel();
        this._chooser = null;

        this._unbindShortcut();

        for (const id of this._laters) GLib.source_remove(id);
        this._laters.clear();
        if (this._focusTimer) {
            GLib.source_remove(this._focusTimer);
            this._focusTimer = null;
        }

        this._flushFontScaleSaves();
        this._storage?.cancelTimer();
        this._settings?.disconnectObject(this);
        this._interfaceSettings?.disconnectObject(this);
        this._indicator?.menu?.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        global.stage.disconnectObject(this);
        St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
        this._stopWatchingClicks();

        if (this._storage?.data) this._storage.saveSync();
        for (const note of new Set(this._linkedNotes.values())) note.close();
        this._linkedNotes.clear();

        for (const view of this._views.values()) {
            view.dropped = true;
            view.cleanupTimers?.();
        }
        this._surface?.destroy();
        this._surface = null;
        this._shownTab = null;
        for (const pin of this._pins.values()) {
            if (pin.box.get_parent())
                Main.layoutManager.removeChrome(pin.box);
            pin.destroy();
        }
        this._pins.clear();

        if (this._floatBox) {
            if (this._floatBox.get_parent())
                Main.layoutManager.removeChrome(this._floatBox);
            this._floatBox.destroy();
            this._floatBox = null;
        }

        this._indicator?.destroy();
        this._indicator = null;
        this._views = null;
        this._view = null;
        this._addView = null;
        this._renameEntry = null;
        this._renamingTab = null;
        this._storage = null;
        this._settings = null;
        this._interfaceSettings = null;
        this._undoStacks = null;
        this._redoStacks = null;
    }

    _later(callback, ms = 0) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._laters.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._laters.add(id);
    }

    _queueSave() {
        this._storage?.queueSave(() => this._saveLinkedNotes());
    }

    _flushSave() {
        this._storage?.flushSave(() => this._saveLinkedNotes());
    }

    async _reloadData() {
        await this._storage.load();
        if (!this._settings) return;
        for (const id of [...this._views.keys()]) this._dropView(id);
        this._renderUI();
    }

    _getContent(tabId, tabType) {
        if (this._linkedNotes.has(tabId))
            return this._linkedNotes.get(tabId);
        return this._storage.getInternalContent(tabId, tabType);
    }

    // ==========================================
    //  GLOBAL SIGNALS, SHORTCUT, THEME, OVERVIEW
    // ==========================================

    _connectGlobalSignals() {
        Main.layoutManager.connectObject('monitors-changed', () => {
            for (const box of this._floatingBoxes())
                placeFloat(box, ...box.get_position());
        }, this);

        Main.overview.connectObject(
            'showing', () => {
                this._inOverview = true;
                this._syncFloatVisibility();
            },
            'hidden', () => {
                this._inOverview = false;
                this._syncFloatVisibility();
            },
            this);

        global.stage.connectObject('notify::key-focus', () => this._watchFocus(), this);

        St.ThemeContext.get_for_stage(global.stage).connectObject(
            'changed', () => this._onThemeChanged(), this);

        if (this._interfaceSettings) {
            const schema = this._interfaceSettings.settings_schema;
            const args = ['changed::gtk-theme', () => this._onThemeChanged()];
            if (schema?.has_key('color-scheme'))
                args.push('changed::color-scheme', () => this._onThemeChanged());
            if (schema?.has_key('accent-color'))
                args.push('changed::accent-color', () => this._onThemeChanged());
            this._interfaceSettings.connectObject(...args, this);
        }

        this._settings.connectObject(
            'changed::enable-tabs', () => this._renderUI(),
            'changed::tab-definitions', () => this._renderUI(),
            'changed::tab-min-width', () => {
                this._lastTabStructureKey = null;
                this._renderUI();
            },
            'changed::show-tab-pins', () => {
                this._lastTabStructureKey = null;
                this._renderUI();
            },
            'changed::data-version', () => this._reloadData(),
            'changed::font-scale', () => this._applyFontScaleAll(),
            'changed::pinned-opacity', () => this._applyOpacityAll(),
            'changed::panel-position', () => this._repositionIndicator(),
            'changed::hide-in-fullscreen', () => this._retrackChrome(),
            'changed::hide-in-overview', () => this._syncFloatVisibility(),
            'changed::pinned-style', () => this._renderUI(),
            'changed::style-in-panel', () => this._renderUI(),
            'changed::toggle-shortcut', () => this._rebindShortcut(),
            this);
    }

    _onThemeChanged() {
        this._accentHex = detectAccentHex(this._interfaceSettings);
        this._isDark = isDarkTheme(null, this._interfaceSettings);
        this._updateDetachedIconStyle();
        this._updateSurface();
        this._renderPins(this._storage.getTabDefs());
        for (const [id, view] of this._views)
            view.applyTheme?.(this._contentArea, (this._pins.get(id) ?? this._surface).surfaceOverride);
    }

    _bindShortcut() {
        const accel = this._settings.get_strv('toggle-shortcut');
        if (!accel.length || !accel[0]) return;
        try {
            Main.wm.addKeybinding(
                'toggle-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this._toggleFromShortcut());
            this._keybindingActive = true;
        } catch (e) {
            console.warn(`QuickNotes: Could not bind shortcut — ${e}`);
        }
    }

    _unbindShortcut() {
        if (!this._keybindingActive) return;
        try {
            Main.wm.removeKeybinding('toggle-shortcut');
        } catch (_) {
            // Already removed
        }
        this._keybindingActive = false;
    }

    _rebindShortcut() {
        this._unbindShortcut();
        this._bindShortcut();
    }

    _toggleFromShortcut() {
        if (this._hiddenFloats) {
            this._hiddenFloats = false;
            this._syncFloatVisibility();
            this._updateIndicatorDim();
        }
        if (this._floatBox) {
            this._floatBox.show();
            this._lastPress = GLib.get_monotonic_time();
            if (this._floatBox.get_parent())
                this._floatBox.get_parent().set_child_below_sibling(this._floatBox, global.top_window_group);
            this._scheduleFocus();
            return;
        }
        if (this._indicator.menu.isOpen)
            closeMenu(this._indicator.menu);
        else
            this._indicator.menu.open();
    }

    _floatingBoxes() {
        return [this._floatBox, ...[...this._pins.values()].map(p => p.box)].filter(Boolean);
    }

    _syncFloatVisibility() {
        const hideOverview = this._settings.get_boolean('hide-in-overview') && this._inOverview;
        const visible = !this._hiddenFloats && !hideOverview;
        for (const box of this._floatingBoxes())
            box.visible = visible;
    }

    _retrackChrome() {
        const trackFullscreen = this._settings.get_boolean('hide-in-fullscreen');
        for (const box of this._floatingBoxes()) {
            if (!box.get_parent()) continue;
            Main.layoutManager.removeChrome(box);
            Main.layoutManager.addChrome(box, { trackFullscreen });
        }
        this._syncFloatVisibility();
    }

    _effectiveTabOpacity(tab) {
        return typeof tab?.opacity === 'number'
            ? Math.max(0, Math.min(100, tab.opacity))
            : this._settings.get_int('pinned-opacity');
    }

    _effectiveTabStyle(tab) {
        if (VALID_PINNED_STYLES.includes(tab?.style)) return tab.style;
        const global = this._settings.get_string('pinned-style');
        return VALID_PINNED_STYLES.includes(global) ? global : 'subtle';
    }

    /** Give the panel the style of a tab (the active one by default). */
    _updateSurface(tab = this._shownTab, { color = tab?.color, style = null, fontScale = null } = {}) {
        this._shownTab = tab;
        this._surface.update({
            color: color || '',
            styleMode: tab && this._settings.get_boolean('style-in-panel')
                ? style ?? this._effectiveTabStyle(tab) : 'subtle',
            fontScale: fontScale ?? this._effectiveTabFontScale(tab),
            isDark: this._isDark,
        });
    }

    _applyOpacityAll() {
        const globalPct = this._settings.get_int('pinned-opacity');
        const alpha = Math.round(Math.max(0, Math.min(100, globalPct)) * 2.55);
        if (this._floatBox) this._floatBox.opacity = alpha;
        const defs = this._storage.getTabDefs();
        for (const [id, pin] of this._pins) {
            const tab = defs.find(t => t.id === id);
            pin.setOpacityPercent(this._effectiveTabOpacity(tab));
        }
    }

    _effectiveTabFontScale(tab) {
        return typeof tab?.fontScale === 'number'
            ? Math.max(70, Math.min(200, Math.round(tab.fontScale)))
            : this._settings.get_int('font-scale');
    }

    _flushFontScaleSaves() {
        if (this._fontScaleSaveTimer) {
            GLib.source_remove(this._fontScaleSaveTimer);
            this._fontScaleSaveTimer = null;
        }
        if (!this._pendingFontScales?.size || !this._storage) return;
        const defs = this._storage.getTabDefs();
        let changed = false;
        for (const [id, scale] of this._pendingFontScales) {
            const def = defs.find(t => t.id === id);
            if (!def) continue;
            if (scale === null) {
                if ('fontScale' in def) {
                    delete def.fontScale;
                    changed = true;
                }
            } else if (def.fontScale !== scale) {
                def.fontScale = scale;
                changed = true;
            }
        }
        this._pendingFontScales.clear();
        if (changed) this._storage.saveTabDefs(defs);
    }

    _applyFontScaleAll() {
        const defs = this._storage.getTabDefs();
        for (const [id, view] of this._views) {
            const tab = defs.find(t => t.id === id);
            view.applyFontScale?.(this._effectiveTabFontScale(tab));
        }
    }

    _adjustTabFontScale(tabId, delta) {
        const tab = this._storage.getTabDefs().find(t => t.id === tabId);
        const pending = this._pendingFontScales.get(tabId);
        const current = typeof pending === 'number'
            ? pending
            : this._effectiveTabFontScale(tab);
        const next = Math.max(70, Math.min(200, current + delta));
        if (next === current) return;
        this._views.get(tabId)?.applyFontScale?.(next);
        this._pins.get(tabId)?.setFontScale?.(next);
        this._pendingFontScales.set(tabId, next);
        if (this._fontScaleSaveTimer) GLib.source_remove(this._fontScaleSaveTimer);
        this._fontScaleSaveTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            this._fontScaleSaveTimer = null;
            this._flushFontScaleSaves();
            return GLib.SOURCE_REMOVE;
        });
    }

    _resetTabFontScale(tabId) {
        this._pendingFontScales.delete(tabId);
        if (this._fontScaleSaveTimer) {
            GLib.source_remove(this._fontScaleSaveTimer);
            this._fontScaleSaveTimer = null;
        }
        if (this._pendingFontScales.size)
            this._flushFontScaleSaves();
        const tab = this._storage.getTabDefs().find(t => t.id === tabId);
        if (typeof tab?.fontScale === 'number') {
            this._updateTabDef(tabId, (def) => { delete def.fontScale; });
        } else {
            this._settings.set_int('font-scale', 100);
        }
    }

    _updateIndicatorDim() {
        if (!this._indicatorIcon) return;
        if (this._hiddenFloats)
            this._indicatorIcon.add_style_class_name('quicknotes-indicator-dim');
        else
            this._indicatorIcon.remove_style_class_name('quicknotes-indicator-dim');
    }

    // ==========================================
    //  LINKED NOTES (local files for Notes & Tasks)
    // ==========================================

    _syncLinkedNotes(tabDefs) {
        const previous = this._linkedNotes;
        this._linkedNotes = new Map();

        for (const tab of tabDefs) {
            const path = tab.file || null;
            if (path) {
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
            if (this._changedNotes.has(note)) return;
            this._changedNotes.add(note);
            this._later(() => {
                this._changedNotes.delete(note);
                this._reloadNote(note);
            }, 250);
        });
        return note;
    }

    async _reloadNote(note) {
        if (!note.ready && !note.error) return;
        const changed = await note.load();
        const ids = [...this._linkedNotes].filter(([, n]) => n === note).map(([id]) => id);

        let dropped = false;
        for (const id of ids) {
            if (changed) this._clearUndo(id);
            const view = this._views.get(id);
            if (!view) continue;
            const hasContent = Boolean(view.textActor || view.refreshTasks);
            if (hasContent !== note.ready) {
                this._dropView(id);
                dropped = true;
            } else if (view.textActor) {
                view.setText(note.text, true);
            } else if (view.refreshTasks && changed) {
                view.refreshTasks();
            }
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

    _refreshLinkedBar({ bar, note }) {
        if (!bar) return;
        bar.destroy_all_children();
        if (!note.conflict && !note.error) return;

        const label = new St.Label({
            text: note.conflict
                ? 'This note was also changed in another program.'
                : `${note.path}\n${note.error}`,
            style_class: 'quicknotes-linked-warning',
        });
        label.clutter_text.line_wrap = true;
        label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        bar.add_child(label);

        if (!note.conflict) return;
        const buttons = new St.BoxLayout({ style: 'padding-bottom: 4px;' });
        for (const [text, keepMine] of [['Keep mine', true], ['Use the other', false]]) {
            const btn = new St.Button({
                label: text,
                style_class: 'quicknotes-linked-btn',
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
    //  PANEL SKELETON
    // ==========================================

    _buildPanel() {
        this._indicator = new PanelMenu.Button(0.5, 'QuickNotes', false);
        this._indicatorIcon = new St.Icon({
            icon_name: 'document-edit-symbolic',
            style_class: 'system-status-icon',
        });
        this._indicator.add_child(this._indicatorIcon);

        this._menuItem = new PopupMenu.PopupBaseMenuItem({
            reactive: true, can_focus: false, activate: false, hover: false,
        });
        this._menuItem.set_style('background-color: transparent;');

        this._mainBox = verticalBox({
            style_class: 'quicknotes-panel',
            x_expand: true,
            y_expand: true,
        });

        this._headerBar = new St.BoxLayout({
            style_class: 'quicknotes-header',
            x_expand: true,
        });
        this._tabBar = new St.BoxLayout({ style_class: 'quicknotes-tabbar' });

        const tabScroll = this._tabScroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            vscrollbar_policy: St.PolicyType.NEVER,
        });
        setScrollChild(tabScroll, this._tabBar);
        tabScroll.connect('scroll-event', (_a, event) => {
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
            const { h } = getScrollAdjustments(tabScroll);
            if (h) h.value += step * 40;
            return Clutter.EVENT_STOP;
        });

        const headerButton = (gicon, accessibleName, onClick, iconSize = 14) => {
            const icon = new St.Icon({
                gicon, icon_size: iconSize, y_align: Clutter.ActorAlign.CENTER,
            });
            const btn = new St.Button({
                style_class: 'quicknotes-header-btn',
                accessible_name: accessibleName,
                child: icon,
            });
            btn.connect('clicked', onClick);
            dragBoxFrom(btn, () => Boolean(this._floatBox), (event) => this._moveFloat(event));
            this._headerBar.add_child(btn);
            return btn;
        };

        this._headerBar.add_child(tabScroll);
        headerButton(new Gio.ThemedIcon({ name: 'list-add-symbolic' }), 'Add tab', () => {
            this._adding = !this._adding;
            this._renderUI();
        });
        this._pinBtn = headerButton(this.pinGicon, 'Float panel above all windows',
            () => this._later(() => {
                if (this._floatBox) this._attach();
                else this._detach();
            }), 16);
        headerButton(new Gio.ThemedIcon({ name: 'emblem-system-symbolic' }), 'Preferences', () => {
            closeMenu(this._indicator.menu);
            this.openPreferences();
        });

        this._contentArea = verticalBox({
            style_class: 'quicknotes-content',
            x_expand: true,
            y_expand: true,
        });

        this._mainBox.add_child(this._headerBar);
        this._mainBox.add_child(this._contentArea);

        this._root = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        this._root.add_child(this._mainBox);
        this._surface = new PanelSurface(this, {
            root: this._root,
            mainBox: this._mainBox,
            header: this._headerBar,
            content: this._contentArea,
        });
        this._surface.setContainer(this._indicator.menu.box);
        makeResizable(this, this._indicator.menu.box, this._root, false,
            (side, event) => this._startResize(side, event));
        this._applyPanelSize();

        this._menuItem.add_child(this._root);
        this._indicator.menu.addMenuItem(this._menuItem);

        // Middle-click toggles floating notes visibility; left-click while detached re-attaches
        this._indicator.connect('button-press-event', (_a, event) => {
            if (event.get_button() === 2) {
                if (this._floatingBoxes().length > 0) {
                    this._hiddenFloats = !this._hiddenFloats;
                    this._syncFloatVisibility();
                    this._updateIndicatorDim();
                }
                return Clutter.EVENT_STOP;
            }
            if (!this._floatBox) return Clutter.EVENT_PROPAGATE;
            this._later(() => this._attach());
            return Clutter.EVENT_STOP;
        });

        // Panel-wide shortcuts (tab switching, clipboard/undo for task entries, Escape)
        this._mainBox.connect('captured-event', (_actor, event) => {
            if (event.type() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            return this._handleGlobalPanelKey(event);
        });

        this._indicator.menu.connectObject(
            'open-state-changed', (_m, open) => {
                if (open) {
                    this._raiseIMEPopup();
                    this._renderUI();
                    for (const note of new Set(this._linkedNotes.values()))
                        this._reloadNote(note);
                } else {
                    this._contextMenu?.close();
                    this._renamingTab = null;
                    this._adding = false;
                    this._flushSave();
                }
            }, this);
    }

    _attachIndicator() {
        const pos = this._settings.get_string('panel-position') || 'right';
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, pos);
    }

    _repositionIndicator() {
        const pos = this._settings.get_string('panel-position') || 'right';
        const container = this._indicator.container;
        container?.get_parent()?.remove_child(container);
        const box = pos === 'left' ? Main.panel._leftBox
            : pos === 'center' ? Main.panel._centerBox
            : Main.panel._rightBox;
        box.insert_child_at_index(container, 0);
    }

    _handleGlobalPanelKey(event) {
        const state = event.get_state();
        const ctrl = Boolean(state & Clutter.ModifierType.CONTROL_MASK);
        const alt = Boolean(state & Clutter.ModifierType.MOD1_MASK);
        const shift = Boolean(state & Clutter.ModifierType.SHIFT_MASK);
        const sym = event.get_key_symbol();

        // Ctrl+Tab / Ctrl+Shift+Tab switches visible tabs
        if (ctrl && (sym === Clutter.KEY_Tab || sym === Clutter.KEY_ISO_Left_Tab)) {
            this._cycleTab(shift || sym === Clutter.KEY_ISO_Left_Tab ? -1 : 1);
            return Clutter.EVENT_STOP;
        }
        // Alt+1..9 jumps directly to a tab
        if (alt && !ctrl && sym >= Clutter.KEY_1 && sym <= Clutter.KEY_9) {
            const idx = sym - Clutter.KEY_1;
            const inPanel = this._storage.getTabDefs().filter(t => !this._storage.pinData[t.id]?.pinned);
            if (inPanel[idx]) {
                this._activateTab(inPanel[idx].id);
                return Clutter.EVENT_STOP;
            }
        }
        if (ctrl)
            return this._handleClipboard(event);
        return Clutter.EVENT_PROPAGATE;
    }

    _cycleTab(dir) {
        const inPanel = this._storage.getTabDefs().filter(t => !this._storage.pinData[t.id]?.pinned);
        if (inPanel.length < 2) return;
        const idx = inPanel.findIndex(t => t.id === this._storage.data.activeTabId);
        const next = inPanel[(idx + dir + inPanel.length) % inPanel.length];
        this._activateTab(next.id);
    }

    _activateTab(tabId) {
        this._adding = false;
        this._storage.data.activeTabId = tabId;
        this._queueSave();
        this._renderUI();
    }

    // ==========================================
    //  IME CANDIDATE POPUP Z-ORDER
    // ==========================================

    _findIMECandidatePopup() {
        for (const child of Main.layoutManager.uiGroup.get_children()) {
            if (child instanceof St.Widget &&
                child.has_style_class_name('candidate-popup-boxpointer'))
                return child;
        }
        return null;
    }

    _isIMEPopupVisible() {
        const popup = this._findIMECandidatePopup();
        return Boolean(popup && popup.visible);
    }

    _raiseIMEPopup() {
        const popup = this._findIMECandidatePopup();
        const uiGroup = Main.layoutManager.uiGroup;
        if (popup && uiGroup.get_last_child() !== popup)
            uiGroup.set_child_above_sibling(popup, null);
    }

    // ==========================================
    //  CLIPBOARD, FORMATTING & UNDO/REDO
    // ==========================================

    _getFocusedClutterText() {
        const focused = global.stage.get_key_focus();
        if (!focused) return null;
        if (focused instanceof St.Entry) return focused.clutter_text;
        if (focused instanceof Clutter.Text) return focused;
        return null;
    }

    _handleClipboard(event) {
        const state = event.get_state();
        if (!(state & Clutter.ModifierType.CONTROL_MASK)) return Clutter.EVENT_PROPAGATE;
        if (this._renameEntry || [...this._pins.values()].some(p => p.isRenaming))
            return Clutter.EVENT_PROPAGATE;

        const ct = this._getFocusedClutterText();
        if (!ct) return Clutter.EVENT_PROPAGATE;

        const sym = event.get_key_symbol();
        const shift = Boolean(state & Clutter.ModifierType.SHIFT_MASK);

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
                ct.set_selection(0, -1);
                return Clutter.EVENT_STOP;
            case Clutter.KEY_z:
            case Clutter.KEY_Z:
                return shift ? this._redo() : this._undo();
            case Clutter.KEY_y:
            case Clutter.KEY_Y:
                return this._redo();
            default:
                return Clutter.EVENT_PROPAGATE;
        }
    }

    _clipCopy(ct) {
        const sel = ct.get_selection();
        if (sel)
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, sel);
        return Clutter.EVENT_STOP;
    }

    _clipCut(ct) {
        const sel = ct.get_selection();
        if (sel) {
            this._pushUndo();
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, sel);
            this._isMutating = true;
            ct.delete_selection();
            this._isMutating = false;
            this._syncAfterFocusedMutation(ct);
        }
        return Clutter.EVENT_STOP;
    }

    _clipPaste(ct) {
        St.Clipboard.get_default().get_text(
            St.ClipboardType.CLIPBOARD, (_cb, text) => {
                if (!text || !ct.get_parent()) return;
                this._pushUndo();
                this._isMutating = true;
                ct.delete_selection();
                const chars = [...ct.get_text()];
                const pos = cursorPos(ct);
                ct.set_text(chars.slice(0, pos).join('') + text + chars.slice(pos).join(''));
                setCaret(ct, pos + [...text].length);
                this._isMutating = false;
                this._syncAfterFocusedMutation(ct);
            });
        return Clutter.EVENT_STOP;
    }

    _toggleMark(ct, mark) {
        const chars = [...ct.get_text()];
        const cursor = cursorPos(ct);
        const bound = ct.get_selection_bound();
        const other = bound < 0 ? chars.length : bound;
        let [start, end] = [Math.min(cursor, other), Math.max(cursor, other)];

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
        const has = (count) => mark === '*' ? count % 2 === 1 : count >= n;

        if (has(run(start, 1, end)) && has(run(end - 1, -1, start - 1)) && end - start > 2 * n) {
            chars.splice(end - n, n);
            chars.splice(start, n);
            end -= 2 * n;
        } else if (has(run(start - 1, -1, -1)) && has(run(end, 1, chars.length))) {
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
        ct.set_selection(end, start);
        this._isMutating = false;
        this._syncAfterFocusedMutation(ct);
        return Clutter.EVENT_STOP;
    }

    _syncAfterFocusedMutation(ct) {
        if (ct._view?.syncAfterMutation) {
            ct._view.syncAfterMutation();
            return;
        }
        this._queueSave();
    }

    _activeTab() {
        const tabs = this._storage.getTabDefs();
        const focus = global.stage.get_key_focus();
        const id = [...this._views].find(
            ([, view]) => focus && view.actor.contains(focus))?.[0] ?? this._storage.data.activeTabId;
        return tabs.find(t => t.id === id) || tabs[0];
    }

    _pushUndo(tab = this._activeTab()) {
        if (!tab) return;
        const id = tab.id;
        const view = this._views.get(id);
        const content = this._getContent(id, tab.type);

        if (!this._undoStacks[id]) this._undoStacks[id] = [];
        const stack = this._undoStacks[id];

        let snapshot;
        if (tab.type === 'tasks') {
            const tasks = view?.getTasks ? view.getTasks() : (content.tasks ?? []);
            snapshot = { type: 'tasks', tasks: [...tasks] };
        } else {
            const ct = view?.textActor ?? this._getFocusedClutterText();
            const cursor = ct ? cursorPos(ct) : 0;
            snapshot = { type: 'text', text: content.text ?? '', cursor };
        }

        if (stack.length) {
            const prev = stack[stack.length - 1];
            if (prev.type === 'text' && snapshot.type === 'text' && prev.text === snapshot.text)
                return;
            if (prev.type === 'tasks' && snapshot.type === 'tasks' &&
                JSON.stringify(prev.tasks) === JSON.stringify(snapshot.tasks))
                return;
        }

        stack.push(snapshot);
        if (stack.length > 50) stack.shift();

        if (!this._redoStacks[id]) this._redoStacks[id] = [];
        this._redoStacks[id].length = 0;
    }

    _undo() {
        const tab = this._activeTab();
        if (!tab) return Clutter.EVENT_STOP;
        const stack = this._undoStacks[tab.id];
        if (!stack?.length) return Clutter.EVENT_STOP;
        if (!this._redoStacks[tab.id]) this._redoStacks[tab.id] = [];
        this._redoStacks[tab.id].push(this._makeSnapshot(tab));
        this._restoreSnapshot(tab, stack.pop());
        return Clutter.EVENT_STOP;
    }

    _redo() {
        const tab = this._activeTab();
        if (!tab) return Clutter.EVENT_STOP;
        const stack = this._redoStacks[tab.id];
        if (!stack?.length) return Clutter.EVENT_STOP;
        if (!this._undoStacks[tab.id]) this._undoStacks[tab.id] = [];
        this._undoStacks[tab.id].push(this._makeSnapshot(tab));
        this._restoreSnapshot(tab, stack.pop());
        return Clutter.EVENT_STOP;
    }

    _makeSnapshot(tab) {
        const view = this._views.get(tab.id);
        const content = this._getContent(tab.id, tab.type);
        if (tab.type === 'tasks') {
            const tasks = view?.getTasks ? view.getTasks() : (content.tasks ?? []);
            return { type: 'tasks', tasks: [...tasks] };
        }
        const ct = view?.textActor ?? this._getFocusedClutterText();
        return { type: 'text', text: content.text ?? '', cursor: ct ? cursorPos(ct) : 0 };
    }

    _restoreSnapshot(tab, snapshot) {
        const view = this._views.get(tab.id);
        const content = this._getContent(tab.id, tab.type);
        this._isMutating = true;
        if (snapshot.type === 'tasks') {
            if (view?.setTasks) view.setTasks(snapshot.tasks);
            else content.tasks = snapshot.tasks;
            this._queueSave();
            this._isMutating = false;
            if (view?.refreshTasks) view.refreshTasks();
            this._syncSiblings(view, content.text);
        } else {
            content.text = snapshot.text;
            this._queueSave();
            if (view?.setText) {
                view.setText(snapshot.text, true);
                const charLen = [...(view.textActor?.get_text() ?? '')].length;
                if (view.textActor)
                    setCaret(view.textActor, Math.min(snapshot.cursor, charLen));
            }
            this._isMutating = false;
            this._syncSiblings(view, snapshot.text);
        }
    }

    _syncSiblings(sourceView, text) {
        if (!sourceView?.note) return;
        for (const [id, other] of this._views) {
            if (other === sourceView || other.note !== sourceView.note) continue;
            // Clear sibling undo stack so Ctrl+Z never reverts changes from another tab
            this._clearUndo(id);
            if (other.textActor && text !== undefined)
                other.setText(text, true);
            else if (other.refreshTasks)
                other.refreshTasks();
        }
    }

    // ==========================================
    //  PANEL SIZE, DRAG & DETACHING
    // ==========================================

    _applyPanelSize(
        width = this._settings.get_int('panel-width'),
        height = this._settings.get_int('panel-height')
    ) {
        if (!height && this._floatBox) height = 300;
        this._mainBox.set_style(
            `width: ${width}px; ${height ? `height: ${height}px;` : 'min-height: 250px;'}`);
    }

    get isDragging() {
        return Boolean(this._drag);
    }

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

    _startResize(side, event) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const monitor = Main.layoutManager.findMonitorForActor(this._root) ??
            Main.layoutManager.primaryMonitor;
        const { width: w0, height: h0 } = this._mainBox;
        const float = this._floatBox;
        const [x0, y0] = float?.get_position() ?? [];

        let widthFor = (dx) => w0 + side.x * dx;
        if (!float) {
            const border = this._indicator.menu.actor.width - w0;
            const [iconX] = this._indicator.get_transformed_position();
            const iconCenter = iconX + this._indicator.width / 2;
            const leftAvail = iconCenter - monitor.x;
            const rightAvail = monitor.x + monitor.width - iconCenter;
            const total = w0 + border;
            const isCentered = total / 2 <= leftAvail && total / 2 <= rightAvail;
            const pinnedLeft = total / 2 > leftAvail;

            widthFor = (dx) => {
                if (isCentered) return w0 + 2 * side.x * dx;
                if (pinnedLeft) return side.x > 0 ? w0 + dx : w0 - dx;
                return side.x < 0 ? w0 - dx : w0 + dx;
            };
        }

        const clamp = (value, min, max) =>
            Math.round(Math.min(Math.max(value, min * scale), max) / scale);
        let size = null;
        this.startDrag(float ?? this._indicator.menu.box, event, (dx, dy) => {
            size = [
                side.x ? clamp(widthFor(dx), MIN_WIDTH, monitor.width * 0.9) : undefined,
                side.y ? clamp(h0 + side.y * dy, MIN_HEIGHT, monitor.height * 0.85) : undefined,
            ];
            this._applyPanelSize(...size);
            float?.set_position(
                side.x < 0 ? Math.round(x0 + w0 - size[0] * scale) : x0,
                side.y < 0 ? Math.round(y0 + h0 - size[1] * scale) : y0);
        }, () => {
            if (size?.[0]) this._settings.set_int('panel-width', size[0]);
            if (size?.[1]) this._settings.set_int('panel-height', size[1]);
            if (float) this._saveFloatPosition();
        });
    }

    _detach() {
        if (this._floatBox) return;
        let [x, y] = this._settings.get_value('detached-position').deepUnpack();
        if (x < 0 || y < 0) [x, y] = this._root.get_transformed_position();

        closeMenu(this._indicator.menu);
        this._menuItem.remove_child(this._root);
        this._menuItem.hide();

        this._floatBox = createFloat('quicknotes-float', (event) => this._moveFloat(event), this);
        this._floatBox.add_child(this._root);
        this._surface.setContainer(this._floatBox);
        makeResizable(this, this._floatBox, this._root, true,
            (side, event) => this._startResize(side, event));
        this._floatBox.connect('captured-event', (_a, event) => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS)
                this._lastPress = GLib.get_monotonic_time();
            return Clutter.EVENT_PROPAGATE;
        });

        const trackFullscreen = this._settings.get_boolean('hide-in-fullscreen');
        Main.layoutManager.addChrome(this._floatBox, { trackFullscreen });

        this._updateDetachedUI(true);
        this._applyOpacityAll();
        placeFloat(this._floatBox, x, y);
        this._saveFloatPosition();
        this._syncFloatVisibility();
        this._renderUI();
    }

    _moveFloat(event) {
        startMove(this, this._floatBox, event, () => this._saveFloatPosition(),
            () => this._surface.refreshGlass());
    }

    _saveFloatPosition() {
        if (!this._floatBox) return;
        this._settings.set_value('detached-position', new GLib.Variant(
            '(ii)', this._floatBox.get_position().map(Math.round)));
    }

    _attach() {
        if (!this._floatBox) return;
        this._drag?.end();
        this._surface.setContainer(this._indicator.menu.box);
        this._floatBox.remove_child(this._root);
        if (this._floatBox.get_parent())
            Main.layoutManager.removeChrome(this._floatBox);
        this._floatBox.destroy();
        this._floatBox = null;

        this._menuItem.add_child(this._root);
        this._menuItem.show();
        this._updateDetachedUI(false);
        this._indicator.menu.open();
    }

    _updateDetachedUI(detached) {
        this._settings.set_boolean('detached', detached);
        this._updateDetachedIconStyle();
        this._applyPanelSize();
    }

    _updateDetachedIconStyle() {
        if (!this._pinBtn) return;
        const detached = Boolean(this._floatBox);
        if (detached) {
            this._pinBtn.add_style_class_name('quicknotes-header-btn-active');
            this._pinBtn.set_style(`color: ${this._accentHex};`);
        } else {
            this._pinBtn.remove_style_class_name('quicknotes-header-btn-active');
            this._pinBtn.set_style('');
        }
    }

    _watchFocus() {
        const boxes = () => this._floatingBoxes();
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
    //  PINNED TABS
    // ==========================================

    _pinTab(id, event = null) {
        const pinData = this._storage.pinData;
        const data = pinData[id] ??= {
            width: Math.max(180, this._settings.get_int('panel-width') - 60),
            height: 200,
        };
        const [panelX, panelY] = this._root.get_transformed_position();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        if (event) {
            const [x, y] = event.get_coords();
            data.x = x - (data.width - 40) * scale;
            data.y = y - 10 * scale;
        } else if (data.x === undefined) {
            data.x = panelX - 40 * scale * (this._pins.size + 1);
            data.y = panelY + 40 * scale * (this._pins.size + 1);
        }
        data.pinned = true;

        closeMenu(this._indicator.menu);
        this._hiddenFloats = false;
        this._updateIndicatorDim();
        this._renderUI(false);
        const pin = this._pins.get(id);
        if (event) pin?.startMove(event);
        else pin?.save();
    }

    _unpinTab(id) {
        this._drag?.end();
        if (this._storage.pinData[id])
            this._storage.pinData[id].pinned = false;
        this._storage.savePinData();
        this._storage.data.activeTabId = id;
        this._queueSave();
        this._renderUI(this._indicator.menu.isOpen);
    }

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

    _setDropTarget(id, isOver) {
        if (isOver === (this._dropTab === id)) return;
        this._dropTab = isOver ? id : null;
        const pin = this._pins.get(id);
        if (pin) pin.box.opacity = isOver ? 90 : pin.baseOpacity;

        const actor = this._dropActor(id);
        if (actor === this._indicator) {
            if (isOver) actor.add_style_pseudo_class('active');
            else actor.remove_style_pseudo_class('active');
        } else {
            actor?._showDrop?.(isOver);
        }
    }

    _renderPins(tabDefs) {
        const pinData = this._storage.pinData;
        const trackFullscreen = this._settings.get_boolean('hide-in-fullscreen');

        for (const [id, pin] of [...this._pins]) {
            if (tabDefs.some(t => t.id === id) && pinData[id]?.pinned) continue;
            const view = this._views.get(id);
            if (view) {
                this._moveView(view, this._contentArea);
                view.applyTheme?.(this._contentArea, null);
            }
            this._pins.delete(id);
            pin.detachView();
            if (pin.box.get_parent())
                Main.layoutManager.removeChrome(pin.box);
            pin.destroy();
        }

        for (const tab of tabDefs) {
            if (!pinData[tab.id]?.pinned) continue;
            let pin = this._pins.get(tab.id);
            if (!pin) {
                pin = new PinnedNote(this, pinData[tab.id], {
                    onChanged: () => this._storage.savePinData(),
                    onUnpin: () => this._later(() => this._unpinTab(tab.id)),
                    onMove: (x, y) => this._setDropTarget(tab.id, this._isOverDrop(tab.id, x, y)),
                    onDrop: () => {
                        const isDropped = this._dropTab === tab.id;
                        this._setDropTarget(tab.id, false);
                        if (isDropped) this._later(() => this._unpinTab(tab.id));
                        return isDropped;
                    },
                    onContextMenu: (event) => this._openTabContextMenu(tab.id, event),
                    onRename: (newTitle) => this._updateTabDef(tab.id, (def) => {
                        def.title = newTitle;
                    }),
                });
                pin.content.connect('captured-event', (_a, event) =>
                    event.type() === Clutter.EventType.KEY_PRESS
                        ? this._handleClipboard(event) : Clutter.EVENT_PROPAGATE);
                this._pins.set(tab.id, pin);
                Main.layoutManager.addChrome(pin.box, { trackFullscreen });
            }
            pin.setOpacityPercent(this._effectiveTabOpacity(tab));
            const color = tab.color || '';
            const styleMode = this._effectiveTabStyle(tab);
            pin.update(tab.title, {
                color,
                styleMode,
                isLinked: Boolean(tab.file),
                fontScale: this._effectiveTabFontScale(tab),
                isDark: this._isDark,
            });

            const view = this._ensureView(tab);
            if (!view) continue;
            this._moveView(view, pin.content);
            pin.attachView(view);
            this._refreshView(tab, view);
            view.applyTheme?.(this._contentArea, pin.surfaceOverride);
        }
        this._syncFloatVisibility();
    }

    _moveView(view, parent) {
        const current = view.actor.get_parent();
        if (current === parent) return;
        current?.remove_child(view.actor);
        parent.add_child(view.actor);
    }

    // ==========================================
    //  TAB ACTIONS & CONTEXT MENU
    // ==========================================

    _addTab(tab) {
        const defs = this._storage.getTabDefs();
        const used = defs.map(t => t.color);
        const defColor = this._settings.get_string('default-tab-color') || 'auto';
        tab.id = this._storage.generateId();
        if (defColor === 'none') {
            tab.color = '';
        } else if (/^#[0-9a-f]{6}$/i.test(defColor)) {
            tab.color = defColor.toLowerCase();
        } else {
            tab.color = TAB_COLORS.find(c => !used.includes(c)) ??
                TAB_COLORS[defs.length % TAB_COLORS.length];
        }

        this._adding = false;
        this._storage.data.activeTabId = tab.id;
        this._queueSave();
        if (!tab.file) this._renamingTab = tab.id;
        this._settings.set_boolean('enable-tabs', true);
        this._storage.saveTabDefs([...defs, tab]);
    }

    _deleteTab(tabId) {
        const defs = this._storage.getTabDefs();
        if (defs.length <= 1) return;
        const next = defs.filter(t => t.id !== tabId);
        if (this._storage.data.activeTabId === tabId)
            this._storage.data.activeTabId = next[0].id;
        this._clearUndo(tabId);
        this._dropView(tabId);
        this._storage.saveTabDefs(next);
    }

    _updateTabDef(tabId, mutator) {
        const defs = this._storage.getTabDefs();
        const def = defs.find(t => t.id === tabId);
        if (!def) return;
        mutator(def);
        this._storage.saveTabDefs(defs);
    }

    async _chooseFile(create, targetTabId = null) {
        const last = this._storage.getTabDefs().map(t => t.file).filter(Boolean).pop();
        const folder = last ? GLib.path_get_dirname(expandPath(last)) : GLib.get_home_dir();
        const inMenu = !this._floatBox;
        closeMenu(this._indicator.menu);

        const result = await this._chooser.choose({ create, folder, initialName: 'Note.md' });
        if (!this._settings) return;

        if (result.fallback) {
            Main.notifyError('QuickNotes', 'Desktop file portal unavailable. Opening Preferences to link a file.');
            this.openPreferences();
            return;
        }
        if (result.error) {
            Main.notifyError('QuickNotes', result.error.message);
            return;
        }
        if (!result.path) return;

        const path = result.path;
        this._lastPress = GLib.get_monotonic_time();
        if (targetTabId) {
            this._updateTabDef(targetTabId, (def) => { def.file = path; });
        } else {
            this._addTab({
                title: GLib.path_get_basename(path).replace(/\.(md|txt)$/i, ''),
                type: 'text',
                file: path,
            });
        }
        if (inMenu && !this._floatBox)
            this._indicator.menu.open();
    }

    // ==========================================
    //  EXTERNAL FILE / FOLDER DRAG & DROP
    // ==========================================

    _findDropTarget(x, y) {
        const contains = (box) => {
            if (!box?.visible || !box.mapped) return false;
            const [bx, by] = box.get_transformed_position();
            const [bw, bh] = box.get_transformed_size();
            return x >= bx && x <= bx + bw && y >= by && y <= by + bh;
        };

        const pinEntries = [...this._pins.entries()].filter(([, p]) => contains(p.box));
        if (pinEntries.length) {
            // Pick topmost pinned note according to container child order
            pinEntries.sort(([, a], [, b]) => {
                const parent = a.box.get_parent();
                if (!parent || parent !== b.box.get_parent()) return 0;
                const children = parent.get_children();
                return children.indexOf(b.box) - children.indexOf(a.box);
            });
            const [tabId, pin] = pinEntries[0];
            return { type: 'pin', tabId, pin, box: pin.box };
        }

        const panelBox = this._floatBox && contains(this._floatBox)
            ? this._floatBox
            : (this._indicator?.menu?.isOpen && contains(this._root) ? this._root : null);
        if (panelBox) {
            const defs = this._storage.getTabDefs();
            const inPanel = defs.filter(t => !this._storage.pinData[t.id]?.pinned);
            const activeTab = inPanel.find(t => t.id === this._storage.data.activeTabId) ?? inPanel[0] ?? null;
            return { type: 'panel', tabId: activeTab?.id ?? null, pin: null, box: panelBox };
        }
        return null;
    }

    _onDropHover(target, items) {
        for (const pin of this._pins.values())
            pin.setDropHighlight(null);
        this._contentArea?.remove_style_class_name('quicknotes-drop-target');

        if (!target || (items !== null && items.length === 0))
            return;

        let iconName = 'insert-link-symbolic';
        let label = 'Drop to link…';
        if (items && items.length === 1) {
            const item = items[0];
            if (item.kind === 'text') {
                iconName = 'document-open-symbolic';
                label = `Drop “${item.displayName}”`;
            } else if (item.kind === 'folder') {
                iconName = 'folder-symbolic';
                label = `Drop folder “${item.displayName}”`;
            } else if (item.kind === 'url') {
                iconName = 'web-browser-symbolic';
                label = 'Drop web link';
            } else {
                iconName = 'insert-link-symbolic';
                label = `Drop link to “${item.displayName}”`;
            }
        } else if (items && items.length > 1) {
            iconName = 'document-open-symbolic';
            label = `Drop ${items.length} items`;
        }

        if (target.pin)
            target.pin.setDropHighlight({ iconName, label, accentHex: this._accentHex });
        else
            this._contentArea?.add_style_class_name('quicknotes-drop-target');
    }

    _isTabEmptyAndUnlinked(tab) {
        if (!tab || tab.file || tab.type === 'tasks') return false;
        const text = this._storage.getInternalContent(tab.id, 'text').text || '';
        return !text.trim();
    }

    _handleExternalDrop(target, items, x, y, shiftHeld) {
        if (!items?.length || !this._settings) return;
        const defs = this._storage.getTabDefs();
        const tab = target.tabId ? defs.find(t => t.id === target.tabId) ?? null : null;
        const rawPref = this._settings.get_string('drop-file-action') || 'ask';
        const pref = shiftHeld || !VALID_DROP_ACTIONS.includes(rawPref) ? 'ask' : rawPref;

        if (pref !== 'ask') {
            if (items.length === 1) {
                const item = items[0];
                if (item.kind === 'text') {
                    if (pref === 'beside') {
                        this._openFilesBeside(target.pin, [item]);
                        return;
                    }
                    if (pref === 'replace') {
                        if (tab) this._linkFileToTab(tab.id, item.path);
                        else this._addFilesAsPanelTabs([item]);
                        return;
                    }
                    if (pref === 'insert-link') {
                        if (tab) this._insertLinksIntoTab(tab.id, [item]);
                        else this._addFilesAsPanelTabs([item]);
                        return;
                    }
                    if (pref === 'new-tab') {
                        this._addFilesAsPanelTabs([item]);
                        return;
                    }
                } else if (item.kind === 'folder') {
                    if (pref === 'insert-link' && tab) {
                        this._insertLinksIntoTab(tab.id, [item]);
                        return;
                    }
                } else if (tab) {
                    this._insertLinksIntoTab(tab.id, [item]);
                    return;
                }
            } else {
                const textItems = items.filter(i => i.kind === 'text');
                if (pref === 'beside') {
                    if (textItems.length) this._openFilesBeside(target.pin, textItems);
                    else if (tab) this._insertLinksIntoTab(tab.id, items);
                    return;
                }
                if (pref === 'new-tab') {
                    if (textItems.length) this._addFilesAsPanelTabs(textItems);
                    else if (tab) this._insertLinksIntoTab(tab.id, items);
                    return;
                }
                if (pref === 'insert-link' && tab) {
                    this._insertLinksIntoTab(tab.id, items);
                    return;
                }
                // 'replace' cannot replace one tab with multiple files — fall through to ask
            }
        }

        // Smart empty-note shortcut in 'ask' mode (hold Shift to force the popup)
        if (!shiftHeld && items.length === 1 && items[0].kind === 'text' && this._isTabEmptyAndUnlinked(tab)) {
            this._linkFileToTab(tab.id, items[0].path);
            return;
        }

        this._showDropActionPopup(target, tab, items, x, y);
    }

    _showDropActionPopup(target, tab, items, x, y) {
        this._contextMenu?.close();
        let rememberChoice = false;
        const maybeRemember = (action) => {
            if (rememberChoice && VALID_DROP_ACTIONS.includes(action))
                this._settings.set_string('drop-file-action', action);
        };

        this._contextMenu = showPopupOverlay(x, y, ({ addHeader, addItem, addSeparator, addToggle }) => {
            if (items.length === 1) {
                const item = items[0];
                if (item.kind === 'text') {
                    const subtitle = tab?.file
                        ? `Currently linked to “${GLib.path_get_basename(tab.file)}”`
                        : (tab ? 'Current note has content (kept if unlinked)' : 'Choose how to open this file');
                    addHeader(item.displayName, subtitle, 'text-x-generic-symbolic');
                    addItem('Open beside as pinned note', () => {
                        maybeRemember('beside');
                        this._openFilesBeside(target.pin, [item]);
                    }, { iconName: 'window-new-symbolic' });
                    if (tab) {
                        addItem('Link to this note (replace)', () => {
                            maybeRemember('replace');
                            this._linkFileToTab(tab.id, item.path);
                        }, { iconName: 'insert-link-symbolic' });
                        addItem('Insert clickable link', () => {
                            maybeRemember('insert-link');
                            this._insertLinksIntoTab(tab.id, [item]);
                        }, { iconName: 'edit-paste-symbolic' });
                    }
                    addItem('Add as new panel tab', () => {
                        maybeRemember('new-tab');
                        this._addFilesAsPanelTabs([item]);
                    }, { iconName: 'tab-new-symbolic' });
                    addSeparator();
                    addToggle("Don't ask again", false, (v) => { rememberChoice = v; });
                    return;
                }

                if (item.kind === 'folder') {
                    addHeader(`${item.displayName}/`, 'Folder dropped', 'folder-symbolic');
                    if (tab) {
                        addItem('Insert clickable folder link', () => {
                            maybeRemember('insert-link');
                            this._insertLinksIntoTab(tab.id, [item]);
                        }, { iconName: 'insert-link-symbolic' });
                    }
                    addItem('New Markdown note in folder', () => {
                        this._createNoteInDroppedFolder(item.path, target, tab);
                    }, { iconName: 'document-new-symbolic' });
                    const notes = listNotesInFolder(item.path, 4);
                    if (notes.length) {
                        addSeparator();
                        const empty = this._isTabEmptyAndUnlinked(tab);
                        for (const n of notes) {
                            const label = empty
                                ? `Link “${n.displayName}”`
                                : `Open “${n.displayName}” beside`;
                            addItem(label, () => {
                                if (empty) this._linkFileToTab(tab.id, n.path);
                                else this._openFilesBeside(target.pin, [n]);
                            }, { iconName: 'text-x-generic-symbolic' });
                        }
                    }
                    addSeparator();
                    addToggle("Don't ask again", false, (v) => { rememberChoice = v; });
                    return;
                }

                // Single non-text file or URL
                addHeader(
                    item.displayName,
                    'Ctrl+Click link in note to open',
                    item.kind === 'url' ? 'web-browser-symbolic' : 'application-x-generic-symbolic');
                if (tab) {
                    addItem('Insert clickable link', () => {
                        maybeRemember('insert-link');
                        this._insertLinksIntoTab(tab.id, [item]);
                    }, { iconName: 'insert-link-symbolic' });
                    if (item.path) {
                        addItem('Insert file path', () => {
                            this._insertLinksIntoTab(tab.id, [item], true);
                        }, { iconName: 'edit-copy-symbolic' });
                    }
                }
                addSeparator();
                addToggle("Don't ask again", false, (v) => { rememberChoice = v; });
                return;
            }

            // Multiple dropped items
            const textItems = items.filter(i => i.kind === 'text');
            const folderCount = items.filter(i => i.kind === 'folder').length;
            const otherCount = items.length - textItems.length - folderCount;
            const parts = [];
            if (textItems.length) parts.push(`${textItems.length} note${textItems.length === 1 ? '' : 's'}`);
            if (folderCount) parts.push(`${folderCount} folder${folderCount === 1 ? '' : 's'}`);
            if (otherCount) parts.push(`${otherCount} file${otherCount === 1 ? '' : 's'}`);
            addHeader(`${items.length} items dropped`, parts.join(', '), 'document-open-symbolic');

            if (textItems.length) {
                const count = Math.min(textItems.length, 6);
                addItem(`Open ${count} note${count === 1 ? '' : 's'} beside as pinned`, () => {
                    maybeRemember('beside');
                    this._openFilesBeside(target.pin, textItems);
                }, { iconName: 'window-new-symbolic' });
                addItem(`Add ${count} note${count === 1 ? '' : 's'} as panel tabs`, () => {
                    maybeRemember('new-tab');
                    this._addFilesAsPanelTabs(textItems);
                }, { iconName: 'tab-new-symbolic' });
            }
            if (tab) {
                addItem(`Insert clickable links to all ${items.length} items`, () => {
                    maybeRemember('insert-link');
                    this._insertLinksIntoTab(tab.id, items);
                }, { iconName: 'insert-link-symbolic' });
            }
            addSeparator();
            addToggle("Don't ask again", false, (v) => { rememberChoice = v; });
        });
    }

    _linkFileToTab(tabId, path) {
        const stripExt = (p) => GLib.path_get_basename(p).replace(/\.(md|markdown|txt)$/i, '');
        this._updateTabDef(tabId, (def) => {
            const prevTitle = (def.title || '').trim();
            const isGeneric = !prevTitle || prevTitle === 'Notes' || prevTitle === 'Tasks' ||
                /^Note\s*\d*$/i.test(prevTitle);
            const matchesPrevFile = def.file && prevTitle === stripExt(def.file);
            def.file = path;
            if (isGeneric || matchesPrevFile)
                def.title = stripExt(path);
        });
    }

    _createLinkedTabsBatch(items, { pin = false, geometries = [] } = {}) {
        if (!items.length) return [];
        const defs = this._storage.getTabDefs();
        const used = defs.map(t => t.color);
        const defColor = this._settings.get_string('default-tab-color') || 'auto';
        const created = [];

        items.forEach((item, idx) => {
            const id = this._storage.generateId();
            let color;
            if (defColor === 'none') {
                color = '';
            } else if (/^#[0-9a-f]{6}$/i.test(defColor)) {
                color = defColor.toLowerCase();
            } else {
                color = TAB_COLORS.find(c => !used.includes(c)) ??
                    TAB_COLORS[(defs.length + idx) % TAB_COLORS.length];
            }
            used.push(color);
            const tab = {
                id,
                title: GLib.path_get_basename(item.path).replace(/\.(md|markdown|txt)$/i, ''),
                type: 'text',
                file: item.path,
                color,
            };
            created.push(tab);
            if (pin && geometries[idx])
                this._storage.pinData[id] = { ...geometries[idx], pinned: true };
        });

        this._adding = false;
        if (pin) {
            this._hiddenFloats = false;
            this._updateIndicatorDim();
            this._storage.savePinData();
        } else {
            this._storage.data.activeTabId = created[0].id;
            this._queueSave();
        }
        this._settings.set_boolean('enable-tabs', true);
        this._storage.saveTabDefs([...defs, ...created]);
        return created.map(t => t.id);
    }

    _openFilesBeside(anchorPin, textItems) {
        const items = textItems.slice(0, 6);
        if (!items.length) return;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const w = anchorPin ? anchorPin.geometry.width : Math.max(180, this._settings.get_int('panel-width') - 60);
        const h = anchorPin ? anchorPin.geometry.height : 200;
        const anchorBox = anchorPin?.box ?? this._floatBox ?? this._root;
        const [ax, ay] = anchorBox.get_transformed_position();
        const [aw, ah] = anchorBox.get_transformed_size();
        const wa = safeWorkAreaForPoint(ax + aw / 2, ay + ah / 2);
        const pw = Math.round(w * scale);
        const ph = Math.round(h * scale);
        const gap = Math.round(12 * scale);

        let baseX, baseY;
        if (ax + aw + gap + pw <= wa.x + wa.width) {
            baseX = ax + aw + gap;
            baseY = ay;
        } else if (ax - gap - pw >= wa.x) {
            baseX = ax - gap - pw;
            baseY = ay;
        } else if (ay + ah + gap + ph <= wa.y + wa.height) {
            baseX = ax;
            baseY = ay + ah + gap;
        } else {
            baseX = ax + Math.round(24 * scale);
            baseY = ay + Math.round(24 * scale);
        }

        const step = Math.round(24 * scale);
        const geometries = items.map((_, idx) => ({
            width: w,
            height: h,
            x: Math.round(Math.max(wa.x, Math.min(baseX + step * idx, wa.x + wa.width - pw))),
            y: Math.round(Math.max(wa.y, Math.min(baseY + step * idx, wa.y + wa.height - ph))),
        }));
        this._createLinkedTabsBatch(items, { pin: true, geometries });
    }

    _addFilesAsPanelTabs(textItems) {
        const items = textItems.slice(0, 6);
        if (!items.length) return;
        this._createLinkedTabsBatch(items, { pin: false });
    }

    _insertLinksIntoTab(tabId, items, asPath = false) {
        const defs = this._storage.getTabDefs();
        const tab = defs.find(t => t.id === tabId);
        if (!tab || !items?.length) return;
        const view = this._views.get(tabId);

        if (tab.type === 'tasks') {
            this._pushUndo(tab);
            const entries = items.map(item =>
                asPath ? formatFilePaths([item]) : formatMarkdownLinks([item])).filter(Boolean);
            const current = view?.getTasks
                ? [...view.getTasks()]
                : [...(this._getContent(tabId, 'tasks').tasks ?? [])];
            current.push(...entries);
            if (view?.setTasks) view.setTasks(current);
            else this._getContent(tabId, 'tasks').tasks = current;
            this._queueSave();
            view?.refreshTasks?.();
            this._syncSiblings(view, view?.note?.text);
            return;
        }

        const snippet = asPath ? formatFilePaths(items) : formatMarkdownLinks(items);
        if (!snippet) return;
        const ct = view?.textActor;
        if (ct && !view.dropped) {
            this._pushUndo(tab);
            const prev = ct.get_text() || '';
            const focused = ct.has_key_focus?.() || global.stage.get_key_focus() === ct;
            let next, caret;
            if (focused) {
                const chars = [...prev];
                const pos = cursorPos(ct);
                next = chars.slice(0, pos).join('') + snippet + chars.slice(pos).join('');
                caret = pos + [...snippet].length;
            } else {
                const sep = !prev || prev.endsWith('\n') ? '' : '\n';
                next = `${prev}${sep}${snippet}`;
                caret = [...next].length;
            }
            this._isMutating = true;
            ct.set_text(next);
            setCaret(ct, caret);
            this._isMutating = false;
            view.syncAfterMutation();
            return;
        }

        const content = this._getContent(tabId, 'text');
        if (view?.note && !view.note.ready) {
            Main.notifyError('QuickNotes', 'Linked note is still loading. Try again in a moment.');
            return;
        }
        this._pushUndo(tab);
        const prev = content.text || '';
        const sep = !prev || prev.endsWith('\n') ? '' : '\n';
        content.text = `${prev}${sep}${snippet}`;
        this._queueSave();
    }

    _createNoteInDroppedFolder(dirPath, target, tab) {
        try {
            const created = createUniqueNoteInFolder(dirPath);
            if (this._isTabEmptyAndUnlinked(tab))
                this._linkFileToTab(tab.id, created.path);
            else if (target.pin)
                this._openFilesBeside(target.pin, [created]);
            else
                this._addFilesAsPanelTabs([created]);
        } catch (e) {
            Main.notifyError('QuickNotes', `Could not create note in folder: ${e.message}`);
        }
    }

    _recordRecentColor(hex) {
        const lower = (hex || '').toLowerCase();
        if (!/^#[0-9a-f]{6}$/.test(lower) || COLOR_PRESETS.includes(lower))
            return;
        const prev = this._settings.get_strv('recent-colors')
            .map(c => c.toLowerCase())
            .filter(c => c !== lower);
        this._settings.set_strv('recent-colors', [lower, ...prev].slice(0, 7));
    }

    _openTabContextMenu(tabOrId, event) {
        this._contextMenu?.close();
        const tabId = typeof tabOrId === 'string' ? tabOrId : tabOrId?.id;
        const defs = this._storage.getTabDefs();
        // Always read the latest definition so opacity/color/file are never stale
        const tab = defs.find(t => t.id === tabId);
        if (!tab) return;

        const [x, y] = event.get_coords();
        const isPinned = Boolean(this._storage.pinData[tab.id]?.pinned);
        let confirmDelete = false;
        let liveColor = tab.color || '';
        let liveStyle = VALID_PINNED_STYLES.includes(tab.style) ? tab.style : null;
        let liveFontScale = typeof tab.fontScale === 'number' ? tab.fontScale : null;
        const globalStyle = VALID_PINNED_STYLES.includes(this._settings.get_string('pinned-style'))
            ? this._settings.get_string('pinned-style') : 'subtle';

        const applyPinLive = () => {
            const pin = this._pins.get(tab.id);
            if (!pin) {
                if (this._shownTab?.id !== tab.id) return;
                this._updateSurface(tab, {
                    color: liveColor,
                    style: liveStyle ?? globalStyle,
                    fontScale: liveFontScale,
                });
                this._views.get(tab.id)?.applyTheme?.(this._contentArea, this._surface.surfaceOverride);
                return;
            }
            pin.update(tab.title, {
                color: liveColor,
                styleMode: liveStyle ?? globalStyle,
                isLinked: Boolean(tab.file),
                fontScale: liveFontScale ?? this._settings.get_int('font-scale'),
                isDark: this._isDark,
            });
            this._views.get(tab.id)?.applyTheme?.(this._contentArea, pin.surfaceOverride);
        };

        this._contextMenu = showPopupOverlay(x, y, ({ addItem, addSeparator, addColorRow, addOpacityRow, addStyleRow, addFontSizeRow }) => {
            addItem('Rename', () => {
                if (isPinned) {
                    this._pins.get(tab.id)?.startRename();
                } else {
                    this._renamingTab = tab.id;
                    this._renderUI();
                }
            }, { iconName: 'document-edit-symbolic' });

            const previewColor = (hex) => {
                liveColor = hex || '';
                applyPinLive();
                this._tabBar.get_children().find(c => c._tabId === tab.id)?._previewColor?.(liveColor);
            };
            const commitColor = (color) => {
                liveColor = color || '';
                this._updateTabDef(tab.id, (def) => { def.color = liveColor; });
            };
            addColorRow(tab.color, {
                recentColors: this._settings.get_strv('recent-colors'),
                onPreview: previewColor,
                onCommit: commitColor,
                onSaveRecent: (hex) => this._recordRecentColor(hex),
                onClearRecents: () => this._settings.set_strv('recent-colors', []),
            });

            addOpacityRow(
                typeof tab.opacity === 'number' ? tab.opacity : null,
                this._settings.get_int('pinned-opacity'),
                this._accentHex,
                (previewOpacity) => {
                    const effective = previewOpacity ?? this._settings.get_int('pinned-opacity');
                    this._pins.get(tab.id)?.setOpacityPercent(effective);
                },
                (nextOpacity) => {
                    this._updateTabDef(tab.id, (def) => {
                        if (nextOpacity === null) delete def.opacity;
                        else def.opacity = nextOpacity;
                    });
                });

            addStyleRow(liveStyle, globalStyle, this._accentHex, (nextStyle) => {
                liveStyle = nextStyle;
                applyPinLive();
                this._updateTabDef(tab.id, (def) => {
                    if (!nextStyle) delete def.style;
                    else def.style = nextStyle;
                });
            });

            if (tab.type !== 'tasks') {
                addFontSizeRow(
                    typeof tab.fontScale === 'number' ? tab.fontScale : null,
                    this._settings.get_int('font-scale'),
                    (previewScale) => {
                        liveFontScale = previewScale;
                        const effective = previewScale ?? this._settings.get_int('font-scale');
                        this._views.get(tab.id)?.applyFontScale?.(effective);
                        (this._pins.get(tab.id) ?? this._surface).setFontScale(effective);
                    },
                    (nextScale) => {
                        liveFontScale = nextScale;
                        this._updateTabDef(tab.id, (def) => {
                            if (nextScale === null) delete def.fontScale;
                            else def.fontScale = nextScale;
                        });
                    });
            }

            addSeparator();

            addItem(isPinned ? 'Return to panel' : 'Pin floating', () => {
                this._later(() => {
                    if (isPinned) this._unpinTab(tab.id);
                    else this._pinTab(tab.id);
                });
            }, { iconName: 'view-pin-symbolic' });

            if (tab.file) {
                const expanded = expandPath(tab.file);
                addItem('Open in default app', () => {
                    try {
                        Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(expanded).get_uri(), null);
                    } catch (e) {
                        Main.notifyError('QuickNotes', e.message);
                    }
                }, { iconName: 'external-link-symbolic' });
                addItem('Open containing folder', () => {
                    try {
                        const dir = GLib.path_get_dirname(expanded);
                        Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(dir).get_uri(), null);
                    } catch (e) {
                        Main.notifyError('QuickNotes', e.message);
                    }
                }, { iconName: 'folder-open-symbolic' });
                addItem('Unlink file', () => {
                    this._updateTabDef(tab.id, (def) => { delete def.file; });
                }, { iconName: 'edit-clear-symbolic' });
            } else {
                addItem('Link local file…', () => {
                    this._later(() => this._chooseFile(false, tab.id));
                }, { iconName: 'document-open-symbolic' });
            }

            if (defs.length > 1) {
                addSeparator();
                addItem('Delete tab', (btn) => {
                    if (!confirmDelete) {
                        confirmDelete = true;
                        const label = btn.child.get_last_child();
                        if (label) label.text = 'Click again to delete';
                        return true;
                    }
                    this._deleteTab(tab.id);
                    return false;
                }, { danger: true, iconName: 'user-trash-symbolic', keepOpen: true });
            }
        });
    }

    _showSectionMenu(anchorBtn, sections, activeIdx, onSelect) {
        this._contextMenu?.close();
        const [x, y] = anchorBtn.get_transformed_position();
        const [, h] = anchorBtn.get_transformed_size();

        this._contextMenu = showPopupOverlay(x, y + h + 4, ({ addItem }) => {
            const maxVisible = 14;
            const start = Math.max(0, Math.min(activeIdx - Math.floor(maxVisible / 2),
                Math.max(0, sections.length - maxVisible)));
            const end = Math.min(sections.length, start + maxVisible);
            for (let i = start; i < end; i++) {
                addItem(`${i + 1}. ${sections[i].title}`, () => onSelect(i), {
                    active: i === activeIdx,
                });
            }
        });
    }

    // ==========================================
    //  UI RENDERING (in-place tab updates)
    // ==========================================

    _renderUI(takeFocus = true) {
        const focus = global.stage.get_key_focus();
        const mayFocus = takeFocus && (this._floatBox
            ? Boolean(focus && this._floatBox.contains(focus)) ||
                GLib.get_monotonic_time() - this._lastPress < 1000000
            : this._indicator.menu.isOpen);

        this._addView?.destroy();
        this._addView = null;

        const useTabs = this._settings.get_boolean('enable-tabs');
        const tabDefs = this._storage.getTabDefs();
        this._syncLinkedNotes(tabDefs);
        const pinData = this._storage.pinData;
        const isPinned = (tab) => Boolean(pinData[tab.id]?.pinned);
        const inPanel = tabDefs.filter(t => !isPinned(t));
        const active = inPanel.find(t => t.id === this._storage.data.activeTabId) ?? inPanel[0];

        const showBar = useTabs || inPanel.length < tabDefs.length;
        this._tabScroll.visible = showBar;

        if (showBar) {
            const minWidth = this._settings.get_int('tab-min-width');
            const showTabPins = this._settings.get_boolean('show-tab-pins');
            const structureKey = JSON.stringify({
                minWidth,
                showTabPins,
                renaming: this._renamingTab,
                tabs: tabDefs.map(t => [t.id, t.title, t.color, t.type, Boolean(t.file), isPinned(t)]),
            });

            if (structureKey !== this._lastTabStructureKey || (showTabPins && this._tabBar.get_n_children() > 0)) {
                this._lastTabStructureKey = structureKey;
                this._renameEntry = null;
                this._tabBar.destroy_all_children();

                for (const tab of tabDefs) {
                    let child;
                    if (isPinned(tab)) {
                        child = buildPinnedChip(tab, {
                            pinGicon: this.pinGicon,
                            onUnpin: (id) => this._later(() => this._unpinTab(id)),
                            onContextMenu: (t, ev) => this._openTabContextMenu(t.id, ev),
                        });
                    } else if (tab.id === this._renamingTab) {
                        child = this._renameEntry = buildRenameEntry(
                            tab,
                            () => Boolean(this._floatBox) || this._indicator.menu.isOpen,
                            (save, title) => this._finishRename(tab.id, save, title));
                    } else {
                        child = buildTabButton(tab, tab === active, {
                            minWidth,
                            showTabPins,
                            pinGicon: this.pinGicon,
                            headerBar: this._headerBar,
                            tabBar: this._tabBar,
                            onPin: (id) => this._later(() => this._pinTab(id)),
                            onPinDrag: (id, ev) => this._pinTab(id, ev),
                            onReorder: (order) => this._later(() => {
                                const sorted = this._storage.getTabDefs().sort(
                                    (a, b) => order.indexOf(a.id) - order.indexOf(b.id));
                                this._storage.saveTabDefs(sorted);
                            }),
                            onContextMenu: (t, ev) => this._openTabContextMenu(t.id, ev),
                            onClick: (t, wasActive) => this._onTabClick(t, wasActive),
                        });
                    }
                    this._tabBar.add_child(child);
                }
            } else {
                // Fast path: update active styles in place without recreating actors
                for (const child of this._tabBar.get_children())
                    child._updateActive?.(child._tabId === active?.id);
            }
        } else {
            this._lastTabStructureKey = null;
            this._renameEntry = null;
            this._tabBar.destroy_all_children();
        }

        this._updateSurface(active ?? null);

        // Drop stale views for removed/changed tabs
        for (const [id, view] of [...this._views]) {
            const tab = tabDefs.find(t => t.id === id);
            if (view.type !== tab?.type || view.note !== this._linkedNotes.get(id))
                this._dropView(id);
        }

        this._renderPins(tabDefs);
        this._applyFontScaleAll();

        if (this._adding) {
            this._showView(null, null);
            this._addView = buildAddView({
                onOpenFile: () => this._chooseFile(false),
                onCreateFile: () => this._chooseFile(true),
                onQuickNote: () => this._addTab({ title: 'Notes', type: 'text' }),
                onTasks: () => this._addTab({ title: 'Tasks', type: 'tasks' }),
                onClose: () => {
                    this._adding = false;
                    this._renderUI();
                },
            });
            this._contentArea.add_child(this._addView);
        } else if (!active) {
            this._showView(null, null);
            this._addView = new St.Label({
                text: 'All tabs are pinned. Click a pin above to bring one back.',
                style_class: 'quicknotes-empty-label',
                x_expand: true,
            });
            this._addView.clutter_text.line_wrap = true;
            this._addView.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            this._addView.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            this._contentArea.add_child(this._addView);
        } else {
            this._showView(active, this._ensureView(active));
        }

        if (active && active.id !== this._shownTabId) {
            this._shownTabId = active.id;
            this._later(() => this._scrollToTab(active.id), 50);
        }

        if (mayFocus) this._scheduleFocus();
    }

    _onTabClick(tab, wasActive) {
        const now = GLib.get_monotonic_time();
        const last = this._lastTabClick;
        this._lastTabClick = { id: tab.id, time: now };
        if (last?.id === tab.id && now - last.time < 400000) {
            this._lastTabClick = null;
            this._renamingTab = tab.id;
        } else if (wasActive && !this._adding) {
            return;
        }
        this._adding = false;
        this._storage.data.activeTabId = tab.id;
        this._queueSave();
        this._renderUI();
    }

    _finishRename(tabId, save, title) {
        this._renameEntry = null;
        this._renamingTab = null;
        this._later(() => {
            const defs = this._storage.getTabDefs();
            const def = defs.find(t => t.id === tabId);
            if (save && title && def && title !== def.title) {
                def.title = title;
                this._storage.saveTabDefs(defs);
            } else {
                this._renderUI();
            }
        });
    }

    _scrollToTab(id) {
        const btn = this._tabBar.get_children().find(child => child._tabId === id);
        if (!btn) return;
        const { x1, x2 } = btn.get_allocation_box();
        const { h } = getScrollAdjustments(this._tabScroll);
        if (!h) return;
        if (x1 < h.value) h.value = x1;
        else if (x2 > h.value + h.page_size) h.value = x2 - h.page_size;
    }

    _ensureView(tab) {
        const existing = this._views.get(tab.id);
        if (existing) return existing;
        const note = this._linkedNotes.get(tab.id);
        if (note && !note.ready && !note.error) {
            this._loadNote(note);
            return null;
        }
        return this._createView(tab, note);
    }

    _createView(tab, note) {
        const view = {
            type: tab.type,
            note: note ?? null,
            actor: verticalBox({ x_expand: true, y_expand: true }),
            bar: null,
            textActor: null,
            focusTarget: null,
        };
        this._views.set(tab.id, view);
        this._contentArea.add_child(view.actor);

        if (note) {
            view.bar = verticalBox({ style_class: 'quicknotes-linked-bar', x_expand: true });
            view.actor.add_child(view.bar);
        }

        const ctx = this._viewContext();
        if (!note || note.ready) {
            if (tab.type === 'tasks')
                buildTasksView(tab, view, ctx);
            else
                buildEditorView(tab, view, ctx);
        }

        return view;
    }

    _viewContext() {
        return {
            getContent: (id, type) => this._getContent(id, type),
            getInternalContent: (id, type) => this._storage.getInternalContent(id, type),
            getPanelWidth: () => this._settings.get_int('panel-width'),
            getFontScale: (tabId) => {
                const tab = this._storage.getTabDefs().find(t => t.id === tabId);
                return this._effectiveTabFontScale(tab);
            },
            getAccentHex: () => this._accentHex,
            isDark: () => this._isDark,
            getThemeWidget: () => this._contentArea,
            adjustFontScale: (tabId, delta) => this._adjustTabFontScale(tabId, delta),
            resetFontScale: (tabId) => this._resetTabFontScale(tabId),
            isMutating: () => this._isMutating,
            setMutating: (v) => { this._isMutating = v; },
            queueSave: () => this._queueSave(),
            pushUndo: (tab) => this._pushUndo(tab),
            handleClipboard: (ev) => this._handleClipboard(ev),
            isIMEPopupVisible: () => this._isIMEPopupVisible(),
            raiseIMEPopup: () => this._raiseIMEPopup(),
            startDrag: (actor, ev, onMove, onEnd) => this.startDrag(actor, ev, onMove, onEnd),
            syncSiblings: (view, text) => this._syncSiblings(view, text),
            isFloating: (view) => Boolean(this._floatBox ||
                [...this._pins.values()].some(p => p.content.contains(view.actor))),
            showSectionMenu: (btn, secs, idx, onSel) => this._showSectionMenu(btn, secs, idx, onSel),
        };
    }

    _showView(tab, view) {
        for (const [id, other] of this._views)
            other.actor.visible = other === view || this._pins.has(id);
        this._view = view;
        this._surface.attachView(view);
        if (view) {
            if (tab && !this._pins.has(tab.id))
                view.applyTheme?.(this._contentArea, this._surface.surfaceOverride);
            this._refreshView(tab, view);
        }
    }

    _refreshView(tab, view) {
        view.actor.show();
        this._refreshLinkedBar(view);
        if (view.textActor)
            view.setText(this._getContent(tab.id, 'text').text, true);
    }

    _dropView(id) {
        const view = this._views.get(id);
        if (!view) return;
        this._pins.get(id)?.detachView();
        this._views.delete(id);
        if (this._view === view) {
            this._surface.detachView();
            this._view = null;
        }
        view.dropped = true;
        view.cleanupTimers?.();
        view.actor.destroy();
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
}
