# Suhina in WebOS

The browser canvas uses Suhina's desktop editor and its Rust audio engine. The
browser port adapts the standalone OpenPlayground patch set at commit
`4317d6b7ec991926713fd1af1bc715c42c0e8a55` to Suhina commit
`fe2db4a24b439acd440bbc1f51a6e0dda823ccf3`.

Use Rust 1.99.1 with the `wasm32-unknown-unknown` target, Trunk 0.21.14 and
Python 3 for the HTML post-build hook.
From `apps/suhina-web`, run `trunk build --release --locked`. Trunk uses the
wasm-bindgen version in the workspace lockfile. Package the output under
`native/`, copy `web/mount.mjs` to `index.mjs` and include
`web/workspace.css` beside it. Ship the GPL license, attribution, dependency
notices and corresponding source link with the WASM distribution.

Use Suhina's File menu to open or save native `.suhina` projects. Browse in
the save dialog to pick a WebOS Files folder. The browser loads linked audio
inside the project's folder. Use Collect and Save to include imported audio
with a project. A browser gesture enables audio output. Native plug-in
hosting, live audio input and collaboration require separate integrations.

## Recovery in Files

The WebOS host queues recovery writes alongside manual saves. An editor gets
a fresh random suffix for its copies. With backup clean-up on, it can reuse
a copy it created for that project if the saved revision still matches and
the copy is closed in that editor. Other tabs can have unsaved edits that
Files cannot detect. Use **Save As** after opening a recovery file.

The copy contains project data. Keep linked recordings in their original
location. An automatic write leaves the active filename and unsaved marker
alone. The editor waits for a revision from Files before it confirms the
backup. If writing fails, save your work manually and check available space.
Closing a guest tab can remove the original and its recovery copies.

To change the schedule, open **Settings → Projects and backups → Backup
interval**. The default is five minutes. Suspended browser tabs can delay
the next check. Run `node --test web/mount.test.mjs` from the repository
root to check the file bridge, including conflicts and session changes.
