import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import St from 'gi://St';

const MIN_WIDTH = 120;
const MIN_HEIGHT = 50;

// Width of the borders that resize (more if there is empty space), and length
// of the corners along them
const EDGE = 6;
const MAX_EDGE = 10;
const CORNER = 18;

// The cursors of window borders, by vertical and horizontal side
const CURSORS = {
    '-1,-1': Meta.Cursor.NW_RESIZE, '-1,0': Meta.Cursor.NORTH_RESIZE,
    '-1,1': Meta.Cursor.NE_RESIZE, '0,-1': Meta.Cursor.WEST_RESIZE,
    '0,1': Meta.Cursor.EAST_RESIZE, '1,-1': Meta.Cursor.SW_RESIZE,
    '1,0': Meta.Cursor.SOUTH_RESIZE, '1,1': Meta.Cursor.SE_RESIZE,
};

/**
 * A box above all windows. The last one pressed is above the others.
 *
 * @param onPress called when pressing a part that ignores clicks
 */
export function createFloat(style, onPress) {
    const box = new St.BoxLayout({
        style_class: 'popup-menu popup-menu-content',
        style: `margin: 0; min-width: 0; ${style}`,
        reactive: true,
        track_hover: true,
    });
    box.connect('captured-event', (_a, event) => {
        // Where `addChrome` puts new boxes
        if (event.type() === Clutter.EventType.BUTTON_PRESS &&
            global.top_window_group.get_parent() === box.get_parent())
            box.get_parent().set_child_below_sibling(box, global.top_window_group);
        return Clutter.EVENT_PROPAGATE;
    });
    box.connect('button-press-event', (_a, event) => {
        // Since GNOME 49 buttons let this event through
        let actor = global.stage.get_event_actor(event);
        while (actor && actor !== box && !(actor instanceof St.Button))
            actor = actor.get_parent();
        if (actor instanceof St.Button) return Clutter.EVENT_PROPAGATE;

        onPress(event);
        return Clutter.EVENT_STOP;
    });
    return box;
}

/** Move a box with the pointer. `onMove` receives the pointer position. */
export function startMove(ext, box, event, onEnd, onMove = null) {
    const [startX, startY] = box.get_position();
    ext.startDrag(box, event, (dx, dy, x, y) => {
        placeFloat(box, startX + dx, startY + dy);
        onMove?.(x, y);
    }, onEnd);
}

/** Let a button also move a box, if it is dragged instead of clicked. */
export function dragBoxFrom(button, canDrag, onDrag) {
    let press = null;
    button.connect('button-press-event', (_a, event) => {
        press = event.get_coords();
        return Clutter.EVENT_PROPAGATE;
    });
    button.connect('button-release-event', () => {
        press = null;
        return Clutter.EVENT_PROPAGATE;
    });
    button.connect('motion-event', (_a, event) => {
        if (!press || !canDrag()) return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        if (Math.hypot(x - press[0], y - press[1]) < 8) return Clutter.EVENT_PROPAGATE;
        press = null;
        button.fake_release(); // so that it is not clicked
        onDrag(event);
        return Clutter.EVENT_STOP;
    });
}

/** Keep part of the box on screen so it can always be grabbed. */
export function placeFloat(box, x, y) {
    // Actors that are not on screen have no position to start from
    if (!Number.isFinite(x) || !Number.isFinite(y)) [x, y] = [100, 100];
    box.set_position(
        Math.round(Math.max(0, Math.min(x, global.stage.width - 80))),
        Math.round(Math.max(0, Math.min(y, global.stage.height - 60))));
}

/**
 * Resize an actor from its borders and corners, as if it were a window.
 *
 * @param root the contents of the actor, inside its padding
 * @param canUseTop whether the top border can be moved
 * @param onResize called when a border is pressed, with the side as
 *     { x, y } (-1 left or top, 1 right or bottom, 0 none) and the event.
 *     It must call `ext.startDrag`.
 */
