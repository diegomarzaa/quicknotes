import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const SHELL_MAJOR = Number.parseInt(Config.PACKAGE_VERSION.split('.')[0], 10) || 46;

export const ENCODER = new TextEncoder();
export const DECODER = new TextDecoder('utf-8');
export const STRICT_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const HAS_BOX_ORIENTATION = 'orientation' in St.BoxLayout.prototype;

const CLUTTER_CURSORS = {
    '-1,-1': 'NW_RESIZE',
    '-1,0': 'N_RESIZE',
    '-1,1': 'NE_RESIZE',
    '0,-1': 'W_RESIZE',
    '0,1': 'E_RESIZE',
    '1,-1': 'SW_RESIZE',
    '1,0': 'S_RESIZE',
    '1,1': 'SE_RESIZE',
};

const META_CURSORS = {
    '-1,-1': 'NW_RESIZE',
    '-1,0': 'NORTH_RESIZE',
    '-1,1': 'NE_RESIZE',
    '0,-1': 'WEST_RESIZE',
    '0,1': 'EAST_RESIZE',
    '1,-1': 'SW_RESIZE',
    '1,0': 'SOUTH_RESIZE',
    '1,1': 'SE_RESIZE',
};

const GNOME_ACCENTS = {
    blue: '#3584e4',
    teal: '#2190a4',
    green: '#3a944a',
    yellow: '#c88800',
    orange: '#ed5b00',
    red: '#e62d42',
    pink: '#d56199',
    purple: '#9141ac',
    slate: '#6f8396',
};

const YARU_ACCENTS = {
    orange: '#e95420',
    default: '#e95420',
    bark: '#787859',
    sage: '#657b69',
    olive: '#4b8501',
    viridian: '#03875b',
    prussiangreen: '#308280',
    blue: '#0073e5',
    purple: '#7764d8',
    magenta: '#b34cb3',
    red: '#da3450',
    wartybrown: '#b39169',
    yellow: '#c88800',
};

/**
 * Convert a UTF-8 byte offset (as returned by Clutter.Text.coords_to_position)
 * to a Unicode codepoint offset without allocating or decoding buffers.
 */
export function utf8ByteToCharOffset(text, byteOffset) {
    if (byteOffset <= 0 || !text) return 0;
    let bytes = 0;
    let chars = 0;
    for (const ch of text) {
        const cp = ch.codePointAt(0);
        const len = cp > 0xFFFF ? 4 : cp > 0x7FF ? 3 : cp > 0x7F ? 2 : 1;
        if (bytes + len > byteOffset) break;
        bytes += len;
        chars += 1;
    }
    return chars;
}

/**
 * Create a vertical St.BoxLayout compatible with GNOME Shell 45–51.
 * GNOME 48 deprecated `vertical` and GNOME 51 removed it.
 */
export function verticalBox(props = {}) {
    if (HAS_BOX_ORIENTATION) {
        const { vertical: _ignored, ...rest } = props;
        return new St.BoxLayout({ orientation: Clutter.Orientation.VERTICAL, ...rest });
    }
    const { orientation: _ignored, ...rest } = props;
    return new St.BoxLayout({ vertical: true, ...rest });
}

/**
 * Attach a child to an St.ScrollView across GNOME Shell 45–51.
 */
export function setScrollChild(scroll, child) {
    if (typeof scroll.set_child === 'function')
        scroll.set_child(child);
    else if (typeof scroll.add_child === 'function')
        scroll.add_child(child);
    else
        scroll.add_actor(child);
}

/**
 * Retrieve scroll adjustments across GNOME Shell 45 (vscroll/hscroll) and 46–51.
 */
export function getScrollAdjustments(scroll) {
    if (!scroll) return { h: null, v: null };
    if (SHELL_MAJOR >= 46) {
        return {
            h: scroll.hadjustment ?? null,
            v: scroll.vadjustment ?? null,
        };
    }
    return {
        h: scroll.hadjustment ?? scroll.hscroll?.adjustment ?? null,
        v: scroll.vadjustment ?? scroll.vscroll?.adjustment ?? null,
    };
}

