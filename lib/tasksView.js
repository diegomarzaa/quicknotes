import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import { getScrollAdjustments, setScrollChild, verticalBox } from './compat.js';
import { parseMarkdownTasks, serializeMarkdownTasks } from './markdown.js';

const DONE = '[x] ';
const isDone = (task) => task.startsWith(DONE);

/**
 * Create a tasks checklist view.
 * Works seamlessly with internal `data.json` tasks AND linked Markdown files
 * (syncing `- [ ]` / `- [x]` lines while preserving surrounding file content).
 */
export function buildTasksView(tab, view, ctx) {
    const note = view.note ?? null;
    const internal = note ? null : ctx.getInternalContent(tab.id, 'tasks');

    const getTasks = () => (note ? parseMarkdownTasks(note.text) : internal.tasks);
    const setTasks = (tasks) => {
        if (note) {
            note.text = serializeMarkdownTasks(note.text, tasks);
        } else {
            internal.tasks = tasks;
        }
    };

    let focusTimer = null;
    const clearFocusTimer = () => {
        if (focusTimer) {
            GLib.source_remove(focusTimer);
            focusTimer = null;
        }
    };

    const scroll = new St.ScrollView({
        style_class: 'quicknotes-scroll',
        x_expand: true,
        y_expand: true,
        style: 'min-height: 160px;',
    });
    const list = verticalBox({ x_expand: true });
    const entries = [];

    const scrollToBottom = () => {
        const { v } = getScrollAdjustments(scroll);
        if (v) v.value = Math.max(0, v.upper - v.page_size);
    };

    const renderTasks = (focusIdx = -1, scrollEnd = false) => {
        clearFocusTimer();
        list.destroy_all_children();
        entries.length = 0;

        const tasks = getTasks();
        let firstEntry = null;
        let doneCount = 0;

        tasks.forEach((task, i) => {
            if (isDone(task)) doneCount++;
            const row = new St.BoxLayout({
                style_class: 'quicknotes-task-row',
                reactive: true,
                x_expand: true,
            });

            const check = new St.Button({
                style_class: 'quicknotes-task-check',
                accessible_name: 'Toggle task completed',
                child: new St.Icon({ icon_size: 16 }),
                y_align: Clutter.ActorAlign.CENTER,
            });
            const entry = new St.Entry({
                style_class: 'quicknotes-task-entry',
                text: isDone(task) ? task.slice(DONE.length) : task,
                can_focus: true,
                x_expand: true,
            });
            entries.push(entry);

            const showState = () => {
                const current = getTasks()[i] ?? '';
                const done = isDone(current);
                check.child.icon_name = done ? 'checkbox-checked-symbolic' : 'checkbox-symbolic';
                if (done) entry.add_style_class_name('quicknotes-task-entry-done');
                else entry.remove_style_class_name('quicknotes-task-entry-done');
            };
            showState();

            check.connect('clicked', () => {
                const current = getTasks();
                ctx.pushUndo(tab);
                current[i] = (isDone(current[i]) ? '' : DONE) + entry.get_text();
                setTasks(current);
                ctx.queueSave();
                showState();
                updateClearBtn();
                ctx.syncSiblings(view, note?.text);
            });
            row.add_child(check);

            if (!firstEntry) firstEntry = entry;
            entry.connect('key-focus-in', () => ctx.raiseIMEPopup());

            entry.clutter_text.connect('text-changed', () => {
                if (ctx.isMutating()) return;
                view.captureTyping?.();
                const current = getTasks();
                current[i] = (isDone(current[i]) ? DONE : '') + entry.get_text();
                setTasks(current);
                ctx.queueSave();
                ctx.syncSiblings(view, note?.text);
            });

            entry.clutter_text.connect('activate', () => {
                const current = getTasks();
                ctx.pushUndo(tab);
                current.splice(i + 1, 0, '');
                setTasks(current);
                ctx.queueSave();
                renderTasks(i + 1, i + 1 === current.length - 1);
                ctx.syncSiblings(view, note?.text);
            });

            entry.clutter_text.connect('key-press-event', (_a, event) => {
                const sym = event.get_key_symbol();
                const alt = Boolean(event.get_state() & Clutter.ModifierType.MOD1_MASK);

                if (sym === Clutter.KEY_Escape && ctx.isFloating(view)) {
                    global.stage.set_key_focus(null);
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_BackSpace && entry.get_text() === '') {
                    const current = getTasks();
                    if (current.length === 0) return Clutter.EVENT_PROPAGATE;
                    ctx.pushUndo(tab);
                    current.splice(i, 1);
                    setTasks(current);
                    ctx.queueSave();
                    renderTasks(current.length ? Math.max(0, i - 1) : -1);
                    ctx.syncSiblings(view, note?.text);
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_Up) {
                    if (alt && i > 0) {
                        const current = getTasks();
                        ctx.pushUndo(tab);
                        [current[i - 1], current[i]] = [current[i], current[i - 1]];
                        setTasks(current);
                        ctx.queueSave();
                        renderTasks(i - 1);
                        ctx.syncSiblings(view, note?.text);
                        return Clutter.EVENT_STOP;
                    }
                    if (!alt && i > 0) {
                        entries[i - 1]?.grab_key_focus();
                        return Clutter.EVENT_STOP;
                    }
                }
                if (sym === Clutter.KEY_Down) {
                    if (alt && i < getTasks().length - 1) {
                        const current = getTasks();
                        ctx.pushUndo(tab);
                        [current[i], current[i + 1]] = [current[i + 1], current[i]];
                        setTasks(current);
                        ctx.queueSave();
                        renderTasks(i + 1);
                        ctx.syncSiblings(view, note?.text);
                        return Clutter.EVENT_STOP;
                    }
                    if (!alt && i < entries.length - 1) {
                        entries[i + 1]?.grab_key_focus();
                        return Clutter.EVENT_STOP;
                    }
                }
                return Clutter.EVENT_PROPAGATE;
            });

            const trash = new St.Button({
                style_class: 'quicknotes-task-trash',
                accessible_name: 'Delete task',
                child: new St.Icon({ icon_name: 'user-trash-symbolic', icon_size: 14 }),
                y_align: Clutter.ActorAlign.CENTER,
            });
            trash.connect('clicked', () => {
                const current = getTasks();
                ctx.pushUndo(tab);
                current.splice(i, 1);
                setTasks(current);
                ctx.queueSave();
                renderTasks();
                ctx.syncSiblings(view, note?.text);
            });

            row.connect('enter-event', () => { trash.opacity = 255; return Clutter.EVENT_PROPAGATE; });
            row.connect('leave-event', () => { trash.opacity = 0; return Clutter.EVENT_PROPAGATE; });

            row.add_child(entry);
            row.add_child(trash);
            list.add_child(row);

            if (i === focusIdx) {
                focusTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
                    focusTimer = null;
                    if (!view.dropped) {
                        entry.grab_key_focus();
                        if (scrollEnd) scrollToBottom();
                    }
                    return GLib.SOURCE_REMOVE;
                });
            }
        });

        const footer = new St.BoxLayout({
            style_class: 'quicknotes-task-footer',
            x_expand: true,
        });
        const addBtn = new St.Button({
            style_class: 'quicknotes-task-add',
            label: '+ Add Task',
            x_align: Clutter.ActorAlign.START,
        });
        addBtn.connect('clicked', () => {
            const current = getTasks();
            ctx.pushUndo(tab);
            current.push('');
            setTasks(current);
            ctx.queueSave();
            renderTasks(current.length - 1, true);
            ctx.syncSiblings(view, note?.text);
        });
        footer.add_child(addBtn);

        const clearBtn = new St.Button({
            style_class: 'quicknotes-task-clear',
            label: 'Clear completed',
            visible: doneCount > 0,
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
        });
        clearBtn.connect('clicked', () => {
            const current = getTasks();
            const kept = current.filter(t => !isDone(t));
            if (kept.length === current.length) return;
            ctx.pushUndo(tab);
            setTasks(kept);
            ctx.queueSave();
            renderTasks();
            ctx.syncSiblings(view, note?.text);
        });
        footer.add_child(clearBtn);

        const updateClearBtn = () => {
            clearBtn.visible = getTasks().some(isDone);
        };

        list.add_child(footer);
        view.focusTarget = firstEntry ?? addBtn;
        view.onLayoutChange?.();
    };

    view.undoTimer = null;
    view.captureTyping = () => {
        if (view.undoTimer) GLib.source_remove(view.undoTimer);
        else ctx.pushUndo(tab);
        view.undoTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            view.undoTimer = null;
            return GLib.SOURCE_REMOVE;
        });
    };

    view.refreshTasks = () => {
        if (!view.dropped) renderTasks();
    };
    view.getTasks = getTasks;
    view.setTasks = setTasks;

    view.cleanupTimers = () => {
        clearFocusTimer();
        if (view.undoTimer) {
            GLib.source_remove(view.undoTimer);
            view.undoTimer = null;
        }
    };
    view.actor.connect('destroy', () => {
        view.dropped = true;
        view.cleanupTimers();
    });

    view.scroll = scroll;
    view.list = list;
    renderTasks();
    setScrollChild(scroll, list);
    view.actor.add_child(scroll);
}
