# Hot Reload for GNOME Shell extensions

GNOME Shell on Wayland runs an extension's new code only after you log out and back in. That
applies whether you edited it, installed a newer zip, or GNOME downloaded an update. Hot Reload
is an extension that removes that step:

- **Edits and local installs.** When a `.js`, `.css`, `metadata.json` or compiled-schema file
  changes under `~/.local/share/gnome-shell/extensions/<uuid>/`, that extension is reloaded
  about 1.5 seconds after the writes stop. This covers saving in an editor,
  `gnome-extensions install --force`, `git pull` in a linked checkout, and `patch`.
- **Updates from extensions.gnome.org.** When GNOME downloads an update, Hot Reload installs it
  straight away instead of at the next login. The old version is moved to
  `~/.local/share/gnome-shell/extension-previous/`, not deleted.
- **New extensions** are loaded as soon as their folder appears. They are enabled if they are
  in your enabled list.
- **Broken code doesn't take the extension down.** If the new code fails to load or enable, the
  code that was running is put back, and a notification says what went wrong. The broken code
  will still fail at the next login until it is fixed.

Each reload shows a short notification. Log lines start with `[hot-reload]`:

```sh
journalctl -b /usr/bin/gnome-shell | grep -i hot-reload
```

## Requirements

GNOME Shell 50. Developed and tested on 50.1. It uses internals of the shell's extension
manager, so another major version needs checking first.

## Install

```sh
git clone https://github.com/BuenGenio/gnome-shell-hot-reload.git
cd gnome-shell-hot-reload
make install
```

Log out and back in once, then run `gnome-extensions enable hot-reload@buengenio`, or enable it
in the Extensions app. From then on, other extensions reload by themselves. Changes to Hot
Reload itself still need a logout.

To remove it, run `gnome-extensions disable hot-reload@buengenio`, which undoes everything it
changed in the running shell, then delete `~/.local/share/gnome-shell/extensions/hot-reload@buengenio`.

## How it works

GNOME Shell 45 and later load extensions as ES modules, and GJS caches each module by its URL
until the shell exits. Disabling and enabling an extension runs the cached code again, and the
shell refuses to load a different version ("You need to log out for changes to take effect").

To get around that, Hot Reload does four things:

1. **It loads a fresh copy.** The changed extension is copied to
   `$XDG_RUNTIME_DIR/gnome-shell-hot-reload/<n>/gnome-shell/extensions/<uuid>/` and loaded from
   there, so every module has a new URL. The folder must be named after the uuid. The path
   must also contain `/gnome-shell/extensions/`, because the `gettext` that extensions import
   finds its caller by looking for that segment.
2. **It swaps the extension through GNOME's own extension manager.** It unloads the running
   copy and loads the new one with `unloadExtension`, `createExtensionObject` and
   `loadExtension`. It also clears the shell's record that a different version was loaded.
3. **It wraps `GObject.registerClass`.** A class's GType name stays registered until the shell
   exits, and GJS builds it from the class name and the file's own name and folder only
   (`lib/menu/rows.js` gives `Gjs_menu_rows_InfoRow`). So every class of a reloaded extension
   would clash with its earlier self. The wrapper gives each class the name GJS would give it.
   Only a name that is already taken, where GJS would throw, gets a suffix: `_reload1`,
   `_reload2`, and so on.
4. **It replaces `notifyExtensionUpdate`** on the extension manager, so a downloaded update is
   installed when it arrives.

Disabling Hot Reload puts back `registerClass` and the update handling.

## Limits

- **Only per-user extensions** in `~/.local/share/gnome-shell/extensions/` are handled. System
  extensions and a distribution's session-mode extensions are left alone.
- **Old code stays in memory.** GJS can't unload modules, so each reload keeps the previous
  code in memory until you log out. A few reloads cost nothing. After a long day of editing an
  extension, log out now and then.
- **Reloading is only as clean as the extension's `disable()`.** An extension that doesn't
  clean up will leave things behind on each reload, the same as on each screen lock.
- **Renamed classes don't match type selectors.** After a reload a class may be registered as
  `…_reloadN`, so a stylesheet rule that selects a widget by its GType name won't match it
  until the next login. Rules that use style classes are not affected.
- **Self-rewriting code is paused.** An extension whose code changes more than 12 times in a
  minute is paused until it has been quiet for a minute.

## Tested

On GNOME Shell 50.1, in a headless shell, with the Tailscale extension (`tailscale-gnome@diskmth.fr`)
as the one being reloaded. Each of these worked, and the extension kept working after each:

- a stylesheet edit
- a JavaScript edit in a module several imports deep
- a simulated update from extensions.gnome.org (old version kept)
- a syntax error (rolled back, previous code kept running)
- a new extension installed and enabled without logging out
- a change made while Hot Reload itself was disabled, as during a screen lock (applied when it
  came back)

Separately, in plain GJS, the `registerClass` wrapper produced the same GType names as GJS
itself.

## Why it isn't on extensions.gnome.org

The [review guidelines](https://gjs.guide/extensions/review-guidelines/review-guidelines.html)
discourage extensions that "modify, reload or interact with other extensions or the extension
system". Reloading other extensions is all this one does. The code was also written with an AI
assistant (Claude Code), and the guidelines don't accept AI-generated extensions. So it is
offered here, to install by hand.

## License

GPL-2.0-or-later, the same as GNOME Shell. See [LICENSE](LICENSE).
