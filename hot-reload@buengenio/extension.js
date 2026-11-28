// SPDX-License-Identifier: GPL-2.0-or-later
//
// Hot Reload: when a per-user extension's code changes on disk, or GNOME
// downloads an update for it, run the new code in this shell, no logout.
//
// GNOME Shell 45+ imports extensions as ES modules, and GJS caches a module by
// its URL for the life of the process: disabling and enabling runs the old
// code again, and the shell refuses a new version until the next login. So
// each reload loads a fresh copy of the folder from /run/user: every module
// gets a new URL, and every class whose GType name is taken gets a suffix
// (below). The old modules stay in memory until logout; that is the price.
//
// This uses ExtensionManager internals (createExtensionObject, loadExtension,
// unloadExtension, _unloadedExtensions), checked against GNOME Shell 50.1.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {
    ExtensionState, ExtensionType, loadExtensionMetadata,
} from 'resource:///org/gnome/shell/misc/extensionUtils.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const SETTLE_MS = 1500;         // a reload waits for a burst of writes to end
const START_MS = 3000;          // and for the shell to finish enabling everything
const MAX_PER_MINUTE = 12;      // an extension that rewrites its own code is left alone
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__']);
// Only these change what runs in the shell; caches or data an extension
// writes into its own folder must not trigger a reload.
const CODE = /\.(m?js|css|gresource)$|^metadata\.json$|^gschemas\.compiled$/;

// Module level, so they outlive the disable/enable of every screen lock.
const loadedPrints = new Map();  // uuid -> fingerprint of the code now running
const reloadTimes = new Map();   // uuid -> recent reload times, for the loop guard
let copies = 0;

const userDir = (...parts) =>
    Gio.File.new_for_path(GLib.build_filenamev([global.userdatadir, ...parts]));

function readMetadata(dir) {
    const [, bytes] = dir.get_child('metadata.json').load_contents(null);
    return JSON.parse(new TextDecoder().decode(bytes));
}

function childDirs(dir) {
    const out = [];
    try {
        const en = dir.enumerate_children('standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE, null);
        for (let info; (info = en.next_file(null));) {
            if (info.get_file_type() === Gio.FileType.DIRECTORY && !SKIP_DIRS.has(info.get_name()))
                out.push(info.get_name());
        }
        en.close(null);
    } catch {
        // Missing (no extension-updates yet) or unreadable: nothing in it.
    }
    return out;
}

// Size and mtime of every code file, or null while the folder is missing or
// half-written. Equal fingerprints mean nothing that runs has changed.
function fingerprint(dir) {
    const lines = [];
    const walk = (d, rel, depth) => {
        const en = d.enumerate_children(
            'standard::name,standard::type,standard::size,time::modified,time::modified-usec',
            Gio.FileQueryInfoFlags.NONE, null);
        for (let info; (info = en.next_file(null));) {
            const name = info.get_name();
            const path = rel ? `${rel}/${name}` : name;
            if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                if (!SKIP_DIRS.has(name) && depth < 8)
                    walk(d.get_child(name), path, depth + 1);
            } else if (CODE.test(name)) {
                lines.push(`${path} ${info.get_size()} ` +
                    `${info.get_attribute_uint64('time::modified')}.` +
                    `${info.get_attribute_uint32('time::modified-usec')}`);
            }
        }
        en.close(null);
    };
    try {
        walk(dir, '', 0);
    } catch {
        return null;
    }
    return lines.sort().join('\n') || null;
}

// A private copy of an extension folder, at a path no module was ever
// imported from. The shell insists the folder is named after the uuid, and
// the gettext that extensions import finds its caller by a stack frame
// containing "/gnome-shell/extensions/", so the copy keeps both.
async function snapshot(dir, uuid) {
    const copy = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'gnome-shell-hot-reload',
        `${Date.now()}-${++copies}`, 'gnome-shell', 'extensions', uuid]);
    GLib.mkdir_with_parents(copy, 0o700);
    const proc = Gio.Subprocess.new(['cp', '-a', '--', `${dir.get_path()}/.`, copy],
        Gio.SubprocessFlags.STDERR_PIPE);
    const [, , stderr] = await proc.communicate_utf8_async(null, null);
    if (!proc.get_successful())
        throw new Error(`copying ${dir.get_path()} failed: ${stderr.trim()}`);
    return Gio.File.new_for_path(copy);
}

// A GType name lives as long as the process, and GJS derives it from the
// class name plus the calling file's name and folder (lib/menu/rows.js gives
// Gjs_menu_rows_InfoRow), never the full path. So every class of a reloaded
// extension would fail to register under the name it already holds.
//
// The wrapper below gives each class the name GJS would give it, computed the
// way overrides/GObject.js does (_createGTypeName, _getCallerBasename) but
// from the real caller's frame rather than the wrapper's. Only a name that is
// already taken, where registerClass would throw, gets a suffix.
const sanitize = s => s.replace(/[^a-z0-9+_-]/gi, '_');