/** True on GNOME 50+ where each actor manages its own cursor type. */
export function usesPerActorCursor(actor) {
    return typeof actor?.set_cursor_type === 'function';
}

/**
 * Set a directional resize cursor (or restore default/inherit when dirKey is null).
 * Properly handles NORTH_RESIZE vs N_RESIZE naming across GNOME 45–51.
 */
export function setActorCursor(actor, dirKey) {
    if (usesPerActorCursor(actor)) {
        const name = dirKey ? (CLUTTER_CURSORS[dirKey] ?? 'INHERIT') : 'INHERIT';
        actor.set_cursor_type(Clutter.CursorType[name]);
    } else {
        const name = dirKey ? (META_CURSORS[dirKey] ?? 'DEFAULT') : 'DEFAULT';
        global.display.set_cursor(Meta.Cursor[name]);
    }
}

/**
 * Clone a Clutter.Color (45–46) or Cogl.Color (47–51) with a new alpha byte (0–255).
 */
export function colorWithAlpha(color, alphaByte) {
    const alpha = Math.max(0, Math.min(255, Math.round(alphaByte)));
    if (typeof color?.copy === 'function') {
        const copy = color.copy();
        copy.alpha = alpha;
        return copy;
    }
    return new Cogl.Color({
        red: color.red,
        green: color.green,
        blue: color.blue,
        alpha,
    });
}

/**
 * Close a PopupMenu safely across GNOME 45–51.
 * GNOME 51 replaced the animation enum argument with `{ animate }`.
 */
export function closeMenu(menu, animate = true) {
    if (!menu) return;
    if (animate) {
        menu.close();
    } else if (SHELL_MAJOR >= 51) {
        menu.close({ animate: false });
    } else {
        menu.close(0);
    }
}

/** Check GNOME 51 reduced-motion accessibility preference safely. */
export function useReducedMotion() {
    try {
        const stSettings = St.Settings.get?.();
        const reduced = St.ReducedMotion?.REDUCE;
        if (stSettings && reduced !== undefined)
            return stSettings.reducedMotion === reduced;
    } catch (_) {
        // Older GNOME Shell without St.ReducedMotion
    }
    return false;
}

/**
 * Animate an actor with ease(), or apply properties immediately when reduced motion is enabled.
 */
export function easeOrSet(actor, props) {
    if (useReducedMotion()) {
        const { duration: _d, mode: _m, delay: _l, onComplete, onStopped, ...targets } = props;
        for (const [k, v] of Object.entries(targets))
            actor[k] = v;
        onComplete?.();
        onStopped?.(true);
        return;
    }
    actor.ease(props);
}

/**
 * Detect the desktop accent color as a #rrggbb hex string.
 * Checks GNOME 47+ `accent-color` first, then Ubuntu Yaru theme suffix, falling back to Adwaita blue.
 */
export function detectAccentHex(interfaceSettings = null) {
    try {
        const settings = interfaceSettings ?? new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
        if (settings.settings_schema?.has_key('accent-color')) {
            const accent = settings.get_string('accent-color');
            if (GNOME_ACCENTS[accent])
                return GNOME_ACCENTS[accent];
        }
        const theme = (settings.get_string('gtk-theme') || '').toLowerCase();
        if (theme.startsWith('yaru')) {
            const stripped = theme.replace(/-dark$/, '').replace(/^yaru-?/, '');
            if (stripped && YARU_ACCENTS[stripped])
                return YARU_ACCENTS[stripped];
            return YARU_ACCENTS.orange;
        }
    } catch (_) {
        // Fallback below
    }
    return GNOME_ACCENTS.blue;
}

/**
 * Determine whether the active shell theme surface is dark.
 */
