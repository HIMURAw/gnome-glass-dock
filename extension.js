import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Dock} from './dock.js';
import {dropRoom, setBlurEnabled, snapshotExclude} from './glass.js';
import {LauncherEntries} from './launcher.js';
import {WindowMotion} from './windows.js';
import {GlassMenus} from './menus.js';
import {spring, stopAllSprings, stopSpring} from './spring.js';
import {clearSmoke, conceal, reveal, smokeOn} from './motion.js';
import {ThemedStylesheet} from './theme.js';

// Room above the resting dock for the name label (px).
const LABEL_ROOM = 44;
// Auto-hide: how long the pointer rests on the bottom edge before the dock
// comes back (ms), and how far around it the pointer may go before it hides.
const REVEAL_DELAY = 150;
const REVEAL_SLACK = 40;
// Desktop Icons NG (and forks) let other extensions reserve room on the desktop
// through an object tagged with this id, the same way Dash to Dock does.
const DESKTOP_ICONS_ID = '130cbc66-235c-4bd6-8571-98d2d8bba5e2';


// The pointer, read every `interval` ms; calls back when it moved. GNOME's PointerWatcher stops
// polling while the session counts as idle and over a fullscreen video the edge reveal never came
// (Umut, 2026-12-05: "tam ekrandayken mouse adanın ve dock'un üstüne gittiğimde görünür olmuyor"),
// so the auto-hide keeps its own clock. Only while auto-hide is on.
function pollPointer(interval, callback) {
    let lastX = NaN;
    let lastY = NaN;
    let id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, interval, () => {
        const [x, y] = global.get_pointer();
        if (x !== lastX || y !== lastY) {
            lastX = x;
            lastY = y;
            callback(x, y);
        }
        return GLib.SOURCE_CONTINUE;
    });
    return {
        remove() {
            if (id)
                GLib.source_remove(id);
            id = 0;
        },
    };
}

