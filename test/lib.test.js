'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const compose = require('../src/main/lib/compose');
const odooConf = require('../src/main/lib/odoo-conf');
const ports = require('../src/main/lib/ports');
const names = require('../src/main/lib/names');
const projectMeta = require('../src/main/lib/project-meta');
const fsx = require('../src/main/lib/fsx');
const hosts = require('../src/main/hosts');
const { COUNTRIES } = require('../src/main/lib/countries');

test('generated compose file is Linux-pinned and round-trips', () => {
  const text = compose.generate({ name: 'demo', httpPort: 9012, dbPort: 5445 });
  assert.match(text, /^\s*platform: linux\/amd64$/m);
  assert.doesNotMatch(text, /windows\/amd64/);

  const parsed = compose.parse(text, 'demo');
  assert.deepEqual(parsed, {
    name: 'demo',
    httpPort: 9012,
    dbPort: 5445,
    odooImage: 'odoo:latest',
    dbImage: 'postgres:latest',
    webContainer: 'demo',
    dbContainer: 'demo_db',
    platform: 'linux/amd64',
    dbUser: 'admin',
    dbPassword: 'admin',
  });
});

test('compose parser reads the PostgreSQL credentials it wrote', () => {
  const text = compose.generate({ name: 'demo', httpPort: 9000, dbPort: 5433 });
  const parsed = compose.parse(text, 'demo');
  assert.equal(parsed.dbUser, 'admin');
  assert.equal(parsed.dbPassword, 'admin');
  const legacy = 'services:\n  db:\n    image: postgres:latest\n    environment:\n      - POSTGRES_PASSWORD=s3cret\n      - POSTGRES_USER=odoo\n';
  assert.equal(compose.parse(legacy, 'x').dbPassword, 's3cret');
  assert.equal(compose.parse(legacy, 'x').dbUser, 'odoo');
});

test('custom image tags are honoured', () => {
  const text = compose.generate({ name: 'demo', httpPort: 9000, dbPort: 5433, odooImage: 'odoo:17.0', dbImage: 'postgres:15' });
  assert.match(text, /image: odoo:17\.0/);
  assert.match(text, /image: postgres:15/);
  assert.equal(compose.parse(text, 'demo').odooImage, 'odoo:17.0');
});

test('compose parser reads a DevOdoo-written file (with version line)', () => {
  const legacy = [
    "version: '3.3'",
    'services:',
    '  web:',
    '    platform: windows/amd64',
    '    container_name: test5',
    '    image: odoo:latest',
    '    ports:',
    "      - '9002:8069'",
    '  db:',
    '    image: postgres:latest',
    '    ports:',
    "      - '5435:5432'",
    '    container_name: test5_db',
    '',
  ].join('\n');
  const parsed = compose.parse(legacy, 'test5');
  assert.equal(parsed.httpPort, 9002);
  assert.equal(parsed.dbPort, 5435);
  assert.equal(parsed.platform, 'windows/amd64');
  assert.equal(parsed.webContainer, 'test5');
  assert.equal(parsed.dbContainer, 'test5_db');
});

test('odoo.conf always binds 0.0.0.0 and uses the container port', () => {
  const text = odooConf.generate({ masterPassword: 'secret' });
  assert.match(text, /^\[options\]$/m);
  assert.match(text, /^http_interface=0\.0\.0\.0$/m);
  assert.match(text, /^admin_passwd=secret$/m);
  assert.match(text, /^port=5432$/m);
  assert.equal(odooConf.getMasterPassword(text), 'secret');
});

test('odoo.conf parser handles CRLF, comments and blank lines', () => {
  const text = '; a comment\r\n\r\n[options]\r\nadmin_passwd = abc \r\nhttp_interface=0.0.0.0\r\n';
  const options = odooConf.parse(text);
  assert.equal(options.admin_passwd, 'abc');
  assert.equal(options.http_interface, '0.0.0.0');
});

test('random master passwords are 24 chars and unique', () => {
  const a = odooConf.randomPassword();
  const b = odooConf.randomPassword();
  assert.equal(a.length, 24);
  assert.match(a, /^[A-Za-z0-9]{24}$/);
  assert.notEqual(a, b);
});

test('port helpers pick the first unclaimed port', () => {
  assert.equal(ports.pickFreePort({ claimed: [], start: 9000, end: 9010 }), 9000);
  assert.equal(ports.pickFreePort({ claimed: [9000, 9001], start: 9000, end: 9010 }), 9002);
  assert.equal(ports.pickFreePort({ claimed: [], start: 9000, end: 9000, isFree: () => false }), null);
  assert.equal(ports.hostPortFor("    - '9001:8069'", 8069), 9001);
});

test('docker ps port output is parsed into claimed host ports', () => {
  const text = '0.0.0.0:9000->8069/tcp, [::]:9000->8069/tcp\n0.0.0.0:5433->5432/tcp\n';
  assert.deepEqual(ports.parsePublishedPorts(text).sort((a, b) => a - b), [5433, 9000]);
  assert.deepEqual(ports.parsePublishedPorts(''), []);
  assert.deepEqual(ports.parsePublishedPorts('no ports here'), []);
  // the same port published on IPv4 and IPv6 is only claimed once
  assert.deepEqual(ports.parsePublishedPorts('[::]:9100->8069/tcp, 0.0.0.0:9100->8069/tcp'), [9100]);
});

