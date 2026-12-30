import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Large files (>24 KB) are automatically split into sections by editorView.js,
// so raising the hard safety cap to 2 MB lets real Obsidian notes open safely.
const MAX_BYTES = 2 * 1024 * 1024;
const ENCODER = new TextEncoder();
const STRICT_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * A text file on disk edited from a tab.
 *
 * `text` always uses `\n` internally while preserving the original file's line
 * endings (`\r\n` or `\n`) on save. Writes carry the file's etag, so external
 * edits (Obsidian, Syncthing, git…) are detected instead of overwritten.
 */
export class LinkedNote {
    constructor(path, onStatus, onFileChanged) {
        this.path = path;
        this.text = '';
        this.ready = false;
        this.error = null;
        this.conflict = null; // { text, etag } found on disk
        this.status = 'loading'; // 'loading' | 'ready' | 'saving' | 'error' | 'conflict'

        this._file = Gio.File.new_for_path(expandPath(path));
        this._onStatus = onStatus;
        this._savedText = '';
        this._writingText = null;
        this._etag = null;
        this._eol = '\n';
        this._loading = null;
        this._saving = false;
        this._stale = false;
        this._cancellable = null;
        this._onFileChanged = onFileChanged;

        try {
            this._monitor = this._file.monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
            if (typeof this._monitor.set_rate_limit === 'function')
                this._monitor.set_rate_limit(200);
            this._monitor.connect('changed', (_m, _f, _other, eventType) => {
                this._handleMonitorEvent(eventType);
            });
        } catch (e) {
            console.warn(`QuickNotes: Cannot watch ${path} — ${e}`);
        }
    }

    get dirty() {
        return this.ready && this.text !== this._savedText;
    }

    _handleMonitorEvent(eventType) {
        const interesting = [
            Gio.FileMonitorEvent.CHANGED,
            Gio.FileMonitorEvent.CHANGES_DONE_HINT,
            Gio.FileMonitorEvent.CREATED,
            Gio.FileMonitorEvent.MOVED_IN,
            Gio.FileMonitorEvent.RENAMED,
            Gio.FileMonitorEvent.DELETED,
        ];
        if (!interesting.includes(eventType)) return;

        // Avoid redundant reloads caused by our own write by checking the etag first
        if (!this._saving && this._etag && eventType !== Gio.FileMonitorEvent.DELETED) {
            this._queryEtag().then((diskEtag) => {
                if (diskEtag && diskEtag === this._etag) return;
                this._onFileChanged?.();
            }).catch(() => {
                this._onFileChanged?.();
            });
            return;
        }
        this._onFileChanged?.();
    }

    /** Re-read the file. Resolves to true if the text shown changed. */
    load() {
        if (this._saving || this._loading) this._stale = true;
        if (this.dirty || this._saving) return Promise.resolve(false);
        this._loading ??= this._load().finally(() => {
            this._loading = null;
            this._recheck();
        });
        return this._loading;
    }

    /** Read again if a change was reported while reading or saving. */
    _recheck() {
        if (!this._stale) return;
        this._stale = false;
        this._onFileChanged?.();
    }

    async _load() {
        const before = this.text;
        const edited = () => this._saving || this.text !== before;
        try {
            const disk = await this._read();
            if (edited()) return false;
            this._adopt(disk);
            this._updateStatus();
        } catch (e) {
            if (edited()) return false;
            this.ready = false;
            this.text = '';
            this._savedText = '';
            this.error = e.message;
            this._updateStatus();
        }
        return this.text !== before;
    }