function callerBasename() {
    const lineRegex = /@(.+:\/\/)?(.*\/)?(.+)\.js:\d+(:[\d]+)?$/;
    let thisDir = null, thisFile = null;
    for (const line of new Error().stack.trim().split('\n')) {
        const match = line.match(lineRegex);
        if (!match)
            continue;
        const [, , dir, base] = match;
        if (!thisFile) {
            [thisDir, thisFile] = [dir, base];
            continue;
        }
        if ((dir === thisDir && base === thisFile) || dir?.startsWith('/org/gnome/gjs/'))
            continue;
        return dir ? `${dir.replace(/^\/|\/$/g, '').split('/').reverse()[0]}_${base}` : base;
    }
    return null;
}

function defaultGTypeName(meta, klass) {
    if (typeof meta.GTypeName === 'string')
        return sanitize(meta.GTypeName);
    if (Object.hasOwn(klass, GObject.GTypeName))
        return sanitize(klass[GObject.GTypeName]);
    let name = klass.name;
    const caller = GObject.gtypeNameBasedOnJSPath ? callerBasename() : null;
    if (caller)
        name = `${caller}_${name}`;
    return name ? sanitize(`Gjs_${name}`) : null;
}

function renamingRegisterClass(registerClass) {
    return function (...args) {
        const [meta, klass] = args.length === 2 ? args : [{}, args[0]];
        const base = defaultGTypeName(meta, klass);
        if (!base)
            return registerClass.apply(this, args); // anonymous: GJS picks a random name
        let name = base;
        for (let n = 1; GObject.type_from_name(name) !== null; n++)
            name = `${base}_reload${n}`;
        return registerClass.call(this, {...meta, GTypeName: name}, klass);
    };
}

