import Cairo from 'cairo';
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';

export const PINNED_STYLES = ['subtle', 'default', 'vivid', 'postit', 'glass', 'notebook', 'outline', 'terminal'];

export const STYLE_LABELS = {
    subtle: 'Subtle',
    default: 'Accent',
    vivid: 'Vivid',
    postit: 'Post-it',
    glass: 'Glass',
    notebook: 'Notebook',
    outline: 'HUD',
    terminal: 'Terminal',
};

const SAMPLE_COLORS = [
    '#3584e4',
    '#f5c211',
    '#2ec27e',
    '#e66100',
    '#9141ac',
    '#e01b24',
];

const POSTIT_DEFAULT_HEX = '#f7e278';

function hexToRgb(hex) {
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

function hexNorm(hex) {
    const [r, g, b] = hexToRgb(hex);
    return [r / 255, g / 255, b / 255];
}

function contrastTextForHex(hex) {
    const toLinear = (c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const [r, g, b] = hexToRgb(hex);
    const lum = 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    return lum > 0.42 ? '#1a1a1a' : '#ffffff';
}

function isLightHex(hex) {
    return contrastTextForHex(hex) === '#1a1a1a';
}

function roundedRect(cr, x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

function drawText(cr, text, x, y, maxW, {
    font = 'Sans',
    px = 11,
    weight = null,
    style = null,
    rgba = [1, 1, 1, 1],
    ellipsize = true,
    markup = false,
    align = 'left',
} = {}) {
    const layout = PangoCairo.create_layout(cr);
    const desc = Pango.FontDescription.from_string(font);
    desc.set_absolute_size(px * Pango.SCALE);
    if (weight !== null) desc.set_weight(weight);
    if (style !== null) desc.set_style(style);
    layout.set_font_description(desc);
    if (markup) layout.set_markup(text, -1);
    else layout.set_text(text, -1);
    if (maxW > 0) {
        layout.set_width(Math.round(maxW * Pango.SCALE));
        if (ellipsize) layout.set_ellipsize(Pango.EllipsizeMode.END);
    }
    if (align === 'center') layout.set_alignment(Pango.Alignment.CENTER);
    else if (align === 'right') layout.set_alignment(Pango.Alignment.RIGHT);
    cr.setSourceRGBA(...rgba);
    cr.moveTo(x, y);
    PangoCairo.show_layout(cr, layout);
    const [tw, th] = layout.get_pixel_size();
    return { w: tw, h: th };
}

function drawPinGlyph(cr, cx, cy, size, rgba) {
    cr.save();
    cr.translate(cx, cy);
    cr.rotate(Math.PI / 4);
    cr.setSourceRGBA(...rgba);
    // Flat head
    cr.rectangle(-size * 0.34, -size * 0.45, size * 0.68, size * 0.16);
    cr.fill();
    // Stem
    cr.rectangle(-size * 0.15, -size * 0.29, size * 0.30, size * 0.36);
    cr.fill();
    // Collar
    cr.rectangle(-size * 0.40, size * 0.05, size * 0.80, size * 0.14);
    cr.fill();
    // Needle
    cr.setLineWidth(Math.max(1, size * 0.12));
    cr.moveTo(0, size * 0.19);
    cr.lineTo(0, size * 0.52);
    cr.stroke();
    cr.restore();
}

function drawPill(cr, text, cx, cy, {
    bg = [0, 0, 0, 0.58],
    border = [1, 1, 1, 0.18],
    fg = [1, 1, 1, 0.96],
    px = 10,
    padX = 10,
    padY = 4,
} = {}) {
    const layout = PangoCairo.create_layout(cr);
    const desc = Pango.FontDescription.from_string('Sans');
    desc.set_absolute_size(px * Pango.SCALE);
    desc.set_weight(Pango.Weight.SEMIBOLD);
    layout.set_font_description(desc);
    layout.set_text(text, -1);
    const [tw, th] = layout.get_pixel_size();
    const pw = tw + padX * 2;
    const ph = th + padY * 2;
    const rx = cx - pw / 2;
    const ry = cy - ph / 2;

    roundedRect(cr, rx, ry, pw, ph, ph / 2);
    cr.setSourceRGBA(...bg);
    cr.fillPreserve();
    cr.setLineWidth(1);
    cr.setSourceRGBA(...border);
    cr.stroke();

    cr.setSourceRGBA(...fg);
    cr.moveTo(rx + padX, ry + padY);
    PangoCairo.show_layout(cr, layout);
}

function drawPostitSurface(cr, x, y, w, h, paperHex, compact) {
    const [r, g, b] = hexNorm(paperHex);
    const light = isLightHex(paperHex);
    const fold = compact
        ? Math.min(10, Math.max(6, Math.floor(Math.min(w, h) * 0.22)))
        : Math.min(16, Math.max(10, Math.floor(Math.min(w, h) * 0.18)));
    const lighten = (c, amt) => Math.min(1, c + (1 - c) * amt);
    const darken = (c, amt) => Math.max(0, c * (1 - amt));

    const tracePaper = (ox = 0, oy = 0) => {
        cr.newPath();
        cr.moveTo(x + ox, y + oy);
        cr.lineTo(x + w + ox, y + oy);
        cr.lineTo(x + w + ox, y + h - fold + oy);
        cr.lineTo(x + w - fold + ox, y + h + oy);
        cr.lineTo(x + ox, y + h + oy);
        cr.closePath();
    };

    // Subtle 3-layer drop shadow matching the crisp 45° silhouette
    const shScale = compact ? 0.65 : 1;
    for (const [ox, oy, alpha] of [[3.2, 4.8, 0.035], [2, 3, 0.055], [1, 1.5, 0.09]]) {
        tracePaper(ox * shScale, oy * shScale);
        cr.setSourceRGBA(0, 0, 0, alpha);
        cr.fill();
    }

    // Paper silhouette with vertical lighting gradient
    tracePaper();
    const bodyGrad = new Cairo.LinearGradient(x, y, x, y + h);
    bodyGrad.addColorStopRGB(0, lighten(r, 0.09), lighten(g, 0.09), lighten(b, 0.09));
    bodyGrad.addColorStopRGB(0.55, r, g, b);
    bodyGrad.addColorStopRGB(1, darken(r, 0.10), darken(g, 0.10), darken(b, 0.10));
    cr.setSource(bodyGrad);
    cr.fillPreserve();

    cr.save();
    cr.clip();

    // Matte adhesive top band with crease & fine highlight
    const stripH = compact ? 13 : 22;
    cr.rectangle(x, y, w, stripH);
    cr.setSourceRGBA(light ? 0 : 1, light ? 0 : 1, light ? 0 : 1, light ? 0.06 : 0.07);
    cr.fill();
    cr.setLineWidth(1);
    cr.moveTo(x, y + stripH + 0.5);
    cr.lineTo(x + w, y + stripH + 0.5);
    cr.setSourceRGBA(0, 0, 0, light ? 0.06 : 0.14);
    cr.stroke();
    cr.moveTo(x, y + stripH + 1.5);
    cr.lineTo(x + w, y + stripH + 1.5);
    cr.setSourceRGBA(1, 1, 1, light ? 0.24 : 0.09);
    cr.stroke();

    // Deterministic subtle paper fiber grain
    let seed = 0x51a7f31d;
    const rand = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0x100000000;
    };
    const fibers = compact
        ? 45
        : Math.min(240, Math.max(80, Math.round((w * h) / 140)));
    for (let i = 0; i < fibers; i++) {
        const fx = x + rand() * w;
        const fy = y + rand() * h;
        const len = 1 + rand() * (compact ? 2 : 3);
        const ang = rand() * Math.PI * 2;
        const darkFiber = (i & 1) === 0;
        cr.setSourceRGBA(
            darkFiber ? 0 : 1,
            darkFiber ? 0 : 1,
            darkFiber ? 0 : 1,
            darkFiber ? 0.036 : 0.045);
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
    cr.moveTo(x + 0.5, y + h);
    cr.lineTo(x + 0.5, y + 0.5);
    cr.lineTo(x + w, y + 0.5);
    cr.setSourceRGBA(1, 1, 1, light ? 0.32 : 0.14);
    cr.stroke();

    // Crisp 2-layer triangular cast shadow behind the dog-ear fold
    cr.newPath();
    cr.moveTo(x + w - fold - 5, y + h);
    cr.lineTo(x + w - fold - 2, y + h - fold - 2);
    cr.lineTo(x + w, y + h - fold - 5);
    cr.lineTo(x + w, y + h);
    cr.closePath();
    cr.setSourceRGBA(0, 0, 0, 0.09);
    cr.fill();

    cr.newPath();
    cr.moveTo(x + w - fold - 2, y + h);
    cr.lineTo(x + w - fold, y + h - fold);
    cr.lineTo(x + w, y + h - fold - 2);
    cr.lineTo(x + w, y + h);
    cr.closePath();
    cr.setSourceRGBA(0, 0, 0, 0.14);
    cr.fill();

    cr.restore();

    // Subtle outer paper edge
    cr.newPath();
    cr.moveTo(x + 0.5, y + 0.5);
    cr.lineTo(x + w - 0.5, y + 0.5);
    cr.lineTo(x + w - 0.5, y + h - fold);
    cr.lineTo(x + w - fold, y + h - 0.5);
    cr.lineTo(x + 0.5, y + h - 0.5);
    cr.closePath();
    cr.setLineWidth(1);
    cr.setSourceRGBA(0, 0, 0, 0.16);
    cr.stroke();

    // 3D triangular dog-ear flap
    cr.newPath();
    cr.moveTo(x + w - fold, y + h);
    cr.lineTo(x + w - fold, y + h - fold);
    cr.lineTo(x + w, y + h - fold);
    cr.closePath();
    const flapGrad = new Cairo.LinearGradient(
        x + w - fold, y + h - fold,
        x + w - fold * 0.25, y + h - fold * 0.25);
    flapGrad.addColorStopRGB(0, darken(r, 0.20), darken(g, 0.20), darken(b, 0.20));
    flapGrad.addColorStopRGB(0.65, lighten(r, 0.18), lighten(g, 0.18), lighten(b, 0.18));
    flapGrad.addColorStopRGB(1, lighten(r, 0.30), lighten(g, 0.30), lighten(b, 0.30));
    cr.setSource(flapGrad);
    cr.fillPreserve();
    cr.setLineWidth(0.8);
    cr.setSourceRGBA(0, 0, 0, 0.16);
    cr.stroke();
}

function drawPinnedNoteCard(cr, x, y, w, h, {
    styleMode = 'default',
    color = '',
    isDark = true,
    fontScale = 100,
    opacity = 96,
    compact = false,
    hovered = false,
} = {}) {
    const isPostit = styleMode === 'postit';
    const isVivid = styleMode === 'vivid' && Boolean(color);
    const isGlass = styleMode === 'glass';
    const isNotebook = styleMode === 'notebook';
    const isOutline = styleMode === 'outline';
    const isTerminal = styleMode === 'terminal';
    const hasAccent = Boolean(color);

    const cardRadius = isGlass
        ? (compact ? 8 : 14)
        : isNotebook
            ? (compact ? 4 : 6)
            : isTerminal
                ? (compact ? 5 : 8)
                : (compact ? 6 : 10);
    const headerH = compact ? 13 : 22;

    let inkHex = isDark ? '#f2f2f2' : '#1f1f1f';
    let lightSurface = !isDark;
    let bodyFont = 'Sans';
    let headerAccentHex = null;
    if (isPostit) {
        const paperHex = color || POSTIT_DEFAULT_HEX;
        lightSurface = isLightHex(paperHex);
        inkHex = lightSurface ? '#1f1a10' : '#f7f5f0';
    } else if (isVivid) {
        lightSurface = isLightHex(color);
        inkHex = lightSurface ? '#1a1a1a' : '#ffffff';
    } else if (isGlass) {
        lightSurface = !isDark;
        inkHex = isDark ? '#f7f9fc' : '#16181d';
    } else if (isNotebook) {
        lightSurface = true;
        inkHex = '#22201d';
    } else if (isOutline) {
        lightSurface = !isDark;
        inkHex = isDark ? '#f2f4f8' : '#1b1d22';
    } else if (isTerminal) {
        lightSurface = false;
        inkHex = '#e6edf3';
        bodyFont = 'Monospace';
        headerAccentHex = color || '#33d17a';
    }
    const [ir, ig, ib] = hexNorm(inkHex);
    const ink = (a = 1) => [ir, ig, ib, a];

    const isPeeking = !compact && opacity < 10 && hovered;
    const alpha = compact
        ? 1
        : isPeeking ? 120 / 255 : Math.max(0, Math.min(100, opacity)) / 100;
    if (!compact) cr.pushGroup();

    if (isPostit) {
        drawPostitSurface(cr, x, y, w, h, color || POSTIT_DEFAULT_HEX, compact);
    } else if (isGlass) {
        // Soft glass depth shadow
        roundedRect(cr, x, y + 3, w, h, cardRadius);
        cr.setSourceRGBA(0, 0, 0, isDark ? 0.28 : 0.16);
        cr.fill();

        // Translucent frosted liquid body
        roundedRect(cr, x, y, w, h, cardRadius);
        if (isDark) cr.setSourceRGBA(0.10, 0.12, 0.18, compact ? 0.62 : 0.42);
        else cr.setSourceRGBA(0.95, 0.97, 1.0, compact ? 0.68 : 0.44);
        cr.fillPreserve();

        if (hasAccent) {
            const [tr, tg, tb] = hexNorm(color);
            cr.setSourceRGBA(tr, tg, tb, 0.16);
            cr.fillPreserve();
        }

        cr.save();
        cr.clip();

        // Subtle header frosting
        cr.rectangle(x, y, w, headerH);
        cr.setSourceRGBA(1, 1, 1, isDark ? 0.06 : 0.26);
        cr.fill();
        cr.moveTo(x, y + headerH + 0.5);
        cr.lineTo(x + w, y + headerH + 0.5);
        cr.setLineWidth(0.9);
        cr.setSourceRGBA(isDark ? 1 : 0, isDark ? 1 : 0, isDark ? 1 : 0, isDark ? 0.14 : 0.08);
        cr.stroke();

        // Delicate upper liquid gloss arc
        const gloss = new Cairo.LinearGradient(x, y, x, y + h * 0.55);
        gloss.addColorStopRGBA(0, 1, 1, 1, isDark ? 0.16 : 0.40);
        gloss.addColorStopRGBA(0.6, 1, 1, 1, isDark ? 0.03 : 0.08);
        gloss.addColorStopRGBA(1, 1, 1, 1, 0);
        cr.setSource(gloss);
        cr.rectangle(x, y, w, h * 0.55);
        cr.fill();

        // Subtle opposing cyan/rose chromatic rim dispersion cue
        cr.newPath();
        cr.arc(x + w * 0.15, y + h * 0.08, Math.max(w, h) * 0.42, 0, Math.PI * 2);
        cr.setSourceRGBA(0.36, 0.82, 1.0, isDark ? 0.09 : 0.12);
        cr.fill();
        cr.newPath();
        cr.arc(x + w * 0.88, y + h * 0.94, Math.max(w, h) * 0.36, 0, Math.PI * 2);
        cr.setSourceRGBA(1.0, 0.44, 0.68, isDark ? 0.07 : 0.09);
        cr.fill();

        cr.restore();

        // Opposing Fresnel specular rim highlight
        roundedRect(cr, x + 0.6, y + 0.6, w - 1.2, h - 1.2, cardRadius);
        const rimGrad = new Cairo.LinearGradient(x, y, x + w, y + h);
        rimGrad.addColorStopRGBA(0, 1, 1, 1, isDark ? 0.72 : 0.90);
        rimGrad.addColorStopRGBA(0.45, 1, 1, 1, isDark ? 0.16 : 0.30);
        rimGrad.addColorStopRGBA(1, 1, 1, 1, isDark ? 0.44 : 0.62);
        cr.setSource(rimGrad);
        cr.setLineWidth(compact ? 1.1 : 1.4);
        cr.stroke();
    } else if (isNotebook) {
        // Subtle paper shadow
        roundedRect(cr, x, y + 2.5, w, h, cardRadius);
        cr.setSourceRGBA(0, 0, 0, isDark ? 0.28 : 0.14);
        cr.fill();

        // Warm cream sheet
        roundedRect(cr, x, y, w, h, cardRadius);
        cr.setSourceRGB(0.980, 0.973, 0.949);
        cr.fillPreserve();

        cr.save();
        cr.clip();

        // Horizontal ruled lines (scaled with fontScale in full preview)
        const lineStep = compact
            ? 7.5
            : Math.max(9, Math.round(15 * Math.max(0.7, Math.min(2.0, fontScale / 100))));
        cr.setLineWidth(compact ? 0.6 : 0.8);
        cr.setSourceRGBA(0.42, 0.57, 0.78, 0.28);
        for (let ly = y + headerH + lineStep; ly < y + h - 2; ly += lineStep) {
            const yy = Math.round(ly) + 0.5;
            cr.moveTo(x, yy);
            cr.lineTo(x + w, yy);
            cr.stroke();
        }

        // Header divider rule
        cr.rectangle(x, y, w, headerH);
        cr.setSourceRGBA(0, 0, 0, 0.03);
        cr.fill();
        cr.moveTo(x, y + headerH + 0.5);
        cr.lineTo(x + w, y + headerH + 0.5);
        cr.setLineWidth(1);
        cr.setSourceRGBA(0.43, 0.57, 0.75, 0.34);
        cr.stroke();

        // Vertical margin rule in tab color (or classic rose)
        const marginX = x + (compact ? 10.5 : 19.5);
        const [mr, mg, mb] = hexNorm(color || '#d45b68');
        cr.setLineWidth(compact ? 0.9 : 1.2);
        cr.setSourceRGBA(mr, mg, mb, 0.68);
        cr.moveTo(marginX, y);
        cr.lineTo(marginX, y + h);
        cr.stroke();

        cr.restore();

        roundedRect(cr, x + 0.5, y + 0.5, w - 1, h - 1, cardRadius);
        cr.setLineWidth(1);
        cr.setSourceRGBA(0, 0, 0, 0.14);
        cr.stroke();
    } else if (isOutline) {
        // Minimal HUD veil + crisp colored outline
        roundedRect(cr, x, y + 2, w, h, cardRadius);
        cr.setSourceRGBA(0, 0, 0, isDark ? 0.24 : 0.10);
        cr.fill();

        roundedRect(cr, x, y, w, h, cardRadius);
        if (isDark) cr.setSourceRGBA(0.07, 0.08, 0.10, compact ? 0.72 : 0.60);
        else cr.setSourceRGBA(0.98, 0.985, 0.995, compact ? 0.78 : 0.72);
        cr.fillPreserve();

        cr.save();
        cr.clip();
        cr.moveTo(x, y + headerH + 0.5);
        cr.lineTo(x + w, y + headerH + 0.5);
        cr.setLineWidth(1);
        if (hasAccent) {
            const [ar, ag, ab] = hexNorm(color);
            cr.setSourceRGBA(ar, ag, ab, 0.36);
        } else {
            cr.setSourceRGBA(isDark ? 1 : 0, isDark ? 1 : 0, isDark ? 1 : 0, 0.14);
        }
        cr.stroke();
        cr.restore();

        roundedRect(cr, x + 0.75, y + 0.75, w - 1.5, h - 1.5, cardRadius);
        cr.setLineWidth(compact ? 1.3 : 1.6);
        if (hasAccent) {
            const [ar, ag, ab] = hexNorm(color);
            cr.setSourceRGBA(ar, ag, ab, 0.96);
        } else if (isDark) {
            cr.setSourceRGBA(0.78, 0.82, 0.88, 0.58);
        } else {
            cr.setSourceRGBA(0.24, 0.27, 0.33, 0.50);
        }
        cr.stroke();
    } else if (isTerminal) {
        roundedRect(cr, x, y + 3, w, h, cardRadius);
        cr.setSourceRGBA(0, 0, 0, 0.36);
        cr.fill();

        roundedRect(cr, x, y, w, h, cardRadius);
        cr.setSourceRGB(0.078, 0.086, 0.102);
        cr.fillPreserve();

        cr.save();
        cr.clip();
        cr.rectangle(x, y, w, headerH);
        cr.setSourceRGB(0.110, 0.125, 0.149);
        cr.fill();
        const [tr, tg, tb] = hexNorm(headerAccentHex);
        cr.rectangle(x, y, compact ? 2.5 : 3, headerH);
        cr.setSourceRGB(tr, tg, tb);
        cr.fill();
        cr.moveTo(x, y + headerH + 0.5);
        cr.lineTo(x + w, y + headerH + 0.5);
        cr.setLineWidth(1);
        cr.setSourceRGBA(1, 1, 1, 0.10);
        cr.stroke();
        cr.restore();

        roundedRect(cr, x + 0.5, y + 0.5, w - 1, h - 1, cardRadius);
        cr.setLineWidth(1);
        if (hasAccent) {
            const [tr2, tg2, tb2] = hexNorm(color);
            cr.setSourceRGBA(tr2, tg2, tb2, 0.45);
        } else {
            cr.setSourceRGBA(1, 1, 1, 0.16);
        }
        cr.stroke();
    } else {
        // Drop shadow
        roundedRect(cr, x, y + 3, w, h, cardRadius);
        cr.setSourceRGBA(0, 0, 0, isDark ? 0.32 : 0.18);
        cr.fill();

        // Card base fill
        const baseRgb = isVivid
            ? hexNorm(color)
            : (isDark ? [0.15, 0.15, 0.17] : [0.99, 0.99, 1.0]);
        roundedRect(cr, x, y, w, h, cardRadius);
        cr.setSourceRGB(...baseRgb);
        cr.fillPreserve();

        cr.save();
        cr.clip();

        // Subtle tinted body in default/subtle mode
        if (!isVivid && hasAccent) {
            const [ar, ag, ab] = hexNorm(color);
            cr.rectangle(x, y + headerH, w, h - headerH);
            cr.setSourceRGBA(ar, ag, ab, 0.09);
            cr.fill();
        }

        // Header strip background
        cr.rectangle(x, y, w, headerH);
        if (isVivid) {
            cr.setSourceRGBA(0, 0, 0, lightSurface ? 0.09 : 0.18);
        } else {
            cr.setSourceRGBA(0.5, 0.5, 0.5, 0.14);
        }
        cr.fill();

        // Header divider rule
        cr.moveTo(x, y + headerH + 0.5);
        cr.lineTo(x + w, y + headerH + 0.5);
        cr.setLineWidth(1);
        cr.setSourceRGBA(lightSurface ? 0 : 1, lightSurface ? 0 : 1, lightSurface ? 0 : 1, lightSurface ? 0.10 : 0.12);
        cr.stroke();

        // Bright top bar only in Accent ('default') mode
        if (styleMode === 'default' && hasAccent) {
            const [ar, ag, ab] = hexNorm(color);
            cr.rectangle(x, y, w, compact ? 2.5 : 3);
            cr.setSourceRGB(ar, ag, ab);
            cr.fill();
        }

        cr.restore();

        // Outer card border
        roundedRect(cr, x + 0.5, y + 0.5, w - 1, h - 1, cardRadius);
        cr.setLineWidth(1);
        cr.setSourceRGBA(
            lightSurface ? 0 : 1,
            lightSurface ? 0 : 1,
            lightSurface ? 0 : 1,
            isVivid ? 0.16 : (isDark ? 0.14 : 0.12));
        cr.stroke();
    }

    const leftPad = isNotebook ? (compact ? 14 : 24) : (compact ? 7 : 10);

    if (compact) {
        // Miniature header dot + title bar + pin
        if (isTerminal) {
            const [tr, tg, tb] = hexNorm(headerAccentHex);
            cr.arc(x + 8, y + headerH / 2, 2.2, 0, Math.PI * 2);
            cr.setSourceRGB(tr, tg, tb);
            cr.fill();
            roundedRect(cr, x + 14, y + headerH / 2 - 1.5, Math.min(34, w - 29), 3, 1.5);
            cr.setSourceRGBA(tr, tg, tb, 0.85);
            cr.fill();
        } else {
            const hx = isNotebook ? x + 14 : x + 6;
            if (hasAccent && !isVivid && !isPostit && !isNotebook) {
                const [ar, ag, ab] = hexNorm(color);
                cr.arc(hx + 2, y + headerH / 2 + (styleMode === 'default' ? 0.5 : 0), 2.3, 0, Math.PI * 2);
                cr.setSourceRGB(ar, ag, ab);
                cr.fill();
            } else {
                roundedRect(cr, hx, y + headerH / 2 - 2, 6, 4, 1);
                cr.setSourceRGBA(...ink(0.55));
                cr.fill();
            }
            roundedRect(cr, hx + 9, y + headerH / 2 - 1.5, Math.min(32, w - (hx - x) - 24), 3, 1.5);
            cr.setSourceRGBA(...ink(0.72));
            cr.fill();
        }
        drawPinGlyph(cr, x + w - 9, y + headerH / 2 + (styleMode === 'default' ? 0.5 : 0), 6.5, ink(0.72));

        // Miniature body bars (3 balanced rows, fitting cleanly inside the mini card)
        const bx = x + leftPad;
        const bw = w - leftPad - 7;
        let by = y + headerH + 5;
        roundedRect(cr, bx, by, bw * 0.58, 4.2, 2);
        cr.setSourceRGBA(...ink(0.82));
        cr.fill();
        by += 8;
        cr.arc(bx + 2, by + 1.8, 1.4, 0, Math.PI * 2);
        cr.setSourceRGBA(...ink(0.60));
        cr.fill();
        roundedRect(cr, bx + 7, by + 0.5, bw * 0.72, 2.8, 1.4);
        cr.setSourceRGBA(...ink(0.45));
        cr.fill();
        by += 7.5;
        roundedRect(cr, bx, by, 4.8, 4.8, 1.2);
        cr.setSourceRGBA(...ink(0.50));
        cr.fill();
        roundedRect(cr, bx + 8, by + 1, bw * 0.50, 2.8, 1.4);
        cr.setSourceRGBA(...ink(0.32));
        cr.fill();
        return;
    }

    // Full preview header
    const headerCenterY = y + headerH / 2 + (styleMode === 'default' && hasAccent ? 1 : 0);
    const hdrTextX = isNotebook ? x + 26 : x + 20;
    const hdrBadgeX = isNotebook ? x + 14 : x + 8;
    const hdrInk = isTerminal
        ? (() => {
            const [tr, tg, tb] = hexNorm(headerAccentHex);
            return (a = 1) => [tr, tg, tb, a];
        })()
        : ink;
    if (!isNotebook) {
        roundedRect(cr, hdrBadgeX, headerCenterY - 4.5, 7, 9, 1.2);
        cr.setSourceRGBA(...hdrInk(0.20));
        cr.fillPreserve();
        cr.setLineWidth(0.9);
        cr.setSourceRGBA(...hdrInk(0.68));
        cr.stroke();
    }

    drawText(cr, isTerminal ? 'quick-note.md' : 'Quick Note', isNotebook ? x + 25 : hdrTextX, headerCenterY - 5.5, w - 48, {
        font: bodyFont,
        px: isTerminal ? 9.0 : 9.5,
        weight: Pango.Weight.SEMIBOLD,
        rgba: hdrInk(0.92),
    });
    drawPinGlyph(cr, x + w - 12, headerCenterY, 9.5, ink(0.75));

    // Full preview body (clipped so large font scales stay neatly inside card)
    cr.save();
    cr.rectangle(x + 6, y + headerH + 3, w - 12, h - headerH - (isPostit ? 11 : 7));
    cr.clip();

    const scale = Math.max(0.7, Math.min(2.0, fontScale / 100));
    const bx = x + leftPad;
    const bw = w - leftPad - 10;
    let cy = y + headerH + 7;

    // Heading
    const hInfo = drawText(cr, 'Sprint Notes', bx, cy, bw, {
        font: bodyFont,
        px: (isTerminal ? 10.5 : 11.5) * scale,
        weight: Pango.Weight.BOLD,
        rgba: ink(0.96),
    });
    cy += hInfo.h + 4;

    // Bullet + inline monospace code pill
    const linePx = (isTerminal ? 8.3 : 9) * scale;
    const bulletInfo = drawText(cr, '• Live Markdown ', bx, cy, bw, {
        font: bodyFont,
        px: linePx,
        rgba: ink(0.88),
    });
    const pillX = bx + bulletInfo.w;
    if (pillX + 12 < x + w - 8) {
        const codeLayout = PangoCairo.create_layout(cr);
        const codeDesc = Pango.FontDescription.from_string('Monospace');
        codeDesc.set_absolute_size(8.2 * scale * Pango.SCALE);
        codeLayout.set_font_description(codeDesc);
        codeLayout.set_text('code', -1);
        const [cw, ch] = codeLayout.get_pixel_size();
        roundedRect(cr, pillX, cy, cw + 6, ch + 2, 3);
        cr.setSourceRGBA(lightSurface ? 0 : 1, lightSurface ? 0 : 1, lightSurface ? 0 : 1, lightSurface ? 0.08 : 0.14);
        cr.fill();
        cr.setSourceRGBA(...ink(0.88));
        cr.moveTo(pillX + 3, cy + 1);
        PangoCairo.show_layout(cr, codeLayout);
    }
    cy += bulletInfo.h + 4.5;

    // Completed task with dimmed strikethrough
    const boxSize = Math.max(7, Math.min(12, Math.round(9 * scale)));
    roundedRect(cr, bx, cy + 1.5, boxSize, boxSize, 2);
    cr.setSourceRGBA(...ink(0.18));
    cr.fillPreserve();
    cr.setLineWidth(1);
    cr.setSourceRGBA(...ink(0.48));
    cr.stroke();
    // Checkmark
    cr.newPath();
    cr.moveTo(bx + boxSize * 0.22, cy + 1.5 + boxSize * 0.52);
    cr.lineTo(bx + boxSize * 0.44, cy + 1.5 + boxSize * 0.76);
    cr.lineTo(bx + boxSize * 0.80, cy + 1.5 + boxSize * 0.28);
    cr.setLineWidth(1.2);
    cr.setSourceRGBA(...ink(0.68));
    cr.stroke();

    const taskInfo = drawText(cr, '<s>Sync local .md</s>', bx + boxSize + 5, cy, bw - boxSize - 5, {
        font: bodyFont,
        px: linePx,
        markup: true,
        rgba: ink(0.50),
    });
    cy += Math.max(taskInfo.h, boxSize) + 4.5;

    // Surface-aware underlined link
    const linkHex = isTerminal
        ? '#79c0ff'
        : isNotebook
            ? '#1a5fb4'
            : (isGlass || isOutline)
                ? (isDark ? '#78b7ff' : '#0d52a8')
                : (isPostit || isVivid)
                    ? (lightSurface ? '#1a5fb4' : '#99c1f1')
                    : '#3584e4';
    const [lr, lg, lb] = hexNorm(linkHex);
    drawText(cr, '<u>↗ Open Vault</u>', bx, cy, bw, {
        font: bodyFont,
        px: linePx,
        markup: true,
        rgba: [lr, lg, lb, 0.96],
    });

    cr.restore();

    // Composite full card group at opacity%
    cr.popGroupToSource();
    cr.paintWithAlpha(alpha);

    // When opacity < 10%: peek cleanly on hover, otherwise show dashed outline + pill
    if (opacity < 10) {
        cr.save();
        roundedRect(cr, x + 0.5, y + 0.5, w - 1, h - 1, cardRadius);
        if (hovered) {
            cr.setLineWidth(1);
            cr.setSourceRGBA(1, 1, 1, 0.35);
            cr.stroke();
            cr.restore();
        } else {
            cr.setDash([4, 3], 0);
            cr.setLineWidth(1.2);
            cr.setSourceRGBA(1, 1, 1, 0.65);
            cr.stroke();
            cr.restore();

            drawPill(cr, 'Hover to peek', x + w / 2, y + h / 2, {
                bg: [0.08, 0.08, 0.10, 0.76],
                border: [1, 1, 1, 0.25],
                fg: [1, 1, 1, 0.95],
                px: 9.5,
                padX: 9,
                padY: 3.5,
            });
        }
    }
}

function drawTopBarIcon(cr, cx, cy, isDark) {
    const col = isDark ? [1, 1, 1, 0.95] : [0.1, 0.1, 0.1, 0.92];
    roundedRect(cr, cx - 10, cy - 7.5, 20, 15, 7.5);
    cr.setSourceRGBA(0.21, 0.52, 0.89, isDark ? 0.42 : 0.25);
    cr.fillPreserve();
    cr.setLineWidth(1);
    cr.setSourceRGBA(0.21, 0.52, 0.89, 0.85);
    cr.stroke();

    // Minimalist edit/note glyph
    cr.setSourceRGBA(...col);
    cr.setLineWidth(1.3);
    cr.moveTo(cx - 4, cy + 3);
    cr.lineTo(cx + 3, cy - 4);
    cr.stroke();
    cr.moveTo(cx - 4, cy + 3);
    cr.lineTo(cx - 1.5, cy + 3);
    cr.stroke();
}

function drawWallpaper(cr, w, h, isDark) {
    const grad = new Cairo.LinearGradient(0, 0, w, h);
    if (isDark) {
        grad.addColorStopRGB(0, 0.10, 0.12, 0.22);
        grad.addColorStopRGB(0.55, 0.14, 0.13, 0.24);
        grad.addColorStopRGB(1, 0.08, 0.15, 0.21);
    } else {
        grad.addColorStopRGB(0, 0.72, 0.84, 0.96);
        grad.addColorStopRGB(0.55, 0.82, 0.87, 0.97);
        grad.addColorStopRGB(1, 0.89, 0.82, 0.88);
    }
    cr.setSource(grad);
    cr.rectangle(0, 0, w, h);
    cr.fill();

    // Soft geometric wallpaper circles
    cr.arc(w * 0.22, h * 0.88, Math.max(w, h) * 0.34, 0, Math.PI * 2);
    cr.setSourceRGBA(isDark ? 0.28 : 0.35, isDark ? 0.45 : 0.62, isDark ? 0.85 : 0.95, isDark ? 0.14 : 0.20);
    cr.fill();

    cr.arc(w * 0.86, h * 0.18, Math.max(w, h) * 0.26, 0, Math.PI * 2);
    cr.setSourceRGBA(isDark ? 0.65 : 0.95, isDark ? 0.35 : 0.58, isDark ? 0.82 : 0.52, isDark ? 0.10 : 0.18);
    cr.fill();

    cr.arc(w * 0.64, h * 1.02, Math.max(w, h) * 0.28, 0, Math.PI * 2);
    cr.setSourceRGBA(0.20, 0.74, 0.62, isDark ? 0.09 : 0.14);
    cr.fill();
}

function drawMockWindow(cr, x, y, w, h, isDark) {
    roundedRect(cr, x, y + 3, w, h, 8);
    cr.setSourceRGBA(0, 0, 0, isDark ? 0.28 : 0.14);
    cr.fill();

    roundedRect(cr, x, y, w, h, 8);
    cr.setSourceRGB(...(isDark ? [0.16, 0.16, 0.18] : [0.97, 0.97, 0.98]));
    cr.fillPreserve();
    cr.setLineWidth(1);
    cr.setSourceRGBA(isDark ? 1 : 0, isDark ? 1 : 0, isDark ? 1 : 0, 0.10);
    cr.stroke();

    // Header bar
    cr.save();
    roundedRect(cr, x, y, w, h, 8);
    cr.clip();
    cr.rectangle(x, y, w, 20);
    cr.setSourceRGB(...(isDark ? [0.20, 0.20, 0.23] : [0.91, 0.91, 0.93]));
    cr.fill();
    cr.restore();

    // Subtle traffic/window dots
    const dotCol = isDark ? [1, 1, 1, 0.24] : [0, 0, 0, 0.20];
    for (let i = 0; i < 3; i++) {
        cr.arc(x + w - 12 - i * 10, y + 10, 2.5, 0, Math.PI * 2);
        cr.setSourceRGBA(...dotCol);
        cr.fill();
    }

    // Content stripe bars behind the floating note so opacity shows clearly
    const barCol = isDark ? [1, 1, 1, 0.14] : [0, 0, 0, 0.11];
    const accentBar = isDark ? [0.35, 0.62, 0.95, 0.45] : [0.21, 0.52, 0.89, 0.36];
    let ry = y + 32;
    roundedRect(cr, x + 14, ry, w * 0.42, 7, 3.5);
    cr.setSourceRGBA(...accentBar);
    cr.fill();
    ry += 16;
    const widths = [0.78, 0.65, 0.82, 0.54, 0.72, 0.46];
    for (const frac of widths) {
        if (ry + 6 > y + h - 10) break;
        roundedRect(cr, x + 14, ry, (w - 28) * frac, 5, 2.5);
        cr.setSourceRGBA(...barCol);
        cr.fill();
        ry += 12;
    }
    // Colorful thumbnail block directly behind note area for unmistakable translucency cue
    if (h > 105) {
        roundedRect(cr, x + w * 0.54, y + 34, w * 0.36, 42, 5);
        cr.setSourceRGBA(0.21, 0.52, 0.89, isDark ? 0.32 : 0.24);
        cr.fill();
        roundedRect(cr, x + w * 0.54, y + 84, w * 0.36, 26, 5);
        cr.setSourceRGBA(0.90, 0.38, 0.0, isDark ? 0.32 : 0.24);
        cr.fill();
    }
}

export function buildDesktopPreview({
    settings,
    styleManager,
    onSampleChange = null,
}) {
    let scene = 'desktop';
    let sampleIdx = 0;
    let showSampleOnNone = false;
    let noteRect = null;
    let toggleRect = null;
    let hoveringNote = false;

    const resolvePreviewColor = () => {
        const def = (settings.get_string('default-tab-color') || 'auto').trim();
        if (def === 'none') return showSampleOnNone ? SAMPLE_COLORS[sampleIdx] : '';
        if (/^#[0-9a-f]{6}$/i.test(def)) return def.toLowerCase();
        return SAMPLE_COLORS[sampleIdx];
    };

    const card = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        css_classes: ['card'],
        overflow: Gtk.Overflow.HIDDEN,
    });

    const area = new Gtk.DrawingArea({
        content_height: 188,
        hexpand: true,
    });

    const motion = new Gtk.EventControllerMotion();
    motion.connect('motion', (_ctrl, mx, my) => {
        const inside = Boolean(noteRect &&
            mx >= noteRect.x && mx <= noteRect.x + noteRect.w &&
            my >= noteRect.y && my <= noteRect.y + noteRect.h);
        if (inside !== hoveringNote) {
            hoveringNote = inside;
            area.queue_draw();
        }
    });
    motion.connect('leave', () => {
        if (hoveringNote) {
            hoveringNote = false;
            area.queue_draw();
        }
    });
    area.add_controller(motion);

    const click = new Gtk.GestureClick();
    click.connect('pressed', (_g, _nPress, mx, my) => {
        if (!toggleRect) return;
        const inside = mx >= toggleRect.x && mx <= toggleRect.x + toggleRect.w &&
            my >= toggleRect.y && my <= toggleRect.y + toggleRect.h;
        if (!inside) return;
        if (scene === 'fullscreen') {
            settings.set_boolean('hide-in-fullscreen', !settings.get_boolean('hide-in-fullscreen'));
        } else if (scene === 'overview') {
            settings.set_boolean('hide-in-overview', !settings.get_boolean('hide-in-overview'));
        }
    });
    area.add_controller(click);

    area.set_draw_func((_w, cr, w, h) => {
        noteRect = null;
        toggleRect = null;
        if (w <= 0 || h <= 0) return;
        const isDark = styleManager.get_dark();
        const styleMode = settings.get_string('pinned-style') || 'subtle';
        const fontScale = settings.get_int('font-scale');
        const opacity = settings.get_int('pinned-opacity');
        const position = settings.get_string('panel-position') || 'right';
        const hideFullscreen = settings.get_boolean('hide-in-fullscreen');
        const hideOverview = settings.get_boolean('hide-in-overview');

        const noteW = Math.min(205, Math.max(150, Math.round(w * 0.39)));
        const noteH = 114;
        const noteOpts = {
            styleMode,
            color: resolvePreviewColor(),
            isDark,
            fontScale,
            opacity,
            compact: false,
            hovered: hoveringNote,
        };

        if (scene === 'desktop') {
            drawWallpaper(cr, w, h, isDark);

            // Top bar
            const barH = 22;
            cr.rectangle(0, 0, w, barH);
            cr.setSourceRGBA(isDark ? 0.04 : 0.94, isDark ? 0.04 : 0.94, isDark ? 0.06 : 0.96, isDark ? 0.82 : 0.86);
            cr.fill();

            // Subtle Activities dots
            const pillCol = isDark ? [1, 1, 1, 0.55] : [0, 0, 0, 0.45];
            roundedRect(cr, 10, 8.5, 16, 5, 2.5);
            cr.setSourceRGBA(...pillCol);
            cr.fill();
            cr.arc(32, 11, 2.2, 0, Math.PI * 2);
            cr.setSourceRGBA(...pillCol);
            cr.fill();

            // Clock (shifted subtly if QuickNotes icon is centered)
            const clockX = position === 'center' ? w / 2 - 44 : w / 2 - 18;
            drawText(cr, '14:30', clockX, 5.5, 36, {
                px: 9,
                weight: Pango.Weight.SEMIBOLD,
                rgba: isDark ? [1, 1, 1, 0.88] : [0.1, 0.1, 0.1, 0.85],
                align: 'center',
            });

            // QuickNotes top bar icon positioned accurately
            const iconX = position === 'left' ? 54
                : position === 'center' ? w / 2 + 16
                : w - 50;
            drawTopBarIcon(cr, iconX, barH / 2, isDark);

            // System tray dots on right
            for (let i = 0; i < 3; i++) {
                cr.arc(w - 12 - i * 8, barH / 2, 2.1, 0, Math.PI * 2);
                cr.setSourceRGBA(...pillCol);
                cr.fill();
            }

            // Background app window overlapping directly behind the floating note
            drawMockWindow(cr, 20, 38, Math.min(w - 110, Math.round(w * 0.68)), h - 52, isDark);

            // Floating pinned note card
            const nx = w - noteW - 24;
            const ny = 48;
            noteRect = { x: nx, y: ny, w: noteW, h: noteH };
            drawPinnedNoteCard(cr, nx, ny, noteW, noteH, noteOpts);
        } else if (scene === 'fullscreen') {
            // Full-bleed dark media/presentation player (no top bar)
            const bgGrad = new Cairo.LinearGradient(0, 0, w, h);
            bgGrad.addColorStopRGB(0, 0.05, 0.06, 0.09);
            bgGrad.addColorStopRGB(0.5, 0.10, 0.09, 0.14);
            bgGrad.addColorStopRGB(1, 0.04, 0.08, 0.11);
            cr.setSource(bgGrad);
            cr.rectangle(0, 0, w, h);
            cr.fill();

            // Subtle widescreen video content silhouette
            const frameX = 18;
            const frameY = 14;
            const frameW = w - 36;
            const frameH = h - 42;
            roundedRect(cr, frameX, frameY, frameW, frameH, 8);
            const screenGrad = new Cairo.LinearGradient(frameX, frameY, frameX + frameW, frameY + frameH);
            screenGrad.addColorStopRGB(0, 0.12, 0.18, 0.28);
            screenGrad.addColorStopRGB(1, 0.18, 0.11, 0.22);
            cr.setSource(screenGrad);
            cr.fill();

            // Fixed play glyph position so toggling Hide in Fullscreen never shifts it
            const pcx = Math.round(w * 0.34);
            const pcy = frameY + frameH / 2;
            cr.arc(pcx, pcy, 22, 0, Math.PI * 2);
            cr.setSourceRGBA(1, 1, 1, 0.14);
            cr.fillPreserve();
            cr.setLineWidth(1.2);
            cr.setSourceRGBA(1, 1, 1, 0.30);
            cr.stroke();

            cr.newPath();
            cr.moveTo(pcx - 6, pcy - 9);
            cr.lineTo(pcx + 10, pcy);
            cr.lineTo(pcx - 6, pcy + 9);
            cr.closePath();
            cr.setSourceRGBA(1, 1, 1, 0.85);
            cr.fill();

            // Timeline bar
            const barY = h - 18;
            roundedRect(cr, 48, barY, w - 102, 4, 2);
            cr.setSourceRGBA(1, 1, 1, 0.18);
            cr.fill();
            roundedRect(cr, 48, barY, (w - 102) * 0.44, 4, 2);
            cr.setSourceRGBA(0.21, 0.52, 0.89, 0.95);
            cr.fill();
            drawText(cr, '01:42', 14, barY - 4, 32, { px: 8.5, rgba: [1, 1, 1, 0.65] });
            drawText(cr, '03:18', w - 48, barY - 4, 34, { px: 8.5, rgba: [1, 1, 1, 0.65], align: 'right' });

            const nx = w - noteW - 28;
            const ny = 28;
            toggleRect = { x: nx, y: ny, w: noteW, h: noteH };
            if (hideFullscreen) {
                cr.save();
                roundedRect(cr, nx, ny, noteW, noteH, 10);
                cr.setDash([5, 4], 0);
                cr.setLineWidth(1.2);
                cr.setSourceRGBA(1, 1, 1, 0.28);
                cr.stroke();
                cr.restore();
                drawPill(cr, 'Hidden in Fullscreen', nx + noteW / 2, ny + noteH / 2, {
                    bg: [0.06, 0.06, 0.08, 0.78],
                    border: [1, 1, 1, 0.22],
                });
            } else {
                noteRect = { x: nx, y: ny, w: noteW, h: noteH };
                drawPinnedNoteCard(cr, nx, ny, noteW, noteH, noteOpts);
            }
        } else {
            // Overview scene
            cr.rectangle(0, 0, w, h);
            cr.setSourceRGB(0.11, 0.11, 0.13);
            cr.fill();

            // Top bar with active Activities pill
            cr.rectangle(0, 0, w, 20);
            cr.setSourceRGBA(0, 0, 0, 0.55);
            cr.fill();
            roundedRect(cr, 8, 5, 22, 10, 5);
            cr.setSourceRGBA(1, 1, 1, 0.90);
            cr.fill();
            drawText(cr, '14:30', w / 2 - 18, 4.5, 36, {
                px: 8.5,
                weight: Pango.Weight.SEMIBOLD,
                rgba: [1, 1, 1, 0.85],
                align: 'center',
            });

            // Centered search entry pill
            roundedRect(cr, w / 2 - 74, 29, 148, 20, 10);
            cr.setSourceRGBA(1, 1, 1, 0.12);
            cr.fillPreserve();
            cr.setLineWidth(1);
            cr.setSourceRGBA(1, 1, 1, 0.18);
            cr.stroke();
            drawText(cr, 'Type to search', w / 2 - 60, 34, 120, {
                px: 8.5,
                rgba: [1, 1, 1, 0.55],
                align: 'center',
            });

            // Scaled-down workspace card
            const wsW = Math.min(280, w * 0.54);
            const wsH = 88;
            const wsX = (w - wsW) / 2;
            const wsY = 58;
            cr.save();
            roundedRect(cr, wsX, wsY, wsW, wsH, 8);
            cr.clip();
            drawWallpaper(cr, w, h, true);
            drawMockWindow(cr, wsX + 26, wsY + 14, wsW - 52, wsH - 24, true);
            cr.restore();
            roundedRect(cr, wsX, wsY, wsW, wsH, 8);
            cr.setLineWidth(1);
            cr.setSourceRGBA(1, 1, 1, 0.18);
            cr.stroke();

            // Bottom floating dash dock
            const dockW = 166;
            const dockH = 26;
            const dockX = (w - dockW) / 2;
            const dockY = h - dockH - 6;
            roundedRect(cr, dockX, dockY, dockW, dockH, 9);
            cr.setSourceRGBA(1, 1, 1, 0.12);
            cr.fillPreserve();
            cr.setLineWidth(1);
            cr.setSourceRGBA(1, 1, 1, 0.14);
            cr.stroke();
            const dockColors = ['#3584e4', '#e66100', '#2ec27e', '#9141ac', '#f5c211', '#62a0ea'];
            dockColors.forEach((hex, idx) => {
                const [rr, gg, bb] = hexNorm(hex);
                roundedRect(cr, dockX + 12 + idx * 25, dockY + 5, 16, 16, 4);
                cr.setSourceRGB(rr, gg, bb);
                cr.fill();
            });

            const nx = w - noteW - 22;
            const ny = 38;
            toggleRect = { x: nx, y: ny, w: noteW, h: noteH };
            if (hideOverview) {
                cr.save();
                roundedRect(cr, nx, ny, noteW, noteH, 10);
                cr.setDash([5, 4], 0);
                cr.setLineWidth(1.2);
                cr.setSourceRGBA(1, 1, 1, 0.28);
                cr.stroke();
                cr.restore();
                drawPill(cr, 'Hidden in Overview', nx + noteW / 2, ny + noteH / 2, {
                    bg: [0.06, 0.06, 0.08, 0.78],
                    border: [1, 1, 1, 0.22],
                });
            } else {
                noteRect = { x: nx, y: ny, w: noteW, h: noteH };
                drawPinnedNoteCard(cr, nx, ny, noteW, noteH, noteOpts);
            }
        }
    });

    card.append(area);
    card.append(new Gtk.Separator({ orientation: Gtk.Orientation.HORIZONTAL }));

    const toolbar = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 8,
        margin_top: 6,
        margin_bottom: 6,
        margin_start: 10,
        margin_end: 10,
    });

    const sceneGroup = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        css_classes: ['linked'],
        valign: Gtk.Align.CENTER,
    });
    const sceneButtons = {};
    let syncingScene = false;
    let firstSceneBtn = null;

    for (const [id, label, tip] of [
        ['desktop', 'Desktop', 'Preview desktop appearance'],
        ['fullscreen', 'Fullscreen', 'Preview & toggle fullscreen hiding'],
        ['overview', 'Overview', 'Preview & toggle Overview hiding'],
    ]) {
        const btn = new Gtk.ToggleButton({
            label,
            tooltip_text: tip,
            active: id === scene,
        });
        if (firstSceneBtn) btn.set_group(firstSceneBtn);
        else firstSceneBtn = btn;
        btn.connect('toggled', () => {
            if (syncingScene || !btn.get_active()) return;
            scene = id;
            syncToolbar();
            area.queue_draw();
        });
        sceneButtons[id] = btn;
        sceneGroup.append(btn);
    }
    toolbar.append(sceneGroup);

    // Contextual right-side toolbar controls
    const rightBox = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        hexpand: true,
        halign: Gtk.Align.END,
        valign: Gtk.Align.CENTER,
    });

    // 1. Desktop controls
    const desktopControls = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 6,
        valign: Gtk.Align.CENTER,
    });
    const statusLabel = new Gtk.Label({
        css_classes: ['caption', 'dim-label'],
        valign: Gtk.Align.CENTER,
    });
    const withColorBtn = new Gtk.ToggleButton({
        label: 'With color',
        tooltip_text: 'Temporarily preview how colored tabs look in this style',
        valign: Gtk.Align.CENTER,
    });
    const cycleBtn = new Gtk.Button({
        icon_name: 'view-refresh-symbolic',
        css_classes: ['flat'],
        tooltip_text: 'Try another sample color',
        valign: Gtk.Align.CENTER,
    });
    desktopControls.append(statusLabel);
    desktopControls.append(withColorBtn);
    desktopControls.append(cycleBtn);

    // 2. Fullscreen hiding control (bound bidirectionally to GSettings)
    const fullscreenControls = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 8,
        valign: Gtk.Align.CENTER,
    });
    fullscreenControls.append(new Gtk.Label({
        label: 'Hide in Fullscreen',
        css_classes: ['caption'],
        valign: Gtk.Align.CENTER,
    }));
    const fsSwitch = new Gtk.Switch({ valign: Gtk.Align.CENTER });
    settings.bind('hide-in-fullscreen', fsSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
    fullscreenControls.append(fsSwitch);

    // 3. Overview hiding control (bound bidirectionally to GSettings)
    const overviewControls = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 8,
        valign: Gtk.Align.CENTER,
    });
    overviewControls.append(new Gtk.Label({
        label: 'Hide in Overview',
        css_classes: ['caption'],
        valign: Gtk.Align.CENTER,
    }));
    const ovSwitch = new Gtk.Switch({ valign: Gtk.Align.CENTER });
    settings.bind('hide-in-overview', ovSwitch, 'active', Gio.SettingsBindFlags.DEFAULT);
    overviewControls.append(ovSwitch);

    rightBox.append(desktopControls);
    rightBox.append(fullscreenControls);
    rightBox.append(overviewControls);
    toolbar.append(rightBox);
    card.append(toolbar);

    let syncingWithColor = false;
    const syncToolbar = () => {
        desktopControls.visible = scene === 'desktop';
        fullscreenControls.visible = scene === 'fullscreen';
        overviewControls.visible = scene === 'overview';

        const def = (settings.get_string('default-tab-color') || 'auto').trim();
        const styleMode = settings.get_string('pinned-style') || 'subtle';
        const isNone = def === 'none';
        const isHex = /^#[0-9a-f]{6}$/i.test(def);
        const hasOwnColor = styleMode === 'postit' || styleMode === 'notebook' || styleMode === 'terminal';

        withColorBtn.visible = isNone && !hasOwnColor;
        cycleBtn.visible = (!isNone && !isHex) || (isNone && showSampleOnNone && !hasOwnColor);

        if (isNone) {
            if (styleMode === 'postit') statusLabel.set_label('Post-it yellow');
            else if (styleMode === 'notebook') statusLabel.set_label('Red margin');
            else if (styleMode === 'terminal') statusLabel.set_label('Terminal green');
            else if (showSampleOnNone) statusLabel.set_label('Sample');
            else statusLabel.set_label('Neutral');
        } else if (isHex) {
            statusLabel.set_label(`Default: ${def.toLowerCase()}`);
        } else {
            statusLabel.set_label('Auto color');
        }
    };

    const syncDefaultColor = () => {
        const def = (settings.get_string('default-tab-color') || 'auto').trim();
        if (def !== 'none' && showSampleOnNone) {
            showSampleOnNone = false;
            syncingWithColor = true;
            withColorBtn.set_active(false);
            syncingWithColor = false;
        }
        syncToolbar();
        area.queue_draw();
    };

    const setScene = (next) => {
        if (!sceneButtons[next]) return;
        scene = next;
        syncingScene = true;
        sceneButtons[next].set_active(true);
        syncingScene = false;
        syncToolbar();
        area.queue_draw();
    };

    withColorBtn.connect('toggled', () => {
        if (syncingWithColor) return;
        showSampleOnNone = withColorBtn.get_active();
        syncToolbar();
        area.queue_draw();
        onSampleChange?.();
    });

    cycleBtn.connect('clicked', () => {
        sampleIdx = (sampleIdx + 1) % SAMPLE_COLORS.length;
        if (scene !== 'desktop') setScene('desktop');
        else area.queue_draw();
        onSampleChange?.();
    });

    syncDefaultColor();

    return {
        widget: card,
        setScene,
        getPreviewColor: resolvePreviewColor,
        syncDefaultColor,
        queueDraw: () => {
            syncDefaultColor();
        },
    };
}