    async save() {
        if (this._saving) return;
        this._saving = true;
        this._setStatus('saving');
        try {
            while (this.dirty && !this.conflict) {
                const text = this.text;
                try {
                    this._writingText = text;
                    this._etag = await this._write(text);
                    this._savedText = text;
                    this._setError(null);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.WRONG_ETAG))
                        throw e;
                    this._reconcile(await this._read());
                }
            }
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setError(`Not saved: ${e.message}`);
        } finally {
            this._writingText = null;
            this._saving = false;
            this._updateStatus();
            this._recheck();
        }
    }

    /** Synchronous final save when the extension stops (including screen lock). */
    close() {
        this._onStatus = null;
        this._onFileChanged = null;
        this._monitor?.cancel();
        this._cancellable?.cancel();
        if (!this.dirty) return;

        try {
            for (let i = 0; i < 2 && this.dirty && !this.conflict; i++) {
                try {
                    const encoded = ENCODER.encode(restoreEol(this.text, this._eol));
                    const [, etag] = this._file.replace_contents(
                        encoded, this._etag, false, Gio.FileCreateFlags.NONE, null);
                    this._etag = etag;
                    this._savedText = this.text;
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.WRONG_ETAG))
                        throw e;
                    const [, raw, etag] = this._file.load_contents(null);
                    this._reconcile({ ...decode(raw), etag });
                }
            }
        } catch (e) {
            console.error(`QuickNotes: ${this.path} — ${e}`);
        }
        if (this.dirty) this._keepCopy(this.text);
    }

    /** Resolve a conflict. The discarded version is kept as a recovery copy. */
    resolve(keepMine) {
        const disk = this.conflict;
        if (!disk) return;
        if (!this._keepCopy(keepMine ? disk.text : this.text)) return;

        this.conflict = null;
        if (keepMine) {
            this._savedText = disk.text;
            this._etag = disk.etag;
            this._eol = disk.eol ?? this._eol;
            this.save();
        } else {
            this._adopt(disk);
        }
        this._updateStatus();
    }

    _adopt({ text, etag, eol }) {
        this.text = text;
        this._savedText = text;
        this._etag = etag;
        this._eol = eol ?? '\n';
        this.ready = true;
        this.error = null;
    }

    _reconcile(disk) {
        if ([this._savedText, this._writingText, this.text].includes(disk.text)) {
            this._savedText = disk.text;
            this._etag = disk.etag;
            this._eol = disk.eol ?? this._eol;
        } else {
            this.conflict = disk;
            this._updateStatus();
        }
    }

    _setError(message) {
        if (this.error === message) return;
        this.error = message;
        this._updateStatus();
    }

    _setStatus(next) {
        if (this.status === next) return;
        this.status = next;
        this._onStatus?.();
    }

    _updateStatus() {
        const next = this.conflict ? 'conflict'
            : this.error ? 'error'
            : this._saving ? 'saving'
            : this.ready ? 'ready'
            : 'loading';
        this._setStatus(next);
    }

    _queryEtag() {
        return new Promise((resolve, reject) => {
            this._file.query_info_async(
                Gio.FILE_ATTRIBUTE_ETAG_VALUE,
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT,
                null,
                (file, res) => {
                    try {
                        const info = file.query_info_finish(res);
                        resolve(info.get_etag());
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _read() {
        return new Promise((resolve, reject) => {
            this._file.load_contents_async(null, (file, res) => {
                try {
                    const [, raw, etag] = file.load_contents_finish(res);
                    resolve({ ...decode(raw), etag });
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    _write(text) {
        this._cancellable = new Gio.Cancellable();
        const bytes = ENCODER.encode(restoreEol(text, this._eol));
        return new Promise((resolve, reject) => {
            this._file.replace_contents_bytes_async(
                new GLib.Bytes(bytes), this._etag,
                false, Gio.FileCreateFlags.NONE, this._cancellable,
                (file, res) => {
                    try {
                        const [, etag] = file.replace_contents_finish(res);
                        resolve(etag);
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    /** Save a discarded or unsaved version outside the user's notes. */
    _keepCopy(text) {
        try {
            const dir = Gio.File.new_for_path(
                `${GLib.get_user_data_dir()}/quicknotes/recovered`);
            if (!dir.query_exists(null)) dir.make_directory_with_parents(null);
            const stamp = GLib.DateTime.new_now_local().format('%Y-%m-%d %H-%M-%S');
            dir.get_child(`${stamp} ${this._file.get_basename()}`).replace_contents(
                ENCODER.encode(restoreEol(text, this._eol)), null, false,
                Gio.FileCreateFlags.NONE, null);
            return true;
        } catch (e) {
            console.error(`QuickNotes: Could not keep a copy — ${e}`);
            this._setError(`Could not keep a copy: ${e.message}`);
            return false;
        }
    }
}

export function expandPath(path) {
    return path.startsWith('~/') ? `${GLib.get_home_dir()}${path.slice(1)}` : path;
}

function restoreEol(text, eol) {
    return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
}

/** Strict decoding: a file we cannot represent exactly must not be edited. */
function decode(raw) {
    if (raw.length > MAX_BYTES)
        throw new Error(`The note is too large (limit: ${Math.round(MAX_BYTES / 1024)} KB)`);
    let text;
    try {
        text = STRICT_DECODER.decode(raw);
    } catch {
        throw new Error('The file is not UTF-8 text');
    }
    if (text.includes('\0')) throw new Error('The file is not plain text');
    const hasCrlf = text.includes('\r\n');
    const normalized = hasCrlf ? text.replace(/\r\n/g, '\n') : text;
    return { text: normalized, eol: hasCrlf ? '\r\n' : '\n' };
}
