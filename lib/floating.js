import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {
    easeOrSet,
    hexToRgba,
    safeWorkAreaForPoint,
    setActorCursor,
    usesPerActorCursor,
    verticalBox,
} from './compat.js';
import { NoteSurface } from './noteSurface.js';

const MIN_WIDTH = 140;
const MIN_HEIGHT = 60;

// Width of the borders that resize (more if there is empty space), and length
// of the corners along them
const EDGE = 6;
const MAX_EDGE = 10;
const CORNER = 18;
const SNAP_PX = 10;

/**
 * A box floating above all windows. The last one pressed moves above the others.
 * Supports Alt+Left-Click drag from anywhere inside the box.
 *
 * @param styleClass extra CSS class names
 * @param onPress called when pressing an empty area (or Alt+Left-Click anywhere)
 * @param ext optional extension reference for Alt+Drag capture
 */
export function createFloat(styleClass, onPress, ext = null) {
    const box = new St.BoxLayout({
        style_class: `popup-menu popup-menu-content ${styleClass}`,
        reactive: true,
        track_hover: true,
    });
    box.connect('captured-event', (_a, event) => {
        if (event.type() === Clutter.EventType.BUTTON_PRESS) {
            if (global.top_window_group.get_parent() === box.get_parent())
                box.get_parent().set_child_below_sibling(box, global.top_window_group);
            // Alt+Left-Click moves floating boxes from anywhere, matching Linux window behavior
            if (ext && event.get_button() === 1 &&
                (event.get_state() & Clutter.ModifierType.MOD1_MASK)) {
                onPress(event);
                return Clutter.EVENT_STOP;
            }
        }
        return Clutter.EVENT_PROPAGATE;
    });
    box.connect('button-press-event', (_a, event) => {
        // Since GNOME 49 buttons let this event bubble through
        let actor = global.stage.get_event_actor(event);
        while (actor && actor !== box) {
            if (actor instanceof St.Button || actor instanceof St.Entry || actor instanceof Clutter.Text)
                return Clutter.EVENT_PROPAGATE;
            actor = actor.get_parent();
        }
        onPress(event);
        return Clutter.EVENT_STOP;
    });
    return box;
}

/** Move a box with the pointer. `onMove` receives the pointer position. */
export function startMove(ext, box, event, onEnd, onMove = null) {
    const [startX, startY] = box.get_position();
    ext.startDrag(box, event, (dx, dy, x, y) => {
        placeFloat(box, startX + dx, startY + dy, true);
        onMove?.(x, y);
    }, onEnd);
}

/** Let a button also move a box if dragged instead of clicked. */
export function dragBoxFrom(button, canDrag, onDrag) {
    let press = null;
    button.connect('button-press-event', (_a, event) => {
        if (event.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
        press = event.get_coords();
        return Clutter.EVENT_PROPAGATE;
    });
    button.connect('button-release-event', () => {
        press = null;
        return Clutter.EVENT_PROPAGATE;
    });
    button.connect('motion-event', (_a, event) => {
        if (!press || !canDrag()) return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        if (Math.hypot(x - press[0], y - press[1]) < 8) return Clutter.EVENT_PROPAGATE;
        press = null;
        button.fake_release();
        onDrag(event);
        return Clutter.EVENT_STOP;
    });
}

/**
 * Keep a floating box reachable inside an actual monitor work area
 * (never under the top bar, dock, or in multimonitor dead zones).
 */
export function placeFloat(box, x, y, snap = false) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
        const wa = safeWorkAreaForPoint(0, 0);
        x = wa.x + 80;
        y = wa.y + 80;
    }

    const w = box.mapped && box.width > 0 ? box.width : 260;
    const h = box.mapped && box.height > 0 ? box.height : 160;
    const wa = safeWorkAreaForPoint(x + w / 2, y + h / 2);

    if (snap) {
        if (Math.abs(x - wa.x) < SNAP_PX) x = wa.x;
        else if (Math.abs(x + w - (wa.x + wa.width)) < SNAP_PX) x = wa.x + wa.width - w;
        if (Math.abs(y - wa.y) < SNAP_PX) y = wa.y;
        else if (Math.abs(y + h - (wa.y + wa.height)) < SNAP_PX) y = wa.y + wa.height - h;
    }

    const maxX = wa.x + wa.width - Math.min(80, w);
    const maxY = wa.y + wa.height - Math.min(48, h);
    box.set_position(
        Math.round(Math.max(wa.x - Math.max(0, w - 80), Math.min(x, maxX))),
        Math.round(Math.max(wa.y, Math.min(y, maxY))));
}

