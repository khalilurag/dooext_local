# dooext — how it works (stage by stage)

dooext is an **Electron desktop app** (Windows) that creates and manages local **Odoo development environments**, each one a `docker-compose` stack in its own folder. This document walks through the full lifecycle: from launching the app, to creating a project, starting it, provisioning the Odoo database, and tearing it down — with the exact files and functions involved.

---

## Stage 0 — Process model & security boundary

Three layers, deliberately isolated:

| Layer | Files | Runs in | Can do |
|---|---|---|---|
| **Main** | `src/main/*.js` | Node.js (Electron main) | Filesystem, child_process, Docker CLI, hosts file, HTTP |
| **Preload** | `src/preload/preload.js` | Isolated context | Exposes a narrow `window.dooext` API via `contextBridge` |
| **Renderer** | `src/renderer/{index.html,app.js,styles.css}` | Chromium | UI only — no Node access |

- `main.js:29-34` — `contextIsolation: true`, `nodeIntegration: false`. The renderer cannot touch `fs`, `child_process`, etc.
- `index.html:5` — Content-Security-Policy restricts scripts/styles to `'self'`.
- `preload.js:8` — `contextBridge.exposeInMainWorld('dooext', {...})` is the **entire** surface the UI can reach.
- Every IPC handler is wrapped in `guard()` (`ipc.js:24`) so it returns `{ok:true,...}` or `{ok:false,error}` — raw exceptions never reach the UI; `app.js` turns errors into toasts.

---

## Stage 1 — Application boot (main process)

1. `main.js:118` — `app.requestSingleInstanceLock()`. A second launch quits; `second-instance` (line 121) restores and focuses the existing window.
2. `app.whenReady()` (line 128) → `buildMenu()` (line 98) → `createWindow()` (line 19).
3. `createWindow()`:
   - Creates a `BrowserWindow` 1280×820, min 940×620, dark background.
   - Loads `src/renderer/index.html` (line 37).
   - `setWindowOpenHandler` (line 40): any `http(s)` link goes to the system browser; new windows denied.
   - Registers IPC once: `ipc.register(mainWindow)` (line 50).
   - If `DOOEXT_SMOKE=1`, starts `runSmokeCheck` (line 57/65) — loads the page, waits 3.5s, runs a DOM probe, prints `SMOKE {...}`, exits non-zero on renderer errors.

**Renderer boot** (`app.js:774`):
- `api.info()` → main `app:info` (`ipc.js:37`) returns app version, settings, Docker info, image lists + countries.
- Binds the "New application", "Settings", "Open folder" buttons and a single delegated click handler on `#main` (line 783).
- `api.onProgress(...)` (line 803) paints progress messages into any `[data-progress]` element.
- `refreshProjects(false)` then `refreshSite()`.
- Starts a 5-second polling loop (line 816): status every tick, site/databases every 3rd tick, logs only while the Logs tab is open; skipped while a modal is open or an action is busy.

---

## Stage 2 — Settings and project discovery

**Settings** (`settings.js`):
- Defaults (line 13): `appsRoot: null` (auto), `editorCommand: 'code'`, web ports `9000–9100`, db ports `5433–5533`.
- `detectRoot()` (line 28): if `%USERPROFILE%/devodoo/Apps` exists, adopt it (so existing DevOdoo environments appear); otherwise use `%USERPROFILE%/dooext/Apps`.
- Config file is `%APPDATA%/dooext/config.json` (line 32), cached in memory.
- `resolvedRoot()` (line 58) is the single source of truth used everywhere.

**Discovery** (`projects.js`):
- `listNames()` (line 24) lists sub-directories of the root.
- `describe(name)` (line 41) builds the descriptor: reads `docker-compose.yml` + `config/odoo.conf`, parses via `compose.js.parse()` (ports, images, container names, platform, DB user/password), reads master password via `odooConf.getMasterPassword()`, reads `dooext.json` via `projectMeta.odooFor()` (Odoo sign-in), computes `platformBroken` (`windows/amd64`) and `missingHttpInterface`, builds `dbCredentials` with a copyable DSN.
- `list()` (line 93) maps every folder to `describe()`, tolerating broken folders, sorted by name.

