'use strict';

const { ipcMain, shell, clipboard, dialog, app } = require('electron');
const path = require('path');
const fs = require('fs');

const settings = require('./settings');
const projects = require('./projects');
const docker = require('./docker');
const hosts = require('./hosts');
const odooHttp = require('./odoo-http');
const provision = require('./provision');
const { COUNTRIES } = require('./lib/countries');

/**
 * Every channel returns a plain serialisable object: {ok, ...} or {ok:false,
 * error}. The renderer never sees raw exceptions.
 */

function fail(error) {
  return { ok: false, error: String((error && error.message) || error) };
}

async function guard(fn) {
  try {
    return await fn();
  } catch (error) {
    return fail(error);
  }
}

function register(mainWindow) {
  const send = (channel, payload) => {
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  };

  ipcMain.handle('app:info', () =>
    guard(async () => {
      const dockerInfo = await docker.info();
      return {
        ok: true,
        app: { name: 'dooext', version: app.getVersion() },
        settings: settings.all(),
        docker: dockerInfo,
        versions: { odoo: projects.ODOO_IMAGES, db: projects.DB_IMAGES, countries: COUNTRIES },
      };
    }),
  );

  ipcMain.handle('app:openRoot', () =>
    guard(async () => {
      const root = settings.resolvedRoot();
      const error = await shell.openPath(root);
      return error ? { ok: false, error } : { ok: true, path: root };
    }),
  );

  ipcMain.handle('app:setAppsRoot', (_event, dir) =>
    guard(async () => {
      // null resets to auto-detection; undefined (no argument) opens the picker.
      if (dir === null) return { ok: true, settings: settings.setAppsRoot(null) && settings.all() };
      const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'], defaultPath: dir || settings.resolvedRoot() });
      if (result.canceled || !result.filePaths.length) return { ok: true, canceled: true, settings: settings.all() };
      return { ok: true, settings: settings.setAppsRoot(result.filePaths[0]), projects: projects.list() };
    }),
  );

  ipcMain.handle('projects:list', () => guard(async () => ({ ok: true, projects: projects.list(), settings: settings.all() })));

  ipcMain.handle('projects:create', (_event, payload) =>
    guard(async () => {
      // A brand-new stack is an empty PostgreSQL server: Odoo would answer with
      // its "create your first database" form. createAndStart() starts it and
      // creates the database, so "Open Site" reaches a login page instead.
      const result = await provision.createAndStart(payload || {}, {
        onProgress: (progress) => send('projects:progress', progress),
      });
      return { ok: true, ...result, projects: projects.list() };
    }),
  );

  ipcMain.handle('projects:remove', (_event, payload) =>
    guard(async () => {
      const { name, keepFiles = false } = payload || {};
      const result = await projects.remove(name, { keepFiles });
      return { ok: true, ...result, projects: projects.list() };
    }),
  );

  ipcMain.handle('projects:repair', (_event, name) =>
    guard(async () => {
      const result = projects.repair(name);
      return { ok: true, ...result, projects: projects.list() };
    }),
  );

  ipcMain.handle('projects:export', (_event, payload) =>
    guard(async () => {
      const { name } = payload || {};
      const suggested = path.join(app.getPath('downloads'), `${name}-export.zip`);
      const chosen = await dialog.showSaveDialog(mainWindow, { title: `Export ${name}`, defaultPath: suggested, filters: [{ name: 'Zip archive', extensions: ['zip'] }] });
      if (chosen.canceled || !chosen.filePath) return { ok: true, canceled: true };
      const result = await projects.exportZip(name, chosen.filePath);
      return { ok: true, ...result };
    }),
  );

  ipcMain.handle('projects:start', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      const result = await docker.up(project);
      const up = await waitForSite(project);
      return { ok: result.code === 0, log: `${result.stdout}${result.stderr}`, up, project: projects.describe(name) };
    }),
  );

  ipcMain.handle('projects:stop', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      const result = await docker.stop(project);
      return { ok: result.code === 0, log: `${result.stdout}${result.stderr}` };
    }),
  );

  ipcMain.handle('projects:restart', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      const result = await docker.restart(project);
      const up = await waitForSite(project);
      return { ok: result.code === 0, log: `${result.stdout}${result.stderr}`, up };
    }),
  );

  ipcMain.handle('projects:running', () => guard(async () => ({ ok: true, containers: await docker.runningContainers() })));

  ipcMain.handle('projects:status', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      const status = await docker.status(project);
      return { ok: true, status };
    }),
  );

  ipcMain.handle('projects:logs', (_event, payload) =>
    guard(async () => {
      const { name, which = 'web', tail = 300 } = payload || {};
      const project = projects.get(name);
      const container = which === 'db' ? project.dbContainer : project.webContainer;
      const result = await docker.logs(container, { tail });
      return { ok: true, container, ...result };
    }),
  );

  ipcMain.handle('projects:site', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      const port = project.httpPort;
      if (!port) throw new Error('This project has no published web port.');
      const up = await odooHttp.serverUp(port);
      const databases = up ? await odooHttp.listDatabases(port) : { ok: false, databases: [], error: 'Odoo is not answering yet' };
      return {
        ok: true,
        up,
        databases: databases.databases || [],
        hostsEntry: hosts.has(project.domain),
        url: `http://${project.domain}:${port}`,
        fallbackUrl: `http://localhost:${port}`,
      };
    }),
  );

  ipcMain.handle('projects:openSite', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      const info = await siteInfo(project);
      const base = info.hostsEntry ? `http://${project.domain}:${project.httpPort}` : `http://localhost:${project.httpPort}`;

      // Opening a stopped stack only produces an unloadable tab, so say so.
      if (!info.up) {
        const state = await docker.status(project);
        const error = state.running
          ? `${name} is still starting — Odoo has not answered yet. Try again in a few seconds (Logs shows its progress).`
          : `${name} is not running. Press Start, then Open Site.`;
        return { ok: false, error, up: false, databases: [], project: projects.describe(name) };
      }

      // Opening the root of an instance without a database drops the user on
      // Odoo's first-run form. Create it first, then open the login page.
      let done = null;
      if (!info.databases.length) {
        done = await provision.ensureDatabase(project, { onProgress: (progress) => send('projects:progress', progress) });
      }

      const databases = (done && done.databases && done.databases.length ? done.databases : info.databases) || [];
      const url = databases.length ? `${base}/web/login` : base;
      await shell.openExternal(url);
      const fresh = projects.describe(name);
      return {
        ok: true,
        url,
        ...info,
        databases,
        hostsEntry: hosts.has(fresh.domain),
        created: !!(done && done.created),
        odoo: fresh.odoo,
        project: fresh,
        error: done && !done.ok ? done.error : null,
        warning: done && done.ok ? done.warning || null : null,
      };
    }),
  );

  ipcMain.handle('odoo:createDatabase', (_event, payload) =>
    guard(async () => {
      const { name, database, login, password, countryCode, phone, lang, demo, masterPassword } = payload || {};
      const project = projects.get(name);
      const master = masterPassword || project.masterPassword;
      if (!master) throw new Error('No master password in config/odoo.conf');
      const result = await odooHttp.createDatabase({
        port: project.httpPort,
        masterPassword: master,
        name: database || name,
        login,
        password,
        countryCode,
        phone,
        lang,
        demo,
      });
      if (result.ok) {
        projects.saveOdoo(name, {
          database: database || name,
          login,
          password,
          countryCode,
          lang,
          demo: !!demo,
        });
      }
      return { ...result, project: projects.describe(name), databases: result.database ? await listDatabases(project) : [] };
    }),
  );

  ipcMain.handle('hosts:add', (_event, name) =>
    guard(async () => {
      const project = projects.describe(name);
      try {
        const result = hosts.add(project.domain);
        return { ok: true, ...result, hostsEntry: hosts.has(project.domain) };
      } catch (error) {
        if (error.code === 'HOSTS_PERMISSION') {
          const elevated = hosts.addElevated(project.domain);
          return { ok: false, needsElevation: true, ...elevated, error: error.message };
        }
        throw error;
      }
    }),
  );

  ipcMain.handle('projects:openPath', (_event, payload) =>
    guard(async () => {
      const { name, kind = 'folder' } = payload || {};
      const project = projects.describe(name);
      if (kind === 'vscode') {
        const { spawn, execFile } = require('child_process');
        const editor = settings.read().editorCommand || 'code';
        // `code` is often missing from PATH (the shell launcher lives in a
        // folder Windows only adds when the terminal is restarted). Ask first,
        // instead of failing silently.
        const available = await new Promise((resolve) => execFile('where.exe', [editor], { windowsHide: true }, (error) => resolve(!error)));
        if (!available) {
          return {
            ok: false,
            error: `"${editor}" was not found on PATH, so ${project.name} could not be opened in an editor. Install Visual Studio Code, or change "editorCommand" in ${path.join(app.getPath('userData'), 'config.json')}.`,
          };
        }
        // A single command string, quoted by us: Node does not quote array args
        // for shell:true, so a folder with a space in its path broke this.
        spawn(`${editor} "${project.dir}"`, { windowsHide: true, detached: true, stdio: 'ignore', shell: true }).unref();
        return { ok: true, editor };
      }
      if (kind === 'shell') {
        const { spawn } = require('child_process');
        // Do not build `cd /d "<dir>"` as an argument: cmd.exe receives
        // `"cd /d "C:\path""` through Node's quoting and refuses it. Start the
        // shell in the folder instead.
        spawn('cmd.exe', ['/k'], { cwd: project.dir, windowsHide: false, detached: true, stdio: 'ignore' }).unref();
        return { ok: true };
      }
      const target = kind === 'addons' ? path.join(project.dir, 'addons') : kind === 'config' ? path.join(project.dir, 'config') : project.dir;
      if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
      const error = await shell.openPath(target);
      return error ? { ok: false, error } : { ok: true, path: target };
    }),
  );

  ipcMain.handle('shell:openExternal', (_event, url) =>
    guard(async () => {
      await shell.openExternal(String(url));
      return { ok: true };
    }),
  );

  ipcMain.handle('clipboard:write', (_event, text) => {
    clipboard.writeText(String(text == null ? '' : text));
    return { ok: true };
  });

  ipcMain.handle('docker:info', () => guard(async () => ({ ok: true, docker: await docker.info() })));

  return { send };
}

async function listDatabases(project) {
  const result = await odooHttp.listDatabases(project.httpPort);
  return result.databases || [];
}

async function siteInfo(project) {
  const up = await odooHttp.serverUp(project.httpPort);
  const databases = up ? await odooHttp.listDatabases(project.httpPort) : { ok: false, databases: [] };
  return { up, databases: databases.databases || [], hostsEntry: hosts.has(project.domain) };
}

async function waitForSite(project) {
  return odooHttp.waitForServer(project.httpPort, { attempts: 20, delayMs: 1500 });
}

module.exports = { register };