/**
 * Resize an actor from its borders and corners, matching native window behavior.
 *
 * @param root inner content actor inside the border padding
 * @param canUseTop whether the top border can be resized
 * @param onResize called with `{ x, y }` (-1/0/1) and the press event
 */
export function makeResizable(ext, actor, root, canUseTop, onResize) {
    actor.reactive = true;
    let current = null;
    const setCursor = (dirKey) => {
        if (dirKey === current) return;
        current = dirKey;
        setActorCursor(actor, dirKey);
    };

    const sideAt = (event) => {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const [left, top] = actor.get_transformed_position();
        const [px, py] = event.get_coords();
        const near = (pos, length, distance) =>
            pos < distance ? -1 : pos >= length - distance ? 1 : 0;
        const nearX = (distance) => near(px - left, actor.width, distance);
        const nearY = (distance) => near(py - top, actor.height, distance);

        const inset = root.get_transformed_position()[0] - left;
        const corner = Math.max(inset, 12 * scale);
        if (nearX(corner) && nearY(corner) > 0) return { x: nearX(corner), y: 1 };

        const edge = Math.min(Math.max(inset, EDGE * scale), MAX_EDGE * scale);
        let x = nearX(edge);
        let y = nearY(edge);
        if (!canUseTop && y < 0) y = 0;
        if (y) x ||= nearX(CORNER * scale);
        else if (x) y = nearY(CORNER * scale);
        if (!canUseTop && y < 0) y = 0;
        return x || y ? { x, y } : null;
    };

    actor.connect('captured-event', (_a, event) => {
        if (ext.isDragging) return Clutter.EVENT_PROPAGATE;
        switch (event.type()) {
            case Clutter.EventType.MOTION: {
                if (event.get_state() & Clutter.ModifierType.BUTTON1_MASK) break;
                const side = sideAt(event);
                setCursor(side ? `${side.y},${side.x}` : null);
                break;
            }
            case Clutter.EventType.LEAVE:
                setCursor(null);
                break;
            case Clutter.EventType.BUTTON_PRESS: {
                if (event.get_button() !== 1) break;
                if (event.get_state() & Clutter.ModifierType.MOD1_MASK) break;
                const side = sideAt(event);
                if (!side) break;
                onResize(side, event);
                return Clutter.EVENT_STOP;
            }
        }
        return Clutter.EVENT_PROPAGATE;
    });

    // Only reset global display cursor on GNOME 45–49. Actors with their own
    // cursor (GNOME 50+) don't need it and changing it on destroy crashes Shell 51.
    if (!usesPerActorCursor(actor)) {
        actor.connect('notify::mapped', () => setCursor(null));
        actor.connect('destroy', () => setCursor(null));
    }
}

/**
 * Floating box for a single pinned tab, with a non-overlapping compact header
 * strip, top accent border, Alt+Drag move, context menu, and edge snapping.
 */