The sidebar renders one button per project with a status dot (running / stopped / missing / unknown) from `docker ps`.

---

## Stage 3 — Creating a project (the main flow)

Trigger: `newProjectModal()` (`app.js:661`) collects **name**, **Odoo image**, **PostgreSQL image**, **Odoo login/password/country**, optional **database name**, and the **"Start it and create the database now"** checkbox. Submit → `api.createProject(payload)` → IPC `projects:create` (`ipc.js:70`) → `provision.createAndStart()` (`provision.js:127`).

### 3a. `projects.create()` (`projects.js:111`)

1. **Validate name** (`names.js:22`): normalise to lowercase, spaces→`-`, strip unsafe chars; must match `^[a-z0-9][a-z0-9_-]{0,39}$`; not reserved (`db`, `web`, `postgres`, `odoo`, `localhost`, `hosts`).
2. **Guard path** (`names.js:39` `isInside`) — the resolved dir must be inside the apps root.
3. **Refuse duplicates** — `fs.existsSync(dir)` → error.
4. **Pick free ports** (`ports.js:52` `pickFreePortAsync`):
   - Collect "claims": ports already written in every project's compose file (`list()`), **plus** ports published by any running container (`docker.publishedPorts()` → `parsePublishedPorts`, `ports.js:28`).
   - For each candidate in `[start,end]`, skip claimed, then `probeFree()` (line 42) tries to `listen` on it. Necessary because on Windows Docker's port proxy is invisible to a bind probe — hence the `docker ps` cross-check.
   - Web port from `9000–9100`, DB port from `5433–5533`. If none free → error.
5. **Create folder tree**: `config/`, `addons/`, `data/odoo/`, `volumes/`.
6. **Write `docker-compose.yml`** (`compose.js:13 generate`):
   - `services: web:` with `platform: linux/amd64` (the critical DevOdoo fix), `container_name: <name>`, `depends_on: db`, env `HOST=db / USER=admin / PASSWORD=admin`, `image: <odooImage>`, `ports: '<httpPort>:8069'`, volumes `./config:/etc/odoo`, `./addons:/mnt/extra-addons`, `./data/odoo:/var/lib/odoo`.
   - `services: db:` with `image: <dbImage>`, `ports: '<dbPort>:5432'`, `container_name: <name>_db`, `POSTGRES_PASSWORD/USER=admin`, `POSTGRES_DB=postgres`.
7. **Write `config/odoo.conf`** (`odoo-conf.js:53 generate`):
   ```
   [options]
   http_interface=0.0.0.0        ; Odoo 19+ otherwise binds 127.0.0.1 → unreachable
   admin_passwd=<24-char random>  ; master password
   host=db
   user=admin
   password=admin
   port=5432                      ; inside the container network
   addons_path=/mnt/extra-addons
   proxy_mode=True
   data_dir=/var/lib/odoo
   ```
8. **Write `dooext.json`** (`project-meta.js:52`) — the Odoo sign-in dooext will create: `database` (default = project name), `login`, `password`, `countryCode`, `lang`, `demo`.
9. **Hosts entry** (`hosts.js:47 add`): append `127.0.0.1 <name>.local # dooext` to `%SystemRoot%\System32\drivers\etc\hosts`. If Windows denies (EPERM/EACCES) it throws `HOSTS_PERMISSION`; `create()` catches it and adds a **note** telling the user to use "Add hosts entry" (UAC) or just use `http://localhost:<port>`.

Returns `{ project: describe(name), notes }`.

### 3b. `provision.createAndStart()` (`provision.js:127`)

- If `start === false`: return immediately (project created but stack not started).
- Otherwise report `stage:'start'`, then `docker.up(project)` (`docker.js:104` → `docker compose up -d`, 5-min timeout).
- On success → `ensureDatabase(...)`.

### 3c. `ensureDatabase()` (`provision.js:21`)

