import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {
    colorFromHex,
    colorWithAlpha,
    getScrollAdjustments,
    rgbToPango16,
    setScrollChild,
    utf8ByteToCharOffset,
    verticalBox,
} from './compat.js';
import {
    MarkdownParser,
    SECTION_THRESHOLD,
    reassembleMarkdownSections,
    splitMarkdownSections,
} from './markdown.js';

const HEADING_SCALES = [1.5, 1.32, 1.18, 1.08, 1.03, 1.0];
const MD_DEBOUNCE_BYTES = 4096;
const MD_DEBOUNCE_MS = 45;

/**
 * Create a Markdown editor view with live Pango styling, bullets, clickable
 * checkboxes, Ctrl+Click links (web + Obsidian wikilinks), Tab indentation,
 * Ctrl+F search, Ctrl+Wheel zoom, and automatic Section Mode for >24 KB files.
 */
export function buildEditorView(tab, view, ctx) {
    const content = ctx.getContent(tab.id, 'text');

    view.parser = new MarkdownParser();
    view.bullets = [];
    view.checkboxes = [];
    view.links = [];
    view.lastFingerprint = null;
    view.lastThemeKey = null;
    view.surfaceOverride = null;
    view.currentFontScale = null;
    view.currentMonospace = false;
    view.fontCacheKey = null;
    view.fontCacheDesc = null;
    view.baseFontString = null;
    view.undoTimer = null;
    view.themeTimer = null;
    view.mdTimer = null;
    view.bulletLater = null;
    view.sectionMode = false;
    view.sections = null;
    view.sectionIndex = 0;

    // ── Section bar (only visible for large notes > 24 KB) ──
    const sectionBar = new St.BoxLayout({
        style_class: 'quicknotes-section-bar',
        x_expand: true,
        visible: false,
    });
    const prevSecBtn = new St.Button({
        style_class: 'quicknotes-section-btn',
        accessible_name: 'Previous section',
        child: new St.Icon({ icon_name: 'go-previous-symbolic', icon_size: 12 }),
    });
    const secLabelBtn = new St.Button({
        style_class: 'quicknotes-section-btn',
        x_expand: true,
        accessible_name: 'Choose section',
        child: new St.Label({
            style_class: 'quicknotes-section-label',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        }),
    });
    secLabelBtn.child.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    const nextSecBtn = new St.Button({
        style_class: 'quicknotes-section-btn',
        accessible_name: 'Next section',
        child: new St.Icon({ icon_name: 'go-next-symbolic', icon_size: 12 }),
    });
    const endSecBtn = new St.Button({
        style_class: 'quicknotes-section-btn',
        label: 'End',
        accessible_name: 'Jump to last section',
    });
    sectionBar.add_child(prevSecBtn);
    sectionBar.add_child(secLabelBtn);
    sectionBar.add_child(nextSecBtn);
    sectionBar.add_child(endSecBtn);

    // ── Inline Ctrl+F search bar ──
    const searchBar = new St.BoxLayout({
        style_class: 'quicknotes-search-bar',
        x_expand: true,
        visible: false,
    });
    const searchEntry = new St.Entry({
        style_class: 'quicknotes-search-entry',
        hint_text: 'Find…',
        can_focus: true,
        x_expand: true,
    });
    const searchCount = new St.Label({
        style_class: 'quicknotes-search-count',
        text: '',
        y_align: Clutter.ActorAlign.CENTER,
    });
    const searchPrev = new St.Button({
        style_class: 'quicknotes-search-btn',
        accessible_name: 'Previous match',
        child: new St.Icon({ icon_name: 'go-up-symbolic', icon_size: 12 }),
    });
    const searchNext = new St.Button({
        style_class: 'quicknotes-search-btn',
        accessible_name: 'Next match',
        child: new St.Icon({ icon_name: 'go-down-symbolic', icon_size: 12 }),
    });
    const searchClose = new St.Button({
        style_class: 'quicknotes-search-btn',
        accessible_name: 'Close search',
        child: new St.Icon({ icon_name: 'window-close-symbolic', icon_size: 12 }),
    });
    searchBar.add_child(searchEntry);
    searchBar.add_child(searchCount);
    searchBar.add_child(searchPrev);
    searchBar.add_child(searchNext);
    searchBar.add_child(searchClose);

    // ── Scrollable Clutter.Text editor ──
    const scroll = new St.ScrollView({
        style_class: 'quicknotes-scroll',
        x_expand: true,
        y_expand: true,
        hscrollbar_policy: St.PolicyType.NEVER,
    });
    const box = verticalBox({ x_expand: true });

    const textActor = new Clutter.Text({
        text: '',
        editable: true,
        selectable: true,
        activatable: false,
        single_line_mode: false,
        reactive: true,
        line_wrap: true,
        line_wrap_mode: Pango.WrapMode.WORD_CHAR,
        x_expand: true,
        y_expand: true,
        min_width: 1,
        natural_width: ctx.getPanelWidth(),
    });
    for (const signal of ['insert-text', 'delete-text'])
        textActor.connect(signal, () => textActor.queue_relayout());

    const host = new St.Widget({
        layout_manager: new Clutter.BinLayout(),
        x_expand: true,
        y_expand: true,
        reactive: true,
    });
    const bulletLayer = new Clutter.Actor({ x_expand: true, y_expand: true });
    host.add_child(textActor);
    host.add_child(bulletLayer);

    box.add_child(host);
    setScrollChild(scroll, box);

    view.actor.add_child(sectionBar);
    view.actor.add_child(searchBar);
    view.actor.add_child(scroll);

    Object.assign(view, {
        textActor,
        scroll,
        bulletLayer,
        searchBar,
        searchEntry,
        sectionBar,
        focusTarget: textActor,
    });
    textActor._view = view;

    // ── Section Mode helpers ──
    const loadTextIntoEditor = (fullText, preserveSection = false) => {
        const wantsSections = fullText.length > SECTION_THRESHOLD;
        if (wantsSections) {
            const oldTitle = preserveSection && view.sections?.[view.sectionIndex]?.title;
            view.sections = splitMarkdownSections(fullText);
            view.sectionMode = true;
            if (oldTitle) {
                const found = view.sections.findIndex(s => s.title === oldTitle);
                view.sectionIndex = found >= 0 ? found : Math.min(view.sectionIndex, view.sections.length - 1);
            } else if (!preserveSection) {
                view.sectionIndex = 0;
            } else {
                view.sectionIndex = Math.min(view.sectionIndex, view.sections.length - 1);
            }
            const sec = view.sections[view.sectionIndex];
            sectionBar.visible = true;
            secLabelBtn.child.text = `${view.sectionIndex + 1}/${view.sections.length} · ${sec.title}`;
            prevSecBtn.reactive = view.sectionIndex > 0;
            prevSecBtn.opacity = view.sectionIndex > 0 ? 255 : 100;
            nextSecBtn.reactive = view.sectionIndex < view.sections.length - 1;
            nextSecBtn.opacity = view.sectionIndex < view.sections.length - 1 ? 255 : 100;
            return sec.text;
        }
        view.sectionMode = false;
        view.sections = null;
        view.sectionIndex = 0;
        sectionBar.visible = false;
        return fullText;
    };

    const getFullText = () => {
        const current = textActor.get_text() || '';
        if (!view.sectionMode || !view.sections) return current;
        view.sections[view.sectionIndex].text = current;
        return reassembleMarkdownSections(view.sections);
    };

    const switchSection = (idx) => {
        if (!view.sectionMode || !view.sections) return;
        const clamped = Math.max(0, Math.min(idx, view.sections.length - 1));
        if (clamped === view.sectionIndex) return;
        view.sections[view.sectionIndex].text = textActor.get_text() || '';
        view.sectionIndex = clamped;
        const sec = view.sections[clamped];
        secLabelBtn.child.text = `${clamped + 1}/${view.sections.length} · ${sec.title}`;
        prevSecBtn.reactive = clamped > 0;
        prevSecBtn.opacity = clamped > 0 ? 255 : 100;
        nextSecBtn.reactive = clamped < view.sections.length - 1;
        nextSecBtn.opacity = clamped < view.sections.length - 1 ? 255 : 100;

        ctx.setMutating(true);
        textActor.set_text(sec.text);
        setCaret(textActor, 0);
        applyMarkdownNow(view, ctx, true);
        ctx.setMutating(false);
        const { v } = getScrollAdjustments(scroll);
        if (v) v.value = 0;
        textActor.grab_key_focus();
    };

    prevSecBtn.connect('clicked', () => switchSection(view.sectionIndex - 1));
    nextSecBtn.connect('clicked', () => switchSection(view.sectionIndex + 1));
    endSecBtn.connect('clicked', () => {
        if (!view.sections) return;
        switchSection(view.sections.length - 1);
        setCaret(textActor, -1);
    });
    secLabelBtn.connect('clicked', () => {
        if (!view.sections || !ctx.showSectionMenu) return;
        ctx.showSectionMenu(secLabelBtn, view.sections, view.sectionIndex, switchSection);
    });

    // ── Search helpers ──
    let matches = [];
    let matchIdx = -1;

    const scrollCursorIntoView = () => {
        const [ok, , y, lineHeight] = textActor.position_to_coords(textActor.get_cursor_position());
        if (!ok) return;
        const { v } = getScrollAdjustments(scroll);
        if (!v) return;
        if (y < v.value) v.value = y;
        else if (y + lineHeight > v.value + v.page_size)
            v.value = y + lineHeight - v.page_size;
    };

    const runSearch = (jump = true) => {
        const q = (searchEntry.get_text() || '').toLowerCase();
        matches = [];
        if (!q) {
            matchIdx = -1;
            searchCount.text = '';
            return;
        }
        const hay = (textActor.get_text() || '').toLowerCase();
        let pos = 0;
        while ((pos = hay.indexOf(q, pos)) !== -1) {
            const startChar = [...hay.slice(0, pos)].length;
            const lenChar = [...q].length;
            matches.push([startChar, startChar + lenChar]);
            pos += q.length;
        }
        if (!matches.length) {
            matchIdx = -1;
            searchCount.text = '0/0';
            return;
        }
        if (jump || matchIdx < 0 || matchIdx >= matches.length)
            matchIdx = 0;
        selectMatch();
    };

    const selectMatch = () => {
        if (matchIdx < 0 || !matches[matchIdx]) return;
        const [s, e] = matches[matchIdx];
        searchCount.text = `${matchIdx + 1}/${matches.length}`;
        textActor.set_selection(e, s);
        scrollCursorIntoView();
    };

    const closeSearch = () => {
        searchBar.visible = false;
        textActor.grab_key_focus();
    };

    view.openSearch = () => {
        searchBar.visible = true;
        const sel = textActor.get_selection();
        if (sel && !sel.includes('\n'))
            searchEntry.set_text(sel);
        searchEntry.grab_key_focus();
        searchEntry.clutter_text.set_selection(0, -1);
        runSearch(true);
    };

    searchEntry.clutter_text.connect('text-changed', () => runSearch(true));
    searchEntry.clutter_text.connect('activate', () => {
        if (!matches.length) return;
        matchIdx = (matchIdx + 1) % matches.length;
        selectMatch();
    });
    searchEntry.clutter_text.connect('key-press-event', (_a, event) => {
        const sym = event.get_key_symbol();
        if (sym === Clutter.KEY_Escape) {
            closeSearch();
            return Clutter.EVENT_STOP;
        }
        if ((sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) &&
            (event.get_state() & Clutter.ModifierType.SHIFT_MASK)) {
            if (matches.length) {
                matchIdx = (matchIdx - 1 + matches.length) % matches.length;
                selectMatch();
            }
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    });
    searchPrev.connect('clicked', () => {
        if (!matches.length) return;
        matchIdx = (matchIdx - 1 + matches.length) % matches.length;
        selectMatch();
    });
    searchNext.connect('clicked', () => {
        if (!matches.length) return;
        matchIdx = (matchIdx + 1) % matches.length;
        selectMatch();
    });
    searchClose.connect('clicked', closeSearch);

    // ── Public view API ──
    view.setText = (fullText, preserveSection = true) => {
        const displayed = loadTextIntoEditor(fullText, preserveSection);
        if (textActor.get_text() === displayed) return;
        const prev = cursorPos(textActor);
        ctx.setMutating(true);
        textActor.set_text(displayed);
        setCaret(textActor, Math.min(prev, [...displayed].length));
        applyMarkdownNow(view, ctx, true);
        ctx.setMutating(false);
    };

    view.applyMarkdown = (force = false) => {
        applyMarkdownNow(view, ctx, force);
    };

    view.syncAfterMutation = () => {
        content.text = getFullText();
        ctx.queueSave();
        applyMarkdownNow(view, ctx, false);
        ctx.syncSiblings(view, content.text);
    };

    view.captureTyping = () => {
        if (view.undoTimer) GLib.source_remove(view.undoTimer);
        else ctx.pushUndo(tab);
        view.undoTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            view.undoTimer = null;
            return GLib.SOURCE_REMOVE;
        });
    };

    view.applyFontScale = (scalePct, force = false) => {
        if (!view.baseFontString)
            view.baseFontString = textActor.font_name;
        if (!view.baseFontString) return;
        const clamped = Math.max(70, Math.min(200, Math.round(scalePct)));
        if (!force && view.currentFontScale === clamped) return;
        view.currentFontScale = clamped;
        const desc = Pango.FontDescription.from_string(view.baseFontString);
        if (view.surfaceOverride?.monospace)
            desc.set_family('monospace');
        const factor = clamped / 100;
        const size = desc.get_size();
        if (desc.get_size_is_absolute())
            desc.set_absolute_size(Math.round(size * factor));
        else
            desc.set_size(Math.round(size * factor));
        textActor.font_name = desc.to_string();
        view.fontCacheKey = null;
        view.fontCacheDesc = null;
        applyMarkdownNow(view, ctx, true);
    };

    view.applyTheme = (stWidget, surfaceOverride = undefined) => {
        if (surfaceOverride !== undefined)
            view.surfaceOverride = surfaceOverride;
        const override = view.surfaceOverride;
        const wantMono = Boolean(override?.monospace);
        if (wantMono !== view.currentMonospace) {
            view.currentMonospace = wantMono;
            view.applyFontScale(view.currentFontScale ?? ctx.getFontScale(tab.id), true);
        }
        try {
            let fg;
            let isLightSurface = !ctx.isDark();
            if (override?.inkHex) {
                fg = colorFromHex(override.inkHex, 255);
                isLightSurface = Boolean(override.isLight);
            } else if (stWidget?.mapped) {
                const node = stWidget.get_theme_node();
                fg = node.get_foreground_color();
            } else {
                fg = colorFromHex(ctx.isDark() ? '#eeeeee' : '#1f1f1f', 255);
                view.lastThemeKey = null;
            }
            textActor.set_color(fg);
            textActor.set_cursor_color(fg);
            const sel = colorWithAlpha(fg, 76);
            textActor.set_selection_color(sel);
            textActor.set_selected_text_color(fg);
            const themeKey = `${ctx.getAccentHex()}:${ctx.isDark()}:${override?.inkHex ?? ''}:${override?.linkHex ?? ''}:${view.currentMonospace}:${isLightSurface}`;
            if (view.lastThemeKey !== themeKey) {
                view.lastThemeKey = themeKey;
                applyMarkdownNow(view, ctx, true);
            } else {
                updateBullets(view);
            }
        } catch (e) {
            console.warn(`QuickNotes: Theme colors unavailable — ${e}`);
        }
    };

    view.cleanupTimers = () => {
        for (const key of ['undoTimer', 'themeTimer', 'mdTimer', 'bulletLater']) {
            if (view[key]) {
                GLib.source_remove(view[key]);
                view[key] = null;
            }
        }
    };

    view.actor.connect('destroy', () => {
        view.dropped = true;
        view.cleanupTimers();
    });

    // ── Initial content & styling ──
    const initialText = loadTextIntoEditor(content.text || '', false);
    textActor.set_text(initialText);

    textActor.connect('notify::mapped', () => {
        if (view.dropped || !textActor.mapped) return;
        if (!view.baseFontString)
            view.baseFontString = textActor.font_name;
        const scale = ctx.getFontScale(tab.id);
        if (scale !== (view.currentFontScale ?? 100)) view.applyFontScale(scale);
        view.applyTheme(ctx.getThemeWidget());
    });
    view.themeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
        view.themeTimer = null;
        if (!view.dropped && textActor.mapped) {
            if (!view.baseFontString)
                view.baseFontString = textActor.font_name;
            const scale = ctx.getFontScale(tab.id);
            if (scale !== (view.currentFontScale ?? 100)) view.applyFontScale(scale);
            view.applyTheme(ctx.getThemeWidget());
        }
        return GLib.SOURCE_REMOVE;
    });

    textActor.connect('text-changed', () => {
        if (ctx.isMutating()) return;
        view.captureTyping();
        content.text = getFullText();
        ctx.queueSave();

        const len = textActor.get_text().length;
        if (len > MD_DEBOUNCE_BYTES) {
            if (view.mdTimer) GLib.source_remove(view.mdTimer);
            view.mdTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MD_DEBOUNCE_MS, () => {
                view.mdTimer = null;
                if (view.dropped) return GLib.SOURCE_REMOVE;
                ctx.setMutating(true);
                applyMarkdownNow(view, ctx, false);
                ctx.setMutating(false);
                return GLib.SOURCE_REMOVE;
            });
        } else {
            ctx.setMutating(true);
            applyMarkdownNow(view, ctx, false);
            ctx.setMutating(false);
        }
        ctx.syncSiblings(view, content.text);
    });

    // ── Ctrl+Wheel zoom on scroll view (filtered for X11 emulated duplicates) ──
    scroll.connect('captured-event', (_a, event) => {
        if (event.type() !== Clutter.EventType.SCROLL) return Clutter.EVENT_PROPAGATE;
        if (!(event.get_state() & Clutter.ModifierType.CONTROL_MASK))
            return Clutter.EVENT_PROPAGATE;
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
        if (delta !== 0)
            ctx.adjustFontScale(tab.id, delta);
        return Clutter.EVENT_STOP;
    });

    // ── Checkbox toggle & Ctrl+Click link opening ──
    host.connect('captured-event', (_a, event) => {
        if (event.type() !== Clutter.EventType.BUTTON_PRESS) return Clutter.EVENT_PROPAGATE;
        if (event.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
        if (event.get_state() & Clutter.ModifierType.MOD1_MASK) return Clutter.EVENT_PROPAGATE;

        const charPos = charAt(textActor, ...event.get_coords());
        const ctrl = Boolean(event.get_state() & Clutter.ModifierType.CONTROL_MASK);

        if (ctrl) {
            const link = view.links.find(l => charPos >= l.startChar && charPos < l.endChar);
            if (link) {
                openLink(link, view.note?.path ?? null);
                return Clutter.EVENT_STOP;
            }
        }

        const cb = view.checkboxes.find(c => charPos >= c.boxStartChar && charPos < c.boxEndChar);
        if (cb) {
            toggleCheckboxAt(textActor, cb, ctx, view);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    });

    // Clicking empty space below the last line starts selection cleanly
    host.connect('button-press-event', (_a, event) => {
        if (event.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
        const anchor = charAt(textActor, ...event.get_coords());
        textActor.grab_key_focus();
        textActor.set_selection(anchor, anchor);
        ctx.startDrag(host, event, (_dx, _dy, x, y) =>
            textActor.set_selection(charAt(textActor, x, y), anchor), () => {});
        return Clutter.EVENT_STOP;
    });

    // ── Keyboard handling inside Clutter.Text ──
    textActor.connect('key-press-event', (_actor, event) => {
        const state = event.get_state();
        const sym = event.get_key_symbol();

        if (sym === Clutter.KEY_Escape) {
            if (searchBar.visible) {
                closeSearch();
                return Clutter.EVENT_STOP;
            }
            if (ctx.isFloating(view)) {
                global.stage.set_key_focus(null);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (state & Clutter.ModifierType.CONTROL_MASK) {
            if (sym === Clutter.KEY_f || sym === Clutter.KEY_F) {
                view.openSearch();
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_l || sym === Clutter.KEY_L) {
                toggleTaskLine(textActor, ctx, view);
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_plus || sym === Clutter.KEY_equal || sym === Clutter.KEY_KP_Add) {
                ctx.adjustFontScale(tab.id, 10);
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_minus || sym === Clutter.KEY_KP_Subtract) {
                ctx.adjustFontScale(tab.id, -10);
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_0 || sym === Clutter.KEY_KP_0) {
                ctx.resetFontScale(tab.id);
                return Clutter.EVENT_STOP;
            }
            return ctx.handleClipboard(event);
        }

        if (sym === Clutter.KEY_Tab || sym === Clutter.KEY_ISO_Left_Tab) {
            const outdent = sym === Clutter.KEY_ISO_Left_Tab ||
                Boolean(state & Clutter.ModifierType.SHIFT_MASK);
            indentSelection(textActor, outdent, ctx, view);
            return Clutter.EVENT_STOP;
        }

        if ((sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) &&
            !(state & (Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SUPER_MASK)) &&
            !ctx.isIMEPopupVisible()) {
            return insertNewline(textActor, ctx);
        }

        return Clutter.EVENT_PROPAGATE;
    });

    textActor.connect('key-focus-in', () => ctx.raiseIMEPopup());

    if (initialText)
        applyMarkdownNow(view, ctx, true);

    const queueBullets = () => {
        if (view.bulletLater || view.dropped) return;
        view.bulletLater = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 0, () => {
            view.bulletLater = null;
            if (view.dropped) return GLib.SOURCE_REMOVE;
            fitHeight(textActor);
            updateBullets(view);
            view.onLayoutChange?.();
            return GLib.SOURCE_REMOVE;
        });
    };

    const { v: vAdj } = getScrollAdjustments(scroll);
    textActor.connect('notify::allocation', queueBullets);
    textActor.connect('notify::mapped', queueBullets);
    if (vAdj) {
        vAdj.connect('notify::value', queueBullets);
        vAdj.connect('notify::page-size', queueBullets);
    }

    // Keep cursor in view only after user moves it (notes open at the top)
    let cursorMoved = false;
    for (const signal of ['key-press-event', 'insert-text'])
        textActor.connect(signal, () => { cursorMoved = true; });
    const showCursor = () => {
        if (view.dropped || !cursorMoved) return;
        scrollCursorIntoView();
    };
    textActor.connect('cursor-changed', showCursor);
    if (vAdj) vAdj.connect('notify::upper', showCursor);
}

/** Return Unicode character offset at a given stage coordinate without copying buffers. */
export function charAt(ct, stageX, stageY) {
    const [, x, y] = ct.transform_stage_point(stageX, stageY);
    const byte = ct.coords_to_position(x, y);
    return utf8ByteToCharOffset(ct.get_text(), byte);
}

export function cursorPos(ct) {
    const pos = ct.get_cursor_position();
    return pos < 0 ? [...ct.get_text()].length : pos;
}

/**
 * Move the caret without leaving an accidental selection behind.
 * Clutter.Text.set_text() resets selection_bound to -1, so calling only
 * set_cursor_position() would select from `pos` to the end of the note.
 */
export function setCaret(ct, pos) {
    ct.set_selection(pos, pos);
}

function applyMarkdownNow(view, ctx, force) {
    const ct = view.textActor;
    if (!ct || view.dropped) return;
    try {
        const text = ct.get_text();
        const { spans, bullets, checkboxes, links, fingerprint } = view.parser.parse(text);
        if (!force && fingerprint === view.lastFingerprint)
            return;
        view.lastFingerprint = fingerprint;
        view.bullets = bullets;
        view.checkboxes = checkboxes;
        view.links = links;

        const attrs = new Pango.AttrList();
        const add = (attr, start, end) => {
            attr.start_index = start;
            attr.end_index = end;
            attrs.insert(attr);
        };

        const isLightSurface = view.surfaceOverride?.inkHex
            ? Boolean(view.surfaceOverride.isLight)
            : !ctx.isDark();
        const dark = !isLightSurface;
        const linkHex = view.surfaceOverride?.linkHex
            ? view.surfaceOverride.linkHex
            : view.surfaceOverride?.inkHex
                ? (isLightSurface ? '#1a5fb4' : '#99c1f1')
                : ctx.getAccentHex();
        const [ar, ag, ab] = rgbToPango16(linkHex);
        const codeBg = dark ? [65535, 65535, 65535] : [0, 0, 0];
        const codeBgAlpha = view.surfaceOverride?.inkHex
            ? (isLightSurface ? 4500 : 7500)
            : (dark ? 7500 : 5500);

        for (const { type, level, start, end } of spans) {
            if (end <= start) continue;
            switch (type) {
                case 'heading':
                    add(Pango.attr_weight_new(Pango.Weight.BOLD), start, end);
                    add(headingSizeAttr(view, ct, level), start, end);
                    break;
                case 'dim':
                    add(Pango.attr_foreground_alpha_new(27500), start, end);
                    break;
                case 'frontmatter':
                    add(Pango.attr_family_new('monospace'), start, end);
                    add(Pango.attr_foreground_alpha_new(29000), start, end);
                    break;
                case 'bold':
                    add(Pango.attr_weight_new(Pango.Weight.BOLD), start, end);
                    break;
                case 'italic':
                    add(Pango.attr_style_new(Pango.Style.ITALIC), start, end);
                    break;
                case 'quote':
                    add(Pango.attr_style_new(Pango.Style.ITALIC), start, end);
                    add(Pango.attr_foreground_alpha_new(46000), start, end);
                    break;
                case 'hr':
                    add(Pango.attr_foreground_alpha_new(26000), start, end);
                    break;
                case 'code':
                case 'codeblock':
                    add(Pango.attr_family_new('monospace'), start, end);
                    add(Pango.attr_background_new(...codeBg), start, end);
                    add(Pango.attr_background_alpha_new(codeBgAlpha), start, end);
                    break;
                case 'strike':
                    add(Pango.attr_strikethrough_new(true), start, end);
                    break;
                case 'taskdone':
                    add(Pango.attr_strikethrough_new(true), start, end);
                    add(Pango.attr_foreground_alpha_new(34000), start, end);
                    break;
                case 'highlight':
                    add(Pango.attr_background_new(62000, 50000, 12000), start, end);
                    add(Pango.attr_background_alpha_new(dark ? 22000 : 28000), start, end);
                    break;
                case 'link':
                    add(Pango.attr_foreground_new(ar, ag, ab), start, end);
                    add(Pango.attr_underline_new(Pango.Underline.SINGLE), start, end);
                    break;
            }
        }

        // Hide list markers (alpha=1 because 0 means unset in Pango)
        for (const { byte } of bullets) {
            add(Pango.attr_foreground_new(0, 0, 0), byte, byte + 1);
            add(Pango.attr_foreground_alpha_new(1), byte, byte + 1);
        }

        ct.set_attributes(attrs);
        // Consolidate height & overlay updates into a single deferred pass
        if (!view.bulletLater) {
            view.bulletLater = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 0, () => {
                view.bulletLater = null;
                if (view.dropped) return GLib.SOURCE_REMOVE;
                fitHeight(ct);
                updateBullets(view);
                view.onLayoutChange?.();
                return GLib.SOURCE_REMOVE;
            });
        }
    } catch (e) {
        console.warn(`QuickNotes: Markdown error — ${e}`);
    }
}

function fitHeight(textActor) {
    if (!textActor.mapped || textActor.get_allocation_box().get_width() <= 1) return;
    const [ok, , y, lineHeight] = textActor.position_to_coords(-1);
    if (ok) textActor.height = Math.ceil(y + lineHeight);
}

function headingSizeAttr(view, textActor, level) {
    // NEVER call textActor.get_font_description(): GJS frees it and crashes GNOME Shell 46.
    const key = textActor.font_name;
    if (view.fontCacheKey !== key || !view.fontCacheDesc) {
        view.fontCacheKey = key;
        view.fontCacheDesc = Pango.FontDescription.from_string(key);
    }
    const font = view.fontCacheDesc;
    const scale = HEADING_SCALES[Math.max(0, Math.min(level - 1, HEADING_SCALES.length - 1))];
    const size = Math.round(font.get_size() * scale);
    return font.get_size_is_absolute()
        ? Pango.attr_size_new_absolute(size)
        : Pango.attr_size_new(size);
}

function updateBullets(view) {
    const { textActor, bulletLayer, scroll, bullets } = view;
    if (!textActor || !bulletLayer) return;
    let visible = [];
    if (bullets.length && textActor.mapped) {
        const { v } = getScrollAdjustments(scroll);
        const top = v?.value ?? 0;
        const height = v?.page_size ?? textActor.height;
        const first = textActor.coords_to_position(0, top);
        const last = textActor.coords_to_position(textActor.width, top + height);
        visible = bullets.filter(({ byte }) => byte >= first && byte <= last);
    }

    while (bulletLayer.get_n_children() < visible.length)
        bulletLayer.add_child(new Clutter.Text({ text: '•' }));

    bulletLayer.get_children().forEach((dot, i) => {
        const [ok, x, y] = i < visible.length
            ? textActor.position_to_coords(visible[i].char) : [false];
        dot.visible = ok;
        if (!ok) return;
        if (textActor.font_name && dot.font_name !== textActor.font_name)
            dot.font_name = textActor.font_name;
        dot.set_color(textActor.get_color());
        dot.set_position(x, y);
    });
}

function toggleCheckboxAt(ct, cb, ctx, view) {
    const chars = [...ct.get_text()];
    const stateIdx = cb.boxStartChar + 1;
    if (stateIdx >= chars.length) return;
    const next = cb.checked ? ' ' : 'x';
    chars[stateIdx] = next;
    ctx.pushUndo();
    const pos = cursorPos(ct);
    ctx.setMutating(true);
    ct.set_text(chars.join(''));
    setCaret(ct, Math.min(pos, chars.length));
    ctx.setMutating(false);
    view.syncAfterMutation();
}

function toggleTaskLine(ct, ctx, view) {
    const text = ct.get_text();
    const chars = [...text];
    const pos = cursorPos(ct);
    const lineStart = chars.lastIndexOf('\n', pos - 1) + 1;
    let lineEnd = chars.indexOf('\n', pos);
    if (lineEnd === -1) lineEnd = chars.length;
    const line = chars.slice(lineStart, lineEnd).join('');

    let newLine;
    let delta = 0;
    if (/^(\s*[-*+]\s+)\[ \](.*)$/.test(line)) {
        newLine = line.replace(/^(\s*[-*+]\s+)\[ \]/, '$1[x]');
    } else if (/^(\s*[-*+]\s+)\[[xX]\](.*)$/.test(line)) {
        newLine = line.replace(/^(\s*[-*+]\s+)\[[xX]\]/, '$1[ ]');
    } else if (/^(\s*[-*+]\s+)(.*)$/.test(line)) {
        newLine = line.replace(/^(\s*[-*+]\s+)/, '$1[ ] ');
        delta = 4;
    } else {
        const m = line.match(/^(\s*)(.*)$/);
        newLine = `${m[1]}- [ ] ${m[2]}`;
        delta = 6;
    }

    ctx.pushUndo();
    ctx.setMutating(true);
    ct.set_text(chars.slice(0, lineStart).join('') + newLine + chars.slice(lineEnd).join(''));
    setCaret(ct, Math.max(0, pos + delta));
    ctx.setMutating(false);
    view.syncAfterMutation();
}

function indentSelection(ct, outdent, ctx, view) {
    const chars = [...ct.get_text()];
    const cur = cursorPos(ct);
    const bRaw = ct.get_selection_bound();
    const bound = bRaw < 0 ? chars.length : bRaw;
    const selStart = Math.min(cur, bound);
    const selEnd = Math.max(cur, bound);

    const blockStart = chars.lastIndexOf('\n', selStart - 1) + 1;
    let blockEnd = chars.indexOf('\n', selEnd);
    if (blockEnd === -1) blockEnd = chars.length;

    const lines = chars.slice(blockStart, blockEnd).join('').split('\n');
    let firstDelta = 0;
    let totalDelta = 0;
    const nextLines = lines.map((line, i) => {
        if (!outdent) {
            if (i === 0) firstDelta = 2;
            totalDelta += 2;
            return `  ${line}`;
        }
        const m = line.match(/^( {1,2}|\t)/);
        if (!m) return line;
        const removed = m[1].length;
        if (i === 0) firstDelta = -removed;
        totalDelta -= removed;
        return line.slice(removed);
    });

    ctx.pushUndo();
    ctx.setMutating(true);
    ct.set_text(
        chars.slice(0, blockStart).join('') +
        nextLines.join('\n') +
        chars.slice(blockEnd).join(''));
    if (selStart === selEnd) {
        setCaret(ct, Math.max(blockStart, cur + firstDelta));
    } else {
        const nextStart = Math.max(blockStart, selStart + firstDelta);
        const nextEnd = Math.max(nextStart, selEnd + totalDelta);
        ct.set_selection(nextEnd, nextStart);
    }
    ctx.setMutating(false);
    view.syncAfterMutation();
}

function insertNewline(ct, ctx) {
    if (ct.get_selection()) ctx.pushUndo();
    ct.delete_selection();
    const rawPos = ct.get_cursor_position();

    const chars = [...ct.get_text()];
    const pos = cursorPos(ct);
    const lineStart = chars.lastIndexOf('\n', pos - 1) + 1;
    const before = pos ? chars.slice(lineStart, pos).join('') : '';
    const item = before.match(/^(\s*)(?:([-*+])|(\d+)([.)]))(\s+)(\[[ xX]\]\s+)?/);
    const atLineEnd = pos === chars.length || chars[pos] === '\n';
    if (item && item[0] === before && atLineEnd) {
        ctx.pushUndo();
        ct.delete_text(lineStart, pos);
        return Clutter.EVENT_STOP;
    }

    let text = '\n';
    if (item) {
        const [, indent, bullet, number, dot, space, box] = item;
        text += indent + (bullet ?? `${Number(number) + 1}${dot}`) + space +
            (box ? '[ ] ' : '');
    }
    ct.insert_text(text, rawPos);
    setCaret(ct, rawPos < 0 ? -1 : rawPos + text.length);
    return Clutter.EVENT_STOP;
}

function openLink(link, currentFilePath) {
    try {
        if (link.isWiki) {
            const target = link.target;
            if (currentFilePath) {
                const expanded = currentFilePath.startsWith('~/')
                    ? `${GLib.get_home_dir()}${currentFilePath.slice(1)}`
                    : currentFilePath;
                const dir = GLib.path_get_dirname(expanded);
                const candidate = Gio.File.new_for_path(
                    `${dir}/${target.endsWith('.md') ? target : `${target}.md`}`);
                if (candidate.query_exists(null)) {
                    Gio.AppInfo.launch_default_for_uri(candidate.get_uri(), null);
                    return;
                }
            }
            Gio.AppInfo.launch_default_for_uri(
                `obsidian://open?file=${encodeURIComponent(target)}`, null);
            return;
        }
        const uri = /^[a-z][a-z0-9+.-]*:/i.test(link.target)
            ? link.target
            : `https://${link.target}`;
        Gio.AppInfo.launch_default_for_uri(uri, null);
    } catch (e) {
        console.warn(`QuickNotes: Could not open link "${link.target}" — ${e}`);
    }
}