export default class HotReload extends Extension {
    enable() {
        this._active = true;
        this._timers = new Map();
        this._trees = new Map();
        this._queue = Promise.resolve();

        this._registerClass = GObject.registerClass;
        GObject.registerClass = renamingRegisterClass(this._registerClass);

        // Take over GNOME's "update downloaded, install at next login".
        const mgr = Main.extensionManager;
        const notifyUpdate = Object.getPrototypeOf(mgr).notifyExtensionUpdate;
        mgr.notifyExtensionUpdate = uuid => {
            if (!this._applyUpdate(uuid))
                notifyUpdate.call(mgr, uuid);
        };

        const root = userDir('extensions');
        this._root = root.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._root.connect('changed', (_m, file, other) => {
            for (const f of [file, other]) {
                if (f?.get_parent()?.equal(root))
                    this._schedule(f.get_basename());
            }
        });

        this._startId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, START_MS, () => {
            this._startId = 0;
            this._start();
            return GLib.SOURCE_REMOVE;
        });
    }

    disable() {
        this._active = false;
        GObject.registerClass = this._registerClass;
        delete Main.extensionManager.notifyExtensionUpdate;
        if (this._startId)
            GLib.source_remove(this._startId);
        for (const id of this._timers.values())
            GLib.source_remove(id);
        for (const uuid of [...this._trees.keys()])
            this._unwatch(uuid);
        this._root.cancel();
        this._root = this._timers = this._trees = null;
    }

    _start() {
        for (const uuid of childDirs(userDir('extension-updates')))
            this._applyUpdate(uuid);

        for (const uuid of childDirs(userDir('extensions'))) {
            if (uuid === this.uuid)
                continue;
            this._watch(uuid);
            if (!loadedPrints.has(uuid) && Main.extensionManager.lookup(uuid))
                loadedPrints.set(uuid, fingerprint(userDir('extensions', uuid))); // first start: disk is what runs
            else
                this._schedule(uuid); // after a screen lock, or never loaded: compare and catch up
        }
    }

    _watch(uuid) {
        this._unwatch(uuid);
        const monitors = [];
        const add = (dir, depth) => {
            try {
                const m = dir.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
                m.connect('changed', () => this._schedule(uuid));
                monitors.push(m);
                if (depth < 8)
                    childDirs(dir).forEach(name => add(dir.get_child(name), depth + 1));
            } catch {
                // Gone or unreadable: the next event on the parent rewatches.
            }
        };
        add(userDir('extensions', uuid), 0);
        this._trees.set(uuid, monitors);
    }

    _unwatch(uuid) {
        this._trees.get(uuid)?.forEach(m => m.cancel());
        this._trees.delete(uuid);
    }

    _schedule(uuid) {
        if (!this._active || !uuid || uuid === this.uuid)
            return;
        if (this._timers.has(uuid))
            GLib.source_remove(this._timers.get(uuid));
        this._timers.set(uuid, GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
            this._timers.delete(uuid);
            this._queue = this._queue.then(() => this._handle(uuid))
                .catch(e => console.error(`[hot-reload] ${uuid}: ${e}\n${e.stack}`));
            return GLib.SOURCE_REMOVE;
        }));
    }

    async _handle(uuid) {
        if (!this._active)
            return;
        const mgr = Main.extensionManager;
        const dir = userDir('extensions', uuid);
        this._watch(uuid); // the folder may have been replaced or grown subfolders

        const running = mgr.lookup(uuid);
        if (mgr.isModeExtension(uuid) || (running && running.type !== ExtensionType.PER_USER))
            return; // session-mode and system extensions are not ours to reload
        const print = fingerprint(dir);
        if (print === null || print === loadedPrints.get(uuid))
            return;
        let metadata;
        try {
            metadata = readMetadata(dir);
        } catch {
            return; // half-written; the write that finishes it brings us back
        }
        if (metadata.uuid !== uuid || this._looping(uuid, metadata.name))
            return;
        if (!running && !global.settings.get_boolean('allow-extension-installation'))
            return;
        loadedPrints.set(uuid, print);

        // Always from a copy: whatever path the code was last imported from,
        // GJS would hand back the cached modules.
        const copy = await snapshot(dir, uuid);
        if (!this._active)
            return;
        loadExtensionMetadata(uuid, copy); // throws while the old code still runs

        if (!running) {
            const ext = await this._load(uuid, copy);
            if (ext.enabled)
                Main.notify(`Loaded ${metadata.name}`, 'Installed without a logout.');
            return;
        }

        const wasActive = running.state === ExtensionState.ACTIVE;
        await mgr.unloadExtension(running);
        const fresh = await this._load(uuid, copy);
        if (fresh.state === ExtensionState.ACTIVE || !wasActive) {
            if (fresh.enabled) {
                const old = running.metadata.version;
                Main.notify(`Reloaded ${metadata.name}`, old !== metadata.version
                    ? `Version ${old} → ${metadata.version}.` : 'Its files changed.');
            }
            return;
        }

        // The new code failed where the old ran. The folder the old code
        // was imported from brings back exactly that code, from the cache.
        const error = fresh.error || `state ${fresh.state}`;
        await mgr.unloadExtension(fresh);
        await this._load(uuid, running.dir);
        Main.notify(`${metadata.name} did not reload`,
            `${error}\nThe previous code is still running; the new one will fail at the next login too.`);
    }

    async _load(uuid, dir) {
        const mgr = Main.extensionManager;
        mgr._unloadedExtensions.delete(uuid); // "a different version was loaded previously"
        const ext = mgr.createExtensionObject(uuid, dir, ExtensionType.PER_USER);
        await mgr.loadExtension(ext);
        return ext;
    }

    // Swap a downloaded update into place now, as GNOME would at the next
    // login, but keep the old folder in extension-previous/ instead of
    // deleting it. False leaves the update to GNOME.
    _applyUpdate(uuid) {
        const update = userDir('extension-updates', uuid);
        const target = userDir('extensions', uuid);
        try {
            if (readMetadata(update).uuid !== uuid)
                return false;
            if (target.query_exists(null)) {
                const info = target.query_info('standard::is-symlink',
                    Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
                if (info.get_is_symlink())
                    return false; // a development checkout; leave it alone
                let old = 'unknown';
                try {
                    old = readMetadata(target).version;
                } catch {}
                const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S');
                const keep = userDir('extension-previous', `${uuid}-v${old}-${stamp}`);
                GLib.mkdir_with_parents(keep.get_parent().get_path(), 0o755);
                target.move(keep, Gio.FileCopyFlags.NONE, null, null);
            }
            update.move(target, Gio.FileCopyFlags.NONE, null, null);
        } catch (e) {
            console.warn(`[hot-reload] update of ${uuid} left for the next login: ${e.message}`);
            return false;
        }
        this._schedule(uuid);
        return true;
    }

    _looping(uuid, name) {
        const now = Date.now();
        const recent = (reloadTimes.get(uuid) ?? []).filter(t => now - t < 60000);
        recent.push(now);
        reloadTimes.set(uuid, recent);
        if (recent.length === MAX_PER_MINUTE + 1) {
            Main.notify(`Paused reloading ${name}`,
                `Its code changed ${MAX_PER_MINUTE} times in a minute. Changes are ignored until it is quiet for a minute.`);
        }
        return recent.length > MAX_PER_MINUTE;
    }
}