test('a bound port is reported as taken', async () => {
  const net = require('node:net');
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  const taken = server.address().port;
  assert.equal(await ports.probeFree(taken), false);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await ports.probeFree(taken), true);
});

test('project names are validated and normalised', () => {
  assert.deepEqual(names.validate('shop-dev'), { ok: true, name: 'shop-dev' });
  assert.deepEqual(names.validate('shop_dev2'), { ok: true, name: 'shop_dev2' });
  assert.equal(names.validate('db').ok, false);
  assert.equal(names.validate('').ok, false);
  const bad = names.validate('My Shop!');
  assert.equal(bad.ok, false);
  assert.equal(names.normalize('My Shop!'), 'my-shop');
  assert.equal(names.domain('shop'), 'shop.local');
});

test('isInside rejects paths outside the apps root', () => {
  const root = path.join(os.tmpdir(), 'dooext-root');
  assert.equal(names.isInside(root, path.join(root, 'proj')), true);
  assert.equal(names.isInside(root, path.join(root, '..', 'other')), false);
  assert.equal(names.isInside(root, root), false);
});

test('country list is non-empty, unique and uppercase', () => {
  assert.ok(COUNTRIES.length > 20);
  const codes = COUNTRIES.map((c) => c.code);
  assert.equal(new Set(codes).size, codes.length);
  codes.forEach((code) => assert.match(code, /^[A-Z]{2}$/));
});

test('project metadata records the Odoo sign-in and survives edits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-meta-'));
  assert.equal(projectMeta.read(dir), null);

  // An adopted project (DevOdoo folder) has no dooext.json: derive defaults.
  const fallback = projectMeta.odooFor(dir, { name: 'legacy', dbPassword: 'pw' });
  assert.equal(fallback.database, 'legacy');
  assert.equal(fallback.login, 'admin');
  assert.equal(fallback.password, 'pw');
  assert.equal(fallback.countryCode, 'US');

  projectMeta.update(dir, { database: 'shop', login: 'owner', password: 'hunter2', countryCode: 'NL' }, { name: 'legacy' });
  const saved = projectMeta.read(dir);
  assert.equal(saved.odoo.database, 'shop');
  assert.equal(saved.odoo.login, 'owner');
  assert.equal(saved.version, 1);

  // A later partial update must not drop the other keys.
  projectMeta.update(dir, { password: 'changed' });
  const after = projectMeta.odooFor(dir, { name: 'legacy' });
  assert.equal(after.login, 'owner');
  assert.equal(after.password, 'changed');
  assert.equal(after.database, 'shop');

  // Corrupt files fall back to defaults instead of throwing.
  fs.writeFileSync(path.join(dir, projectMeta.FILE), 'not json', 'utf8');
  assert.equal(projectMeta.read(dir), null);
  assert.equal(projectMeta.odooFor(dir, { name: 'legacy' }).login, 'admin');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('only dooext-marked hosts entries are removed', () => {
  const text = ['127.0.0.1 demo.local # dooext', '127.0.0.1 mine.local', '10.0.0.5 demo.local'].join('\r\n');
  const parts = hosts.partitionForRemoval('demo.local', text);
  assert.equal(parts.removed, 1, 'the marked line is dooext\'s');
  assert.equal(parts.foreign, 1, 'a hand-written entry for the same domain is reported, not deleted');
  assert.deepEqual(parts.kept, ['127.0.0.1 mine.local', '10.0.0.5 demo.local']);

  const none = hosts.partitionForRemoval('other.local', text);
  assert.equal(none.removed, 0);
  assert.equal(none.foreign, 0);
  assert.equal(none.kept.length, 3);
});

test('the elevated hosts launcher quotes a path that contains spaces', () => {
  const script = 'C:\\Users\\Some User\\AppData\\Local\\Temp\\dooext-hosts-123.ps1';
  const command = hosts.elevatedCommand(script);
  const match = /-File','(.+?)'\s*$/.exec(command);
  assert.ok(match, command);
  assert.equal(match[1], `"${script}"`, 'the -File value must arrive at Start-Process pre-quoted');
  assert.match(command, /-Verb RunAs/);
});

test('removeFolder deletes files Docker marked read-only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-fsx-'));
  const deep = path.join(dir, 'data', 'odoo', 'filestore', 'db', '0a');
  fs.mkdirSync(deep, { recursive: true });
  const locked = path.join(deep, '0a1b2c');
  fs.writeFileSync(locked, 'odoo attachment');
  fs.chmodSync(locked, 0o444); // what a container-written 0444 file looks like on Windows

  const result = await fsx.removeFolder(dir);
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(dir), false);

  // Removing an already-missing folder is a success, not an error.
  assert.equal((await fsx.removeFolder(dir)).ok, true);
});

test('generated files land where the app expects them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-proj-'));
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), compose.generate({ name: 'x', httpPort: 9100, dbPort: 5500 }));
  fs.writeFileSync(path.join(dir, 'config', 'odoo.conf'), odooConf.generate({ masterPassword: 'pw' }));
  assert.ok(fs.existsSync(path.join(dir, 'docker-compose.yml')));
  assert.equal(odooConf.getMasterPassword(fs.readFileSync(path.join(dir, 'config', 'odoo.conf'), 'utf8')), 'pw');
  fs.rmSync(dir, { recursive: true, force: true });
});
