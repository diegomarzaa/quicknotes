import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

export const VALID_DROP_ACTIONS = ['ask', 'beside', 'replace', 'insert-link', 'new-tab'];

const MAX_EDITABLE_BYTES = 5 * 1024 * 1024;
const MAX_TRANSFER_BYTES = 65536;
const TEXT_EXT_RE = /\.(md|markdown|mdown|mkd|txt|text|org|rst|adoc|tex|json|ya?ml|toml|ini|conf|cfg|csv|tsv|log|xml|html?|css|scss|js|mjs|cjs|ts|tsx|jsx|py|sh|bash|zsh|c|h|cpp|hpp|rs|go|java|rb|sql|lua|vim|env)$/i;
const NOTE_EXT_RE = /\.(md|markdown|txt)$/i;
const URI_LINE_RE = /^(file|https?):\/\//i;
const MIME_PRIORITY = [
    'text/uri-list',
    'x-special/gnome-copied-files',
    'text/plain;charset=utf-8',
    'text/plain',
];
const POLL_MS = 40;
const BUTTONS_MASK = Clutter.ModifierType.BUTTON1_MASK |
    Clutter.ModifierType.BUTTON2_MASK |
    Clutter.ModifierType.BUTTON3_MASK;

/**
 * Parse dragged URI payloads from `text/uri-list`, `x-special/gnome-copied-files`,
 * or URL-only `text/plain`. Ordinary text drags return an empty array.
 */
export function parseDroppedUris(rawText, mime = '') {
    if (!rawText) return [];
    const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
    const isPlain = mime.toLowerCase().startsWith('text/plain');
    const isGnomeCopied = mime.toLowerCase() === 'x-special/gnome-copied-files';
    const seen = new Set();
    const out = [];

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith('#')) continue;
        if (isGnomeCopied && i === 0 && (line === 'copy' || line === 'cut'))
            continue;
        if (isPlain && !URI_LINE_RE.test(line))
            continue;
        if (!URI_LINE_RE.test(line))
            continue;
        if (!seen.has(line)) {
            seen.add(line);
            out.push(line);
        }
    }
    return out;
}

/**
 * Inspect dropped URIs and classify each as `folder`, `text`, `file`, or `url`.
 */
export function classifyDropItems(uris) {
    const items = [];
    for (const uri of uris || []) {
        try {
            if (/^file:\/\//i.test(uri)) {
                const [path] = GLib.filename_from_uri(uri);
                if (!path) continue;
                const file = Gio.File.new_for_path(path);
                const info = file.query_info(
                    'standard::type,standard::content-type,standard::display-name,standard::size',
                    Gio.FileQueryInfoFlags.NONE,
                    null);
                const type = info.get_file_type();
                const contentType = info.get_content_type() || '';
                const size = info.get_size();
                const isDir = type === Gio.FileType.DIRECTORY;
                const isEditableText = !isDir && size <= MAX_EDITABLE_BYTES && (
                    TEXT_EXT_RE.test(path) ||
                    (Boolean(contentType) && Gio.content_type_is_a(contentType, 'text/plain'))
                );
                items.push({
                    kind: isDir ? 'folder' : (isEditableText ? 'text' : 'file'),
                    path,
                    uri: file.get_uri(),
                    displayName: info.get_display_name() || GLib.path_get_basename(path),
                });
            } else if (/^https?:\/\//i.test(uri)) {
                const noScheme = uri.replace(/^https?:\/\//i, '');
                const slash = noScheme.indexOf('/');
                const host = slash >= 0 ? noScheme.slice(0, slash) : noScheme;
                let rest = slash >= 0 ? noScheme.slice(slash) : '';
                if (rest === '/') rest = '';
                if (rest.length > 28) rest = `${rest.slice(0, 27)}…`;
                items.push({
                    kind: 'url',
                    path: null,
                    uri,
                    displayName: `${host}${rest}`,
                });
            }
        } catch (_) {
            // Skip unreachable or invalid URIs safely
        }
    }
    return items;
}

/**
 * List up to `limit` direct `.md`/`.markdown`/`.txt` files in a folder, newest first.
 */
export function listNotesInFolder(dirPath, limit = 4) {
    if (!dirPath) return [];
    let enumerator = null;
    try {
        const dir = Gio.File.new_for_path(dirPath);
        enumerator = dir.enumerate_children(
            'standard::name,standard::type,time::modified',
            Gio.FileQueryInfoFlags.NONE,
            null);
        const found = [];
        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            if (info.get_file_type() !== Gio.FileType.REGULAR) continue;
            const name = info.get_name();
            if (!NOTE_EXT_RE.test(name)) continue;
            const path = GLib.build_filenamev([dirPath, name]);
            let mtime = 0;
            try {
                mtime = info.get_attribute_uint64('time::modified');
            } catch (_) {
                mtime = 0;
            }
            found.push({
                path,
                displayName: name,
                uri: Gio.File.new_for_path(path).get_uri(),
                mtime,
            });
        }
        found.sort((a, b) => b.mtime - a.mtime);
        return found.slice(0, limit).map(({ path, displayName, uri }) => ({
            kind: 'text',
            path,
            displayName,
            uri,
        }));
    } catch (_) {
        return [];
    } finally {
        if (enumerator) {
            try { enumerator.close(null); } catch (_) { /* ignore */ }
        }
    }
}

