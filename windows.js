// iOS window motion (liquid themes): an app opens out of the icon it was launched from and
// closes back into its dock icon, on a spring, the way iOS apps open from and return to the
// Home Screen. Other themes keep GNOME's own animations.
//
// GNOME's window manager starts its map/destroy animations from handlers bound at startup, so
// they cannot be replaced; they are taken over instead: the actor is dropped from GNOME's
// bookkeeping set first (its "done" callback then does nothing), its transitions are removed
// and ours run, and we tell Mutter when the effect is over.
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {currentPalette} from './theme.js';
import {spring, stopSpring} from './spring.js';

// A launch counts for the next window of that app for this long (ms).
const LAUNCH_MEMORY = 4000;

const active = () => Boolean(currentPalette().liquid) && St.Settings.get().enable_animations;

function rectOf(actor) {
    if (!actor?.mapped)
        return null;
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    return w > 0 && h > 0 ? {x, y, w, h} : null;
}

export class WindowMotion {
    // iconFor(appId): the dock's icon actor for an app, or null.
    constructor({iconFor}) {
        this._iconFor = iconFor;
        this._launch = null; // {appId, rect, at}
        this._ours = new Map(); // actor -> 'map' | 'destroy'
        const wm = Main.wm._shellwm;
        this._ids = [
            wm.connect('map', (_wm, actor) => this._onMap(actor)),
            wm.connect('destroy', (_wm, actor) => this._onDestroy(actor)),
            wm.connect('kill-window-effects', (_wm, actor) => this._finish(actor)),
        ];
        // Launches from GNOME's app grid and dash: remember where the icon was.
        const self = this;
        this._origActivate = AppDisplay.AppIcon.prototype.activate;
        const orig = this._origActivate;
        AppDisplay.AppIcon.prototype.activate = function (...args) {
            self.noteLaunch(this.app?.get_id(), this.icon?.icon ?? this);
            return orig.apply(this, args);
        };
    }

    // Called by the dock (and the grid hook) when an app is launched from an icon.
    noteLaunch(appId, iconActor) {
        const rect = rectOf(iconActor);
        if (appId && rect)
            this._launch = {appId, rect, at: Date.now()};
    }

    _appId(actor) {
        return Shell.WindowTracker.get_default().get_window_app(actor.meta_window)?.get_id() ?? null;
    }

    _sourceRect(actor) {
        const appId = this._appId(actor);
        const l = this._launch;
        if (l && l.appId === appId && Date.now() - l.at < LAUNCH_MEMORY) {
            this._launch = null;
            return l.rect;
        }
        return rectOf(this._iconFor(appId));
    }

    // Scale and translation (pivot at the top left) that put the window over rect, centred.
    _fit(actor, rect) {
        const [x, y] = actor.get_position();
        const [w, h] = actor.get_size();
        const s = Math.max(0.04, Math.min(rect.w / w, rect.h / h));
        return {
            scale_x: s,
            scale_y: s,
            translation_x: rect.x + rect.w / 2 - (x + (w * s) / 2),
            translation_y: rect.y + rect.h / 2 - (y + (h * s) / 2),
        };
    }

    _isNormal(actor) {
        return actor.meta_window?.get_window_type() === Meta.WindowType.NORMAL;
    }

    _onMap(actor) {
        if (!active() || !this._isNormal(actor) || !Main.wm._mapping?.has(actor))
            return;
        const rect = this._sourceRect(actor);
        if (!rect)
            return; // GNOME's own animation
        Main.wm._mapping.delete(actor);
        this._ours.set(actor, 'map');
        // GNOME waits for the overview to close before it animates; start after it, one
        // microtask later, so its transition exists and can be taken over.
        Main.wm._waitForOverviewToHide().then(() => Promise.resolve()).then(() => {
            if (!this._ours.has(actor))
                return;
            actor.remove_all_transitions();
            actor.set_pivot_point(0, 0);
            actor.set({...this._fit(actor, rect), opacity: 0});
            actor.show();
            actor.ease({opacity: 255, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            spring(actor, {scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0},
                {response: 0.42, damping: 0.86, onComplete: () => this._finish(actor)});
        });
    }

    _onDestroy(actor) {
        if (!active() || !this._isNormal(actor) || !Main.wm._destroying?.has(actor))
            return;
        const rect = rectOf(this._iconFor(this._appId(actor)));
        Main.wm._destroying.delete(actor);
        this._ours.set(actor, 'destroy');
        actor.remove_all_transitions();
        if (!rect) {
            // No icon to go back to: it sinks away and fades, like an app swiped up.
            actor.set_pivot_point(0.5, 0.6);
            actor.ease({
                opacity: 0,
                scale_x: 0.72,
                scale_y: 0.72,
                duration: 260,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onStopped: () => this._finish(actor),
            });
            return;
        }
        actor.set_pivot_point(0, 0);
        actor.ease({opacity: 0, delay: 170, duration: 180, mode: Clutter.AnimationMode.EASE_IN_QUAD});
        spring(actor, this._fit(actor, rect),
            {response: 0.38, damping: 0.9, onComplete: () => this._finish(actor)});
    }

    // Ends our effect (also when Mutter kills effects); tells Mutter it is over.
    _finish(actor) {
        const kind = this._ours.get(actor);
        if (!kind)
            return;
        this._ours.delete(actor);
        stopSpring(actor);
        actor.remove_all_transitions();
        if (kind === 'map') {
            actor.set({opacity: 255, scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0});
            actor.set_pivot_point(0, 0);
            Main.wm._shellwm.completed_map(actor);
        } else {
            Main.wm._shellwm.completed_destroy(actor);
        }
    }

    destroy() {
        for (const actor of [...this._ours.keys()])
            this._finish(actor);
        for (const id of this._ids)
            Main.wm._shellwm.disconnect(id);
        AppDisplay.AppIcon.prototype.activate = this._origActivate;
    }
}
