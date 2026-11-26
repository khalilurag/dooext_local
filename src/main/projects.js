'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const names = require('./lib/names');
const composeLib = require('./lib/compose');
const odooConf = require('./lib/odoo-conf');
const projectMeta = require('./lib/project-meta');
const fsx = require('./lib/fsx');
const { pickFreePortAsync } = require('./lib/ports');
const settings = require('./settings');
const docker = require('./docker');
const hosts = require('./hosts');

const ODOO_IMAGES = ['odoo:latest', 'odoo:19.0', 'odoo:18.0', 'odoo:17.0', 'odoo:16.0', 'odoo:15.0'];
const DB_IMAGES = ['postgres:latest', 'postgres:17', 'postgres:16', 'postgres:15', 'postgres:13'];

function root() {
  return settings.resolvedRoot();
}

function listNames() {
  const base = root();
  if (!fs.existsSync(base)) return [];
  return fs
    .readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function dirFor(name) {
  const base = root();
  const dir = path.join(base, name);
  if (!names.isInside(base, dir)) throw new Error('Invalid project name');
  return dir;
}

/** Build the descriptor the UI works with, from what is actually on disk. */
function describe(name) {
  const dir = dirFor(name);
  const composePath = path.join(dir, 'docker-compose.yml');
  const confPath = path.join(dir, 'config', 'odoo.conf');
  const hasCompose = fs.existsSync(composePath);
  const composeText = hasCompose ? fs.readFileSync(composePath, 'utf8') : '';
  const confText = fs.existsSync(confPath) ? fs.readFileSync(confPath, 'utf8') : '';
  const parsed = composeLib.parse(composeText, name);
  const siteDomain = names.domain(name);
  const hostsEntry = hosts.has(siteDomain);
  const stat = fs.statSync(dir);
  const dbUser = parsed.dbUser || 'admin';
  const dbPassword = parsed.dbPassword || 'admin';

  return {
    name,
    dir,
    exists: true,
    hasCompose,
    domain: siteDomain,
    hostsEntry,
    httpPort: parsed.httpPort,
    dbPort: parsed.dbPort,
    odooImage: parsed.odooImage,
    dbImage: parsed.dbImage,
    platform: parsed.platform,
    // DevOdoo wrote windows/amd64, which stops the Linux images from starting.
    platformBroken: parsed.platform === 'windows/amd64',
    missingHttpInterface: !!confText && !/http_interface/.test(confText),
    webContainer: parsed.webContainer || name,
    dbContainer: parsed.dbContainer || `${name}_db`,
    masterPassword: odooConf.getMasterPassword(confText),
    // mtime moves on every repair/config edit, so prefer the real creation time
    // (Windows records it); fall back to mtime where it is not available.
    createdAt: new Date(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs).toISOString(),
    siteUrl: parsed.httpPort ? `http://${siteDomain}:${parsed.httpPort}` : null,
    localUrl: parsed.httpPort ? `http://localhost:${parsed.httpPort}` : null,
    // The Odoo sign-in dooext created (or would create) for this project. Odoo
    // has no user until a database exists, which is why this is stored apart
    // from the PostgreSQL credentials below.
    odoo: projectMeta.odooFor(dir, { name, dbPassword }),
    dbCredentials: {
      host: siteDomain,
      port: parsed.dbPort,
      database: 'postgres',
      username: dbUser,
      password: dbPassword,
      dsn: `postgres://${encodeURIComponent(dbUser)}:${encodeURIComponent(dbPassword)}@localhost:${parsed.dbPort}/postgres`,
    },
  };
}

function list() {
  return listNames()
    .map((name) => {
      try {
        return describe(name);
      } catch {
        return { name, exists: false, hasCompose: false };
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function get(name) {
  const project = describe(name);
  if (!project.hasCompose) throw new Error(`${name} has no docker-compose.yml`);
  return project;
}

async function create({
  name,
  odooImage = 'odoo:latest',
  dbImage = 'postgres:latest',
  odooLogin,
  odooPassword,
  odooDatabase,
  countryCode,
  lang,
  demo = false,
} = {}) {
  const check = names.validate(name);
  if (!check.ok) throw new Error(check.error);
  const clean = check.name;

  const dir = dirFor(clean);
  if (fs.existsSync(dir)) throw new Error(`A project named "${clean}" already exists.`);

  const ranges = settings.read();
  const fileClaims = list()
    .map((project) => [project.httpPort, project.dbPort])
    .flat()
    .filter(Boolean);
  // Ports held by running containers from other folders (or another app) are
  // invisible to a local bind probe on Windows, so ask Docker as well.
  const claimed = [...new Set([...fileClaims, ...(await docker.publishedPorts())])];

  const httpPort = await pickFreePortAsync({ claimed, start: ranges.httpPortRange[0], end: ranges.httpPortRange[1] });
  const dbPort = await pickFreePortAsync({ claimed, start: ranges.dbPortRange[0], end: ranges.dbPortRange[1] });
  if (!httpPort || !dbPort) throw new Error('No free port available in the configured ranges.');

  const notes = [];
  const masterPassword = odooConf.randomPassword();

  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'addons'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'odoo'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'volumes'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), composeLib.generate({ name: clean, httpPort, dbPort, odooImage, dbImage }), 'utf8');
  fs.writeFileSync(path.join(dir, 'config', 'odoo.conf'), odooConf.generate({ masterPassword }), 'utf8');

  // Credentials for the Odoo database dooext is about to create, so the UI can
  // show what to type on the site instead of only PostgreSQL's user.
  projectMeta.write(dir, {
    version: 1,
    odoo: {
      database: odooDatabase || clean,
      login: odooLogin || projectMeta.DEFAULT_LOGIN,
      password: odooPassword || 'admin',
      countryCode: countryCode || projectMeta.DEFAULT_COUNTRY,
      lang: lang || projectMeta.DEFAULT_LANG,
      demo: !!demo,
    },
  });

  const siteDomain = names.domain(clean);
  try {
    const result = hosts.add(siteDomain);
    notes.push(result.already ? `${siteDomain} was already in the hosts file.` : `Added 127.0.0.1 ${siteDomain} to the hosts file.`);
  } catch (error) {
    if (error.code === 'HOSTS_PERMISSION') {
      notes.push(`${siteDomain} is not in the hosts file yet (needs administrator rights). Use "Add hosts entry" or open ${`http://localhost:${httpPort}`}.`);
    } else {
      notes.push(`Could not edit the hosts file: ${error.message}`);
    }
  }

  return { project: describe(clean), notes };
}

/** Remember the credentials used for an Odoo database (Database tab, imports). */
function saveOdoo(name, patch) {
  const project = get(name);
  projectMeta.update(project.dir, patch, { name: project.name, dbPassword: project.dbCredentials.password });
  return describe(name);
}

/** Remove a project: tear the stack down first, then delete its folder. */
async function remove(name, { keepFiles = false } = {}) {
  const project = get(name);
  let compose = null;
  try {
    compose = await docker.down(project, { volumes: true });
  } catch (error) {
    compose = { code: -1, stderr: String(error.message || error) };
  }
  const removal = keepFiles ? { ok: true } : await fsx.removeFolder(project.dir);
  const hostsRemoved = hosts.remove(project.domain);
  return {
    ok: true,
    compose,
    deleted: !keepFiles && removal.ok,
    hostsRemoved: hostsRemoved.ok,
    warnings: [
      compose && compose.code !== 0 ? `docker compose down: ${(compose.stderr || '').trim().split('\n').slice(-1)[0]}` : null,
      removal.ok ? null : `the folder could not be deleted (${removal.error}); close any editor or terminal using it and remove it by hand`,
      hostsRemoved.ok ? null : `hosts file: ${hostsRemoved.error}`,
      hostsRemoved.ok && hostsRemoved.foreign > 0 && !hostsRemoved.removed
        ? `the hosts entry for ${project.domain} was left alone (it carries no "${hosts.MARKER}" marker) — remove it by hand if it is no longer wanted`
        : null,
    ].filter(Boolean),
  };
}


/** Repair a project created by the old app (windows/amd64 platform, no bind). */
function repair(name) {
  const project = get(name);
  const changes = [];
  const composePath = path.join(project.dir, 'docker-compose.yml');
  const originalCompose = fs.readFileSync(composePath, 'utf8');
  let composeText = originalCompose;
  if (project.platformBroken) {
    const next = composeText.replace(/^(\s*)platform:\s*windows\/amd64\s*$/m, '$1platform: linux/amd64');
    if (next !== composeText) {
      composeText = next;
      changes.push('platform: windows/amd64 -> linux/amd64');
    }
  }
  if (!/^\s*platform:/m.test(composeText)) {
    // Only report a change when the insertion point actually existed.
    const next = composeText.replace(/^(services:\s*\n\s*web:\s*\n)/m, '$1    platform: linux/amd64\n');
    if (next !== composeText) {
      composeText = next;
      changes.push('added platform: linux/amd64');
    }
  }
  if (composeText !== originalCompose) fs.writeFileSync(composePath, composeText, 'utf8');

  const confPath = path.join(project.dir, 'config', 'odoo.conf');
  if (fs.existsSync(confPath)) {
    const confText = fs.readFileSync(confPath, 'utf8');
    if (!/^\s*http_interface\s*=/m.test(confText)) {
      const next = /\[options\]\r?\n/.test(confText)
        ? confText.replace(/(\[options\]\r?\n)/, '$1http_interface=0.0.0.0\r\n')
        : `[options]\r\nhttp_interface=0.0.0.0\r\n${confText}`;
      fs.writeFileSync(confPath, next, 'utf8');
      changes.push('added http_interface=0.0.0.0');
    }
  }

  const domain = project.domain;
  if (!hosts.has(domain)) {
    try {
      hosts.add(domain);
      changes.push(`added ${domain} to the hosts file`);
    } catch (error) {
      changes.push(`hosts entry: ${error.message}`);
    }
  }

  return { ok: true, changes, project: describe(name) };
}

/** Export to a .zip using Windows' own Compress-Archive (no extra dependency). */
async function exportZip(name, destination) {
  const project = get(name);
  const dest = destination || path.join(require('os').homedir(), 'Downloads', `${name}-export.zip`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const script = `Compress-Archive -Path '${path.join(project.dir, '*').replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`;
  const result = await new Promise((resolve) => {
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (error) => resolve({ code: -1, stderr: error.message }));
    child.on('close', (code) => resolve({ code, stderr }));
  });
  return { ok: result.code === 0 && fs.existsSync(dest), path: dest, error: result.code === 0 ? null : result.stderr.trim() };
}

module.exports = { root, list, listNames, get, describe, create, remove, repair, saveOdoo, exportZip, ODOO_IMAGES, DB_IMAGES };