/**
 * Create a new non-colliding empty Markdown file inside `dirPath`.
 */
export function createUniqueNoteInFolder(dirPath, baseName = 'QuickNote') {
    const clean = (baseName || 'QuickNote').replace(/[/\0]/g, '').trim() || 'QuickNote';
    for (let i = 1; i <= 99; i++) {
        const name = i === 1 ? `${clean}.md` : `${clean} ${i}.md`;
        const path = GLib.build_filenamev([dirPath, name]);
        const file = Gio.File.new_for_path(path);
        if (file.query_exists(null)) continue;
        const stream = file.create(Gio.FileCreateFlags.NONE, null);
        stream.close(null);
        return {
            kind: 'text',
            path,
            displayName: name,
            uri: file.get_uri(),
        };
    }
    throw new Error('Could not find a free filename in folder');
}

function escapeLabel(label) {
    return String(label || '').replace(/\[/g, '(').replace(/\]/g, ')');
}

/**
 * Format dropped items as clickable Markdown links (bullet list when >1 item).
 */
export function formatMarkdownLinks(items) {
    const links = (items || []).map(item => {
        const label = escapeLabel(item.displayName || item.uri);
        if (item.kind === 'folder') return `[${label}/](<${item.uri}>)`;
        if (item.kind === 'url') return `[${label}](${item.uri})`;
        return `[${label}](<${item.uri}>)`;
    });
    if (links.length <= 1) return links[0] || '';
    return links.map(l => `- ${l}`).join('\n');
}

/**
 * Format local dropped item paths inside backticks, collapsing `$HOME` to `~`.
 */
export function formatFilePaths(items) {
    const home = GLib.get_home_dir();
    return (items || [])
        .map(item => {
            if (!item.path) return item.uri || '';
            const short = home && item.path.startsWith(`${home}/`)
                ? `~${item.path.slice(home.length)}`
                : item.path;
            return `\`${short}\``;
        })
        .filter(Boolean)
        .join('\n');
}

/**
 * Global external drag-and-drop monitor over Mutter's Meta.Dnd + Meta.Selection.
 *
 * On X11 the Meta.Dnd signals never arrive from GTK 4 apps (see dropShield.js),
 * so there the pointer is polled for as long as a file drag lasts.
 */
