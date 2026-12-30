import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    contrastTextForHex,
    hexToRgb,
    hexToRgba,
    safeWorkAreaForPoint,
    verticalBox,
} from './compat.js';

export const COLOR_PRESETS = [
    '#3584e4', '#2ec27e', '#e66100', '#9141ac', '#e01b24', '#2190a4',
];

export const TAB_COLORS = [
    ...COLOR_PRESETS, '#c64600', '#c88800',
];

const MAX_TAB_LABEL_CHARS = 22;

function formatTabLabel(title) {
    const chars = [...(title || '')];
    return chars.length > MAX_TAB_LABEL_CHARS
        ? `${chars.slice(0, MAX_TAB_LABEL_CHARS - 1).join('')}…`
        : (title || '');
}

/**
 * Build a high-contrast tab button compatible with light & dark shell themes.
 * Active tabs use tab color + WCAG-contrasted foreground.
 * Inactive tabs inherit theme text with a small colored dot + optional file icon.
 */
export function buildTabButton(tab, isActive, opts) {
    let color = tab.color || '';
    let hasColor = Boolean(color);
    const content = new St.BoxLayout({
        style_class: 'quicknotes-tab-content',
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    });

    const dot = new St.Widget({
        style_class: 'quicknotes-tab-dot',
        style: hasColor ? `background-color: ${color};` : '',
        visible: !isActive && hasColor,
        y_align: Clutter.ActorAlign.CENTER,
    });
    content.add_child(dot);

    if (tab.file) {
        const fileIcon = new St.Icon({
            icon_name: 'text-x-generic-symbolic',
            icon_size: 11,
            style_class: 'quicknotes-tab-link-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        content.add_child(fileIcon);
    }

    // No ellipsize: let tabs keep readable width inside the horizontally scrollable bar
    const label = new St.Label({
        text: formatTabLabel(tab.title),
        x_expand: true,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    });
    content.add_child(label);

    const hasPin = isActive && opts.showTabPins;
    if (hasPin) {
        const pin = new St.Button({
            style_class: 'quicknotes-tab-pin-btn',
            accessible_name: 'Pin this tab',
            child: new St.Icon({ gicon: opts.pinGicon, icon_size: 11 }),
            y_align: Clutter.ActorAlign.CENTER,
        });
        pin.connect('clicked', () => opts.onPin(tab.id));
        content.add_child(pin);
    }

    const btn = new St.Button({
        style_class: 'quicknotes-tab',
        accessible_name: tab.title,
        child: content,
        style: `min-width: ${opts.minWidth}px;`,
    });
    btn._tabId = tab.id;
    btn._isActive = isActive;

    const applyActiveVisual = (active) => {
        btn._isActive = active;
        dot.visible = !active && hasColor;
        if (active) {
            if (hasColor) {
                btn.remove_style_class_name('quicknotes-tab-active-neutral');
                btn.add_style_class_name('quicknotes-tab-active');
                btn.set_style(
                    `min-width: ${opts.minWidth}px; background-color: ${color}; color: ${contrastTextForHex(color)};`);
            } else {
                btn.remove_style_class_name('quicknotes-tab-active');
                btn.add_style_class_name('quicknotes-tab-active-neutral');
                btn.set_style(`min-width: ${opts.minWidth}px;`);
            }
        } else {
            btn.remove_style_class_name('quicknotes-tab-active');
            btn.remove_style_class_name('quicknotes-tab-active-neutral');
            btn.set_style(`min-width: ${opts.minWidth}px;`);
        }
    };
    applyActiveVisual(isActive);

    btn._updateActive = applyActiveVisual;
    btn._previewColor = (nextHex) => {
        color = nextHex || '';
        hasColor = Boolean(color);
        dot.set_style(hasColor ? `background-color: ${color};` : '');
        applyActiveVisual(btn._isActive);
    };

    // Drag to reorder horizontally or drag outside the header bar to pin
    let pressX = null;
    let dragged = false;
    btn.connect('button-press-event', (_a, event) => {
        if (event.get_button() === 3) {
            opts.onContextMenu(tab, event, btn);
            return Clutter.EVENT_STOP;
        }
        if (event.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
        pressX = event.get_coords()[0];
        dragged = false;
        return Clutter.EVENT_PROPAGATE;
    });
    btn.connect('motion-event', (_a, event) => {
        if (pressX === null) return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        const headerBar = opts.headerBar;
        const top = headerBar.get_transformed_position()[1];
        const margin = headerBar.height;
        if (y < top - margin || y > top + 2 * margin) {
            pressX = null;
            dragged = true;
            opts.onPinDrag(tab.id, event);
            return Clutter.EVENT_STOP;
        }
        if (!dragged && Math.abs(x - pressX) < 8) return Clutter.EVENT_PROPAGATE;
        dragged = true;

        const tabBar = opts.tabBar;
        const siblings = tabBar.get_children();
        const index = siblings.indexOf(btn);
        let edge = tabBar.get_transformed_position()[0];
        const centres = siblings.map(child => {
            const c = edge + child.width / 2;
            edge += child.width;
            return c;
        });
        if (index > 0 && x < centres[index - 1])
            tabBar.set_child_at_index(btn, index - 1);
        else if (index < siblings.length - 1 && x > centres[index + 1])
            tabBar.set_child_at_index(btn, index + 1);
        return Clutter.EVENT_STOP;
    });
    btn.connect('button-release-event', () => {
        if (pressX === null) return Clutter.EVENT_PROPAGATE;
        pressX = null;
        if (!dragged) return Clutter.EVENT_PROPAGATE;
        const order = opts.tabBar.get_children().map(child => child._tabId);
        opts.onReorder(order);
        return Clutter.EVENT_PROPAGATE;
    });

    btn.connect('clicked', () => {
        if (dragged) return;
        opts.onClick(tab, btn._isActive);
    });

    return btn;
}

/** Compact chip displayed in the panel bar for a tab currently pinned floating. */
export function buildPinnedChip(tab, opts) {
    let color = tab.color || '';
    let hasColor = Boolean(color);
    const box = new St.BoxLayout({ y_align: Clutter.ActorAlign.CENTER });
    box.add_child(new St.Icon({ gicon: opts.pinGicon, icon_size: 12 }));
    const name = new St.Label({
        text: tab.title,
        visible: false,
        style: 'padding-left: 4px;',
        y_align: Clutter.ActorAlign.CENTER,
    });
    box.add_child(name);

    const chip = new St.Button({
        style_class: 'quicknotes-pinned-chip',
        accessible_name: `Return ${tab.title} to panel`,
        child: box,
    });
    chip._tabId = tab.id;
    let isDrop = false;
    const restyle = () => {
        name.visible = chip.hover || isDrop;
        if (isDrop) {
            chip.add_style_class_name('quicknotes-pinned-chip-drop');
            chip.set_style(hasColor
                ? `border: 1px solid #fff; background-color: ${color}; color: ${contrastTextForHex(color)};`
                : 'border: 1px solid #fff; background-color: rgba(128,128,128,0.55);');
        } else {
            chip.remove_style_class_name('quicknotes-pinned-chip-drop');
            chip.set_style(hasColor
                ? `border: 1px solid ${hexToRgba(color, 0.5)}; color: ${color};`
                : 'border: 1px solid rgba(128,128,128,0.45);');
        }
    };
    chip._showDrop = (value) => {
        isDrop = value;
        restyle();
    };
    chip._previewColor = (nextHex) => {
        color = nextHex || '';
        hasColor = Boolean(color);
        restyle();
    };
    const hoverId = chip.connect('notify::hover', restyle);
    restyle();
    chip.connect('destroy', () => chip.disconnect(hoverId));
    chip.connect('button-press-event', (_a, event) => {
        if (event.get_button() === 3) {
            opts.onContextMenu(tab, event, chip);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    });
    chip.connect('clicked', () => opts.onUnpin(tab.id));
    return chip;
}

export function buildRenameEntry(tab, isFloatingOrOpen, onFinish) {
    const entry = new St.Entry({
        style_class: 'quicknotes-rename-entry',
        text: tab.title,
        can_focus: true,
    });
    entry._tabId = tab.id;
    let done = false;
    const finish = (save) => {
        if (done) return;
        done = true;
        onFinish(save, entry.get_text().trim(), entry);
    };
    entry.clutter_text.connect('activate', () => finish(true));
    entry.clutter_text.connect('key-focus-in', () =>
        entry.clutter_text.set_selection(0, -1));
    entry.clutter_text.connect('key-focus-out', () =>
        finish(isFloatingOrOpen()));
    entry.clutter_text.connect('key-press-event', (_a, event) => {
        if (event.get_key_symbol() !== Clutter.KEY_Escape)
            return Clutter.EVENT_PROPAGATE;
        finish(false);
        return Clutter.EVENT_STOP;
    });
    return entry;
}

/** Redesigned `+` Add View with native full-width rows, icons, and subtitles. */
export function buildAddView(callbacks) {
    const box = verticalBox({
        style_class: 'quicknotes-add-view',
        x_expand: true,
        reactive: true,
    });
    const addRow = (iconName, title, subtitle, onClick) => {
        const row = new St.BoxLayout({
            style_class: 'quicknotes-add-row-box',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        row.add_child(new St.Icon({
            icon_name: iconName,
            icon_size: 18,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const labels = verticalBox({ x_expand: true });
        labels.add_child(new St.Label({
            text: title,
            style_class: 'quicknotes-add-title',
        }));
        labels.add_child(new St.Label({
            text: subtitle,
            style_class: 'quicknotes-add-subtitle',
        }));
        row.add_child(labels);

        const btn = new St.Button({
            style_class: 'quicknotes-add-row',
            accessible_name: title,
            x_expand: true,
            child: row,
        });
        btn.connect('clicked', onClick);
        box.add_child(btn);
    };

    addRow('document-open-symbolic', 'Link local note…',
        'Edit an existing .md or .txt file', callbacks.onOpenFile);
    addRow('document-new-symbolic', 'New local note…',
        'Create a file and link it to a tab', callbacks.onCreateFile);
    addRow('document-edit-symbolic', 'Quick note',
        'Markdown note stored inside QuickNotes', callbacks.onQuickNote);
    addRow('checkbox-checked-symbolic', 'Task list',
        'Checklist (can also link a .md file)', callbacks.onTasks);

    box.connect('key-press-event', (_a, event) => {
        if (event.get_key_symbol() === Clutter.KEY_Escape) {
            callbacks.onClose();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    });
    return box;
}

// ── Color conversion helpers (HSV ↔ RGB ↔ #rrggbb) ──

function rgbToHsv(r, g, b) {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
        if (max === rn) h = ((gn - bn) / d) % 6;
        else if (max === gn) h = (bn - rn) / d + 2;
        else h = (rn - gn) / d + 4;
        h *= 60;
        if (h < 0) h += 360;
    }
    const s = max === 0 ? 0 : d / max;
    return [h, s, max];
}

function hsvToRgb(h, s, v) {
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    let r = 0, g = 0, b = 0;
    if (h < 60) [r, g, b] = [c, x, 0];
    else if (h < 120) [r, g, b] = [x, c, 0];
    else if (h < 180) [r, g, b] = [0, c, x];
    else if (h < 240) [r, g, b] = [0, x, c];
    else if (h < 300) [r, g, b] = [x, 0, c];
    else [r, g, b] = [c, 0, x];
    return [
        Math.round((r + m) * 255),
        Math.round((g + m) * 255),
        Math.round((b + m) * 255),
    ];
}

function hsvToHex(h, s, v) {
    const [r, g, b] = hsvToRgb(h, s, v);
    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

function attachAreaDrag(area, onPick, cleanupFns, onEnd = null) {
    let activeGrab = null;
    let capId = 0;

    const stopDrag = () => {
        if (capId) {
            area.disconnect(capId);
            capId = 0;
        }
        if (activeGrab) {
            activeGrab.dismiss();
            activeGrab = null;
        }
    };
    cleanupFns.push(stopDrag);

    const updateFromCoords = (stageX, stageY) => {
        const [ok, lx, ly] = area.transform_stage_point(stageX, stageY);
        if (!ok) return;
        const nx = Math.max(0, Math.min(1, lx / area.width));
        const ny = Math.max(0, Math.min(1, ly / area.height));
        onPick(nx, ny);
    };

    area.connect('button-press-event', (_a, event) => {
        if (event.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
        stopDrag();
        updateFromCoords(...event.get_coords());
        activeGrab = global.stage.grab(area);
        capId = area.connect('captured-event', (_actor, ev) => {
            const t = ev.type();
            if (t === Clutter.EventType.MOTION) {
                updateFromCoords(...ev.get_coords());
                return Clutter.EVENT_STOP;
            }
            if (t === Clutter.EventType.BUTTON_RELEASE) {
                stopDrag();
                onEnd?.();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        return Clutter.EVENT_STOP;
    });
}

function buildInlineColorPicker(initialColor, onPreview, onCommit, cleanupFns, onSync = null) {
    const originalColor = initialColor || '';
    let currentApplied = originalColor;
    const [r0, g0, b0] = hexToRgb(originalColor || '#3584e4');
    let [hue, sat, val] = rgbToHsv(r0, g0, b0);

    let commitTimer = null;
    const clearCommit = () => {
        if (commitTimer) {
            GLib.source_remove(commitTimer);
            commitTimer = null;
        }
    };
    const flushCommit = () => {
        if (!commitTimer) return;
        clearCommit();
        onCommit(currentApplied);
    };
    cleanupFns.push(flushCommit);

    const container = verticalBox({
        style_class: 'quicknotes-color-picker',
        visible: false,
    });

    const SV_W = 180;
    const SV_H = 96;
    const HUE_H = 14;

    const svArea = new St.DrawingArea({
        width: SV_W,
        height: SV_H,
        reactive: true,
    });
    const hueArea = new St.DrawingArea({
        width: SV_W,
        height: HUE_H,
        reactive: true,
    });

    const controls = new St.BoxLayout({
        style_class: 'quicknotes-picker-controls',
        y_align: Clutter.ActorAlign.CENTER,
    });
    const preview = new St.Widget({
        style_class: 'quicknotes-picker-preview',
        y_align: Clutter.ActorAlign.CENTER,
    });
    const hexEntry = new St.Entry({
        style_class: 'quicknotes-picker-entry',
        can_focus: true,
        x_expand: true,
    });
    const undoBtn = new St.Button({
        style_class: 'quicknotes-opacity-btn',
        accessible_name: 'Revert color',
        child: new St.Icon({ icon_name: 'edit-undo-symbolic', icon_size: 12 }),
        y_align: Clutter.ActorAlign.CENTER,
    });
    controls.add_child(preview);
    controls.add_child(hexEntry);
    controls.add_child(undoBtn);

    let updatingEntry = false;
    const updateUndoState = () => {
        const changed = currentApplied !== originalColor;
        undoBtn.reactive = changed;
        undoBtn.opacity = changed ? 255 : 95;
    };

    const syncUI = (updateEntry = true) => {
        const shownHex = currentApplied;
        preview.set_style(shownHex ? `background-color: ${shownHex};` : 'background-color: transparent;');
        if (updateEntry) {
            updatingEntry = true;
            hexEntry.set_text(shownHex);
            updatingEntry = false;
        }
        updateUndoState();
        svArea.queue_repaint();
        hueArea.queue_repaint();
    };

    const scheduleCommit = () => {
        clearCommit();
        commitTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            commitTimer = null;
            onCommit(currentApplied);
            return GLib.SOURCE_REMOVE;
        });
    };

    svArea.connect('repaint', (area) => {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const [hr, hg, hb] = hsvToRgb(hue, 1, 1);

        // Horizontal: white → pure hue
        const satGrad = new Cairo.LinearGradient(0, 0, w, 0);
        satGrad.addColorStopRGB(0, 1, 1, 1);
        satGrad.addColorStopRGB(1, hr / 255, hg / 255, hb / 255);
        cr.setSource(satGrad);
        cr.rectangle(0, 0, w, h);
        cr.fill();

        // Vertical: transparent → black
        const valGrad = new Cairo.LinearGradient(0, 0, 0, h);
        valGrad.addColorStopRGBA(0, 0, 0, 0, 0);
        valGrad.addColorStopRGBA(1, 0, 0, 0, 1);
        cr.setSource(valGrad);
        cr.rectangle(0, 0, w, h);
        cr.fill();

        // Crosshair ring
        const cx = sat * w;
        const cy = (1 - val) * h;
        cr.arc(cx, cy, 5, 0, Math.PI * 2);
        cr.setSourceRGB(0, 0, 0);
        cr.setLineWidth(2);
        cr.stroke();
        cr.arc(cx, cy, 4, 0, Math.PI * 2);
        cr.setSourceRGB(1, 1, 1);
        cr.setLineWidth(1.5);
        cr.stroke();

        cr.$dispose();
    });

    hueArea.connect('repaint', (area) => {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const grad = new Cairo.LinearGradient(0, 0, w, 0);
        const stops = [
            [0, 1, 0, 0], [1 / 6, 1, 1, 0], [2 / 6, 0, 1, 0],
            [3 / 6, 0, 1, 1], [4 / 6, 0, 0, 1], [5 / 6, 1, 0, 1], [1, 1, 0, 0],
        ];
        for (const [offset, r, g, b] of stops)
            grad.addColorStopRGB(offset, r, g, b);
        cr.setSource(grad);
        cr.rectangle(0, 0, w, h);
        cr.fill();

        const hx = Math.max(1, Math.min(w - 1, (hue / 360) * w));
        cr.rectangle(hx - 2, 0, 4, h);
        cr.setSourceRGB(1, 1, 1);
        cr.setLineWidth(1.5);
        cr.stroke();

        cr.$dispose();
    });

    attachAreaDrag(svArea, (nx, ny) => {
        clearCommit();
        sat = nx;
        val = 1 - ny;
        currentApplied = hsvToHex(hue, sat, val);
        syncUI(true);
        onSync?.(currentApplied, 'picker');
        onPreview(currentApplied);
    }, cleanupFns, () => {
        clearCommit();
        onCommit(currentApplied);
    });
    attachAreaDrag(hueArea, (nx) => {
        clearCommit();
        hue = Math.min(359.9, nx * 360);
        currentApplied = hsvToHex(hue, sat, val);
        syncUI(true);
        onSync?.(currentApplied, 'picker');
        onPreview(currentApplied);
    }, cleanupFns, () => {
        clearCommit();
        onCommit(currentApplied);
    });

    hexEntry.clutter_text.connect('text-changed', () => {
        if (updatingEntry) return;
        const raw = (hexEntry.get_text() || '').trim();
        if (/^#?[0-9a-fA-F]{6}$/.test(raw)) {
            const normalized = (raw.startsWith('#') ? raw : `#${raw}`).toLowerCase();
            const [r, g, b] = hexToRgb(normalized);
            [hue, sat, val] = rgbToHsv(r, g, b);
            currentApplied = normalized;
            syncUI(false);
            onSync?.(currentApplied, 'picker');
            onPreview(currentApplied);
            scheduleCommit();
        }
    });
    hexEntry.clutter_text.connect('activate', () => {
        clearCommit();
        onCommit(currentApplied);
    });

    undoBtn.connect('clicked', () => {
        clearCommit();
        currentApplied = originalColor;
        const [r, g, b] = hexToRgb(originalColor || '#3584e4');
        [hue, sat, val] = rgbToHsv(r, g, b);
        syncUI(true);
        onSync?.(currentApplied, 'undo');
        onPreview(originalColor);
        onCommit(originalColor);
    });

    const setColor = (nextHex) => {
        clearCommit();
        currentApplied = (nextHex || '').toLowerCase();
        const [r, g, b] = hexToRgb(currentApplied || '#3584e4');
        [hue, sat, val] = rgbToHsv(r, g, b);
        syncUI(true);
    };

    container.add_child(svArea);
    container.add_child(hueArea);
    container.add_child(controls);
    syncUI(true);
    return {
        actor: container,
        setColor,
        getCurrent: () => currentApplied,
    };
}

/**
 * Lightweight native context menu for tabs, pinned notes, and section jumps.
 * Returns a `{ close() }` handle so the extension cleans it up on disable().
 */
export function showPopupOverlay(stageX, stageY, buildItems) {
    const menu = verticalBox({
        style_class: 'popup-menu popup-menu-content quicknotes-context-menu',
        reactive: true,
    });
    let closed = false;
    let watchId = 0;
    let grab = null;
    const cleanupFns = [];

    const close = () => {
        if (closed) return;
        closed = true;
        // Strict LIFO teardown: nested drag grabs -> menu grab -> chrome -> destroy
        for (const fn of cleanupFns) fn();
        cleanupFns.length = 0;
        if (watchId) {
            menu.disconnect(watchId);
            watchId = 0;
        }
        if (grab) {
            grab.dismiss();
            grab = null;
        }
        if (menu.get_parent())
            Main.layoutManager.removeChrome(menu);
        menu.destroy();
    };

    const reclamp = () => {
        const wa = safeWorkAreaForPoint(stageX, stageY);
        const [, natW] = menu.get_preferred_width(-1);
        const [, natH] = menu.get_preferred_height(natW);
        const x = Math.round(Math.max(wa.x + 4, Math.min(stageX, wa.x + wa.width - natW - 4)));
        const y = Math.round(Math.max(wa.y + 4, Math.min(stageY, wa.y + wa.height - natH - 4)));
        menu.set_position(x, y);
    };

    const addItem = (label, onClick, { danger = false, iconName = null, active = false, keepOpen = false } = {}) => {
        const inner = new St.BoxLayout({ style: 'spacing: 8px;', x_expand: true });
        if (iconName) {
            inner.add_child(new St.Icon({
                icon_name: iconName,
                icon_size: 14,
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        inner.add_child(new St.Label({
            text: active ? `● ${label}` : label,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const btn = new St.Button({
            style_class: danger
                ? 'quicknotes-context-item quicknotes-context-item-danger'
                : 'quicknotes-context-item',
            x_expand: true,
            child: inner,
        });
        btn.connect('clicked', () => {
            if (keepOpen) {
                if (!onClick(btn)) close();
            } else {
                close();
                onClick(btn);
            }
        });
        menu.add_child(btn);
        return btn;
    };

    const addSeparator = () => {
        menu.add_child(new St.Widget({ style_class: 'quicknotes-context-sep' }));
    };

    const addHeader = (title, subtitle = null, iconName = null) => {
        const header = new St.BoxLayout({
            style_class: 'quicknotes-popup-header',
            x_expand: true,
        });
        if (iconName) {
            header.add_child(new St.Icon({
                icon_name: iconName,
                icon_size: 16,
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        const texts = verticalBox({ x_expand: true, y_align: Clutter.ActorAlign.CENTER });
        const titleLabel = new St.Label({
            text: title,
            style_class: 'quicknotes-popup-header-title',
            x_expand: true,
        });
        titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        texts.add_child(titleLabel);
        if (subtitle) {
            const subLabel = new St.Label({
                text: subtitle,
                style_class: 'quicknotes-popup-header-sub',
                x_expand: true,
            });
            subLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            texts.add_child(subLabel);
        }
        header.add_child(texts);
        menu.add_child(header);
        return header;
    };

    const addToggle = (label, initial, onToggle) => {
        let checked = Boolean(initial);
        const icon = new St.Icon({
            icon_name: checked ? 'checkbox-checked-symbolic' : 'checkbox-symbolic',
            icon_size: 14,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const inner = new St.BoxLayout({ style: 'spacing: 8px;', x_expand: true });
        inner.add_child(icon);
        inner.add_child(new St.Label({
            text: label,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const btn = new St.Button({
            style_class: 'quicknotes-context-item quicknotes-popup-toggle',
            x_expand: true,
            child: inner,
        });
        btn.connect('clicked', () => {
            checked = !checked;
            icon.icon_name = checked ? 'checkbox-checked-symbolic' : 'checkbox-symbolic';
            onToggle?.(checked);
        });
        menu.add_child(btn);
        return btn;
    };

    const addColorRow = (currentColor, { recentColors = [], onPreview, onCommit, onSaveRecent, onClearRecents }) => {
        const originalLower = (currentColor || '').toLowerCase();
        let activeColor = originalLower;
        let customChosen = null;
        const swatchEntries = [];

        const syncRings = () => {
            for (const { btn, hex } of swatchEntries) {
                if (hex === activeColor)
                    btn.add_style_class_name('quicknotes-color-swatch-active');
                else
                    btn.remove_style_class_name('quicknotes-color-swatch-active');
            }
        };

        const row = new St.BoxLayout({ style_class: 'quicknotes-color-row' });

        // First swatch: classic "No color (default)" circle with diagonal red slash
        const noneArea = new St.DrawingArea({ width: 16, height: 16 });
        noneArea.connect('repaint', (area) => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const cx = w / 2;
            const cy = h / 2;
            const r = Math.min(w, h) / 2 - 1.5;

            cr.arc(cx, cy, r, 0, Math.PI * 2);
            cr.setSourceRGBA(0.55, 0.55, 0.55, 0.18);
            cr.fillPreserve();
            cr.setSourceRGBA(0.6, 0.6, 0.6, 0.65);
            cr.setLineWidth(1.2);
            cr.stroke();

            cr.save();
            cr.arc(cx, cy, r, 0, Math.PI * 2);
            cr.clip();
            cr.moveTo(cx - r * 0.85, cy + r * 0.85);
            cr.lineTo(cx + r * 0.85, cy - r * 0.85);
            cr.setSourceRGB(0.88, 0.11, 0.14);
            cr.setLineWidth(2.0);
            cr.stroke();
            cr.restore();

            cr.$dispose();
        });

        const picker = buildInlineColorPicker(
            currentColor || '',
            onPreview,
            onCommit,
            cleanupFns,
            (nextHex, source) => {
                activeColor = (nextHex || '').toLowerCase();
                customChosen = source === 'picker' ? activeColor : null;
                syncRings();
            });

        // Save only the final custom color settled on when closing the menu
        cleanupFns.push(() => {
            if (customChosen && !COLOR_PRESETS.includes(customChosen) && customChosen !== originalLower)
                onSaveRecent?.(customChosen);
        });

        const selectSwatch = (hex) => {
            const normalized = (hex || '').toLowerCase();
            activeColor = normalized;
            customChosen = null;
            syncRings();
            picker.setColor(normalized);
            onPreview(normalized);
            onCommit(normalized);
        };

        const noneBtn = new St.Button({
            style_class: 'quicknotes-color-swatch quicknotes-color-swatch-none',
            accessible_name: 'No color (default)',
            child: noneArea,
            y_align: Clutter.ActorAlign.CENTER,
        });
        noneBtn.connect('clicked', () => selectSwatch(''));
        swatchEntries.push({ btn: noneBtn, hex: '' });
        row.add_child(noneBtn);

        for (const c of COLOR_PRESETS) {
            const swatch = new St.Button({
                style_class: 'quicknotes-color-swatch',
                style: `background-color: ${c};`,
                accessible_name: `Color ${c}`,
                y_align: Clutter.ActorAlign.CENTER,
            });
            swatch.connect('clicked', () => selectSwatch(c));
            swatchEntries.push({ btn: swatch, hex: c.toLowerCase() });
            row.add_child(swatch);
        }

        const customBtn = new St.Button({
            style_class: 'quicknotes-color-picker-btn',
            accessible_name: 'Custom color…',
            child: new St.Icon({ icon_name: 'color-select-symbolic', icon_size: 11 }),
            y_align: Clutter.ActorAlign.CENTER,
        });
        customBtn.connect('clicked', () => {
            picker.actor.visible = !picker.actor.visible;
            reclamp();
        });
        row.add_child(customBtn);

        menu.add_child(row);

        // Compact row of recent custom colors (only shown when non-empty)
        const recents = recentColors
            .filter(c => /^#[0-9a-f]{6}$/i.test(c) && !COLOR_PRESETS.includes(c.toLowerCase()))
            .slice(0, 7);
        if (recents.length > 0) {
            const recentRow = new St.BoxLayout({
                style_class: 'quicknotes-recent-color-row',
                y_align: Clutter.ActorAlign.CENTER,
            });
            recentRow.add_child(new St.Icon({
                icon_name: 'document-open-recent-symbolic',
                icon_size: 11,
                style: 'opacity: 0.55;',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            for (const c of recents) {
                const lower = c.toLowerCase();
                const swatch = new St.Button({
                    style_class: 'quicknotes-color-swatch-sm',
                    style: `background-color: ${lower};`,
                    accessible_name: `Recent color ${lower}`,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                swatch.connect('clicked', () => selectSwatch(lower));
                swatchEntries.push({ btn: swatch, hex: lower });
                recentRow.add_child(swatch);
            }
            recentRow.add_child(new St.Widget({ x_expand: true }));
            const clearBtn = new St.Button({
                style_class: 'quicknotes-opacity-btn',
                accessible_name: 'Clear recent colors',
                child: new St.Icon({ icon_name: 'edit-clear-symbolic', icon_size: 11 }),
                y_align: Clutter.ActorAlign.CENTER,
            });
            clearBtn.connect('clicked', () => {
                customChosen = null;
                onClearRecents?.();
                recentRow.visible = false;
                reclamp();
            });
            recentRow.add_child(clearBtn);
            menu.add_child(recentRow);
        }

        syncRings();
        menu.add_child(picker.actor);
    };

    const addOpacityRow = (tabOpacity, globalOpacity, accentHex, onPreview, onCommit) => {
        let current = typeof tabOpacity === 'number' ? tabOpacity : null;
        let commitTimer = null;
        const [ar, ag, ab] = hexToRgb(accentHex || '#3584e4');

        const clearCommit = () => {
            if (commitTimer) {
                GLib.source_remove(commitTimer);
                commitTimer = null;
            }
        };
        const flushCommit = () => {
            if (!commitTimer) return;
            clearCommit();
            onCommit(current);
        };
        cleanupFns.push(flushCommit);

        const row = new St.BoxLayout({
            style_class: 'quicknotes-opacity-row',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text: 'Opacity',
            style_class: 'quicknotes-opacity-label',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const sliderArea = new St.DrawingArea({
            width: 108,
            height: 18,
            reactive: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const valLabel = new St.Label({
            style_class: 'quicknotes-opacity-val',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const resetBtn = new St.Button({
            style_class: 'quicknotes-opacity-btn',
            accessible_name: 'Use global opacity',
            child: new St.Icon({ icon_name: 'edit-undo-symbolic', icon_size: 11 }),
            y_align: Clutter.ActorAlign.CENTER,
        });

        const displayedPct = () =>
            Math.max(0, Math.min(100, current ?? globalOpacity));

        const refresh = () => {
            valLabel.text = current === null ? 'Default' : `${current}%`;
            resetBtn.visible = current !== null;
            sliderArea.queue_repaint();
        };

        sliderArea.connect('repaint', (area) => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const pad = 6;
            const trackW = Math.max(1, w - pad * 2);
            const trackH = 4;
            const cy = h / 2;
            const frac = displayedPct() / 100;
            const knobX = pad + frac * trackW;

            const roundedRect = (rx, ry, rw, rh, r) => {
                const rad = Math.min(r, rw / 2, rh / 2);
                cr.newSubPath();
                cr.arc(rx + rw - rad, ry + rad, rad, -Math.PI / 2, 0);
                cr.arc(rx + rw - rad, ry + rh - rad, rad, 0, Math.PI / 2);
                cr.arc(rx + rad, ry + rh - rad, rad, Math.PI / 2, Math.PI);
                cr.arc(rx + rad, ry + rad, rad, Math.PI, 1.5 * Math.PI);
                cr.closePath();
            };

            // Track background
            roundedRect(pad, cy - trackH / 2, trackW, trackH, 2);
            cr.setSourceRGBA(0.5, 0.5, 0.5, 0.42);
            cr.fill();

            // Active fill in desktop accent color
            if (frac > 0) {
                roundedRect(pad, cy - trackH / 2, Math.max(4, frac * trackW), trackH, 2);
                cr.setSourceRGBA(ar / 255, ag / 255, ab / 255, 1);
                cr.fill();
            }

            // Thumb handle
            cr.arc(knobX, cy, 5.5, 0, Math.PI * 2);
            cr.setSourceRGB(1, 1, 1);
            cr.fill();
            cr.arc(knobX, cy, 5.5, 0, Math.PI * 2);
            cr.setSourceRGBA(0, 0, 0, 0.35);
            cr.setLineWidth(1);
            cr.stroke();

            cr.$dispose();
        });

        attachAreaDrag(sliderArea, (nx) => {
            clearCommit();
            current = Math.max(0, Math.min(100, Math.round(nx * 100)));
            refresh();
            onPreview(current);
        }, cleanupFns, () => {
            clearCommit();
            onCommit(current);
        });

        sliderArea.connect('scroll-event', (_a, event) => {
            if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
                return Clutter.EVENT_STOP;
            const dir = event.get_scroll_direction();
            let delta = 0;
            if (dir === Clutter.ScrollDirection.UP) delta = 5;
            else if (dir === Clutter.ScrollDirection.DOWN) delta = -5;
            else if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [, dy] = event.get_scroll_delta();
                if (dy < 0) delta = 5;
                else if (dy > 0) delta = -5;
            }
            if (delta === 0) return Clutter.EVENT_STOP;
            current = Math.max(0, Math.min(100, displayedPct() + delta));
            refresh();
            onPreview(current);
            clearCommit();
            commitTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                commitTimer = null;
                onCommit(current);
                return GLib.SOURCE_REMOVE;
            });
            return Clutter.EVENT_STOP;
        });

        resetBtn.connect('clicked', () => {
            clearCommit();
            current = null;
            refresh();
            onPreview(null);
            onCommit(null);
        });

        row.add_child(label);
        row.add_child(sliderArea);
        row.add_child(valLabel);
        row.add_child(resetBtn);
        refresh();
        menu.add_child(row);
    };

    const addStyleRow = (tabStyle, globalStyle, accentHex, onSelect) => {
        const ROWS = [
            [
                ['subtle', 'Subtle'],
                ['default', 'Accent'],
                ['vivid', 'Vivid'],
                ['postit', 'Post-it'],
            ],
            [
                ['glass', 'Glass'],
                ['notebook', 'Notebook'],
                ['outline', 'HUD'],
                ['terminal', 'Terminal'],
            ],
        ];
        const VALID = ROWS.flat().map(([id]) => id);
        let current = VALID.includes(tabStyle) ? tabStyle : null;
        const fallback = VALID.includes(globalStyle) ? globalStyle : 'subtle';
        const accent = accentHex || '#3584e4';

        const section = verticalBox({ style_class: 'quicknotes-style-section' });
        const header = new St.BoxLayout({
            style_class: 'quicknotes-style-header',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(new St.Label({
            text: 'Style',
            style_class: 'quicknotes-opacity-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const statusLabel = new St.Label({
            text: 'Default',
            style_class: 'quicknotes-style-status',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const resetBtn = new St.Button({
            style_class: 'quicknotes-opacity-btn',
            accessible_name: 'Use global pinned style',
            child: new St.Icon({ icon_name: 'edit-undo-symbolic', icon_size: 11 }),
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(statusLabel);
        header.add_child(resetBtn);

        const pills = [];

        const refresh = () => {
            statusLabel.visible = current === null;
            resetBtn.visible = current !== null;
            const effective = current ?? fallback;
            for (const { id, btn } of pills) {
                if (current !== null && id === current) {
                    btn.set_style(
                        `background-color: ${accent}; color: ${contrastTextForHex(accent)}; border-color: transparent; font-weight: bold;`);
                } else if (current === null && id === effective) {
                    btn.set_style(
                        `background-color: ${hexToRgba(accent, 0.22)}; border-color: ${hexToRgba(accent, 0.75)}; font-weight: bold;`);
                } else {
                    btn.set_style('');
                }
            }
        };

        section.add_child(header);
        for (const items of ROWS) {
            const pillRow = new St.BoxLayout({
                style_class: 'quicknotes-style-pills',
                x_expand: true,
            });
            for (const [id, label] of items) {
                const btn = new St.Button({
                    style_class: 'quicknotes-style-pill',
                    label,
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                btn.connect('clicked', () => {
                    current = id;
                    refresh();
                    onSelect(id);
                });
                pills.push({ id, btn });
                pillRow.add_child(btn);
            }
            section.add_child(pillRow);
        }

        resetBtn.connect('clicked', () => {
            current = null;
            refresh();
            onSelect(null);
        });

        refresh();
        menu.add_child(section);
    };

    const addFontSizeRow = (tabFontScale, globalFontScale, onPreview, onCommit) => {
        let current = typeof tabFontScale === 'number' ? tabFontScale : null;
        let commitTimer = null;

        const clearCommit = () => {
            if (commitTimer) {
                GLib.source_remove(commitTimer);
                commitTimer = null;
            }
        };
        const flushCommit = () => {
            if (!commitTimer) return;
            clearCommit();
            onCommit(current);
        };
        cleanupFns.push(flushCommit);

        const row = new St.BoxLayout({
            style_class: 'quicknotes-opacity-row',
            y_align: Clutter.ActorAlign.CENTER,
        });
        row.add_child(new St.Label({
            text: 'Text',
            style_class: 'quicknotes-opacity-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const minusBtn = new St.Button({
            style_class: 'quicknotes-opacity-btn',
            label: '−',
            accessible_name: 'Decrease text size',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const valLabel = new St.Label({
            style_class: 'quicknotes-opacity-val',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const plusBtn = new St.Button({
            style_class: 'quicknotes-opacity-btn',
            label: '+',
            accessible_name: 'Increase text size',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const resetBtn = new St.Button({
            style_class: 'quicknotes-opacity-btn',
            accessible_name: 'Use global text size',
            child: new St.Icon({ icon_name: 'edit-undo-symbolic', icon_size: 11 }),
            y_align: Clutter.ActorAlign.CENTER,
        });

        const displayedScale = () =>
            Math.max(70, Math.min(200, Math.round(current ?? globalFontScale)));

        const refresh = () => {
            valLabel.text = current === null ? 'Default' : `${current}%`;
            resetBtn.visible = current !== null;
        };

        const step = (delta, immediate = true) => {
            const next = Math.max(70, Math.min(200, displayedScale() + delta));
            current = next;
            refresh();
            onPreview(current);
            clearCommit();
            if (immediate) {
                onCommit(current);
            } else {
                commitTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                    commitTimer = null;
                    onCommit(current);
                    return GLib.SOURCE_REMOVE;
                });
            }
        };

        minusBtn.connect('clicked', () => step(-10, true));
        plusBtn.connect('clicked', () => step(10, true));
        resetBtn.connect('clicked', () => {
            clearCommit();
            current = null;
            refresh();
            onPreview(null);
            onCommit(null);
        });

        row.reactive = true;
        row.connect('scroll-event', (_a, event) => {
            if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
                return Clutter.EVENT_STOP;
            const dir = event.get_scroll_direction();
            let delta = 0;
            if (dir === Clutter.ScrollDirection.UP) delta = 10;
            else if (dir === Clutter.ScrollDirection.DOWN) delta = -10;
            else if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [, dy] = event.get_scroll_delta();
                if (dy < 0) delta = 10;
                else if (dy > 0) delta = -10;
            }
            if (delta !== 0) step(delta, false);
            return Clutter.EVENT_STOP;
        });

        row.add_child(minusBtn);
        row.add_child(valLabel);
        row.add_child(plusBtn);
        row.add_child(resetBtn);
        refresh();
        menu.add_child(row);
    };

    buildItems({ addItem, addSeparator, addHeader, addToggle, addColorRow, addOpacityRow, addStyleRow, addFontSizeRow, close });

    Main.layoutManager.addTopChrome(menu);
    reclamp();
    grab = global.stage.grab(menu);

    watchId = menu.connect('captured-event', (_a, event) => {
        const type = event.type();
        if (type === Clutter.EventType.KEY_PRESS &&
            event.get_key_symbol() === Clutter.KEY_Escape) {
            close();
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_PRESS) {
            const [ex, ey] = event.get_coords();
            const [mx, my] = menu.get_transformed_position();
            const [mw, mh] = menu.get_transformed_size();
            const inside = ex >= mx && ex <= mx + mw && ey >= my && ey <= my + mh;
            if (!inside) {
                close();
                return Clutter.EVENT_STOP;
            }
        }
        return Clutter.EVENT_PROPAGATE;
    });

    return { close };
}
