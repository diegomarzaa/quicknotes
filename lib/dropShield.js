// Standalone GJS script, run by fileDrop.js while a file is dragged on X11.
//
// GTK 4 apps (such as Files) only look for drop targets among regular X
// windows, so they never see what GNOME Shell draws. Transparent windows over
// the notes give them a target and keep the file from landing on whatever is
// behind. The extension itself decides what to do with the dropped files.
import Gdk from 'gi://Gdk?version=3.0';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=3.0';

Gtk.init(null);

for (const [x, y, width, height] of JSON.parse(ARGV[0])) {
    const win = new Gtk.Window({ type: Gtk.WindowType.POPUP, app_paintable: true });
    win.set_visual(win.get_screen().get_rgba_visual());
    win.set_type_hint(Gdk.WindowTypeHint.DND);
    win.set_default_size(width, height);
    win.move(x, y);
    win.connect('draw', () => true);
    // Copy only, so that the source never moves or deletes the file
    win.drag_dest_set(Gtk.DestDefaults.MOTION | Gtk.DestDefaults.DROP, [], Gdk.DragAction.COPY);
    win.drag_dest_add_uri_targets();
    win.show();
}
Gdk.Display.get_default().sync();
print('ready');

// The pipe closes when the extension is done, or if GNOME Shell goes away
new Gio.UnixInputStream({ fd: 0 }).read_bytes_async(1, 0, null, () => Gtk.main_quit());
Gtk.main();