export class FileDropMonitor {
    constructor({ findTarget, getDropBoxes, onHoverChange, onDrop }) {
        this._findTarget = findTarget;
        this._getDropBoxes = getDropBoxes;
        this._onHoverChange = onHoverChange;
        this._onDrop = onDrop;

        this._active = false;
        this._cancelled = false;
        this._hoverTarget = null;
        this._cachedItems = null;
        this._probing = false;
        this._probeCancellable = null;
        this._probePromise = null;
        this._stageCapId = 0;
        this._dropTimer = 0;
        this._timeoutIds = new Set();
        this._lastX = 0;
        this._lastY = 0;
        this._isX11 = !(Meta.is_wayland_compositor?.() ?? true);
        this._pollId = 0;
        this._shield = null;
        this._shieldReady = false;
        this._shields = new Set();

        this._dnd = global.backend?.get_dnd?.() ?? null;
        this._selection = global.display?.get_selection?.() ?? null;
        this._dndSignals = [];
        this._selSignals = [];

        if (this._dnd && !this._isX11) {
            this._dndSignals.push(
                this._dnd.connect('dnd-enter', () => this._onEnter()),
                this._dnd.connect('dnd-position-change', (_d, x, y) => this._onPosition(x, y)),
                this._dnd.connect('dnd-leave', () => this._onLeave()));
        }
        if (this._selection && Meta.SelectionType?.SELECTION_DND !== undefined) {
            this._selSignals.push(
                this._selection.connect('owner-changed', (_sel, type, source) => {
                    if (type !== Meta.SelectionType.SELECTION_DND) return;
                    if (this._isX11) {
                        // The end of a drag may come as a source without any type
                        if (source?.get_mimetypes().length) this._startX11Drag(source);
                        else this._pollX11Drag(true);
                        return;
                    }
                    // Do NOT clear cached items when source is null: Nautilus releases
                    // ownership right around dnd-leave while we may still need it.
                    if (source) {
                        this._cancelProbe();
                        this._cachedItems = null;
                        this._probeSelection(source);
                    }
                }));
        }
    }

    _cancelProbe() {
        if (this._probeCancellable) {
            this._probeCancellable.cancel();
            this._probeCancellable = null;
        }
        this._probing = false;
        this._probePromise = null;
    }