export function isDarkTheme(stWidget = null, interfaceSettings = null) {
    try {
        if (stWidget?.mapped) {
            const bg = stWidget.get_theme_node().get_background_color();
            if (bg && bg.alpha > 120) {
                const lum = (0.2126 * bg.red + 0.7152 * bg.green + 0.0722 * bg.blue) / 255;
                return lum < 0.5;
            }
        }
    } catch (_) {
        // Fall through to interface settings
    }
    try {
        const settings = interfaceSettings ?? new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
        if (settings.settings_schema?.has_key('color-scheme')) {
            const scheme = settings.get_string('color-scheme');
            if (scheme === 'prefer-dark') return true;
            if (scheme === 'prefer-light') return false;
        }
        const theme = (settings.get_string('gtk-theme') || '').toLowerCase();
        if (theme.includes('dark')) return true;
        if (theme) return false;
    } catch (_) {
        // Default dark shell panel
    }
    return true;
}

/** Parse #rgb or #rrggbb hex string into [r, g, b] (0–255). */
export function hexToRgb(hex) {
    if (!hex || typeof hex !== 'string' || hex.length < 4)
        return [128, 128, 128];
    const clean = hex.startsWith('#') ? hex.slice(1) : hex;
    if (clean.length === 3) {
        return [
            parseInt(clean[0] + clean[0], 16) || 0,
            parseInt(clean[1] + clean[1], 16) || 0,
            parseInt(clean[2] + clean[2], 16) || 0,
        ];
    }
    if (clean.length >= 6) {
        return [
            parseInt(clean.slice(0, 2), 16) || 0,
            parseInt(clean.slice(2, 4), 16) || 0,
            parseInt(clean.slice(4, 6), 16) || 0,
        ];
    }
    return [128, 128, 128];
}

export function hexToRgba(hex, alpha) {
    const [r, g, b] = hexToRgb(hex);
    return `rgba(${r},${g},${b},${alpha})`;
}

/**
 * Build a Clutter.Color (45–46) or Cogl.Color (47–51) from a hex string and alpha byte (0–255).
 */
export function colorFromHex(hex, alphaByte = 255) {
    const [red, green, blue] = hexToRgb(hex);
    const alpha = Math.max(0, Math.min(255, Math.round(alphaByte)));
    if (typeof Clutter.Color === 'function')
        return new Clutter.Color({ red, green, blue, alpha });
    return new Cogl.Color({ red, green, blue, alpha });
}

/** Return true when dark ink gives better contrast on `hex`. */
export function isLightHex(hex) {
    return contrastTextForHex(hex) === '#1a1a1a';
}

/** Return [r16, g16, b16] scaled 0–65535 for Pango color attributes. */
export function rgbToPango16(hex) {
    const [r, g, b] = hexToRgb(hex);
    return [r * 257, g * 257, b * 257];
}

/** Compute relative WCAG luminance (0–1) and return high-contrast foreground hex. */
export function contrastTextForHex(hex) {
    const toLinear = (c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const [r, g, b] = hexToRgb(hex);
    const lum = 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    return lum > 0.42 ? '#1a1a1a' : '#ffffff';
}

/**
 * Return the work area rectangle `{ x, y, width, height }` for the monitor
 * containing (x, y), or the nearest monitor if (x, y) is outside all monitors.
 */
export function safeWorkAreaForPoint(x, y) {
    const monitors = Main.layoutManager?.monitors ?? [];
    if (!monitors.length)
        return { x: 0, y: 0, width: global.stage.width, height: global.stage.height };

    let bestIdx = Main.layoutManager.primaryIndex ?? 0;
    let bestDist = Infinity;

    for (let i = 0; i < monitors.length; i++) {
        const m = monitors[i];
        const inside = x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height;
        if (inside) {
            bestIdx = i;
            break;
        }
        const cx = Math.max(m.x, Math.min(x, m.x + m.width));
        const cy = Math.max(m.y, Math.min(y, m.y + m.height));
        const dist = Math.hypot(x - cx, y - cy);
        if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
        }
    }

    const wa = Main.layoutManager.getWorkAreaForMonitor(bestIdx);
    if (wa && wa.width > 0 && wa.height > 0)
        return wa;
    const m = monitors[bestIdx] ?? monitors[0];
    return { x: m.x, y: m.y, width: m.width, height: m.height };
}
