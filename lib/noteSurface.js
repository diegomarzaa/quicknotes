import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import { getScrollAdjustments, hexToRgb, hexToRgba, isLightHex } from './compat.js';
import { GlassBackdrop } from './liquidGlass.js';

export const POSTIT_DEFAULT_HEX = '#f7e278';

/** Text colors of each note style. A null ink keeps the ones of the theme. */
export function noteInk(styleMode, color, isDark) {
    const plain = { ink: null, light: null, link: null, mono: false };
    switch (styleMode) {
        case 'postit': {
            const light = isLightHex(color || POSTIT_DEFAULT_HEX);
            return { ...plain, ink: light ? '#1f1a10' : '#f7f5f0', light };
        }
        case 'vivid': {
            if (!color) return plain;
            const light = isLightHex(color);
            return { ...plain, ink: light ? '#1a1a1a' : '#ffffff', light };
        }
        case 'glass':
            return {
                ...plain,
                ink: isDark ? '#ffffff' : '#14171c',
                light: !isDark,
                link: isDark ? '#8cc4ff' : '#0b4da2',
            };
        case 'notebook':
            return { ...plain, ink: '#22201d', light: true, link: '#1a5fb4' };
        case 'outline':
            return {
                ...plain,
                ink: isDark ? '#f2f4f8' : '#1b1d22',
                light: !isDark,
                link: isDark ? '#78b7ff' : '#1a5fb4',
            };
        case 'terminal':
            return { ink: '#e6edf3', light: false, link: '#79c0ff', mono: true };
        default:
            return plain;
    }
}

/**
 * Paper, glass and ruled lines behind a note. Subclasses provide `_frame` (where
 * the glass goes), `_paperCanvas` and the geometry of their header and content.
 */
export class NoteSurface {
    constructor() {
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
        this._paper = { header: 24, scrollTop: 30, margin: { x: 22.5, y: 0 }, rules: [], step: 20 };
        this.inkHex = null;
        this.isLightSurface = null;
        this._styleLinkHex = null;
        this._monospace = false;
    }

    /** Store the new style. Returns the ink color, or null for the theme one. */
    _setStyle(styleMode, color, isDark, fontScale) {
        this._styleMode = styleMode;
        this._color = color;
        this._isDark = Boolean(isDark);
        this._fontScale = Math.max(70, Math.min(200, Math.round(fontScale || 100)));
        this._paperHex = color || POSTIT_DEFAULT_HEX;
        const { ink, light, link, mono } = noteInk(styleMode, color, this._isDark);
        this.inkHex = ink;
        this.isLightSurface = light;
        this._styleLinkHex = link;
        this._monospace = mono;

        this._paperCanvas.visible = ['postit', 'glass', 'notebook'].includes(styleMode);
        if (styleMode === 'glass') {
            this._ensureGlass();
            this._glassBackdrop.updateStyle({ isDark: this._isDark });
            this._glassBackdrop.refresh();
        } else {
            this._destroyGlass();
        }
        return ink;
    }

    _connectCanvas() {
        this._paperCanvas.connect('repaint', (area) => this._paintPaper(area));
        this._paperCanvas.connect('notify::allocation', () => this._schedulePaperRepaint());
        this._paperCanvas.connect('notify::mapped', () => this._schedulePaperRepaint());
    }