1. Resolve wanted DB name + credentials (falling back to `dooext.json`).
2. `report('wait')` → `odooHttp.waitForServer(port)` (`odoo-http.js:47`) polls `serverUp()` (tries `/web/database/selector`, `/web/login`, `/`) up to 40×1.5s.
3. `listDatabases(port)` (`odoo-http.js:57` POST `/web/database/list` JSON-RPC).
4. Decision:
   - wanted DB already exists → reuse (`created:false`).
   - **any** DB exists → reuse the first (`created:false`) — deliberately never create a second, because two DBs make Odoo show a picker instead of a login.
   - none exist → proceed.
5. Read master password from `odoo.conf` (must exist).
6. `report('create')` → `odooHttp.createDatabase(...)` (`odoo-http.js:78`): POST `/web/database/create` as `application/x-www-form-urlencoded` with `master_pwd, name, login, password, phone, lang, country_code, demo=1`. Timeout 15 min.
7. `report('verify')` → re-list DBs, then `odooHttp.authenticate(...)` (`odoo-http.js:115`) POST `/web/session/authenticate` with `{db, login, password}`; success = a `uid` in the response.
8. Persist the verified credentials back into `dooext.json` (`meta.update`).
9. Returns `{ok, created, database, databases, login, password, signedIn, warning}`; each stage is pushed to the renderer via the `projects:progress` channel (`ipc.js:75`).

The New-application modal then toasts success/failure and refreshes the list.

---

## Stage 4 — Docker wrapper (`docker.js`)

- `run()` (line 16): spawns any command, captures stdout/stderr, enforces a timeout, **never throws** for expected failures — resolves `{code, stdout, stderr}`.
- `detectCompose()` (line 61): prefers `docker compose` (plugin), falls back to `docker-compose` (legacy), cached in `composeCommand`.
- `compose(project,args)` (line 98) runs `docker compose -f <project>/docker-compose.yml <args>` with `cwd` = project dir.
- `up / stop / down / restart` (lines 104-121); `restart` falls back to `up -d` if the stack was never created.
- `publishedPorts()` (line 129) → `docker ps --format '{{.Ports}}'`.
- `runningContainers()` (line 136) → `docker ps --format '{{.Names}}'`.
- `containerState()` (line 145) → `docker inspect --format '{{.State.Status}}'`.
- `status(project)` (line 152) returns `{web, db, running}`.
- `logs(container,{tail})` (line 157) → `docker logs --tail N`.
- `info()` (line 78) reports Docker server version + compose availability; the UI shows a red "Docker is not available" notice when this fails.

---

## Stage 5 — Runtime actions (per project)

All are `data-act` buttons in `app.js`, handled by `onAction()` (line 488):

| Action | Renderer | Main IPC | What happens |
|---|---|---|---|
| **Start** | `start` | `projects:start` (`ipc.js:108`) | `docker.up` + `waitForSite` (20×1.5s) → returns `up` + refreshed descriptor |
| **Stop** | `stop` | `projects:stop` (117) | `docker compose stop` |
| **Restart** | `restart` | `projects:restart` (125) | `docker compose restart` (+ fallback up) + wait |
| **Status** | (poll) | `projects:status` (136) | `docker inspect` web/db |
| **Logs** | `reload-logs` / tab | `projects:logs` (144) | `docker logs --tail 300` for web or db |
| **Open Site** | `open-site` | `projects:openSite` (172) | see Stage 6 |
| **Create database** | `submit-db` | `odoo:createDatabase` (213) | manual provision + `saveOdoo` |
| **Repair** | `repair` | `projects:repair` (90) | see Stage 7 |
| **Add hosts entry** | `add-hosts` | `hosts:add` (244) | direct write, or UAC elevation |
| **Open in VS Code** | `vscode` | `projects:openPath` (260) | `where.exe code` check, then spawn |
| **Open Shell** | `open-shell` | `projects:openPath` | spawn `cmd.exe /k` in project dir |
| **Open Folder / Addons** | `open-addons`/`open-location` | `projects:openPath` | `shell.openPath(target)` |
| **Export zip** | `export` | `projects:export` (97) | save dialog + PowerShell `Compress-Archive` |
| **Delete** | `remove` | `projects:remove` (82) | see Stage 8 |

