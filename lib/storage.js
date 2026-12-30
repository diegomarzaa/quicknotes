import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { DECODER, ENCODER } from './compat.js';

export const DEFAULT_TAB = { id: '1', title: 'Notes', color: '#808080', type: 'text' };

/**
 * Manages QuickNotes' internal data.json storage, GSettings tab definitions,
 * pinned-tab geometry persistence, and orphan cleanup.
 */
export class Storage {
    constructor(settings) {
        this._settings = settings;
        this._saveTimeout = null;
        this.data = { activeTabId: '1', content: {} };
        this.pinData = {};

        const dir = Gio.File.new_for_path(`${GLib.get_user_data_dir()}/quicknotes`);
        if (!dir.query_exists(null))
            dir.make_directory_with_parents(null);
        this._saveFile = dir.get_child('data.json');
        this.pinData = this._loadPinData();
    }

    generateId() {
        return GLib.uuid_string_random().slice(0, 8);
    }

    load() {
        return new Promise((resolve) => {
            if (!this._saveFile.query_exists(null)) {
                this.data = { activeTabId: '1', content: {} };
                resolve(this.data);
                return;
            }
            this._saveFile.load_contents_async(null, (file, res) => {
                try {
                    const [ok, raw] = file.load_contents_finish(res);
                    if (ok) {
                        let parsed = JSON.parse(DECODER.decode(raw));
                        parsed = migrate(parsed);
                        if (validate(parsed)) {
                            this.data = parsed;
                            resolve(this.data);
                            return;
                        }
                    }
                } catch (e) {
                    console.error(`QuickNotes: Load failed — ${e}`);
                }
                this.data = { activeTabId: '1', content: {} };
                resolve(this.data);
            });
        });
    }

    getTabDefs() {
        try {
            const defs = JSON.parse(this._settings.get_string('tab-definitions'));
            if (Array.isArray(defs) && defs.length) return defs;
        } catch (e) {
            console.error(`QuickNotes: Bad tab-definitions — ${e}`);
        }
        return [{ ...DEFAULT_TAB }];
    }

    saveTabDefs(defs) {
        this.pruneOrphans(defs);
        this._settings.set_string('tab-definitions', JSON.stringify(defs));
    }

    _loadPinData() {
        try {
            const data = JSON.parse(this._settings.get_string('pinned-tabs'));
            if (data && typeof data === 'object') return data;
        } catch (e) {
            console.error(`QuickNotes: Bad pinned-tabs — ${e}`);
        }
        return {};
    }

    reloadPinData() {
        this.pinData = this._loadPinData();
        return this.pinData;
    }

    savePinData() {
        this._settings.set_string('pinned-tabs', JSON.stringify(this.pinData));
    }

    /** Remove content and pin geometry belonging to deleted tabs. */
    pruneOrphans(tabDefs) {
        const validIds = new Set(tabDefs.map(t => t.id));
        let dataDirty = false;
        if (this.data?.content) {
            for (const id of Object.keys(this.data.content)) {
                if (!validIds.has(id)) {
                    delete this.data.content[id];
                    dataDirty = true;
                }
            }
        }
        let pinDirty = false;
        for (const id of Object.keys(this.pinData)) {
            if (!validIds.has(id)) {
                delete this.pinData[id];
                pinDirty = true;
            }
        }
        if (pinDirty) this.savePinData();
        if (dataDirty) this.queueSave();
    }

    getInternalContent(tabId, tabType) {
        if (!this.data.content[tabId])
            this.data.content[tabId] = {};
        const c = this.data.content[tabId];
        if (tabType === 'text' && c.text === undefined) c.text = '';
        if (tabType === 'tasks' && !Array.isArray(c.tasks)) c.tasks = [];
        return c;
    }

    queueSave(onExtraSave = null) {
        if (this._saveTimeout) GLib.source_remove(this._saveTimeout);
        this._saveTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._saveTimeout = null;
            this.saveAsync();
            onExtraSave?.();
            return GLib.SOURCE_REMOVE;
        });
    }

    flushSave(onExtraSave = null) {
        if (!this._saveTimeout) return;
        GLib.source_remove(this._saveTimeout);
        this._saveTimeout = null;
        this.saveAsync();
        onExtraSave?.();
    }

    cancelTimer() {
        if (this._saveTimeout) {
            GLib.source_remove(this._saveTimeout);
            this._saveTimeout = null;
        }
    }

    saveAsync() {
        try {
            const bytes = ENCODER.encode(JSON.stringify(this.data));
            this._saveFile.replace_contents_async(
                bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null,
                (file, res) => {
                    try { file.replace_contents_finish(res); }
                    catch (e) { console.error(`QuickNotes: Async save — ${e}`); }
                });
        } catch (e) {
            console.error(`QuickNotes: Save error — ${e}`);
        }
    }

    saveSync() {
        try {
            const bytes = ENCODER.encode(JSON.stringify(this.data));
            this._saveFile.replace_contents(
                bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            console.error(`QuickNotes: Sync save — ${e}`);
        }
    }
}

function migrate(data) {
    if (!Array.isArray(data?.tabs)) return data;
    if (data.content && typeof data.content === 'object' && Object.keys(data.content).length > 0)
        return data;
    const migrated = { activeTabId: data.activeTabId || '1', content: {} };
    for (const tab of data.tabs) {
        if (tab.type === 'text')
            migrated.content[tab.id] = { text: tab.content || '' };
        else if (tab.type === 'tasks')
            migrated.content[tab.id] = { tasks: Array.isArray(tab.tasks) ? tab.tasks : [] };
    }
    return migrated;
}

function validate(data) {
    return Boolean(data && typeof data === 'object' && typeof data.content === 'object');
}