export function buildStylePickerRow({
    settings,
    styleManager,
    getPreviewColor,
    onStylePicked = null,
}) {
    const row = new Gtk.ListBoxRow({
        activatable: false,
        selectable: false,
    });

    const outer = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 10,
        margin_top: 12,
        margin_bottom: 12,
        margin_start: 12,
        margin_end: 12,
    });

    const headingBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 2,
    });
    headingBox.append(new Gtk.Label({
        label: 'Pinned Note Style',
        xalign: 0,
        css_classes: ['heading'],
    }));
    headingBox.append(new Gtk.Label({
        label: 'Global style for pinned notes (can be overridden per tab)',
        xalign: 0,
        css_classes: ['caption', 'dim-label'],
    }));
    outer.append(headingBox);

    const gridWrap = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 8,
    });

    const buttons = {};
    const canvases = [];
    let syncing = false;
    let firstBtn = null;

    const ROWS = [
        [
            ['subtle', 'Subtle', 'No bar'],
            ['default', 'Accent', 'Top bar'],
            ['vivid', 'Vivid', 'Full color'],
            ['postit', 'Post-it', 'Sticky paper'],
        ],
        [
            ['glass', 'Glass', 'Liquid glass'],
            ['notebook', 'Notebook', 'Ruled paper'],
            ['outline', 'HUD', 'Minimal frame'],
            ['terminal', 'Terminal', 'Console'],
        ],
    ];

    const current = settings.get_string('pinned-style') || 'subtle';

    for (const specs of ROWS) {
        const grid = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            homogeneous: true,
            spacing: 8,
        });
        for (const [mode, label, desc] of specs) {
            const inner = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 4,
                margin_top: 4,
                margin_bottom: 4,
                margin_start: 2,
                margin_end: 2,
            });
            const thumb = new Gtk.DrawingArea({
                content_width: 82,
                content_height: 50,
                hexpand: true,
            });
            thumb.set_draw_func((_w, cr, w, h) => {
                if (w <= 0 || h <= 0) return;
                const isDark = styleManager.get_dark();
                const color = getPreviewColor() || '#3584e4';
                drawPinnedNoteCard(cr, 3, 2, w - 9, h - 8, {
                    styleMode: mode,
                    color,
                    isDark,
                    fontScale: 100,
                    opacity: 100,
                    compact: true,
                });
            });
            canvases.push(thumb);
            inner.append(thumb);

            inner.append(new Gtk.Label({
                label,
                css_classes: ['caption-heading'],
                halign: Gtk.Align.CENTER,
            }));
            inner.append(new Gtk.Label({
                label: desc,
                css_classes: ['caption', 'dim-label'],
                halign: Gtk.Align.CENTER,
            }));

            const btn = new Gtk.ToggleButton({
                child: inner,
                active: mode === current,
                valign: Gtk.Align.FILL,
            });
            if (firstBtn) btn.set_group(firstBtn);
            else firstBtn = btn;
            btn.connect('toggled', () => {
                if (syncing || !btn.get_active()) return;
                settings.set_string('pinned-style', mode);
                onStylePicked?.(mode);
            });
            buttons[mode] = btn;
            grid.append(btn);
        }
        gridWrap.append(grid);
    }

    outer.append(gridWrap);
    row.set_child(outer);

    return {
        row,
        syncFromSettings: () => {
            const activeMode = settings.get_string('pinned-style') || 'subtle';
            const target = buttons[activeMode] ?? buttons.subtle;
            syncing = true;
            target.set_active(true);
            syncing = false;
        },
        queueDraw: () => {
            for (const c of canvases) c.queue_draw();
        },
    };
}