export default class GlassDockExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        // The colour theme (glass-theme), live: the stylesheet is violet, a recoloured copy is loaded.
        this._theme = new ThemedStylesheet(this);
        // Any change rebuilds the dock: disable() undoes everything, so building
        // again with the new settings is the simplest safe way.
        this._settingsId = this._settings.connect('changed', () => this._queueRebuild());
        this._start();
    }

    disable() {
        this._theme?.destroy();
        this._theme = null;
        if (this._rebuildId)
            GLib.source_remove(this._rebuildId);
        this._rebuildId = 0;
        this._settings.disconnect(this._settingsId);
        if (this._waitMonitorId)
            Main.layoutManager.disconnect(this._waitMonitorId);
        this._waitMonitorId = 0;
        this._teardown();
        this._settings = null;
    }

    _queueRebuild() {
        if (this._rebuildId)
            return;
        this._rebuildId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._rebuildId = 0;
            this._teardown();
            this._start();
            return GLib.SOURCE_REMOVE;
        });
    }

    _start() {
        // A session can start with no monitor yet (a headless or remote start, the devkit
        // window): build once one is there, instead of failing and never trying again.
        if (!this._monitor()) {
            this._waitMonitorId ??= Main.layoutManager.connect('monitors-changed', () => {
                if (!this._monitor())
                    return;
                Main.layoutManager.disconnect(this._waitMonitorId);
                this._waitMonitorId = 0;
                this._start();
            });
            return;
        }
        try {
            this._build();
        } catch (e) {
            console.error('Glass Dock: could not start', e);
            this._teardown();
        }
    }

    _safely(what, fn) {
        try {
            fn();
        } catch (e) {
            console.error(`Glass Dock: ${what} failed, carrying on without it`, e);
        }
    }

    _connect(obj, signal, handler) {
        this._signals.push([obj, obj.connect(signal, handler)]);
    }

    _timeout(ms, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            const result = callback();
            if (result !== GLib.SOURCE_CONTINUE)
                this._timeouts.delete(id);
            return result;
        });
        this._timeouts.add(id);
        return id;
    }

    _clearTimeout(id) {
        if (id && this._timeouts.delete(id))
            GLib.source_remove(id);
        return 0;
    }

    _build() {
        this._signals = [];
        this._timeouts = new Set();
        this._hidden = false;
        this._autoHide = false;
        setBlurEnabled(this._settings.get_boolean('blur'));

        this._glassMenus = new GlassMenus();
        this._safely('badges', () => {
            this._launcher = new LauncherEntries(id => this._dock?.onLauncherChanged(id));
        });
        this._dock = new Dock({
            settings: this._settings,
            glassMenus: this._glassMenus,
            launcher: this._settings.get_boolean('show-badges') ? this._launcher : null,
        });
        this._dock.onBusyChanged = () => this._maybeHide();

        this._container = this._dock.actor;
        Main.layoutManager.addChrome(this._container, {affectsStruts: false, trackFullscreen: false});
        // The dock, icons included, is blanked out of the glass snapshots (glass.js).
        snapshotExclude.add(this._container);
        // A separate strip reserves the dock's height at the bottom, so windows
        // do not go under it; the dock area itself is taller (magnified icons).
        const mode = this._settings.get_string('auto-hide');
        this._strut = new St.Widget();
        if (mode !== 'smart')
            Main.layoutManager.addChrome(this._strut, {affectsStruts: true, trackFullscreen: true});
        this._syncGeometry();
        this._connect(Main.layoutManager, 'monitors-changed', () => this._queueRebuild());
        this._connect(this._container, 'notify::translation-y', () => this._dock.glass.syncBackdrop());

        // iOS theme: apps open out of their icon and close back into it (windows.js).
        this._safely('window motion', () => {
            this._windowMotion = new WindowMotion({iconFor: id => (id && this._dock?.iconFor(id)) || null});
            this._dock.onLaunch = (id, actor) => this._windowMotion?.noteLaunch(id, actor);
        });
        this._safely('overview', () => this._setupOverview());
        this._safely('auto-hide', () => this._setupAutoHide());
        this._safely('desktop icons', () => this._setupDesktopIcons());
    }

    _teardown() {
        // Before the springs stop: a window mid-effect must still be handed back to Mutter.
        this._windowMotion?.destroy();
        this._windowMotion = null;
        stopAllSprings();
        for (const id of this._timeouts ?? [])
            GLib.source_remove(id);
        this._timeouts = new Set();
        this._revealTimeout = this._overlapIdle = 0;

        this._safely('releasing desktop icons', () => this._releaseDesktopIcons());
        this._safely('releasing auto-hide', () => this._releaseAutoHide());
        for (const [obj, id] of this._signals ?? [])
            obj.disconnect(id);
        this._signals = [];

        this._glassMenus?.destroy();
        this._glassMenus = null;
        if (this._container) {
            Main.layoutManager.removeChrome(this._container);
            this._dock.destroy();
        }
        snapshotExclude.clear();
        this._dock = this._container = null;
        if (this._strut) {
            if (this._strut.get_parent())
                Main.layoutManager.removeChrome(this._strut);
            this._strut.destroy();
        }
        this._strut = null;
        this._launcher?.destroy();
        this._launcher = null;
    }

    // ---------- Geometry ----------

    _monitorIndex() {
        const index = this._settings.get_int('monitor');
        return Main.layoutManager.monitors[index] ? index : Main.layoutManager.primaryIndex;
    }

    _monitor() {
        return Main.layoutManager.monitors[this._monitorIndex()] ?? Main.layoutManager.primaryMonitor;
    }

    // Height of the resting dock from the bottom edge of the screen.
    get _dockHeight() {
        const d = this._dock;
        return d.margin + d.padBottom + d.iconSize + d.padTop;
    }

    _syncGeometry() {
        const monitor = this._monitor();
        const d = this._dock;
        const height = Math.ceil(this._dockHeight + d.iconSize * (d.magnification - 1) +
            d.iconSize * 0.45 + LABEL_ROOM);
        this._container.set_position(monitor.x, monitor.y + monitor.height - height);
        this._container.set_size(monitor.width, height);
        this._strut.set_position(monitor.x, monitor.y + monitor.height - this._dockHeight);
        this._strut.set_size(monitor.width, this._dockHeight);
    }

    // Where the resting, shown dock is on screen, whatever it is doing now.
    _restingRect() {
        const box = this._dock.glass.get_allocation_box();
        const [cx, cy] = [this._container.x, this._container.y];
        // The body only, not the wings of an ios drop (they are see-through).
        const room = this._dock.drop ? dropRoom(this._dock.drop) : 0;
        return {x: cx + box.x1 + room, y: cy + box.y1, width: box.get_width() - 2 * room, height: box.get_height()};
    }

    // ---------- Overview ----------

    // GNOME's overview has its own dash along the bottom; ours steps aside.
    _setupOverview() {
        this._connect(Main.overview, 'showing', () => this._setOverview(true));
        this._connect(Main.overview, 'hiding', () => this._setOverview(false));
        // visibleTarget, not visible: a rebuild (monitors-changed) can land while the
        // overview is still animating out, after 'hiding' has fired. visible is true
        // then, so the dock took itself for in the overview and stayed hidden for good,
        // the bottom edge never bringing it back (Umut, 2026-10-27: "mouse'u oraya
        // götürünce görünmüyor").
        this._inOverview = false;
        if (Main.overview.visibleTarget)
            this._setOverview(true);
    }

    _setOverview(shown) {
        this._inOverview = shown;
        this._container.remove_transition('opacity');
        if (shown) {
            this._container.ease({
                opacity: 0,
                duration: 200,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._inOverview)
                        this._container.hide();
                },
            });
        } else {
            if (!this._hidden)
                this._container.show();
            this._container.ease({opacity: 255, duration: 250, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
    }

    // ---------- Auto-hide ----------

    _setupAutoHide() {
        this._windowIds = new Map();
        for (const actor of global.get_window_actors())
            this._watchWindow(actor.meta_window);
        const queue = () => this._queueOverlapCheck();
        this._connect(global.display, 'window-created', (_d, window) => {
            this._watchWindow(window);
            queue();
        });
        this._connect(global.display, 'restacked', queue);
        this._connect(global.display, 'in-fullscreen-changed', queue);
        this._connect(global.workspace_manager, 'active-workspace-changed', queue);
        this._connect(Main.overview, 'hidden', queue);
        this._checkOverlap();
    }

    _releaseAutoHide() {
        this._keepComposited(false);
        for (const [window, ids] of this._windowIds ?? [])
            ids.forEach(id => window.disconnect(id));
        this._windowIds?.clear();
        this._pointerWatch?.remove();
        this._pointerWatch = null;
    }

    _watchWindow(window) {
        if (!window || this._windowIds.has(window))
            return;
        const queue = () => this._queueOverlapCheck();
        const ids = ['position-changed', 'size-changed', 'notify::minimized', 'workspace-changed']
            .map(signal => window.connect(signal, queue));
        ids.push(window.connect('unmanaged', () => {
            this._windowIds.get(window)?.forEach(id => window.disconnect(id));
            this._windowIds.delete(window);
            queue();
        }));
        this._windowIds.set(window, ids);
    }

    // Window moves come in bursts while dragging; check once per burst.
    _queueOverlapCheck() {
        if (this._overlapIdle)
            return;
        this._overlapIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._timeouts.delete(this._overlapIdle);
            this._overlapIdle = 0;
            this._checkOverlap();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(this._overlapIdle);
    }

    _checkOverlap() {
        const monitor = this._monitor();
        if (!monitor || !this._dock)
            return;
        const mode = this._settings.get_string('auto-hide');
        if (mode === 'never') {
            this._setAutoHide(false);
            return;
        }
        const fullscreen = !!monitor.inFullscreen;
        let covered = false;
        if (mode === 'smart' && !Main.overview.visible && !fullscreen) {
            const rect = this._restingRect();
            const workspace = global.workspace_manager.get_active_workspace();
            const types = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG,
                Meta.WindowType.MODAL_DIALOG, Meta.WindowType.UTILITY];
            covered = global.get_window_actors().some(actor => {
                const w = actor.meta_window;
                if (!w || w.minimized || !types.includes(w.get_window_type()) ||
                    w.is_skip_taskbar() || !w.located_on_workspace(workspace) ||
                    !w.showing_on_its_workspace())
                    return false;
                const f = w.get_frame_rect();
                return f.x < rect.x + rect.width && f.x + f.width > rect.x &&
                    f.y < rect.y + rect.height && f.y + f.height > rect.y;
            });
        }
        this._setAutoHide(fullscreen || covered, fullscreen);
    }

    _setAutoHide(on, fullscreen = false) {
        const wasFullscreen = this._fullscreen;
        this._fullscreen = fullscreen;
        // Not only in fullscreen: a maximized window that fills the whole screen (Zen
        // without F11) is scanned out straight to the display as well, and then the
        // shown dock was not drawn over it (2026-10-13). Keep the compositor in the way
        // whenever it shows over a window; when nothing is under it, let it go.
        // Hidden too: a fully opaque fullscreen window left alone is scanned out past the
        // shell, and the edge reveal then never showed (2026-11-07, Blur my Shell made the
        // focused window opaque). Compositing stays on for as long as auto-hide is.
        this._keepComposited(on);
        if (on && !this._pointerWatch)
            this._pointerWatch = pollPointer(100, (x, y) => this._onPointerMove(x, y));
        else if (!on && this._pointerWatch) {
            this._pointerWatch.remove();
            this._pointerWatch = null;
        }
        const changed = this._autoHide !== on;
        this._autoHide = on;
        if (!on) {
            this._revealTimeout = this._clearTimeout(this._revealTimeout);
            this._setHidden(false);
        } else if (fullscreen && !wasFullscreen) {
            this._setHidden(true);
        } else if (changed) {
            this._maybeHide();
        }
    }

    _pointerNear(x, y) {
        const r = this._restingRect();
        const d = this._dock;
        const top = r.y - d.iconSize * (d.magnification - 1) - REVEAL_SLACK;
        return x >= r.x - REVEAL_SLACK && x <= r.x + r.width + REVEAL_SLACK && y >= top;
    }

    // Hide unless the dock is in use: hovered, a menu open, a drag going on,
    // or the pointer close by.
    _maybeHide() {
        if (!this._autoHide || this._hidden || !this._dock || this._dock.busy)
            return;
        const [x, y] = global.get_pointer();
        if (!this._pointerNear(x, y))
            this._setHidden(true);
    }

    _onPointerMove(x, y) {
        const monitor = this._monitor();
        if (!monitor || x < monitor.x || x >= monitor.x + monitor.width)
            return;
        if (!this._hidden) {
            this._maybeHide();
            return;
        }
        // Only a rest on the bottom edge, below the dock, brings it back.
        const r = this._restingRect();
        const atEdge = y >= monitor.y + monitor.height - 2 &&
            x >= r.x - REVEAL_SLACK && x <= r.x + r.width + REVEAL_SLACK;
        if (!atEdge) {
            this._revealTimeout = this._clearTimeout(this._revealTimeout);
            return;
        }
        if (this._revealTimeout)
            return;
        this._revealTimeout = this._timeout(REVEAL_DELAY, () => {
            this._revealTimeout = 0;
            const [, py] = global.get_pointer();
            if (this._hidden && py >= monitor.y + monitor.height - 2)
                this._setHidden(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _setHidden(hidden) {
        if (this._hidden === hidden)
            return;
        this._hidden = hidden;
        // A showing spring still running would pull the dock back up.
        stopSpring(this._container);
        // A fullscreen window (a video, Zen in F11) is scanned out straight to the
        // screen, past the shell: the dock drawn over it showed only now and then
        // (whenever something forced a composited frame) and seemed to flicker. While
        // it shows over one, keep the compositor in the way, as the island does.
        this._keepComposited(!!this._autoHide);
        const offset = this._dockHeight + 6;
        // Smoke (fume theme): the icons blur away as the dock sinks, and come back out of the
        // blur as it rises.
        const smoke = smokeOn();
        if (hidden) {
            if (smoke)
                conceal(this._dock.row, {duration: 200});
            this._container.ease({
                translation_y: offset,
                duration: 240,
                mode: Clutter.AnimationMode.EASE_IN_CUBIC,
                // Out of sight it is not drawn at all.
                onComplete: () => {
                    if (this._hidden)
                        this._container.hide();
                },
            });
        } else {
            if (!this._inOverview)
                this._container.show();
            spring(this._container, {translation_y: 0}, {response: 0.42, damping: 0.74});
            // If the spring could not run (no frame for it yet over a fullscreen window), the
            // dock must still end up on screen.
            this._timeout(900, () => {
                if (!this._hidden && !this._inOverview &&
                    (!this._container.visible || Math.abs(this._container.translation_y) >= 2)) {
                    stopSpring(this._container);
                    this._container.show();
                    this._container.translation_y = 0;
                }
                return GLib.SOURCE_REMOVE;
            });
            if (smoke) {
                reveal(this._dock.row, {delay: 40, duration: 380, rise: 0});
            } else {
                clearSmoke(this._dock.row);
                this._dock.row.opacity = 255;
            }
        }
    }

    _keepComposited(on) {
        if (on === !!this._unredirectOff)
            return;
        this._unredirectOff = on;
        if (on)
            global.compositor.disable_unredirect();
        else
            global.compositor.enable_unredirect();
    }

    // ---------- Desktop icons ----------

    // Desktop icons should not hide behind the dock.
    _setupDesktopIcons() {
        this._desktopAreas = new Set();
        this._syncDesktopIcons();
        this._connect(Main.extensionManager, 'extension-state-changed', () => this._syncDesktopIcons());
    }

    _syncDesktopIcons() {
        for (const uuid of Main.extensionManager.getUuids()) {
            const area = Main.extensionManager.lookup(uuid)?.stateObj?.DesktopIconsUsableArea;
            if (area?._extensionUUID !== DESKTOP_ICONS_ID || this._desktopAreas.has(area))
                continue;
            area.setMarginsForExtension(this.uuid, {
                [this._monitorIndex()]: {top: 0, bottom: this._dockHeight, left: 0, right: 0},
            });
            this._desktopAreas.add(area);
        }
    }

    _releaseDesktopIcons() {
        for (const area of this._desktopAreas ?? [])
            area.setMarginsForExtension(this.uuid, null);
        this._desktopAreas = null;
    }
}