---

## Stage 6 — "Open Site" in detail (`ipc.js:172`)

1. `siteInfo(project)` (line 319): `serverUp(port)` + `listDatabases(port)` + `hosts.has(domain)`.
2. Build base URL: `http://<domain>:<port>` if the hosts entry exists, else `http://localhost:<port>`.
3. If Odoo is **not up**: check `docker.status`. If running → "still starting" message; if stopped → "not running, press Start". Returns `ok:false` with guidance.
4. If Odoo is up but has **no database** → `provision.ensureDatabase(project)` (this is what makes imported DevOdoo projects stop landing on the first-run form).
5. Open the browser at `<base>/web/login` (or `<base>` if still no DB) via `shell.openExternal`.
6. Return a rich result: `url`, `up`, `databases`, `hostsEntry`, `created`, `odoo` creds, `project`, `error`/`warning`. The renderer toasts the appropriate message.

---

## Stage 7 — Repair (`projects.js:218`)

Idempotent, for projects created by the old DevOdoo:

1. `docker-compose.yml`: replace `platform: windows/amd64` → `linux/amd64`; if no `platform:` line, insert one under `web:`.
2. `config/odoo.conf`: if no `http_interface=`, insert `http_interface=0.0.0.0` after `[options]` (or prepend a new `[options]` block).
3. Ensure the hosts entry exists (`hosts.add`).
4. Returns `{changes:[...], project}`; the UI lists exactly what changed. Master password, ports, and everything else are untouched. Running it twice reports zero changes.

---

## Stage 8 — Delete (`projects.js:190`)

