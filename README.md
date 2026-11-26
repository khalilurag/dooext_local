# dooext

Local Odoo development environment manager for Windows — an actively developed
successor to [DevOdoo](https://www.devodoo.com/), which is closed source and no
longer maintained (its upstream repository returns 404 and its auto-updater
points at a dead URL).

`dooext` does what DevOdoo did — one folder per Odoo environment, docker-compose
based, with a GUI — but from editable source, and it fixes the two defects that
made the old build fail on Windows:

| DevOdoo behaviour | dooext |
| --- | --- |
| Wrote `platform: windows/amd64` into `docker-compose.yml`, so the Linux-only `odoo`/`postgres` images refused to start | Writes `platform: linux/amd64` |
| Wrote no `http_interface`, so Odoo 19+ bound `127.0.0.1` inside the container and the site was unreachable | Writes `http_interface=0.0.0.0` |
| Created the project but never the Odoo database, so "Open Site" always showed Odoo's "create your first database" form, and the only credentials it displayed were PostgreSQL's | Creating a project starts the stack and installs the Odoo database with the login/password you pick, then "Open Site" opens the login page. Odoo and PostgreSQL credentials are listed separately |
| Copy button only on the master password | Copy button on every value, plus a copyable PostgreSQL DSN |
| Stopped development in Dec 2021 | Source in `src/`, unit tests, a boot smoke test, and a functional self-test |

## Install (Windows)

    dist/dooext-Setup-0.2.3.exe

Double-click it; it is a per-user NSIS installer (no administrator rights
needed) that can also change the install directory. It creates a Start-menu and
desktop shortcut for `dooext`. Uninstall via *Settings → Apps* or the shortcut
in the install folder.

The installer is unsigned, so Windows SmartScreen will show a "Windows protected
your PC" prompt — choose *More info → Run anyway*.

## Development

    npm install          # electron + electron-builder (dev dependencies only)
    npm start            # run the app from source
    npm test             # 18 unit tests for the pure logic (ports, config, naming, metadata)
    npm run smoke        # boot the real app headlessly, report renderer errors
    npm run selftest     # create/repair/remove a project in a temp folder
    npm run verify-provision  # start a real throwaway stack and prove the database + login work
    npm run dist         # build the NSIS installer into dist/
    npm run pack         # build an unpacked app into dist/win-unpacked/
    npm run check-package  # after pack/dist: bundle contents + packaged app boot + rendered rows

`npm run smoke`, `npm run selftest`, `npm run verify-provision` and
`npm run check-package` exit non-zero on failure, so they work as a pre-build
gate. None of them touches your real projects folder: the self-test and the
provisioning check point the app at a temporary directory and restore your
setting afterwards (the provisioning check does start real containers, then
deletes them with the app's own delete path).

`npm run smoke` and `check-package` need dooext to be closed, because a second
copy bails out on the single-instance lock.

## Layout

    src/main/            Electron main process (Node)
      main.js            window + lifecycle (+ the DOOEXT_SMOKE hook)
      ipc.js             every IPC channel the renderer may call
      projects.js        scan / create / repair / remove / export projects
      docker.js          docker + docker compose wrapper (never throws)
      hosts.js           hosts-file entry management, incl. UAC fallback
      odoo-http.js       health checks, database create/list, session authenticate
      provision.js       creates the Odoo database and verifies the sign-in
      settings.js        user settings; adopts the DevOdoo projects folder
      lib/               dependency-free, unit-tested logic
        compose.js       docker-compose.yml generation + parsing
        odoo-conf.js     odoo.conf generation + parsing
        ports.js         host-port reading, free-port selection
        names.js         project name validation, path containment
        countries.js     ISO country codes for the create-database form
        project-meta.js  dooext.json: the Odoo login/password/database per project
    src/preload/         contextBridge API (the renderer's only bridge)
    src/renderer/        UI: index.html, styles.css, app.js
    tools/               icon generator, smoke test, self-test, provisioning check, package check
    test/                node:test suites
    build/icon.ico       generated app/installer icon

## What a project looks like

Projects live in the folder shown at the bottom of the sidebar. By default
`dooext` adopts `%USERPROFILE%\devodoo\Apps` when it exists (so existing
environments appear immediately) and otherwise uses `%USERPROFILE%\dooext\Apps`.
Change it under *Settings*.

Each project is a normal docker-compose stack you can also drive by hand:

    <root>/<name>/docker-compose.yml     web = odoo, db = postgres, both pinned linux/amd64
    <root>/<name>/dooext.json            the Odoo login/password/country dooext created
    <root>/<name>/config/odoo.conf       http_interface=0.0.0.0 + generated master password
    <root>/<name>/addons/                extra addons, mounted at /mnt/extra-addons
    <root>/<name>/data/odoo/             Odoo data directory
    <root>/<name>/volumes/               spare

Ports are chosen from `9000-9100` (web) and `5433-5533` (postgres), skipping
anything another project claims, any port published by a running container, and
anything already listening (Windows' Docker proxy is invisible to a plain bind
probe, so `docker ps` is consulted too). A hosts entry
`127.0.0.1 <name>.local # dooext` is added on create when the process may write
to the hosts file; if not, the UI offers an explicit "Add hosts entry" button
that raises the normal Windows UAC prompt.

## Feature notes

### Two kinds of credentials (the thing that used to confuse everybody)

Odoo ships an empty PostgreSQL server and no Odoo database, so a fresh stack
answers with its "create your first database" form — and DevOdoo only ever
showed the *PostgreSQL* user, which cannot sign in to Odoo. dooext separates and
states both:

- **Odoo sign-in** — the account created inside Odoo (`admin` / the password you
  chose), which is what the site asks for. Shown on *Overview* and on *Database*.
- **PostgreSQL** — the database server behind Odoo, for psql/DBeaver/pgAdmin.

New projects are provisioned end to end: creating one starts the stack, waits
for Odoo, creates the database over the same request Odoo's own selector form
makes (`/web/database/create`, master password from `config/odoo.conf`), and
verifies the sign-in with `/web/session/authenticate`. "Open Site" then goes to
`/web/login`. Uncheck *Start it and create the database now* to keep creation
instant and do it later.

- **Open Site** checks the instance first: if it has no database, dooext creates
  one (same credentials) before opening the browser, so imported DevOdoo
  projects stop landing on the first-run form.
- **Repair** rewrites a project created by DevOdoo (`platform: windows/amd64` →
  `linux/amd64`, adds `http_interface=0.0.0.0`) and leaves the master password,
  ports and everything else untouched. It is idempotent.
- **Create database** (Database tab) does the same provisioning manually, for an
  imported project or a dropped database; it never silently adds a *second*
  database, because two databases make Odoo show a picker instead of a login.
- **Delete** runs `docker compose down -v`, removes the folder (optionally keeps
  it) and cleans the hosts entry. Only lines carrying dooext's `# dooext` marker
  are ever deleted: a hand-written entry for the same domain is reported in the
  result instead of being removed.
- **Export** zips the project folder via Windows' own `Compress-Archive`.
- **Open in VS Code** checks that the configured `editorCommand` (default
  `code`) is on `PATH` first; if it is missing you get a message telling you
  what to install or edit, rather than a button that does nothing.
- The app never throws raw exceptions at you: every IPC call answers
  `{ ok: false, error }` and the UI turns it into a toast.

## Ideas for the next iteration

- Multiple databases per project (create/duplicate/drop/backup-restore).
- A "pillow"/mount the enterprise addons folder, `odoo-bin` shell helpers.
- Remember the last chosen country and demo-data preference per machine.
- Code signing so SmartScreen stops complaining.
- Auto-update (electron-builder supports an NSIS update feed).

## Relationship to the old app

Nothing is shared with the installed DevOdoo build: `dooext` has its own window,
its own settings file (`%APPDATA%\dooext\config.json`) and its own installer, and
it only *reads and writes project folders*. The asar patch and backups created
earlier live in `../devodoo-patch/` if you ever want to restore DevOdoo exactly
as shipped.
#   d o o e x t _ l o c a l  
 