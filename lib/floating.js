import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {
    easeOrSet,
    getScrollAdjustments,
    hexToRgb,
    hexToRgba,
    isLightHex,
    safeWorkAreaForPoint,
    setActorCursor,
    usesPerActorCursor,
    verticalBox,
} from './compat.js';
import { GlassBackdrop } from './liquidGlass.js';

const POSTIT_DEFAULT_HEX = '#f7e278';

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
export class PinnedNote {
    constructor(ext, geometry, { onChanged, onUnpin, onMove, onDrop, onContextMenu, onRename }) {
        this._ext = ext;
        this.geometry = geometry;
        this._onChanged = onChanged;
        this._onMove = onMove;
        this._onDrop = onDrop;
        this._onRename = onRename;
        this._renameEntry = null;
        this._baseOpacity = 255;
        this._background = 'transparent';
        this._color = '';
        this._styleMode = 'subtle';
        this._paperHex = POSTIT_DEFAULT_HEX;
        this._fontScale = 100;
        this._isDark = true;
        this._glassBackdrop = null;
        this._attachedView = null;
        this._notebookSignals = [];
        this._notebookRepaintFn = null;
        this._paperRepaintId = 0;
        this._paintingPaper = false;
        this._lastHeaderClick = 0;
        this.inkHex = null;
        this.isLightSurface = null;
        this._styleLinkHex = null;
        this._monospace = false;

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

        this._paperCanvas.connect('repaint', (area) => this._paintPaper(area));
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

    get surfaceOverride() {
        if (!this.inkHex && !this._monospace) return null;
        return {
            inkHex: this.inkHex,
            isLight: this.isLightSurface,
            linkHex: this._styleLinkHex,
            monospace: this._monospace,
        };
    }

    _schedulePaperRepaint() {
        if (this._paperRepaintId || !this._paperCanvas || !this._paperCanvas.visible)
            return;
        this._paperRepaintId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._paperRepaintId = 0;
            if (this._paintingPaper || !this._paperCanvas?.visible || !this._paperCanvas.mapped)
                return GLib.SOURCE_REMOVE;
            this._paperCanvas.queue_repaint();
            return GLib.SOURCE_REMOVE;
        });
    }

    setFontScale(scale) {
        this._fontScale = Math.max(70, Math.min(200, Math.round(scale || 100)));
        if (this._styleMode === 'notebook' && this._paperCanvas?.visible)
            this._schedulePaperRepaint();
    }

    _ensureGlass() {
        if (this._glassBackdrop) return;
        this._glassBackdrop = new GlassBackdrop();
        this._frame.insert_child_at_index(this._glassBackdrop, 0);
    }

    _destroyGlass() {
        if (this._glassBackdrop) {
            this._glassBackdrop.teardown();
            this._glassBackdrop = null;
        }
    }

    attachView(view) {
        if (!view || view.dropped) {
            this.detachView();
            return;
        }
        if (this._attachedView === view) {
            this._syncNotebookSignals();
            return;
        }
        this._disconnectNotebookSignals();
        this._attachedView = view;
        this._syncNotebookSignals();
        if (this._styleMode === 'notebook' && this._paperCanvas?.visible)
            this._schedulePaperRepaint();
    }

    detachView() {
        this._disconnectNotebookSignals();
        this._attachedView = null;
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
            `border-color: ${accent}; background-color: ${hexToRgba(accent, 0.18)};`);
        this._dropOverlay.show();
    }

    _disconnectNotebookSignals() {
        for (const [actor, id] of this._notebookSignals) {
            if (id > 0) {
                try { actor.disconnect(id); } catch (_) { /* ignore */ }
            }
        }
        this._notebookSignals = [];
        if (this._attachedView && this._notebookRepaintFn &&
            this._attachedView.onLayoutChange === this._notebookRepaintFn) {
            this._attachedView.onLayoutChange = null;
        }
        this._notebookRepaintFn = null;
    }

    _syncNotebookSignals() {
        this._disconnectNotebookSignals();
        if (this._styleMode !== 'notebook' || !this._attachedView || this._attachedView.dropped)
            return;
        const view = this._attachedView;
        const repaint = () => {
            if (this._styleMode === 'notebook' && this._paperCanvas?.visible)
                this._schedulePaperRepaint();
        };
        this._notebookRepaintFn = repaint;
        const connect = (obj, sig, handler = repaint) => {
            if (!obj) return;
            try {
                const id = obj.connect(sig, handler);
                if (id > 0) this._notebookSignals.push([obj, id]);
            } catch (_) {
                // Object may already be disposed
            }
        };

        connect(view.actor, 'destroy', () => this.detachView());
        const { v: vAdj } = view.scroll ? getScrollAdjustments(view.scroll) : {};
        connect(vAdj, 'notify::value');
        connect(vAdj, 'notify::page-size');
        connect(view.scroll, 'notify::allocation');
        if (view.textActor) {
            connect(view.textActor, 'text-changed');
            connect(view.textActor, 'notify::allocation');
            view.onLayoutChange = repaint;
        }
        if (view.list) {
            connect(view.list, 'notify::allocation');
            view.onLayoutChange = repaint;
        }
    }

    update(title, { color = '', styleMode = 'subtle', isLinked = false, fontScale = 100, isDark = true } = {}) {
        this._title.text = title;
        this._linkIcon.visible = Boolean(isLinked);
        this._color = color;
        this._styleMode = styleMode;
        this._fontScale = Math.max(70, Math.min(200, Math.round(fontScale || 100)));
        this._isDark = Boolean(isDark);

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

        if (styleMode !== 'glass')
            this._destroyGlass();

        this._styleLinkHex = null;
        this._monospace = false;
        this.box.set_style('');
        this._root.set_style('');

        const setInk = (inkHex, isLight) => {
            this.inkHex = inkHex;
            this.isLightSurface = isLight;
            if (inkHex) {
                this._title.set_style(`color: ${inkHex};`);
                this._linkIcon.set_style(`color: ${inkHex};`);
                this._unpinBtn.set_style(`color: ${inkHex};`);
            } else {
                this._title.set_style('');
                this._linkIcon.set_style('');
                this._unpinBtn.set_style('');
            }
        };

        if (styleMode === 'postit') {
            this._paperHex = color || POSTIT_DEFAULT_HEX;
            const light = isLightHex(this._paperHex);
            const ink = light ? '#1f1a10' : '#f7f5f0';
            setInk(ink, light);
            this.box.add_style_class_name('quicknotes-pinned-postit');
            this._root.set_style('margin: 1px 5px 7px 2px;');
            this._paperCanvas.show();
            const rule = light ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.12)';
            this._header.set_style(
                `background-color: transparent; border-top: none; border-bottom: 1px solid ${rule}; border-radius: 0; color: ${ink};`);
            this._background = 'transparent';
        } else if (styleMode === 'vivid' && color) {
            const light = isLightHex(color);
            const ink = light ? '#1a1a1a' : '#ffffff';
            setInk(ink, light);
            this.box.add_style_class_name('quicknotes-pinned-vivid');
            this.box.set_style(`background-color: ${color};`);
            this._paperCanvas.hide();
            const headerTint = light ? 'rgba(0,0,0,0.08)' : 'rgba(0,0,0,0.18)';
            const rule = light ? 'rgba(0,0,0,0.10)' : 'rgba(255,255,255,0.14)';
            this._header.set_style(
                `background-color: ${headerTint}; border-top: none; border-bottom: 1px solid ${rule}; color: ${ink};`);
            this._background = color;
        } else if (styleMode === 'glass') {
            this.box.add_style_class_name('quicknotes-pinned-glass');
            this._ensureGlass();
            this._glassBackdrop.updateStyle({ isDark: this._isDark });
            this._glassBackdrop.refresh();
            this._paperCanvas.show();

            const ink = this._isDark ? '#ffffff' : '#14171c';
            setInk(ink, !this._isDark);
            const titleShadow = this._isDark
                ? '0 1px 2px rgba(0,0,0,0.48)'
                : '0 1px 2px rgba(255,255,255,0.6)';
            this._title.set_style(`color: ${ink}; text-shadow: ${titleShadow};`);
            this._styleLinkHex = this._isDark ? '#8cc4ff' : '#0b4da2';
            const hdrBg = this._isDark ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.22)';
            const rule = this._isDark ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.09)';
            this._header.set_style(
                `background-color: ${hdrBg}; border-top: none; border-bottom: 1px solid ${rule}; border-radius: 6px 6px 0 0; color: ${ink};`);
            this._background = 'transparent';
        } else if (styleMode === 'notebook') {
            this.box.add_style_class_name('quicknotes-pinned-notebook');
            this._paperCanvas.show();
            setInk('#22201d', true);
            this._styleLinkHex = '#1a5fb4';
            this._header.set_style(
                'background-color: rgba(0,0,0,0.03); border-top: none; border-bottom: 1px solid rgba(110,145,190,0.32); border-radius: 6px 6px 0 0; padding-left: 26px; color: #22201d;');
            this._background = 'transparent';
        } else if (styleMode === 'outline') {
            this.box.add_style_class_name('quicknotes-pinned-outline');
            this._paperCanvas.hide();
            const borderCol = color || (this._isDark ? 'rgba(200,210,225,0.58)' : 'rgba(60,70,85,0.50)');
            const bgCol = this._isDark ? 'rgba(18,20,25,0.62)' : 'rgba(250,251,253,0.74)';
            this.box.set_style(`background-color: ${bgCol}; border: 1.5px solid ${borderCol};`);
            const ink = this._isDark ? '#f2f4f8' : '#1b1d22';
            setInk(ink, !this._isDark);
            this._styleLinkHex = this._isDark ? '#78b7ff' : '#1a5fb4';
            const rule = color
                ? hexToRgba(color, 0.35)
                : (this._isDark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.12)');
            this._header.set_style(
                `background-color: transparent; border-top: none; border-bottom: 1px solid ${rule}; border-radius: 10px 10px 0 0; color: ${ink};`);
            this._background = 'transparent';
        } else if (styleMode === 'terminal') {
            this.box.add_style_class_name('quicknotes-pinned-terminal');
            this._paperCanvas.hide();
            const accent = color || '#33d17a';
            this.box.set_style(`border-color: ${color ? hexToRgba(color, 0.45) : 'rgba(255,255,255,0.14)'};`);
            setInk('#e6edf3', false);
            this._styleLinkHex = '#79c0ff';
            this._monospace = true;
            this._header.set_style(
                `background-color: #1c2026; border-top: none; border-bottom: 1px solid rgba(255,255,255,0.10); border-left: 3px solid ${accent}; border-radius: 8px 8px 0 0; color: ${accent};`);
            this._title.set_style(`color: ${accent}; font-family: monospace;`);
            this._linkIcon.set_style(`color: ${accent};`);
            this._background = '#14161a';
        } else {
            this._paperCanvas.hide();
            setInk(null, null);
            const hideTopBar = styleMode === 'subtle';
            this._header.set_style(!hideTopBar && color ? `border-top: 2px solid ${color};` : '');
            this._background = color ? hexToRgba(color, 0.08) : 'transparent';
        }
        this._applySize();
        this._syncNotebookSignals();
    }

    _paintPaper(area) {
        if (this._paintingPaper) return;
        this._paintingPaper = true;
        try {
            if (this._styleMode === 'notebook') {
                this._paintNotebook(area);
                return;
            }
            if (this._styleMode === 'glass') {
                this._paintGlassSurface(area);
                return;
            }
            this._paintPostit(area);
        } finally {
            this._paintingPaper = false;
        }
    }

    _paintNotebook(area) {
        const [sw, sh] = area.get_surface_size();
        if (sw <= 0 || sh <= 0) return;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const w = sw / scale;
        const h = sh / scale;
        const cr = area.get_context();
        try {
            cr.scale(scale, scale);

            const rad = 6;
            const trace = () => {
                cr.newPath();
                cr.arc(w - rad, rad, rad, -Math.PI / 2, 0);
                cr.arc(w - rad, h - rad, rad, 0, Math.PI / 2);
                cr.arc(rad, h - rad, rad, Math.PI / 2, Math.PI);
                cr.arc(rad, rad, rad, Math.PI, 1.5 * Math.PI);
                cr.closePath();
            };

            // Warm cream notebook sheet
            trace();
            cr.setSourceRGB(0.980, 0.973, 0.949);
            cr.fillPreserve();
            cr.save();
            cr.clip();

            // Subtle deterministic fiber grain
            let seed = 0x2c91b40d;
            const rand = () => {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                return seed / 0x100000000;
            };
            const specks = Math.min(260, Math.max(70, Math.round((w * h) / 340)));
            for (let i = 0; i < specks; i++) {
                cr.setSourceRGBA(0.35, 0.30, 0.22, (i & 1) === 0 ? 0.025 : 0.018);
                cr.rectangle(rand() * w, rand() * h, 1, 1);
                cr.fill();
            }

            // Horizontal ruled lines aligned to real Pango baselines / task rows & clipped to scroll area
            const hdrH = Math.max(20, (this._header?.mapped ? this._header.height : 24) / scale);
            const view = this._attachedView && !this._attachedView.dropped ? this._attachedView : null;
            let scrollTop = hdrH + 6;
            const drawRule = (yLog) => {
                const yy = Math.round(yLog) + 0.5;
                cr.moveTo(0, yy);
                cr.lineTo(w, yy);
                cr.stroke();
            };

            const drawFallbackLines = () => {
                const spacing = Math.max(10, Math.round(20 * (this._fontScale / 100)));
                for (let y = scrollTop + spacing; y < h - 2; y += spacing)
                    drawRule(y);
            };

            try {
                // Pure allocation-box math: NEVER call get_transformed_position() during repaint
                if (view?.scroll?.mapped && view.actor?.mapped && this.content?.mapped) {
                    const contentY = this.content.get_allocation_box().y1;
                    const actorY = view.actor.get_allocation_box().y1;
                    const scrollY = view.scroll.get_allocation_box().y1;
                    scrollTop = Math.max(hdrH, (contentY + actorY + scrollY) / scale);
                }
            } catch (_) {
                scrollTop = hdrH + 6;
            }

            cr.save();
            cr.rectangle(0, scrollTop, w, Math.max(0, h - scrollTop - 2));
            cr.clip();
            cr.setLineWidth(0.8);
            cr.setSourceRGBA(0.42, 0.57, 0.78, 0.28);

            try {
                if (view?.textActor?.mapped && view.textActor.get_allocation_box().get_width() > 1) {
                    const ct = view.textActor;
                    const scrollPx = getScrollAdjustments(view.scroll).v?.value ?? 0;
                    const layout = ct.get_layout();
                    const iter = layout?.get_iter();
                    let lastY = null;
                    let minLineH = Infinity;

                    if (iter) {
                        do {
                            const [, log] = iter.get_line_extents();
                            const lineHPx = log.height / Pango.SCALE;
                            const basePx = iter.get_baseline() / Pango.SCALE;
                            const logBottomPx = (log.y + log.height) / Pango.SCALE;
                            const rulePx = basePx + (logBottomPx - basePx) * 0.42;
                            const yLog = scrollTop + (rulePx - scrollPx) / scale;
                            if (lineHPx > 0 && lineHPx < minLineH) minLineH = lineHPx;
                            if (yLog > h + 2) break;
                            lastY = yLog;
                            if (yLog >= scrollTop - 2) drawRule(yLog);
                        } while (iter.next_line());
                    }

                    let stepPx = Number.isFinite(minLineH) ? minLineH : 20 * scale * (this._fontScale / 100);
                    // Guard when all lines are enlarged headings (NEVER call ct.get_font_description())
                    if (ct.font_name && layout) {
                        try {
                            const fd = Pango.FontDescription.from_string(ct.font_name);
                            const metrics = layout.get_context().get_metrics(fd, null);
                            const metricH = (metrics.get_ascent() + metrics.get_descent()) / Pango.SCALE;
                            if (metricH > 0 && stepPx > metricH + 4)
                                stepPx = metricH + 2;
                        } catch (_) { /* keep measured minLineH */ }
                    }
                    const stepLog = Math.max(10, stepPx / scale);
                    for (let y = lastY !== null ? lastY + stepLog : scrollTop + stepLog; y < h - 2; y += stepLog)
                        drawRule(y);
                } else if (view?.type === 'tasks' && view?.list?.mapped) {
                    const scrollPx = getScrollAdjustments(view.scroll).v?.value ?? 0;
                    const children = view.list.get_children();
                    const rows = children.length > 1 ? children.slice(0, -1) : [];
                    let lastY = null;
                    let stepPx = 0;

                    for (const row of rows) {
                        const alloc = row.get_allocation_box();
                        const rowH = alloc.get_height();
                        if (rowH > 0 && (stepPx === 0 || rowH < stepPx)) stepPx = rowH;
                        const yLog = scrollTop + (alloc.y2 - scrollPx) / scale;
                        if (yLog > h + 2) break;
                        lastY = yLog;
                        if (yLog >= scrollTop - 2) drawRule(yLog);
                    }
                    const stepLog = Math.max(14, (stepPx || 24 * scale) / scale);
                    for (let y = lastY !== null ? lastY + stepLog : scrollTop + stepLog; y < h - 2; y += stepLog)
                        drawRule(y);
                } else {
                    drawFallbackLines();
                }
            } catch (_) {
                drawFallbackLines();
            }
            cr.restore();

            // Vertical margin rule in tab color (or classic notebook rose)
            const [mr, mg, mb] = hexToRgb(this._color || '#d45b68');
            cr.setLineWidth(1.2);
            cr.setSourceRGBA(mr / 255, mg / 255, mb / 255, 0.62);
            cr.moveTo(22.5, 0);
            cr.lineTo(22.5, h);
            cr.stroke();

            // Subtle inner top-left highlight
            cr.setLineWidth(1);
            cr.moveTo(0.5, h);
            cr.lineTo(0.5, 0.5);
            cr.lineTo(w, 0.5);
            cr.setSourceRGBA(1, 1, 1, 0.55);
            cr.stroke();

            cr.restore();

            trace();
            cr.setLineWidth(1);
            cr.setSourceRGBA(0, 0, 0, 0.14);
            cr.stroke();
        } finally {
            cr.$dispose();
        }
    }

    _paintGlassSurface(area) {
        const [sw, sh] = area.get_surface_size();
        if (sw <= 0 || sh <= 0) return;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const w = sw / scale;
        const h = sh / scale;
        const cr = area.get_context();
        try {
            cr.scale(scale, scale);
            const rad = 6;
            const trace = (inset = 0) => {
                const rr = Math.max(1, rad - inset);
                cr.newPath();
                cr.arc(w - inset - rr, inset + rr, rr, -Math.PI / 2, 0);
                cr.arc(w - inset - rr, h - inset - rr, rr, 0, Math.PI / 2);
                cr.arc(inset + rr, h - inset - rr, rr, Math.PI / 2, Math.PI);
                cr.arc(inset + rr, inset + rr, rr, Math.PI, 1.5 * Math.PI);
                cr.closePath();
            };

            const hasBlur = Boolean(this._glassBackdrop?.hasBlur);
            trace();
            if (this._isDark)
                cr.setSourceRGBA(0.055, 0.067, 0.094, hasBlur ? 0.28 : 0.68);
            else
                cr.setSourceRGBA(1, 1, 1, hasBlur ? 0.30 : 0.78);
            cr.fillPreserve();

            if (this._color) {
                const [tr, tg, tb] = hexToRgb(this._color);
                cr.setSourceRGBA(tr / 255, tg / 255, tb / 255, 0.14);
                cr.fillPreserve();
            }

            cr.save();
            cr.clip();
            const sheen = new Cairo.LinearGradient(0, 0, 0, h * 0.45);
            sheen.addColorStopRGBA(0, 1, 1, 1, this._isDark ? 0.12 : 0.28);
            sheen.addColorStopRGBA(1, 1, 1, 1, 0);
            cr.setSource(sheen);
            cr.rectangle(0, 0, w, h * 0.45);
            cr.fill();
            cr.restore();

            // Subtle inner bevel groove
            trace(1.5);
            cr.setSourceRGBA(0, 0, 0, this._isDark ? 0.14 : 0.06);
            cr.setLineWidth(1);
            cr.stroke();

            // Crisp continuous specular rim highlight
            trace(0.55);
            const rim = new Cairo.LinearGradient(0, 0, w, h);
            if (this._isDark) {
                rim.addColorStopRGBA(0, 1, 1, 1, 0.42);
                rim.addColorStopRGBA(0.5, 1, 1, 1, 0.14);
                rim.addColorStopRGBA(1, 1, 1, 1, 0.26);
            } else {
                rim.addColorStopRGBA(0, 1, 1, 1, 0.75);
                rim.addColorStopRGBA(0.5, 1, 1, 1, 0.25);
                rim.addColorStopRGBA(1, 1, 1, 1, 0.45);
            }
            cr.setSource(rim);
            cr.setLineWidth(1.1);
            cr.stroke();
        } finally {
            cr.$dispose();
        }
    }

    _paintPostit(area) {
        const [sw, sh] = area.get_surface_size();
        if (sw <= 0 || sh <= 0) return;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const w = sw / scale;
        const h = sh / scale;
        const px = 2;
        const py = 1;
        const pw = w - 7;
        const ph = h - 8;
        if (pw <= 10 || ph <= 10) return;

        const cr = area.get_context();
        try {
            cr.scale(scale, scale);

            const [br, bg, bb] = hexToRgb(this._paperHex);
            const r = br / 255;
            const g = bg / 255;
            const b = bb / 255;
            const fold = Math.min(18, Math.max(8, Math.floor(Math.min(pw, ph) * 0.2)));
            const light = Boolean(this.isLightSurface);
            const lighten = (c, amt) => Math.min(1, c + (1 - c) * amt);
            const darken = (c, amt) => Math.max(0, c * (1 - amt));

            const tracePaper = (ox = 0, oy = 0) => {
                cr.newPath();
                cr.moveTo(px + ox, py + oy);
                cr.lineTo(px + pw + ox, py + oy);
                cr.lineTo(px + pw + ox, py + ph - fold + oy);
                cr.lineTo(px + pw - fold + ox, py + ph + oy);
                cr.lineTo(px + ox, py + ph + oy);
                cr.closePath();
            };

            // Subtle 3-layer drop shadow matching the crisp 45° silhouette
            for (const [ox, oy, alpha] of [[3.2, 4.8, 0.035], [2, 3, 0.055], [1, 1.5, 0.09]]) {
                tracePaper(ox, oy);
                cr.setSourceRGBA(0, 0, 0, alpha);
                cr.fill();
            }

            // Paper silhouette with vertical lighting gradient
            tracePaper();
            const bodyGrad = new Cairo.LinearGradient(px, py, px, py + ph);
            bodyGrad.addColorStopRGB(0, lighten(r, 0.09), lighten(g, 0.09), lighten(b, 0.09));
            bodyGrad.addColorStopRGB(0.55, r, g, b);
            bodyGrad.addColorStopRGB(1, darken(r, 0.10), darken(g, 0.10), darken(b, 0.10));
            cr.setSource(bodyGrad);
            cr.fillPreserve();

            cr.save();
            cr.clip();

            // Matte adhesive top band with crease & fine highlight
            const stripH = Math.min(30, Math.max(20, (this._header?.height || 24) / scale));
            cr.rectangle(px, py, pw, stripH);
            cr.setSourceRGBA(light ? 0 : 1, light ? 0 : 1, light ? 0 : 1, light ? 0.06 : 0.07);
            cr.fill();
            cr.setLineWidth(1);
            cr.moveTo(px, py + stripH + 0.5);
            cr.lineTo(px + pw, py + stripH + 0.5);
            cr.setSourceRGBA(0, 0, 0, light ? 0.06 : 0.14);
            cr.stroke();
            cr.moveTo(px, py + stripH + 1.5);
            cr.lineTo(px + pw, py + stripH + 1.5);
            cr.setSourceRGBA(1, 1, 1, light ? 0.24 : 0.09);
            cr.stroke();

            // Deterministic subtle paper fiber grain (fixed seed prevents resize jitter)
            let seed = 0x51a7f31d;
            const rand = () => {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                return seed / 0x100000000;
            };
            const fibers = Math.min(360, Math.max(90, Math.round((pw * ph) / 260)));
            for (let i = 0; i < fibers; i++) {
                const fx = px + rand() * pw;
                const fy = py + rand() * ph;
                const len = 1 + rand() * 3.2;
                const ang = rand() * Math.PI * 2;
                const darkFiber = (i & 1) === 0;
                cr.setSourceRGBA(
                    darkFiber ? 0 : 1,
                    darkFiber ? 0 : 1,
                    darkFiber ? 0 : 1,
                    darkFiber ? 0.032 : 0.04);
                if (i % 3 === 0) {
                    cr.rectangle(fx, fy, 1, 1);
                    cr.fill();
                } else {
                    cr.setLineWidth(0.7);
                    cr.moveTo(fx, fy);
                    cr.lineTo(fx + Math.cos(ang) * len, fy + Math.sin(ang) * len);
                    cr.stroke();
                }
            }

            // Inner top-left paper highlight
            cr.setLineWidth(1);
            cr.moveTo(px + 0.5, py + ph);
            cr.lineTo(px + 0.5, py + 0.5);
            cr.lineTo(px + pw, py + 0.5);
            cr.setSourceRGBA(1, 1, 1, light ? 0.32 : 0.14);
            cr.stroke();

            // Crisp 2-layer triangular cast shadow behind the dog-ear fold
            cr.newPath();
            cr.moveTo(px + pw - fold - 5, py + ph);
            cr.lineTo(px + pw - fold - 2, py + ph - fold - 2);
            cr.lineTo(px + pw, py + ph - fold - 5);
            cr.lineTo(px + pw, py + ph);
            cr.closePath();
            cr.setSourceRGBA(0, 0, 0, 0.09);
            cr.fill();

            cr.newPath();
            cr.moveTo(px + pw - fold - 2, py + ph);
            cr.lineTo(px + pw - fold, py + ph - fold);
            cr.lineTo(px + pw, py + ph - fold - 2);
            cr.lineTo(px + pw, py + ph);
            cr.closePath();
            cr.setSourceRGBA(0, 0, 0, 0.14);
            cr.fill();

            cr.restore();

            // Subtle outer edge so light notes stand out over light desktops
            cr.newPath();
            cr.moveTo(px + 0.5, py + 0.5);
            cr.lineTo(px + pw - 0.5, py + 0.5);
            cr.lineTo(px + pw - 0.5, py + ph - fold);
            cr.lineTo(px + pw - fold, py + ph - 0.5);
            cr.lineTo(px + 0.5, py + ph - 0.5);
            cr.closePath();
            cr.setLineWidth(1);
            cr.setSourceRGBA(0, 0, 0, 0.16);
            cr.stroke();

            // 3D triangular dog-ear flap
            cr.newPath();
            cr.moveTo(px + pw - fold, py + ph);
            cr.lineTo(px + pw - fold, py + ph - fold);
            cr.lineTo(px + pw, py + ph - fold);
            cr.closePath();
            const flapGrad = new Cairo.LinearGradient(
                px + pw - fold, py + ph - fold,
                px + pw - fold * 0.25, py + ph - fold * 0.25);
            flapGrad.addColorStopRGB(0, darken(r, 0.20), darken(g, 0.20), darken(b, 0.20));
            flapGrad.addColorStopRGB(0.65, lighten(r, 0.18), lighten(g, 0.18), lighten(b, 0.18));
            flapGrad.addColorStopRGB(1, lighten(r, 0.30), lighten(g, 0.30), lighten(b, 0.30));
            cr.setSource(flapGrad);
            cr.fillPreserve();
            cr.setLineWidth(0.8);
            cr.setSourceRGBA(0, 0, 0, 0.16);
            cr.stroke();
        } finally {
            cr.$dispose();
        }
    }

    startMove(event) {
        startMove(this._ext, this.box, event, () => {
            if (!this._onDrop()) this.save();
        }, (x, y) => {
            this._glassBackdrop?.refresh();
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
            this._glassBackdrop?.refresh();
        }, () => this.save());
    }

    destroy() {
        if (this._paperRepaintId) {
            GLib.source_remove(this._paperRepaintId);
            this._paperRepaintId = 0;
        }
        this.detachView();
        this._destroyGlass();
        this.box.destroy();
    }
}