1. `docker.down(project,{volumes:true})` → `docker compose down -v` (removes containers + the PostgreSQL data volume).
2. If `keepFiles` is false → `fsx.removeFolder(project.dir)` (`fsx.js:52`):
   - `remove()` recursively deletes; on `EPERM/EACCES/EBUSY` it first `chmod 0o666` (Docker maps Odoo's 0444 files to Windows read-only, which otherwise blocks deletion) and retries.
   - `removeFolder()` retries up to 8× with 500ms delay for locks held by a just-stopped container's bind mount.
3. `hosts.remove(domain)` (`hosts.js:101`): deletes **only** lines carrying the `# dooext` marker; a hand-written entry for the same domain is counted as `foreign` and left alone (reported as a warning).
4. Returns `{ok, compose, deleted, hostsRemoved, warnings[]}`; the UI toasts warnings if any.

---

## Stage 9 — Export (`projects.js:267`)

- Opens a Save dialog defaulting to `Downloads/<name>-export.zip`.
- Runs PowerShell `Compress-Archive -Path '<project>\*' -DestinationPath '<dest>' -Force` (single quotes escaped by doubling).
- Returns `{ok, path, error}`; `ok` requires exit code 0 **and** the file exists.

---

## Stage 10 — Hosts file handling (`hosts.js`)

- `hostsPath()` (line 15): `%SystemRoot%\System32\drivers\etc\hosts`.
- `has(domain)` (line 37): regex matches a real entry for exactly that domain (not `demo.localhost.dev`).
- `add(domain)` (line 47): direct append; on EPERM/EACCES throws `HOSTS_PERMISSION`.
- `addElevated(domain)` (line 132): writes a temporary `.ps1` and launches it via `Start-Process -Verb RunAs`, which triggers the Windows **UAC** prompt. This is why the hosts entry is treated as optional — without it the site still works at `localhost`.
- `remove(domain)` (line 101): `partitionForRemoval` keeps every line except dooext's own marked ones.

---

## Stage 11 — Renderer rendering & state (`app.js`)

- `state` (line 11) holds: info, projects, selected, tab, status, runningContainers, site, logs, progress, busy set.
- `renderList()` (line 133): sidebar, status dot per project.
- `renderMain()` (line 158): header (name, status pill, Open Site / Restart / Start / Stop / VS Code / Delete) + tabs (Overview / Database / Logs) + tab body.
- `renderOverviewTab` (line 297): site domain + hosts chip, Odoo version, master password (copyable), Odoo login/password, database chips, ports, container chips, created-at, plugin folder, app location, CLI, export.
- `renderDatabaseTab` (line 347): **Odoo sign-in** section (the account the site asks for) + **PostgreSQL** section (server behind Odoo, with DSN) + a manual "Create the Odoo database" form.
- `renderLogsTab` (line 415): web/db selector, auto-refresh toggle, `<pre>` of logs.
- `repaint()` (line 206): updates only live fragments (status pill, container chips, database chips, notices) so 5-second polling never wipes input the user is typing.
- `toast()` (line 46) and `modal()` (line 54) are the feedback primitives; `confirmRemove()` (line 640) is the delete confirmation with a "keep files" checkbox.

---

## Stage 12 — Tooling & tests (repository health)

| Command | Script | What it proves |
|---|---|---|
| `npm test` | `test/lib.test.js` | 18 unit tests for pure logic (compose round-trip, odoo.conf, ports, names, project-meta, fsx, hosts) — no Electron needed |
| `npm run smoke` | `tools/smoke.js` | Boots the real app headlessly with `DOOEXT_SMOKE=1`, asserts no renderer errors + DOM probe |
| `npm run selftest` | `tools/selftest-main.js` | Runs real main-process modules against a temp folder: create → describe → repair → remove; verifies linux/amd64, http_interface, 24-char master password, Odoo vs PostgreSQL creds, idempotency, duplicate/bad-name rejection |
| `npm run verify-provision` | `tools/verify-provision.js` | Starts a **real** throwaway stack, creates the DB over HTTP, asserts `signedIn`, exactly one DB, `/web/login` returns 200, second `ensureDatabase` is a no-op, then deletes via the app's own path |
| `npm run check-package` | `tools/check-package.js` | After `pack`/`dist`: asserts `app.asar` contains every required source file and the packaged `.exe` boots with no renderer errors and renders the Odoo credential rows |
| `npm run pack` / `dist` | electron-builder | Builds unpacked app / NSIS installer into `dist/` |

All four checks exit non-zero on failure and use temp folders, so they're safe pre-build gates.

---

## Stage 13 — Key design decisions (why it's built this way)

1. **Two kinds of credentials** (`project-meta.js`): Odoo's login is stored separately from PostgreSQL's, because Odoo ships an empty DB server — showing only PostgreSQL creds was DevOdoo's core defect.
2. **`platform: linux/amd64`** everywhere: the `odoo`/`postgres` images are Linux-only; `windows/amd64` made them refuse to start.
3. **`http_interface=0.0.0.0`**: Odoo 19+ binds `127.0.0.1` inside the container, unreachable through a published port.
4. **Never create a second database**: two DBs trigger Odoo's picker instead of a login page.
5. **Windows-aware port selection**: local bind probe + `docker ps` published ports, because Docker's proxy is invisible to a bind probe.
6. **Hosts entry is optional** with a UAC fallback; `localhost` always works.
7. **All IPC is guarded**: every failure is `{ok:false,error}` → a toast, never a crash.
8. **Idempotent repair/delete**: safe to re-run; only dooext-marked hosts lines are removed.

---

## Companion: `dooext_ubuntu` (web version)

A separate, dependency-free web UI for the same stacks lives in `../dooext_ubuntu`. It runs **on** an Ubuntu server, talks to the local Docker socket, and is reached from a browser over HTTPS — no SSH, no Electron, no build step. It adds accounts (admin/viewer), a file browser/editor, and a console, and manages (but does not create) stacks. It listens on port **7777** by default (a deliberately chosen "fancy" port) on `0.0.0.0`, so it is reachable from a Windows PC browser at `https://<server-ip>:7777`.

Install on Ubuntu:

    sudo bash install.sh

It prompts for the port (default 7777) and the projects folder (default `/srv/odoo`), creates the `dooextweb` user, installs the systemd service, and opens the firewall port.