export class PinnedNote extends NoteSurface {
    constructor(ext, geometry, { onChanged, onUnpin, onMove, onDrop, onContextMenu, onRename }) {
        super();
        this._ext = ext;
        this.geometry = geometry;
        this._onChanged = onChanged;
        this._onMove = onMove;
        this._onDrop = onDrop;
        this._onRename = onRename;
        this._renameEntry = null;
        this._baseOpacity = 255;
        this._lastHeaderClick = 0;

        this.box = createFloat('quicknotes-pinned', (event) => this.startMove(event), ext);
        const root = this._root = verticalBox({ x_expand: true, y_expand: true });

        // Compact non-overlapping top strip — keeps text & task trash buttons fully accessible
        this._header = new St.BoxLayout({
            style_class: 'quicknotes-pinned-header',
            reactive: true,
            x_expand: true,
        });
        this._linkIcon = new St.Icon({
            icon_name: 'text-x-generic-symbolic',
            icon_size: 11,
            style_class: 'quicknotes-pinned-icon',
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._title = new St.Label({
            style_class: 'quicknotes-pinned-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._title.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        const unpin = this._unpinBtn = new St.Button({
            style_class: 'quicknotes-pinned-unpin',
            accessible_name: 'Return tab to panel',
            child: new St.Icon({ gicon: ext.pinGicon, icon_size: 12 }),
            y_align: Clutter.ActorAlign.CENTER,
        });
        unpin.connect('clicked', onUnpin);
        dragBoxFrom(unpin, () => true, (event) => this.startMove(event));

        this._header.add_child(this._linkIcon);
        this._header.add_child(this._title);
        this._header.add_child(unpin);
        this._header.connect('button-press-event', (_a, event) => {
            if (this._renameEntry) {
                const target = global.stage.get_event_actor(event);
                if (target && this._renameEntry.contains(target))
                    return Clutter.EVENT_PROPAGATE;
            }
            if (event.get_button() === 3 && onContextMenu) {
                onContextMenu(event);
                return Clutter.EVENT_STOP;
            }
            if (event.get_button() === 1) {
                const now = GLib.get_monotonic_time();
                if (now - this._lastHeaderClick < 400000 && !this._renameEntry) {
                    this._lastHeaderClick = 0;
                    this.startRename();
                    return Clutter.EVENT_STOP;
                }
                this._lastHeaderClick = now;
                this.startMove(event);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this.content = verticalBox({
            style_class: 'quicknotes-pinned-content',
            x_expand: true,
            y_expand: true,
        });

        root.add_child(this._header);
        root.add_child(this.content);

        const frame = this._frame = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        this._paperCanvas = new St.DrawingArea({
            reactive: false,
            visible: false,
            x_expand: true,
            y_expand: true,
        });
        this._dropIcon = new St.Icon({
            icon_name: 'insert-link-symbolic',
            icon_size: 20,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._dropLabel = new St.Label({
            text: '',
            style_class: 'quicknotes-drop-overlay-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._dropLabel.clutter_text.line_wrap = true;
        this._dropLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._dropLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._dropOverlay = new St.BoxLayout({
            vertical: true,
            style_class: 'quicknotes-drop-overlay',
            reactive: false,
            visible: false,
            x_expand: true,
            y_expand: true,
        });
        this._dropOverlay.add_child(new St.Widget({ y_expand: true, reactive: false }));
        this._dropOverlay.add_child(this._dropIcon);
        this._dropOverlay.add_child(this._dropLabel);
        this._dropOverlay.add_child(new St.Widget({ y_expand: true, reactive: false }));

        this._connectCanvas();
        frame.add_child(this._paperCanvas);
        frame.add_child(root);
        frame.add_child(this._dropOverlay);

        this.box.add_child(frame);
        makeResizable(ext, this.box, root, true,
            (side, event) => this._resize(side, event));

        this._header.opacity = 210;
        const updateHover = () => {
            if (!this.box.mapped) return;
            easeOrSet(this._header, {
                opacity: this.box.hover ? 255 : 210,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            // Keep nearly-invisible notes (0–9%) reachable when hovered
            if (this._baseOpacity < 25 && !this._ext.isDragging) {
                easeOrSet(this.box, {
                    opacity: this.box.hover ? 120 : this._baseOpacity,
                    duration: 120,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        };
        const hoverId = this.box.connect('notify::hover', updateHover);
        this.box.connect('destroy', () => this.box.disconnect(hoverId));

        this._applySize();
        placeFloat(this.box, geometry.x, geometry.y);
    }

    get isRenaming() {
        return Boolean(this._renameEntry);
    }

    startRename(onSave = this._onRename) {
        if (this._renameEntry) {
            this._renameEntry.grab_key_focus();
            return;
        }
        const entry = new St.Entry({
            style_class: 'quicknotes-pinned-rename',
            text: this._title.text,
            can_focus: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        if (this.isLightSurface) {
            entry.set_style(
                'color: #1a1a1a; background-color: rgba(255,255,255,0.55); border-color: rgba(0,0,0,0.22);');
        }
        this._renameEntry = entry;
        this._title.hide();
        this._header.insert_child_above(entry, this._title);

        let done = false;
        const finish = (save) => {
            if (done) return;
            done = true;
            const next = entry.get_text().trim();
            const prev = this._title.text;
            this._renameEntry = null;
            this._title.show();
            if (save && next && next !== prev) {
                this._title.text = next;
                onSave?.(next);
            }
            this._ext._later(() => entry.destroy());
        };

        entry.clutter_text.connect('activate', () => finish(true));
        entry.clutter_text.connect('key-focus-out', () => finish(true));
        entry.clutter_text.connect('key-press-event', (_a, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            finish(false);
            return Clutter.EVENT_STOP;
        });

        this._ext._later(() => {
            if (this._renameEntry === entry) {
                entry.grab_key_focus();
                entry.clutter_text.set_selection(0, -1);
            }
        }, 30);
    }

    get baseOpacity() {
        return this._baseOpacity;
    }

    setOpacityPercent(percent) {
        this._baseOpacity = Math.round(Math.max(0, Math.min(100, percent)) * 2.55);
        this.box.opacity = this._baseOpacity;
    }

    setDropHighlight(info) {
        if (!this._dropOverlay) return;
        if (!info) {
            this._dropOverlay.hide();
            return;
        }
        this._dropIcon.icon_name = info.iconName || 'insert-link-symbolic';
        this._dropLabel.text = info.label || 'Drop to link…';
        const accent = info.accentHex || '#3584e4';
        this._dropOverlay.set_style(
            `border-color: ${accent}; background-color: ${hexToRgba(accent, 0.85)};`);
        this._dropOverlay.show();
    }

    update(title, { color = '', styleMode = 'subtle', isLinked = false, fontScale = 100, isDark = true } = {}) {
        this._title.text = title;
        this._linkIcon.visible = Boolean(isLinked);
        const ink = this._setStyle(styleMode, color, isDark, fontScale);
        const light = this.isLightSurface;

        for (const cls of [
            'quicknotes-pinned-postit',
            'quicknotes-pinned-vivid',
            'quicknotes-pinned-glass',
            'quicknotes-pinned-notebook',
            'quicknotes-pinned-outline',
            'quicknotes-pinned-terminal',
        ]) {
            this.box.remove_style_class_name(cls);
        }

        this.box.set_style('');
        this._root.set_style('');

        const inkStyle = ink ? `color: ${ink};` : '';
        for (const actor of [this._title, this._linkIcon, this._unpinBtn])
            actor.set_style(inkStyle);

        if (styleMode === 'postit') {
            this.box.add_style_class_name('quicknotes-pinned-postit');
            this._root.set_style('margin: 1px 5px 7px 2px;');
            const rule = light ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.12)';
            this._header.set_style(
                `background-color: transparent; border-top: none; border-bottom: 1px solid ${rule}; border-radius: 0; color: ${ink};`);
            this._background = 'transparent';
        } else if (styleMode === 'vivid' && color) {
            this.box.add_style_class_name('quicknotes-pinned-vivid');
            this.box.set_style(`background-color: ${color};`);
            const headerTint = light ? 'rgba(0,0,0,0.08)' : 'rgba(0,0,0,0.18)';
            const rule = light ? 'rgba(0,0,0,0.10)' : 'rgba(255,255,255,0.14)';
            this._header.set_style(
                `background-color: ${headerTint}; border-top: none; border-bottom: 1px solid ${rule}; color: ${ink};`);
            this._background = color;
        } else if (styleMode === 'glass') {
            this.box.add_style_class_name('quicknotes-pinned-glass');
            const titleShadow = this._isDark
                ? '0 1px 2px rgba(0,0,0,0.48)'
                : '0 1px 2px rgba(255,255,255,0.6)';
            this._title.set_style(`color: ${ink}; text-shadow: ${titleShadow};`);
            const hdrBg = this._isDark ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.22)';
            const rule = this._isDark ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.09)';
            this._header.set_style(
                `background-color: ${hdrBg}; border-top: none; border-bottom: 1px solid ${rule}; border-radius: 6px 6px 0 0; color: ${ink};`);
            this._background = 'transparent';
        } else if (styleMode === 'notebook') {
            this.box.add_style_class_name('quicknotes-pinned-notebook');
            this._header.set_style(
                'background-color: rgba(0,0,0,0.03); border-top: none; border-bottom: 1px solid rgba(110,145,190,0.32); border-radius: 6px 6px 0 0; padding-left: 26px; color: #22201d;');
            this._background = 'transparent';
        } else if (styleMode === 'outline') {
            this.box.add_style_class_name('quicknotes-pinned-outline');
            const borderCol = color || (this._isDark ? 'rgba(200,210,225,0.58)' : 'rgba(60,70,85,0.50)');
            const bgCol = this._isDark ? 'rgba(18,20,25,0.62)' : 'rgba(250,251,253,0.74)';
            this.box.set_style(`background-color: ${bgCol}; border: 1.5px solid ${borderCol};`);
            const rule = color
                ? hexToRgba(color, 0.35)
                : (this._isDark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.12)');
            this._header.set_style(
                `background-color: transparent; border-top: none; border-bottom: 1px solid ${rule}; border-radius: 10px 10px 0 0; color: ${ink};`);
            this._background = 'transparent';
        } else if (styleMode === 'terminal') {
            this.box.add_style_class_name('quicknotes-pinned-terminal');
            const accent = color || '#33d17a';
            this.box.set_style(`border-color: ${color ? hexToRgba(color, 0.45) : 'rgba(255,255,255,0.14)'};`);
            this._header.set_style(
                `background-color: #1c2026; border-top: none; border-bottom: 1px solid rgba(255,255,255,0.10); border-left: 3px solid ${accent}; border-radius: 8px 8px 0 0; color: ${accent};`);
            this._title.set_style(`color: ${accent}; font-family: monospace;`);
            this._linkIcon.set_style(`color: ${accent};`);
            this._background = '#14161a';
        } else {
            const hideTopBar = styleMode === 'subtle';
            this._header.set_style(!hideTopBar && color ? `border-top: 2px solid ${color};` : '');
            this._background = color ? hexToRgba(color, 0.08) : 'transparent';
        }
        this._applySize();
        this._syncNotebookSignals();
    }

    _contentTop() {
        return this.content.get_allocation_box().y1;
    }

    _headerHeight(scale) {
        return Math.min(30, Math.max(20, (this._header.mapped ? this._header.height : 24) / scale));
    }

    _marginRule() {
        return { x: 22.5, y: 0 };
    }

    startMove(event) {
        startMove(this._ext, this.box, event, () => {
            if (!this._onDrop()) this.save();
        }, (x, y) => {
            this.refreshGlass();
            this._onMove?.(x, y);
        });
    }

    save() {
        const [x, y] = this.box.get_position().map(Math.round);
        Object.assign(this.geometry, { x, y });
        this._onChanged();
    }

    _applySize() {
        const { width, height } = this.geometry;
        const ink = this.inkHex ? ` color: ${this.inkHex};` : '';
        const extra = this._styleMode === 'postit'
            ? ' border-radius: 0; padding-bottom: 14px;'
            : this._styleMode === 'notebook'
                ? ' border-radius: 0 0 6px 6px; padding-left: 26px;'
                : '';
        this.content.set_style(
            `width: ${width}px; height: ${height}px; background-color: ${this._background};${ink}${extra}`);
        if (this._paperCanvas?.visible)
            this._schedulePaperRepaint();
    }

    _resize(side, event) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const { width, height } = this.geometry;
        const [x, y] = this.box.get_position();
        this._ext.startDrag(this.box, event, (dx, dy) => {
            const w = Math.round(Math.max(MIN_WIDTH, width + side.x * dx / scale));
            const h = Math.round(Math.max(MIN_HEIGHT, height + side.y * dy / scale));
            Object.assign(this.geometry, { width: w, height: h });
            this._applySize();
            this.box.set_position(
                side.x < 0 ? x + (width - w) * scale : x,
                side.y < 0 ? y + (height - h) * scale : y);
            this.refreshGlass();
        }, () => this.save());
    }

    destroy() {
        this._teardownSurface();
        this.box.destroy();
    }
}