export function makeResizable(ext, actor, root, canUseTop, onResize) {
    actor.reactive = true;
    let current = null;
    const setCursor = (cursor) => {
        if (cursor === current) return;
        current = cursor;
        global.display.set_cursor(cursor ?? Meta.Cursor.DEFAULT);
    };

    const sideAt = (event) => {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const [left, top] = actor.get_transformed_position();
        const [px, py] = event.get_coords();
        const near = (pos, length, distance) =>
            pos < distance ? -1 : pos >= length - distance ? 1 : 0;
        const nearX = (distance) => near(px - left, actor.width, distance);
        const nearY = (distance) => near(py - top, actor.height, distance);

        const inset = root.get_transformed_position()[0] - left;
        // The bottom corners have no buttons near: make them easier to grab
        const corner = Math.max(inset, 12 * scale);
        if (nearX(corner) && nearY(corner) > 0) return { x: nearX(corner), y: 1 };

        const edge = Math.min(Math.max(inset, EDGE * scale), MAX_EDGE * scale);
        let x = nearX(edge);
        let y = nearY(edge);
        if (!canUseTop && y < 0) y = 0;
        if (y) x ||= nearX(CORNER * scale);
        else if (x) y = nearY(CORNER * scale);
        if (!canUseTop && y < 0) y = 0;
        return x || y ? { x, y } : null;
    };

    actor.connect('captured-event', (_a, event) => {
        if (ext.isDragging) return Clutter.EVENT_PROPAGATE;
        switch (event.type()) {
            case Clutter.EventType.MOTION: {
                // Not while selecting text or moving a tab
                if (event.get_state() & Clutter.ModifierType.BUTTON1_MASK) break;
                const side = sideAt(event);
                setCursor(side && CURSORS[`${side.y},${side.x}`]);
                break;
            }
            case Clutter.EventType.LEAVE:
                setCursor(null);
                break;
            case Clutter.EventType.BUTTON_PRESS: {
                const side = event.get_button() === 1 && sideAt(event);
                if (!side) break;
                onResize(side, event);
                return Clutter.EVENT_STOP;
            }
        }
        return Clutter.EVENT_PROPAGATE;
    });
    // Closed or destroyed under the pointer
    actor.connect('notify::mapped', () => setCursor(null));
    actor.connect('destroy', () => setCursor(null));
}

/** The floating box of a single pinned tab. */
export class PinnedNote {
    /**
     * @param ext the extension
     * @param geometry { x, y, width, height }, kept up to date
     * @param callbacks { onChanged, onUnpin, onMove, onDrop }. While the
     *     note is moved, onMove receives the pointer position. onDrop tells
     *     whether the note was dropped back into the panel.
     */
    constructor(ext, geometry, { onChanged, onUnpin, onMove, onDrop }) {
        this._ext = ext;
        this.geometry = geometry;
        this._onChanged = onChanged;
        this._onMove = onMove;
        this._onDrop = onDrop;

        this.box = createFloat('padding: 3px; border-radius: 9px;',
            (event) => this.startMove(event));
        const root = new St.Widget({
            layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true,
        });
        this.content = new St.BoxLayout({ vertical: true, x_expand: true, y_expand: true });

        // The name lies over the corner of the note. It is also the easiest
        // place to grab it, since the text takes the rest.
        this._title = new St.Label({ y_align: Clutter.ActorAlign.CENTER });
        const icon = new St.Icon({ gicon: ext.pinGicon, icon_size: 12 });
        const unpin = new St.Button({ child: icon, style: 'padding: 0 0 0 4px;' });
        unpin.connect('clicked', onUnpin);
        dragBoxFrom(unpin, () => true, (event) => this.startMove(event));
        this._header = new St.BoxLayout({
            reactive: true, x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START,
        });
        this._header.add_child(this._title);
        this._header.add_child(unpin);

        root.add_child(this.content);
        root.add_child(this._header);
        this.box.add_child(root);
        makeResizable(ext, this.box, root, true,
            (side, event) => this._resize(side, event));

        const updateHover = () => { this._header.opacity = this.box.hover ? 255 : 130; };
        const hoverId = this.box.connect('notify::hover', updateHover);
        this.box.connect('destroy', () => this.box.disconnect(hoverId));
        updateHover();

        this._applySize();
        placeFloat(this.box, geometry.x, geometry.y);
    }

    update(title, background) {
        this._title.text = title;
        this._header.set_style(`color: #ddd; font-size: 0.75em; padding: 1px 6px;
            margin-right: 12px; border-radius: 0 0 6px 6px;
            background-color: rgba(30,30,30,0.9);`);
        this._background = background;
        this._applySize();
    }

    startMove(event) {
        startMove(this._ext, this.box, event, () => {
            // If it goes back to the panel, remember where it was before
            if (!this._onDrop()) this.save();
        }, this._onMove);
    }

    save() {
        const [x, y] = this.box.get_position().map(Math.round);
        Object.assign(this.geometry, { x, y });
        this._onChanged();
    }

    _applySize() {
        const { width, height } = this.geometry;
        this.content.set_style(`width: ${width}px; height: ${height}px; padding: 5px;
            border-radius: 7px; background-color: ${this._background ?? 'transparent'};`);
    }

    _resize(side, event) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const { width, height } = this.geometry;
        const [x, y] = this.box.get_position();
        this._ext.startDrag(this.box, event, (dx, dy) => {
            const w = Math.round(Math.max(MIN_WIDTH, width + side.x * dx / scale));
            const h = Math.round(Math.max(MIN_HEIGHT, height + side.y * dy / scale));
            Object.assign(this.geometry, { width: w, height: h });
            this._applySize();
            // The opposite border stays in place
            this.box.set_position(
                side.x < 0 ? x + (width - w) * scale : x,
                side.y < 0 ? y + (height - h) * scale : y);
        }, () => this.save());
    }

    destroy() {
        this.box.destroy();
    }
}
