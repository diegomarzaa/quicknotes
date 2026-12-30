import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const PORTAL_BUS = 'org.freedesktop.portal.Desktop';
const PORTAL_PATH = '/org/freedesktop/portal/desktop';
const FILE_CHOOSER_IFACE = 'org.freedesktop.portal.FileChooser';
const REQUEST_IFACE = 'org.freedesktop.portal.Request';

let _tokenCounter = 0;

/**
 * Native desktop file chooser backed by org.freedesktop.portal.FileChooser.
 * Works cleanly inside GNOME Shell without spawning external tools like zenity.
 */
export class PortalFileChooser {
    constructor() {
        this._pending = null;
    }

    /**
     * Prompt the user to open or create a `.md` / `.txt` file.
     *
     * @param {{ create: boolean, folder?: string, initialName?: string }} opts
     * @returns {Promise<{ path: string | null, fallback?: boolean, error?: Error }>}
     */
    choose({ create, folder, initialName = 'Note.md' }) {
        this.cancel();

        const bus = Gio.DBus.session;
        const uniqueName = bus.get_unique_name();
        if (!uniqueName) {
            return Promise.resolve({
                path: null,
                fallback: true,
                error: new Error('Session D-Bus unavailable'),
            });
        }

        const token = `quicknotes_${GLib.get_monotonic_time()}_${++_tokenCounter}`;
        const sender = uniqueName.slice(1).replace(/\./g, '_');
        const reqPath = `/org/freedesktop/portal/desktop/request/${sender}/${token}`;

        const options = {
            handle_token: GLib.Variant.new_string(token),
            modal: GLib.Variant.new_boolean(true),
            filters: new GLib.Variant('a(sa(us))', [
                ['Notes (.md, .txt)', [[0, '*.md'], [0, '*.txt']]],
                ['All files', [[0, '*']]],
            ]),
            current_filter: new GLib.Variant('(sa(us))', [
                'Notes (.md, .txt)', [[0, '*.md'], [0, '*.txt']],
            ]),
        };

        if (folder) {
            const expanded = folder.startsWith('~/')
                ? `${GLib.get_home_dir()}${folder.slice(1)}`
                : folder;
            if (GLib.file_test(expanded, GLib.FileTest.IS_DIR))
                options.current_folder = GLib.Variant.new_bytestring(expanded);
        }
        if (create) {
            options.current_name = GLib.Variant.new_string(initialName);
        }

        return new Promise((resolve) => {
            let settled = false;
            let subId = 0;

            const cleanup = () => {
                if (subId) {
                    bus.signal_unsubscribe(subId);
                    subId = 0;
                }
                if (this._pending?.token === token)
                    this._pending = null;
            };

            const finish = (value) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(value);
            };

            subId = bus.signal_subscribe(
                PORTAL_BUS,
                REQUEST_IFACE,
                'Response',
                reqPath,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _obj, _iface, _signal, params) => {
                    try {
                        const [code, results] = params.recursiveUnpack();
                        if (code !== 0) {
                            finish({ path: null });
                            return;
                        }
                        const uri = results?.uris?.[0];
                        if (!uri) {
                            finish({ path: null });
                            return;
                        }
                        let path = Gio.File.new_for_uri(uri).get_path();
                        if (!path) {
                            finish({ path: null });
                            return;
                        }
                        if (create) {
                            if (!/\.(md|txt)$/i.test(path))
                                path += '.md';
                            const file = Gio.File.new_for_path(path);
                            if (!file.query_exists(null))
                                file.create(Gio.FileCreateFlags.NONE, null).close(null);
                        }
                        finish({ path });
                    } catch (e) {
                        finish({ path: null, error: e });
                    }
                });

            this._pending = { token, reqPath, finish };

            const method = create ? 'SaveFile' : 'OpenFile';
            const title = create ? 'Create note' : 'Link note';
            bus.call(
                PORTAL_BUS,
                PORTAL_PATH,
                FILE_CHOOSER_IFACE,
                method,
                new GLib.Variant('(ssa{sv})', ['', title, options]),
                null,
                Gio.DBusCallFlags.NONE,
                -1,
                null,
                (_conn, res) => {
                    try {
                        bus.call_finish(res);
                    } catch (e) {
                        finish({ path: null, fallback: true, error: e });
                    }
                });
        });
    }

    cancel() {
        const pending = this._pending;
        if (!pending) return;
        this._pending = null;
        try {
            Gio.DBus.session.call(
                PORTAL_BUS,
                pending.reqPath,
                REQUEST_IFACE,
                'Close',
                null,
                null,
                Gio.DBusCallFlags.NONE,
                -1,
                null,
                null);
        } catch (_) {
            // Request may already be closed
        }
        pending.finish({ path: null });
    }
}