    refreshGlass() {
        this._glassBackdrop?.refresh();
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
            this._measurePaper();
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

    /**
     * Take every measure the paper needs. It must happen before painting: asking
     * an actor for its size or position can force a layout, which repaints the
     * canvas inside its own repaint and crashes GNOME Shell.
     */
    _measurePaper() {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;
        const header = finite(this._headerHeight(scale), 24);
        const paper = this._paper = {
            header,
            scrollTop: header + 6,
            margin: { x: 22.5, y: 0 },
            rules: [],
            step: Math.max(10, Math.round(20 * (this._fontScale / 100))),
        };
        if (this._styleMode !== 'notebook') return;

        const margin = this._marginRule(scale);
        paper.margin = { x: finite(margin.x, 22.5), y: finite(margin.y, 0) };

        const view = this._attachedView;
        if (!view?.scroll?.mapped || view.dropped || !view.scroll.has_allocation()) return;
        const viewportTop = (this._contentTop() + view.actor.get_allocation_box().y1 +
            view.scroll.get_allocation_box().y1) / scale;
        paper.scrollTop = Math.max(header, finite(viewportTop, header + 6));

        const { v } = getScrollAdjustments(view.scroll);
        const scrollPx = v?.value ?? 0;
        const bottom = paper.scrollTop + view.scroll.height / scale;
        // Returns false once below the visible area
        const addRule = (px) => {
            const y = paper.scrollTop + (px - scrollPx) / scale;
            if (!Number.isFinite(y) || y > bottom) return false;
            if (y >= paper.scrollTop - 2) paper.rules.push(y);
            return true;
        };

        let stepPx = Infinity;
        if (view.textActor?.has_allocation()) {
            // Text lines: a bit below the baseline
            const ct = view.textActor;
            const layout = ct.get_layout();
            const iter = layout.get_iter();
            do {
                const [, log] = iter.get_line_extents();
                const base = iter.get_baseline();
                if (log.height > 0) stepPx = Math.min(stepPx, log.height / Pango.SCALE);
                if (!addRule((base + (log.y + log.height - base) * 0.42) / Pango.SCALE)) break;
            } while (iter.next_line());
            // All lines may be headings (NEVER call ct.get_font_description())
            if (ct.font_name) {
                const metrics = layout.get_context().get_metrics(
                    Pango.FontDescription.from_string(ct.font_name), null);
                const metricPx = (metrics.get_ascent() + metrics.get_descent()) / Pango.SCALE;
                if (metricPx > 0 && stepPx > metricPx + 4) stepPx = metricPx + 2;
            }
        } else if (view.type === 'tasks' && view.list) {
            for (const row of view.list.get_children().slice(0, -1)) {
                if (!row.has_allocation()) continue;
                const { y1, y2 } = row.get_allocation_box();
                if (y2 > y1) stepPx = Math.min(stepPx, y2 - y1);
                if (!addRule(y2)) break;
            }
        }
        if (Number.isFinite(stepPx)) paper.step = Math.max(10, stepPx / scale);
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

            // Horizontal ruled lines, clipped to the scroll area
            const { scrollTop, rules, step, margin } = this._paper;
            const drawRule = (y) => {
                const yy = Math.round(y) + 0.5;
                cr.moveTo(0, yy);
                cr.lineTo(w, yy);
                cr.stroke();
            };
            cr.save();
            cr.rectangle(0, scrollTop, w, Math.max(0, h - scrollTop - 2));
            cr.clip();
            cr.setLineWidth(0.8);
            cr.setSourceRGBA(0.42, 0.57, 0.78, 0.28);
            for (const y of rules) drawRule(y);
            for (let y = (rules.at(-1) ?? scrollTop) + step; y < h - 2; y += step)
                drawRule(y);
            cr.restore();

            // Vertical margin rule in tab color (or classic notebook rose)
            const [mr, mg, mb] = hexToRgb(this._color || '#d45b68');
            cr.setLineWidth(1.2);
            cr.setSourceRGBA(mr / 255, mg / 255, mb / 255, 0.62);
            cr.moveTo(margin.x, margin.y);
            cr.lineTo(margin.x, h);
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
            const stripH = this._paper.header;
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

    _teardownSurface() {
        if (this._paperRepaintId) {
            GLib.source_remove(this._paperRepaintId);
            this._paperRepaintId = 0;
        }
        this.detachView();
        this._destroyGlass();
    }
}

/** Fills its parent plus a margin around it, to paint behind a popup's padding. */
const OutsetBin = GObject.registerClass(
class QuickNotesOutsetBin extends St.Widget {
    _init() {
        super._init({ reactive: false, x_expand: true, y_expand: true });
        this.outset = { left: 0, top: 0, right: 0, bottom: 0 };
    }

    vfunc_get_preferred_width(_forHeight) {
        return [0, 0];
    }

    vfunc_get_preferred_height(_forWidth) {
        return [0, 0];
    }

    vfunc_allocate(box) {
        const { left, top, right, bottom } = this.outset;
        const outer = new Clutter.ActorBox({
            x1: box.x1 - left, y1: box.y1 - top, x2: box.x2 + right, y2: box.y2 + bottom,
        });
        this.set_allocation(outer);
        const inner = new Clutter.ActorBox({
            x1: 0, y1: 0, x2: outer.x2 - outer.x1, y2: outer.y2 - outer.y1,
        });
        for (const child of this.get_children()) child.allocate(inner);
    }
});

/** Applies the style of the active tab to the whole panel, menu or floating. */
export class PanelSurface extends NoteSurface {
    constructor(ext, { root, mainBox, header, content }) {
        super();
        this._ext = ext;
        this._root = root;
        this._mainBox = mainBox;
        this._header = header;
        this._content = content;
        this._container = null;

        this._frame = new OutsetBin();
        this._paperCanvas = new St.DrawingArea({ reactive: false, visible: false });
        this._connectCanvas();
        this._frame.add_child(this._paperCanvas);
        root.insert_child_at_index(this._frame, 0);
    }

    /** The popup box that holds the panel now: its background shows the style. */
    setContainer(container) {
        if (container === this._container) return;
        if (this._container) {
            this._container.disconnect(this._allocationId);
            this._container.set_style('');
        }
        this._container = container;
        this._allocationId = container?.connect('notify::allocation', () => this._queueOutset());
    }

    update({ color = '', styleMode = 'subtle', isDark = true, fontScale = 100 } = {}) {
        const ink = this._setStyle(styleMode, color, isDark, fontScale);
        this._root.set_style(ink ? `color: ${ink};` : '');

        const clear = 'border-color: transparent;';
        let box = '';
        let content = `background-color: ${color ? hexToRgba(color, 0.08) : 'transparent'};`;
        switch (ink ? styleMode : null) {
            case 'postit':
                box = `background-color: transparent; ${clear} box-shadow: none;`;
                content = `background-color: transparent; ${clear}`;
                break;
            case 'vivid': {
                // Darker around the note, so that the active tab stands out
                const dark = hexToRgb(color).map(c => Math.round(c * 0.84)).join(',');
                box = `background-color: rgb(${dark}); border-color: rgba(0,0,0,0.16);`;
                content = `background-color: ${color}; ${clear}`;
                break;
            }
            case 'glass':
                box = `background-color: rgba(0,0,0,0.005); ${clear} border-radius: 6px;`;
                content = `background-color: transparent; border-color: ${
                    this._isDark ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.09)'};`;
                break;
            case 'notebook':
                box = `background-color: transparent; ${clear} border-radius: 6px;`;
                content = `background-color: transparent; ${clear} padding-left: 24px;`;
                break;
            case 'outline': {
                const border = color ||
                    (this._isDark ? 'rgba(200,210,225,0.58)' : 'rgba(60,70,85,0.50)');
                box = `background-color: ${this._isDark
                    ? 'rgba(18,20,25,0.62)' : 'rgba(250,251,253,0.74)'}; border-color: ${border};`;
                content = `background-color: transparent; ${clear}`;
                break;
            }
            case 'terminal':
                box = `background-color: #1c2026; border-color: ${
                    color ? hexToRgba(color, 0.45) : 'rgba(255,255,255,0.14)'};`;
                content = `background-color: #14161a; border-color: rgba(255,255,255,0.10);`;
                break;
            default:
                if (styleMode === 'default' && color)
                    content += ` border: none; border-top: 2px solid ${color};`;
        }
        this._container?.set_style(box);
        this._content.set_style(content);
        this._queueOutset();
        this._syncNotebookSignals();
        this._schedulePaperRepaint();
    }

    /** Measure the padding between the panel and the popup box around it. */
    _queueOutset() {
        this._ext._later(() => {
            const container = this._container;
            if (!container?.has_allocation() || !this._root.has_allocation()) return;
            let left = 0;
            let top = 0;
            for (let actor = this._root; actor !== container; actor = actor.get_parent()) {
                if (!actor) return;
                const { x1, y1 } = actor.get_allocation_box();
                left += x1;
                top += y1;
            }
            const right = container.width - this._root.width - left;
            const bottom = container.height - this._root.height - top;
            const old = this._frame.outset;
            if (![left, top, right, bottom].every(Number.isFinite) ||
                (old.left === left && old.top === top && old.right === right && old.bottom === bottom))
                return;
            this._frame.outset = { left, top, right, bottom };
            this._frame.queue_relayout();
        });
    }

    _contentTop() {
        if (!this._content.has_allocation()) return this._frame.outset.top;
        return this._frame.outset.top + this._mainBox.get_allocation_box().y1 +
            this._content.get_allocation_box().y1;
    }

    _headerHeight(scale) {
        return Math.max(20, (this._frame.outset.top + this._header.height) / scale);
    }

    _marginRule(scale) {
        const x = this._frame.outset.left +
            (this._content.has_allocation() ? this._content.get_allocation_box().x1 : 0);
        return { x: Math.round(x / scale) + 16.5, y: this._contentTop() / scale };
    }

    destroy() {
        this._teardownSurface();
        this.setContainer(null);
        this._paperCanvas = null;
    }
}