    _attachStageEscape() {
        if (this._stageCapId) return;
        this._stageCapId = global.stage.connect('captured-event', (_a, event) => {
            if (event.type() === Clutter.EventType.KEY_PRESS &&
                event.get_key_symbol() === Clutter.KEY_Escape) {
                this._cancelled = true;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _detachStageEscape() {
        if (!this._stageCapId) return;
        try { global.stage.disconnect(this._stageCapId); } catch (_) { /* ignore */ }
        this._stageCapId = 0;
    }

    _probeSelection(source = null) {
        if (!this._selection || Meta.SelectionType?.SELECTION_DND === undefined)
            return Promise.resolve([]);

        let mimetypes = [];
        try {
            mimetypes = source?.get_mimetypes?.() ??
                this._selection.get_mimetypes(Meta.SelectionType.SELECTION_DND) ?? [];
        } catch (_) {
            mimetypes = [];
        }
        if (!mimetypes.length) return Promise.resolve([]);

        const mime = MIME_PRIORITY.find(m => mimetypes.includes(m));
        if (!mime) {
            this._cachedItems = [];
            if (this._active && this._hoverTarget)
                this._onHoverChange(this._hoverTarget, this._cachedItems);
            return Promise.resolve([]);
        }

        this._cancelProbe();
        const cancellable = new Gio.Cancellable();
        this._probeCancellable = cancellable;
        this._probing = true;
        const outStream = Gio.MemoryOutputStream.new_resizable();

        const promise = new Promise((resolve) => {
            try {
                this._selection.transfer_async(
                    Meta.SelectionType.SELECTION_DND,
                    mime,
                    MAX_TRANSFER_BYTES,
                    outStream,
                    cancellable,
                    (sel, res) => {
                        let items = [];
                        try {
                            sel.transfer_finish(res);
                            outStream.close(null);
                            const bytes = outStream.steal_as_bytes();
                            const raw = new TextDecoder().decode(bytes.toArray());
                            const uris = parseDroppedUris(raw, mime);
                            items = classifyDropItems(uris);
                        } catch (_) {
                            items = [];
                        }
                        if (!cancellable.is_cancelled()) {
                            this._probing = false;
                            this._probeCancellable = null;
                            this._cachedItems = items;
                            if (this._active && this._hoverTarget)
                                this._onHoverChange(this._hoverTarget, items);
                        }
                        resolve(items);
                    });
            } catch (_) {
                if (!cancellable.is_cancelled()) {
                    this._probing = false;
                    this._probeCancellable = null;
                    this._cachedItems = [];
                }
                resolve([]);
            }
        });
        this._probePromise = promise;
        return promise;
    }

    _startX11Drag(source) {
        this._endX11Drag();
        this._cachedItems = null;
        this._probeSelection(source).then(items => {
            // Ignore text drags and drags that finished or changed meanwhile
            if (!items.length || items !== this._cachedItems || this._pollId) return;
            if (!(global.get_pointer()[2] & BUTTONS_MASK)) return;
            const boxes = this._getDropBoxes();
            if (!boxes.length) return;
            this._startShield(boxes);
            this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
                this._pollX11Drag(false);
                return GLib.SOURCE_CONTINUE;
            });
        });
    }

    _pollX11Drag(released) {
        if (!this._pollId) {
            this._cancelProbe();
            return;
        }
        const [x, y, mods] = global.get_pointer();
        const target = this._shieldReady ? this._findTarget(x, y) : null;

        if (mods & BUTTONS_MASK) {
            // The source gave up while the button is still down: cancelled
            if (released) this._endX11Drag();
            else this._setHover(target);
            return;
        }
        const items = this._cachedItems;
        // Only drop where the highlight was already showing
        const wasShown = target && this._hoverTarget?.box === target.box;
        this._endX11Drag();
        if (wasShown)
            this._onDrop(target, items, x, y, Boolean(mods & Clutter.ModifierType.SHIFT_MASK));
    }

    _endX11Drag() {
        this._cancelProbe();
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        this._stopShield();
        if (this._hoverTarget) this._setHover(null);
    }

    _startShield(boxes) {
        const rects = boxes.map(box => [
            ...box.get_transformed_position(), ...box.get_transformed_size(),
        ].map(Math.round));
        const script = Gio.File.new_for_uri(import.meta.url).get_parent()
            .get_child('dropShield.js').get_path();
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE |
                    Gio.SubprocessFlags.STDERR_SILENCE,
            });
            launcher.setenv('GDK_BACKEND', 'x11', true);
            launcher.setenv('GDK_SCALE', '1', true);
            const shield = launcher.spawnv(['gjs', '-m', script, JSON.stringify(rects)]);
            this._shield = shield;
            shield.get_stdout_pipe().read_bytes_async(16, GLib.PRIORITY_DEFAULT, null, (stream, res) => {
                try {
                    const ready = stream.read_bytes_finish(res).get_size() > 0;
                    if (this._shield === shield) this._shieldReady = ready;
                } catch (_) { /* the helper is gone */ }
            });
        } catch (e) {
            console.error(`QuickNotes: could not start the drop helper: ${e.message}`);
        }
    }

    _stopShield() {
        const shield = this._shield;
        this._shield = null;
        this._shieldReady = false;
        if (!shield) return;
        // Leave it time to tell the source that the drop is complete
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._timeoutIds.delete(id);
            this._shields.delete(shield);
            shield.force_exit();
            return GLib.SOURCE_REMOVE;
        });
        this._timeoutIds.add(id);
        this._shields.add(shield);
    }

    _setHover(target) {
        const same = target === this._hoverTarget ||
            (target && this._hoverTarget &&
                target.type === this._hoverTarget.type &&
                target.tabId === this._hoverTarget.tabId &&
                target.box === this._hoverTarget.box);
        if (!same) {
            this._hoverTarget = target;
            this._onHoverChange(target, this._cachedItems);
        }
    }

    _onEnter() {
        this._active = true;
        this._cancelled = false;
        if (this._dropTimer) {
            GLib.source_remove(this._dropTimer);
            this._dropTimer = 0;
        }
        this._attachStageEscape();
        if (!this._probing && this._cachedItems === null)
            this._probeSelection();
    }

    _onPosition(x, y) {
        this._active = true;
        this._lastX = x;
        this._lastY = y;
        if (!this._probing && this._cachedItems === null)
            this._probeSelection();

        this._setHover(this._findTarget(x, y));
    }

    _isInside(box, px, py) {
        if (!box?.mapped) return false;
        const [bx, by] = box.get_transformed_position();
        const [bw, bh] = box.get_transformed_size();
        const tol = 4;
        return px >= bx - tol && px <= bx + bw + tol &&
            py >= by - tol && py <= by + bh + tol;
    }

    _dispatchIfDrop(target, items, probePromise, px, py, mods) {
        if (this._active || this._cancelled || !target?.box?.mapped) {
            this._cachedItems = null;
            return;
        }
        if (!this._isInside(target.box, px, py)) {
            this._cachedItems = null;
            return;
        }
        const shiftHeld = Boolean(mods & Clutter.ModifierType.SHIFT_MASK);
        if (items && items.length) {
            this._cachedItems = null;
            this._onDrop(target, items, px, py, shiftHeld);
            return;
        }
        if (probePromise) {
            let timerId = 0;
            const timeoutPromise = new Promise((resolve) => {
                timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
                    this._timeoutIds.delete(timerId);
                    timerId = 0;
                    resolve([]);
                    return GLib.SOURCE_REMOVE;
                });
                this._timeoutIds.add(timerId);
            });
            Promise.race([probePromise, timeoutPromise]).then((resolved) => {
                if (timerId) {
                    GLib.source_remove(timerId);
                    this._timeoutIds.delete(timerId);
                    timerId = 0;
                }
                this._cachedItems = null;
                if (resolved?.length && !this._cancelled && !this._active)
                    this._onDrop(target, resolved, px, py, shiftHeld);
            });
        } else {
            this._cachedItems = null;
        }
    }

    _onLeave() {
        const target = this._hoverTarget;
        const items = this._cachedItems;
        const probePromise = this._probePromise;
        const wasCancelled = this._cancelled;

        this._active = false;
        this._hoverTarget = null;
        this._detachStageEscape();
        this._onHoverChange(null, null);

        if (wasCancelled || !target) {
            this._cachedItems = null;
            return;
        }

        const [px, py, mods] = global.get_pointer();

        if (!(mods & BUTTONS_MASK)) {
            this._dispatchIfDrop(target, items, probePromise, px, py, mods);
            return;
        }

        if (this._dropTimer) GLib.source_remove(this._dropTimer);
        this._dropTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 45, () => {
            this._dropTimer = 0;
            const [px2, py2, mods2] = global.get_pointer();
            if (!(mods2 & BUTTONS_MASK)) {
                this._dispatchIfDrop(target, items, probePromise, px2, py2, mods2);
            } else {
                this._cachedItems = null;
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        this._endX11Drag();
        for (const shield of this._shields) shield.force_exit();
        this._shields.clear();
        if (this._dropTimer) {
            GLib.source_remove(this._dropTimer);
            this._dropTimer = 0;
        }
        for (const id of this._timeoutIds)
            GLib.source_remove(id);
        this._timeoutIds.clear();
        this._cancelProbe();
        this._detachStageEscape();
        if (this._dnd) {
            for (const id of this._dndSignals) {
                try { this._dnd.disconnect(id); } catch (_) { /* ignore */ }
            }
        }
        this._dndSignals = [];
        if (this._selection) {
            for (const id of this._selSignals) {
                try { this._selection.disconnect(id); } catch (_) { /* ignore */ }
            }
        }
        this._selSignals = [];
        this._hoverTarget = null;
        this._cachedItems = null;
        this._onHoverChange(null, null);
    }
}
