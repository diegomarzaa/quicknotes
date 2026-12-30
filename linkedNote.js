import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// The editor runs inside GNOME Shell, so a huge note would freeze the desktop.
const MAX_BYTES = 64 * 1024;

/**
 * A text file on disk edited from a tab.
 *
 * `text` is what the editor shows. It is only written back when the file was
 * read correctly and the text differs from what was last read or saved. Writes
 * carry the file's etag, so changes made by another program (Obsidian,
 * Syncthing, git…) are detected instead of overwritten.
 */
export class LinkedNote {
    constructor(path, onStatus, onFileChanged) {
        this.path = path;
        this.text = '';
        this.ready = false;
        this.error = null;
        this.conflict = null; // { text, etag } found on disk

        this._file = Gio.File.new_for_path(expandPath(path));
        this._onStatus = onStatus;
        this._savedText = '';
        this._writingText = null;
        this._etag = null;
        this._loading = null;
        this._saving = false;
        this._stale = false; // the file changed while it was being read or saved
        this._cancellable = null;
        this._onFileChanged = onFileChanged;

        try {
            this._monitor = this._file.monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._monitor.connect('changed', () => onFileChanged());
        } catch (e) {
            console.warn(`QuickNotes: Cannot watch ${path} — ${e}`);
        }
    }

    get dirty() {
        return this.ready && this.text !== this._savedText;
    }

    /** Re-read the file. Resolves to true if the text shown changed. */
    load() {
        // Never drop unsaved text: the next save will detect any conflict.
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
        // The user may type while the file is read: keep that text, and let
        // the next save detect any conflict.
        const edited = () => this._saving || this.text !== before;
        try {
            const disk = await this._read();
            if (edited()) return false;
            this._adopt(disk);
        } catch (e) {
            if (edited()) return false;
            this.ready = false;
            this.text = '';
            this._savedText = '';
            this.error = e.message;
        }
        return this.text !== before;
    }

    async save() {
        if (this._saving) return;
        this._saving = true;
        let wrote = false;
        try {
            // Repeat if the user kept typing during the write
            while (this.dirty && !this.conflict) {
                const text = this.text;
                try {
                    this._writingText = text;
                    this._etag = await this._write(text);
                    wrote = true;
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
            // The file monitor can take seconds to report a change made by
            // another program right after our own write
            this._stale ||= wrote;
            this._recheck();
        }
    }

    /** Last save when the extension stops (it also does on screen lock). */
    close() {
        this._onStatus = null;
        this._onFileChanged = null;
        this._monitor?.cancel();
        this._cancellable?.cancel();
        if (!this.dirty) return;

        try {
            for (let i = 0; i < 2 && this.dirty && !this.conflict; i++) {
                try {
                    const [, etag] = this._file.replace_contents(
                        new TextEncoder().encode(this.text), this._etag,
                        false, Gio.FileCreateFlags.NONE, null);
                    this._etag = etag;
                    this._savedText = this.text;
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.WRONG_ETAG))
                        throw e;
                    const [, raw, etag] = this._file.load_contents(null);
                    this._reconcile({ text: decode(raw), etag });
                }
            }
        } catch (e) {
            console.error(`QuickNotes: ${this.path} — ${e}`);
        }
        if (this.dirty) this._keepCopy(this.text);
    }

    /** Resolve a conflict. The discarded version is kept as a copy. */
    resolve(keepMine) {
        const disk = this.conflict;
        if (!disk) return;
        if (!this._keepCopy(keepMine ? disk.text : this.text)) return;

        this.conflict = null;
        if (keepMine) {
            this._savedText = disk.text;
            this._etag = disk.etag;
            this.save();
        } else {
            this._adopt(disk);
        }
        this._onStatus?.();
    }

    _adopt({ text, etag }) {
        this.text = text;
        this._savedText = text;
        this._etag = etag;
        this.ready = true;
        this.error = null;
    }

    /** The file is newer than our copy: did its contents really change? */
    _reconcile(disk) {
        if ([this._savedText, this._writingText, this.text].includes(disk.text)) {
            this._savedText = disk.text;
            this._etag = disk.etag;
        } else {
            this.conflict = disk;
            this._onStatus?.();
        }
    }

    _setError(message) {
        if (this.error === message) return;
        this.error = message;
        this._onStatus?.();
    }

    _read() {
        return new Promise((resolve, reject) => {
            this._file.load_contents_async(null, (file, res) => {
                try {
                    const [, raw, etag] = file.load_contents_finish(res);
                    resolve({ text: decode(raw), etag });
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    _write(text) {
        this._cancellable = new Gio.Cancellable();
        return new Promise((resolve, reject) => {
            this._file.replace_contents_bytes_async(
                new GLib.Bytes(new TextEncoder().encode(text)), this._etag,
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
                new TextEncoder().encode(text), null, false,
                Gio.FileCreateFlags.NONE, null);
            return true;
        } catch (e) {
            console.error(`QuickNotes: Could not keep a copy — ${e}`);
            this._setError(`Could not keep a copy: ${e.message}`);
            return false;
        }
    }
}

function expandPath(path) {
    return path.startsWith('~/') ? `${GLib.get_home_dir()}${path.slice(1)}` : path;
}

/** Strict decoding: a file we cannot represent exactly must not be edited. */
function decode(raw) {
    if (raw.length > MAX_BYTES)
        throw new Error(`The note is too large (limit: ${MAX_BYTES / 1024} KB)`);
    let text;
    try {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
    } catch {
        throw new Error('The file is not UTF-8 text');
    }
    if (text.includes('\0')) throw new Error('The file is not plain text');
    return text;
}
