import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import { SHELL_MAJOR } from './compat.js';

const FLAG_DISABLE_CLIPPED = Clutter.DrawDebugFlag?.DISABLE_CLIPPED_REDRAWS ?? 0;
const activeBackdrops = new Set();
let ownedDisableClipped = false;

function getDrawDebugFlags() {
    try {
        if (typeof Clutter.get_debug_flags === 'function')
            return Clutter.get_debug_flags()[1] ?? 0;
        if (typeof Meta.get_clutter_debug_flags === 'function')
            return Meta.get_clutter_debug_flags()[1] ?? 0;
    } catch (_) {
        // Unavailable on this Shell/Mutter build
    }
    return 0;
}

function setDisableClippedRedraws(enable) {
    if (!FLAG_DISABLE_CLIPPED) return;
    try {
        if (enable) {
            if (typeof Clutter.add_debug_flags === 'function')
                Clutter.add_debug_flags(0, FLAG_DISABLE_CLIPPED, 0);
            else if (typeof Meta.add_clutter_debug_flags === 'function')
                Meta.add_clutter_debug_flags(0, FLAG_DISABLE_CLIPPED, 0);
        } else {
            if (typeof Clutter.remove_debug_flags === 'function')
                Clutter.remove_debug_flags(0, FLAG_DISABLE_CLIPPED, 0);
            else if (typeof Meta.remove_clutter_debug_flags === 'function')
                Meta.remove_clutter_debug_flags(0, FLAG_DISABLE_CLIPPED, 0);
        }
    } catch (_) {
        // Unavailable on this Shell/Mutter build
    }
}

function acquireNoClip(actor) {
    const wasEmpty = activeBackdrops.size === 0;
    activeBackdrops.add(actor);
    if (wasEmpty && !(getDrawDebugFlags() & FLAG_DISABLE_CLIPPED)) {
        setDisableClippedRedraws(true);
        ownedDisableClipped = true;
    }
}

function releaseNoClip(actor) {
    activeBackdrops.delete(actor);
    if (activeBackdrops.size === 0 && ownedDisableClipped) {
        setDisableClippedRedraws(false);
        ownedDisableClipped = false;
    }
}

/**
 * Native live background blur using Shell.BlurEffect(BACKGROUND),
 * allowing wallpaper and hardware-accelerated windows (Brave, Terminal, etc.)
 * to show through smoothly with rounded-corner bleed masked by a 1px inset.
 * Disables Clutter clipped redraws only while at least one Glass note is mapped,
 * preventing partial-damage ghosting/square splits during motion.
 */
export const GlassBackdrop = GObject.registerClass(
class GlassBackdrop extends St.Widget {
    _init() {
        super._init({
            reactive: false,
            x_expand: true,
            y_expand: true,
            style: 'margin: 1px; background-color: transparent;',
        });

        this._effect = null;
        try {
            const blurProps = SHELL_MAJOR < 46
                ? { sigma: 7, mode: Shell.BlurMode.BACKGROUND, brightness: 0.95 }
                : { radius: 14, mode: Shell.BlurMode.BACKGROUND, brightness: 0.95 };
            this._effect = new Shell.BlurEffect(blurProps);
            this.add_effect_with_name('glass-blur', this._effect);
        } catch (e) {
            console.warn(`QuickNotes: Shell.BlurEffect unavailable — ${e}`);
            this._effect = null;
        }

        this._mappedId = this.connect('notify::mapped', () => {
            if (this.mapped && this.hasBlur) {
                acquireNoClip(this);
                this.refresh();
            } else {
                releaseNoClip(this);
            }
        });
    }

    get hasBlur() {
        return Boolean(this._effect);
    }

    vfunc_get_preferred_width(_forHeight) {
        return [0, 0];
    }

    vfunc_get_preferred_height(_forWidth) {
        return [0, 0];
    }

    refresh() {
        try { this._effect?.queue_repaint?.(); } catch (_) { /* ignore */ }
        this.queue_redraw();
    }

    updateStyle({ isDark = true } = {}) {
        if (this._effect && 'brightness' in this._effect)
            this._effect.brightness = isDark ? 0.95 : 1.0;
    }

    teardown() {
        if (this._mappedId) {
            try { this.disconnect(this._mappedId); } catch (_) { /* ignore */ }
            this._mappedId = 0;
        }
        releaseNoClip(this);
        if (this._effect) {
            try { this.remove_effect(this._effect); } catch (_) { /* ignore */ }
            this._effect = null;
        }
        this.destroy();
    }
});