export function buildTabBarPreview({ settings, loadTabs, styleManager }) {
    let activeTabId = null;
    let tabRects = [];

    const card = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        css_classes: ['card'],
        overflow: Gtk.Overflow.HIDDEN,
    });

    const area = new Gtk.DrawingArea({
        content_height: 84,
        hexpand: true,
    });

    const click = new Gtk.GestureClick();
    click.connect('pressed', (_g, _nPress, x, y) => {
        for (const rect of tabRects) {
            if (x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h) {
                activeTabId = rect.id;
                area.queue_draw();
                return;
            }
        }
    });
    area.add_controller(click);

    area.set_draw_func((_w, cr, w, h) => {
        tabRects = [];
        if (w <= 0 || h <= 0) return;

        const isDark = styleManager.get_dark();
        const enableTabs = settings.get_boolean('enable-tabs');
        const minWidth = settings.get_int('tab-min-width');
        const showPins = settings.get_boolean('show-tab-pins');
        const tabs = loadTabs();

        const panelBg = isDark ? [0.13, 0.13, 0.15] : [0.95, 0.95, 0.97];
        const borderCol = isDark ? [1, 1, 1, 0.12] : [0, 0, 0, 0.10];

        // Subtle backdrop around miniature panel
        cr.rectangle(0, 0, w, h);
        cr.setSourceRGB(...(isDark ? [0.09, 0.09, 0.11] : [0.89, 0.90, 0.93]));
        cr.fill();

        const px = 14;
        const py = 12;
        const pw = w - 28;
        const ph = h - 12; // bleeds cleanly off bottom edge

        // Miniature panel surface
        roundedRect(cr, px, py, pw, ph + 10, 10);
        cr.setSourceRGB(...panelBg);
        cr.fillPreserve();
        cr.setLineWidth(1);
        cr.setSourceRGBA(...borderCol);
        cr.stroke();

        // Right-side panel icons (+, pin, gear)
        const iconY = py + 19;
        const rightZoneW = 68;
        const iconCol = isDark ? [1, 1, 1, 0.72] : [0.1, 0.1, 0.1, 0.70];
        // Gear circle
        const gx = px + pw - 16;
        cr.arc(gx, iconY, 4.2, 0, Math.PI * 2);
        cr.setLineWidth(1.5);
        cr.setSourceRGBA(...iconCol);
        cr.stroke();
        // Pin
        drawPinGlyph(cr, gx - 20, iconY, 9.5, iconCol);
        // Plus
        cr.setLineWidth(1.5);
        cr.moveTo(gx - 44, iconY);
        cr.lineTo(gx - 36, iconY);
        cr.moveTo(gx - 40, iconY - 4);
        cr.lineTo(gx - 40, iconY + 4);
        cr.stroke();

        if (!enableTabs) {
            drawText(cr, 'Tabs disabled — single-note mode', px + 14, py + 13, pw - rightZoneW - 18, {
                px: 10.5,
                rgba: isDark ? [1, 1, 1, 0.50] : [0, 0, 0, 0.50],
            });
            roundedRect(cr, px + 10, py + 36, pw - 20, ph - 26, 7);
            cr.setSourceRGBA(isDark ? 1 : 0, isDark ? 1 : 0, isDark ? 1 : 0, 0.04);
            cr.fillPreserve();
            cr.setLineWidth(1);
            cr.setSourceRGBA(...borderCol);
            cr.stroke();
            roundedRect(cr, px + 18, py + 47, 130, 5, 2.5);
            cr.setSourceRGBA(isDark ? 1 : 0, isDark ? 1 : 0, isDark ? 1 : 0, 0.22);
            cr.fill();
            roundedRect(cr, px + 18, py + 58, 190, 4, 2);
            cr.setSourceRGBA(isDark ? 1 : 0, isDark ? 1 : 0, isDark ? 1 : 0, 0.12);
            cr.fill();
            return;
        }

        if (!tabs.some(t => t.id === activeTabId))
            activeTabId = tabs[0]?.id ?? null;

        const activeTab = tabs.find(t => t.id === activeTabId) ?? tabs[0];
        const tabAreaX = px + 10;
        const tabAreaY = py + 8;
        const tabAreaW = pw - rightZoneW - 10;
        const tabH = 23;

        cr.save();
        cr.rectangle(tabAreaX, tabAreaY - 2, tabAreaW, tabH + 4);
        cr.clip();

        let tx = tabAreaX;
        let overflow = false;

        for (const tab of tabs) {
            const label = (tab.title || 'Untitled').slice(0, 22);
            const layout = PangoCairo.create_layout(cr);
            const desc = Pango.FontDescription.from_string('Sans');
            desc.set_absolute_size(10 * Pango.SCALE);
            const isActive = tab.id === activeTab?.id;
            desc.set_weight(isActive ? Pango.Weight.BOLD : Pango.Weight.NORMAL);
            layout.set_font_description(desc);
            layout.set_text(label, -1);
            const [lw, lh] = layout.get_pixel_size();

            const hasFile = Boolean(tab.file);
            const pinExtra = isActive && showPins ? 14 : 0;
            const naturalW = 8 + 7 + 5 + (hasFile ? 12 : 0) + lw + pinExtra + 9;
            const tw = Math.max(minWidth, naturalW);
            const rect = { id: tab.id, x: tx, y: tabAreaY, w: tw, h: tabH };

            if (tx + tw > tabAreaX + tabAreaW) overflow = true;
            if (tx < tabAreaX + tabAreaW) {
                tabRects.push(rect);

                const hasColor = Boolean(tab.color);
                roundedRect(cr, tx, tabAreaY, tw, tabH, 6);
                let fgRgba;
                if (isActive && hasColor) {
                    const [rr, gg, bb] = hexNorm(tab.color);
                    cr.setSourceRGB(rr, gg, bb);
                    cr.fill();
                    fgRgba = isLightHex(tab.color) ? [0.10, 0.10, 0.10, 1] : [1, 1, 1, 1];
                } else if (isActive) {
                    cr.setSourceRGBA(0.5, 0.5, 0.5, 0.28);
                    cr.fillPreserve();
                    cr.setLineWidth(1);
                    cr.setSourceRGBA(0.5, 0.5, 0.5, 0.45);
                    cr.stroke();
                    fgRgba = isDark ? [1, 1, 1, 0.96] : [0.12, 0.12, 0.12, 0.96];
                } else {
                    cr.setSourceRGBA(0.5, 0.5, 0.5, 0.10);
                    cr.fillPreserve();
                    cr.setLineWidth(1);
                    cr.setSourceRGBA(0.5, 0.5, 0.5, 0.22);
                    cr.stroke();
                    fgRgba = isDark ? [1, 1, 1, 0.80] : [0.15, 0.15, 0.15, 0.80];
                }

                // Color dot (or subtle red-slash dot for neutral tabs)
                let ix = tx + 11;
                const iy = tabAreaY + tabH / 2;
                if (hasColor && !isActive) {
                    const [rr, gg, bb] = hexNorm(tab.color);
                    cr.arc(ix, iy, 3.2, 0, Math.PI * 2);
                    cr.setSourceRGB(rr, gg, bb);
                    cr.fill();
                } else if (!hasColor) {
                    cr.arc(ix, iy, 3.2, 0, Math.PI * 2);
                    cr.setSourceRGBA(...fgRgba.slice(0, 3), 0.35);
                    cr.fill();
                } else {
                    cr.arc(ix, iy, 3.2, 0, Math.PI * 2);
                    cr.setSourceRGBA(...fgRgba.slice(0, 3), 0.72);
                    cr.fill();
                }
                ix += 8;

                // Linked file icon
                if (hasFile) {
                    roundedRect(cr, ix, iy - 4, 6.5, 8, 1);
                    cr.setSourceRGBA(...fgRgba.slice(0, 3), 0.65);
                    cr.setLineWidth(0.9);
                    cr.stroke();
                    ix += 10;
                }

                // Label (vertically centered)
                const maxLabelW = Math.max(12, tx + tw - ix - (pinExtra + 7));
                layout.set_width(Math.round(maxLabelW * Pango.SCALE));
                layout.set_ellipsize(Pango.EllipsizeMode.END);
                cr.setSourceRGBA(...fgRgba);
                cr.moveTo(ix, tabAreaY + (tabH - lh) / 2);
                PangoCairo.show_layout(cr, layout);

                // Optional inline pin button
                if (isActive && showPins) {
                    drawPinGlyph(cr, tx + tw - 11, iy, 8.2, fgRgba);
                }
            }

            tx += tw + 4;
        }

        // Right-edge fade + "Scrolls →" indicator when tabs overflow
        if (overflow) {
            const fadeW = 46;
            const fadeX = tabAreaX + tabAreaW - fadeW;
            const fade = new Cairo.LinearGradient(fadeX, 0, tabAreaX + tabAreaW, 0);
            fade.addColorStopRGBA(0, ...panelBg, 0);
            fade.addColorStopRGBA(1, ...panelBg, 0.96);
            cr.setSource(fade);
            cr.rectangle(fadeX, tabAreaY - 2, fadeW, tabH + 4);
            cr.fill();

            drawPill(cr, 'Scrolls →', tabAreaX + tabAreaW - 28, tabAreaY + tabH / 2, {
                bg: isDark ? [0.18, 0.18, 0.22, 0.92] : [0.90, 0.91, 0.94, 0.94],
                border: borderCol,
                fg: isDark ? [1, 1, 1, 0.88] : [0.1, 0.1, 0.1, 0.86],
                px: 8.2,
                padX: 6,
                padY: 2.5,
            });
        }

        cr.restore();

        // Tinted miniature content area edge below the tab bar
        const cx = px + 10;
        const cy = py + 36;
        const cw = pw - 20;
        const ch = ph - 26;
        roundedRect(cr, cx, cy, cw, ch, 7);
        if (activeTab?.color) {
            const [ar, ag, ab] = hexNorm(activeTab.color);
            cr.setSourceRGBA(ar, ag, ab, 0.08);
        } else {
            cr.setSourceRGBA(isDark ? 1 : 0, isDark ? 1 : 0, isDark ? 1 : 0, 0.04);
        }
        cr.fillPreserve();
        cr.setLineWidth(1);
        cr.setSourceRGBA(...borderCol);
        cr.stroke();

        // Subtle placeholder content lines inside the preview area
        const lineCol = isDark ? [1, 1, 1, 0.24] : [0, 0, 0, 0.20];
        roundedRect(cr, cx + 10, cy + 11, 128, 5, 2.5);
        cr.setSourceRGBA(...lineCol);
        cr.fill();
        roundedRect(cr, cx + 10, cy + 22, Math.min(220, cw - 20), 4, 2);
        cr.setSourceRGBA(...lineCol.slice(0, 3), 0.12);
        cr.fill();
    });

    card.append(area);

    return {
        widget: card,
        queueDraw: () => area.queue_draw(),
    };
}
