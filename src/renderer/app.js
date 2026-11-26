'use strict';

/**
 * Renderer. Talks to the main process only through window.dooext (preload).
 * State is intentionally small: the selected project plus the last status,
 * site and logs payloads for it.
 */

const api = window.dooext;

const state = {
  info: null,
  projects: [],
  selected: null,
  tab: 'overview',
  status: null,
  // Container names docker reports as running, for every project (not just the
  // selected one); null means "unknown" while docker is unreachable.
  runningContainers: null,
  site: null,
  logs: { which: 'web', text: '', auto: true, busy: false },
  progress: null,
  busy: new Set(),
};

const els = {
  list: document.getElementById('project-list'),
  main: document.getElementById('main'),
  modal: document.getElementById('modal-root'),
  toasts: document.getElementById('toasts'),
  rootHint: document.getElementById('root-hint'),
  newProject: document.getElementById('new-project'),
  settings: document.getElementById('settings-btn'),
  openRoot: document.getElementById('open-root'),
};

const esc = (value) =>
  String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/* ---------------- feedback ---------------- */

function toast(message, kind = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  els.toasts.append(node);
  setTimeout(() => node.remove(), kind === 'bad' ? 9000 : 5000);
}

function modal({ title, description = '', body = '', footer = '', wide = false }) {
  els.modal.hidden = false;
  els.modal.innerHTML = `
    <div class="modal-backdrop" data-close="1">
      <div class="modal" role="dialog" aria-modal="true" style="${wide ? 'width:min(720px,100%)' : ''}">
        <header><h3>${esc(title)}</h3>${description ? `<p>${description}</p>` : ''}</header>
        <div class="body">${body}</div>
        <footer>${footer}</footer>
      </div>
    </div>`;
  els.modal.querySelector('.modal-backdrop').addEventListener('click', (event) => {
    if (event.target.dataset.close === '1') closeModal();
  });
  return els.modal.querySelector('.modal');
}

function closeModal() {
  els.modal.hidden = true;
  els.modal.innerHTML = '';
}

/* ---------------- data ---------------- */

function project(name) {
  return state.projects.find((p) => p.name === name) || null;
}

function setBusy(key, value) {
  if (value) state.busy.add(key);
  else state.busy.delete(key);
  renderMain();
}

async function refreshProjects(keepSelection = true) {
  const result = await api.listProjects();
  if (!result.ok) {
    toast(result.error, 'bad');
    return;
  }
  state.projects = result.projects;
  state.info = { ...(state.info || {}), settings: result.settings };
  if (!keepSelection || !project(state.selected)) {
    state.selected = state.projects.length ? state.projects[0].name : null;
  }
  renderList();
  renderMain();
  await refreshStatus();
}

async function refreshStatus() {
  if (!state.selected || !project(state.selected)) return;
  const [result, running] = await Promise.all([api.projectStatus(state.selected), api.runningContainers()]);
  if (result.ok) state.status = result.status;
  if (running.ok) state.runningContainers = new Set(running.containers || []);
  renderList();
  repaint();
}

async function refreshSite() {
  if (!state.selected) return;
  const result = await api.projectSite(state.selected);
  if (result.ok) {
    state.site = result;
    repaint();
  }
}

async function refreshLogs() {
  if (!state.selected || state.tab !== 'logs') return;
  const result = await api.projectLogs(state.selected, state.logs.which, 300);
  if (result.ok) {
    state.logs.text = result.text;
    const pre = els.main.querySelector('pre');
    if (pre) pre.textContent = state.logs.text || '(no output)';
  }
}

/* ---------------- rendering ---------------- */

function renderList() {
  const root = state.info?.settings?.appsRoot;
  els.rootHint.textContent = root ? `Projects in ${root}` : '';
  // The line is truncated in the sidebar, so keep the full path reachable.
  els.rootHint.title = root || '';
  els.list.innerHTML = '';
  if (!state.projects.length) {
    els.list.innerHTML = '<p class="root-hint">No applications yet. Use + to create one.</p>';
    return;
  }
  state.projects.forEach((item) => {
    const isSelected = item.name === state.selected;
    // Use every running container's name, so a project that is not selected
    // still shows the truth instead of always looking stopped.
    const running = state.runningContainers ? state.runningContainers.has(item.webContainer) : null;
    const dotClass = item.hasCompose === false ? 'missing' : running === null ? 'unknown' : running ? 'running' : 'stopped';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `project-item${isSelected ? ' active' : ''}`;
    button.innerHTML = `<span class="dot ${dotClass}"></span><span class="label">${esc(item.name)}</span>`;
    button.addEventListener('click', () => select(item.name));
    els.list.append(button);
  });
}

function renderMain() {
  const current = project(state.selected);
  if (!current) {
    els.main.innerHTML = `
      <div class="empty">
        <span class="brand-mark" aria-hidden="true"></span>
        <h2>No application selected</h2>
        <p>Create an Odoo environment with the + button. dooext writes docker-compose.yml and config/odoo.conf,<br />picks free ports, adds a hosts entry and can create the Odoo database for you.</p>
      </div>`;
    return;
  }

  const status = state.status || {};
  const running = !!status.running;
  const busy = (key) => state.busy.has(key);

  els.main.innerHTML = `
    <div class="header">
      <h2>${esc(current.name)}</h2>
      <span class="status-pill ${running ? 'running' : 'stopped'}" data-live="pill">${running ? '● Running' : '○ Stopped'}</span>
      <button class="btn primary" data-act="open-site" ${busy('open-site') ? 'disabled' : ''}>${busy('open-site') ? '<span class="spinner"></span> Preparing' : 'Open Site'}</button>
      ${busy('open-site') ? `<span class="busy" data-progress>${esc(state.progress?.message || 'Preparing the database…')}</span>` : ''}
      <button class="btn icon" data-act="restart" title="Restart containers" ${busy('restart') ? 'disabled' : ''}>${busy('restart') ? '<span class="spinner"></span>' : '⟳'}</button>
      <button class="btn" data-act="start" ${running || busy('start') ? 'disabled' : ''}>${busy('start') ? '<span class="spinner"></span> Starting' : 'Start'}</button>
      <button class="btn stop" data-act="stop" ${running || busy('stop') ? 'disabled' : ''}>■ Stop</button>
      <span class="spacer"></span>
      <button class="btn" data-act="vscode">Open in VS Code</button>
      <button class="btn danger" data-act="remove" title="Delete this application">Delete</button>
    </div>

    <div class="tabs">
      ${tab('overview', 'Overview')}
      ${tab('database', 'Database')}
      ${tab('logs', 'Logs')}
    </div>

    <div id="tab-body">${renderTab(current, status)}</div>`;

  els.main.querySelectorAll('.tab').forEach((node) => node.addEventListener('click', () => selectTab(node.dataset.tab)));
  // Actions are delegated (bound once in boot): repaint() replaces the notice
  // fragment every few seconds, and per-node listeners would die with it.
  wireTabHandlers(current);
}

/**
 * Status polling must not throw away what the user is typing, so live data is
 * painted into marked fragments instead of re-rendering the whole view.
 */
function repaint() {
  if (!els.main.querySelector('[data-live="pill"]')) {
    renderMain();
    return;
  }
  const current = project(state.selected);
  if (!current) return;
  const status = state.status || {};
  const running = !!status.running;

  const pill = els.main.querySelector('[data-live="pill"]');
  pill.className = `status-pill ${running ? 'running' : 'stopped'}`;
  pill.textContent = running ? '● Running' : '○ Stopped';

  const containers = els.main.querySelector('[data-live="containers"]');
  if (containers) containers.innerHTML = containerChips(current, status);

  const databases = state.site?.databases || [];
  els.main.querySelectorAll('[data-live="databases"]').forEach((node) => {
    node.innerHTML = databaseChips(databases, !!state.site?.up);
  });

  const notices = els.main.querySelector('[data-live="notices"]');
  if (notices) notices.innerHTML = renderNotices(current);

  const start = els.main.querySelector('[data-act="start"]');
  if (start) start.disabled = running || state.busy.has('start');
  const stop = els.main.querySelector('[data-act="stop"]');
  if (stop) stop.disabled = !running || state.busy.has('stop');
}

function fieldValue(selector) {
  const node = els.main.querySelector(selector);
  return node ? node.value.trim() : '';
}

function tab(id, label) {
  return `<button class="tab${state.tab === id ? ' active' : ''}" data-tab="${id}" type="button">${label}</button>`;
}

function renderTab(current, status) {
  if (state.tab === 'database') return renderDatabaseTab(current);
  if (state.tab === 'logs') return renderLogsTab(current);
  return renderOverviewTab(current, status);
}

function renderNotices(current) {
  const blocks = [];

  if (state.info && state.info.docker && !state.info.docker.ok) {
    blocks.push(`
      <div class="notice bad">
        <h3>Docker is not available</h3>
        <p>${esc(state.info.docker.error || 'Docker Desktop is not running.')} Start Docker Desktop, then press ⟳.</p>
        <div class="actions"><button class="btn" data-act="recheck-docker">Check again</button></div>
      </div>`);
  }

  if (current.platformBroken || current.missingHttpInterface) {
    blocks.push(`
      <div class="notice warn">
        <h3>This project was created by DevOdoo and needs a repair</h3>
        <p>${current.platformBroken ? 'It pins <code>platform: windows/amd64</code>, so the Linux odoo/postgres images refuse to start. ' : ''}${current.missingHttpInterface ? 'Its <code>odoo.conf</code> has no <code>http_interface=0.0.0.0</code>, so Odoo 19+ binds to 127.0.0.1 inside the container and the site is unreachable. ' : ''}Repair rewrites those two values (the rest of the files are untouched).</p>
        <div class="actions"><button class="btn primary" data-act="repair">Repair project</button></div>
      </div>`);
  }

  if (state.site && state.site.up && (state.site.databases || []).length === 0) {
    blocks.push(`
      <div class="notice">
        <h3>No Odoo database in this instance yet</h3>
        <p>Odoo answers on this port but has nothing to sign in to, so the site shows its "create your first database" form. dooext can create it for you with the master password from <code>config/odoo.conf</code>.</p>
        <div class="actions">
          <button class="btn primary" data-act="create-db">Create database</button>
          <button class="btn" data-act="open-site">Open Site</button>
        </div>
      </div>`);
  }

  if (!blocks.length && state.site && !state.site.up && state.status && state.status.running) {
    blocks.push(`
      <div class="notice warn">
        <h3>Odoo is still starting</h3>
        <p>The container is running but the web service has not answered yet. This is normal for the first start of a new project (it loads images and initialises PostgreSQL).</p>
        <div class="actions"><button class="btn" data-act="recheck-site">Check again</button></div>
      </div>`);
  }

  return blocks.join('');
}

function renderOverviewTab(current, status) {
  const databases = state.site?.databases || [];
  const hostsChip = current.hostsEntry
    ? '<span class="chip ok">hosts entry present</span>'
    : '<span class="chip warn">no hosts entry</span><button class="btn" data-act="add-hosts">Add hosts entry</button>';

  return `
    <div data-live="notices">${renderNotices(current)}</div>
    <div class="rows">
      <div class="label">Site Domain</div>
      <div class="value"><span class="text mono">${esc(current.domain)}</span>${copyBtn(current.domain)}${hostsChip}</div>

      <div class="label">Odoo Version</div>
      <div class="value"><span class="text mono">${esc(current.odooImage || '—')}</span></div>

      <div class="label">Master password</div>
      <div class="value"><span class="text mono">${esc(current.masterPassword || '—')}</span>${current.masterPassword ? copyBtn(current.masterPassword) : ''}</div>

      <div class="label">Odoo login</div>
      <div class="value"><span class="text mono">${esc(current.odoo?.login || 'admin')}</span>${copyBtn(current.odoo?.login || 'admin')}<span class="chip">what the site asks for</span></div>

      <div class="label">Odoo password</div>
      <div class="value"><span class="text mono">${esc(current.odoo?.password || 'admin')}</span>${copyBtn(current.odoo?.password || 'admin')}</div>

      <div class="label">Database</div>
      <div class="value" data-live="databases">${databaseChips(databases, !!state.site?.up)}</div>

      <div class="label">Ports</div>
      <div class="value"><span class="text mono">web ${esc(current.httpPort ?? '—')} · postgres ${esc(current.dbPort ?? '—')}</span></div>

      <div class="label">Containers</div>
      <div class="value" data-live="containers">${containerChips(current, status)}</div>

      <div class="label">Created at</div>
      <div class="value"><span class="text">${esc(new Date(current.createdAt).toLocaleString())}</span></div>

      <div class="label">Plugin Folder</div>
      <div class="value"><button class="btn" data-act="open-addons">Open Folder</button><span class="text mono">${esc(current.dir)}\\addons</span></div>

      <div class="label">App Location</div>
      <div class="value"><button class="btn" data-act="open-location">Open Location</button><span class="text mono">${esc(current.dir)}</span></div>

      <div class="label">CLI</div>
      <div class="value"><button class="btn" data-act="open-shell">Open Shell</button></div>

      <div class="label">Export application</div>
      <div class="value"><button class="btn" data-act="export">Export zip</button></div>
    </div>`;
}

function renderDatabaseTab(current) {
  const creds = current.dbCredentials;
  const odoo = current.odoo || {};
  const login = odoo.login || 'admin';
  const password = odoo.password || 'admin';
  const siteBase = current.siteUrl || current.localUrl || '';
  return `
    <h3>Odoo sign-in</h3>
    <p class="busy" style="max-width:640px;line-height:1.55">This is the account dooext created <em>inside Odoo</em> — the one the site asks for. The PostgreSQL user further down is a different thing and cannot sign in to Odoo.</p>
    <div class="rows">
      <div class="label">Login</div>
      <div class="value"><span class="text mono">${esc(login)}</span>${copyBtn(login)}</div>

      <div class="label">Password</div>
      <div class="value"><span class="text mono">${esc(password)}</span>${copyBtn(password)}<span class="chip">initial — change it in Odoo</span></div>

      <div class="label">Odoo databases</div>
      <div class="value" data-live="databases">${databaseChips(state.site?.databases || [], !!state.site?.up)}</div>

      <div class="label">Sign-in page</div>
      <div class="value">${siteBase ? `<span class="text mono">${esc(siteBase)}/web/login</span>${copyBtn(`${siteBase}/web/login`)}<button class="btn" data-act="open-site">Open Site</button>` : '<span class="text">—</span>'}</div>

      <div class="label">CLI</div>
      <div class="value"><button class="btn" data-act="open-shell">Open Shell</button><button class="btn" data-act="recheck-site">Refresh</button></div>
    </div>

    <h3 style="margin-top:28px">PostgreSQL</h3>
    <p class="busy" style="max-width:640px;line-height:1.55">The database server behind Odoo, for psql/DBeaver/pgAdmin. Odoo itself created the database listed above with these credentials.</p>
    <div class="rows">
      <div class="label">Image</div>
      <div class="value"><span class="text mono">${esc(current.dbImage || 'postgres:latest')}</span></div>

      <div class="label">Username</div>
      <div class="value"><span class="text mono">${esc(creds.username)}</span>${copyBtn(creds.username)}</div>

      <div class="label">Password</div>
      <div class="value"><span class="text mono">${esc(creds.password)}</span>${copyBtn(creds.password)}</div>

      <div class="label">Host</div>
      <div class="value"><span class="text mono">${esc(creds.host)}</span>${copyBtn(creds.host)}</div>

      <div class="label">Port</div>
      <div class="value"><span class="text mono">${esc(creds.port ?? '—')}</span>${copyBtn(creds.port)}</div>

      <div class="label">Connection string</div>
      <div class="value"><span class="text mono">${esc(creds.dsn)}</span>${copyBtn(creds.dsn)}</div>
    </div>

    <h3 style="margin-top:28px">Create the Odoo database</h3>
    <p class="busy" style="max-width:640px;line-height:1.55">Same form Odoo shows on the site, but filled in from this project — the master password comes from <code>config/odoo.conf</code>. dooext does this automatically when you create a project; use it here to add a database to an imported project or to reinstall a dropped one.</p>
    <div class="form-grid" style="max-width:640px">
      <div class="field"><label for="db-name">Database name</label><input id="db-name" value="${esc(odoo.database || current.name)}" /></div>
      <div class="field"><label for="db-login">Admin email / login</label><input id="db-login" value="${esc(login)}" /></div>
      <div class="field"><label for="db-password">Admin password</label><input id="db-password" type="text" value="${esc(password)}" /><span class="hint">Change it after signing in.</span></div>
      <div class="field"><label for="db-country">Country</label><select id="db-country">${countryOptions(odoo.countryCode || 'US')}</select><span class="hint">Required by Odoo.</span></div>
    </div>
    <label class="checkbox"><input type="checkbox" id="db-demo" /> Install demo data (products, customers, sample records)</label>
    <div style="display:flex;gap:10px;align-items:center;margin:6px 0 40px">
      <button class="btn primary" data-act="submit-db" ${state.busy.has('create-db') ? 'disabled' : ''}>${state.busy.has('create-db') ? '<span class="spinner"></span> Creating… (this takes 30-90s)' : 'Create database'}</button>
      <span class="busy" id="db-status"></span>
    </div>`;
}

function countryOptions(selected = 'US') {
  const countries = state.info?.versions?.countries || [];
  return countries.map((c) => `<option value="${esc(c.code)}"${c.code === selected ? ' selected' : ''}>${esc(c.label)} (${esc(c.code)})</option>`).join('');
}

function renderLogsTab(current) {
  return `
    <div class="logs-bar">
      <select id="logs-which">
        <option value="web"${state.logs.which === 'web' ? ' selected' : ''}>web (${esc(current.webContainer)})</option>
        <option value="db"${state.logs.which === 'db' ? ' selected' : ''}>db (${esc(current.dbContainer)})</option>
      </select>
      <label class="checkbox" style="margin:0"><input type="checkbox" id="logs-auto" ${state.logs.auto ? 'checked' : ''} /> Auto refresh</label>
      <button class="btn" data-act="reload-logs">Reload</button>
      <span class="busy">${esc((state.logs.text || '').split('\n').length ? `${(state.logs.text || '').split('\n').length} lines` : '')}</span>
    </div>
    <div class="logs"><pre>${esc(state.logs.text || '(no output)')}</pre></div>`;
}

function databaseChips(databases, up = true) {
  if (databases && databases.length) return databases.map((name) => `<span class="chip ok">${esc(name)}</span>`).join(' ');
  return up ? '<span class="chip warn">none yet</span>' : '<span class="chip">not reachable</span>';
}

function containerChips(current, status = {}) {
  const chip = (name, state) => `<span class="chip ${state === 'running' ? 'ok' : ''}">${esc(name)}: ${esc(state || 'unknown')}</span>`;
  return chip(current.webContainer, status.web) + chip(current.dbContainer, status.db);
}

function copyBtn(text) {
  return `<button class="copy" data-copy="${esc(text)}" title="Copy">Copy</button>`;
}

function wireTabHandlers(current) {
  els.main.querySelectorAll('[data-copy]').forEach((node) =>
    node.addEventListener('click', async () => {
      await api.copy(node.dataset.copy);
      toast('Copied to clipboard');
    }),
  );

  if (state.tab === 'logs') {
    els.main.querySelector('#logs-which')?.addEventListener('change', (event) => {
      state.logs.which = event.target.value;
      state.logs.text = '';
      renderMain();
      refreshLogs();
    });
    els.main.querySelector('#logs-auto')?.addEventListener('change', (event) => {
      state.logs.auto = event.target.checked;
    });
    if (!state.logs.text) refreshLogs();
    if (!current) return;
  }
}

/* ---------------- actions ---------------- */

async function select(name) {
  if (state.selected === name) return;
  state.selected = name;
  state.status = null;
  state.site = null;
  state.logs.text = '';
  state.tab = state.tab === 'logs' ? 'overview' : state.tab;
  renderList();
  renderMain();
  await refreshStatus();
  await refreshSite();
}

function selectTab(id) {
  state.tab = id;
  state.logs.text = id === 'logs' ? '' : state.logs.text;
  renderMain();
  if (id !== 'logs') refreshSite();
}

async function onAction(action) {
  const current = project(state.selected);
  if (!current) return;

  switch (action) {
    case 'open-site': {
      if (state.busy.has('open-site')) return undefined;
      // Creating the database takes 30-90 s on a fresh project, so the button
      // has to say what is happening instead of looking frozen.
      state.busy.add('open-site');
      renderMain();
      const result = await api.openSite(current.name);
      state.busy.delete('open-site');
      if (!result.ok) {
        state.progress = null;
        renderMain();
        return toast(result.error, 'bad');
      }
      state.progress = null;
      state.site = { ...(state.site || {}), ...result, databases: result.databases || [] };
      if (result.created) toast(`Created the Odoo database "${result.databases[0]}". Sign in as ${result.odoo.login} / ${result.odoo.password}.`, 'ok');
      else if (result.error) toast(`Opened the site, but creating a database failed: ${result.error}`, 'warn');
      else if (result.warning) toast(result.warning, 'warn');
      else if (!result.databases.length) toast('Opened the site. Odoo has no database yet, so it shows its first-run form.', 'warn');
      else if (!result.up) toast('Opened the site. Odoo is not answering yet, so the page may be empty.', 'warn');
      else toast(`Opened ${result.url} — sign in as ${result.odoo?.login || 'admin'}.`);
      await refreshProjects();
      return undefined;
    }

    case 'start':
      setBusy('start', true);
      await run(api.startProject(current.name), 'Containers started.');
      setBusy('start', false);
      await refreshStatus();
      return refreshSite();

    case 'stop':
      setBusy('stop', true);
      await run(api.stopProject(current.name), 'Containers stopped.');
      setBusy('stop', false);
      return refreshStatus();

    case 'restart':
      setBusy('restart', true);
      await run(api.restartProject(current.name), 'Containers restarted.');
      setBusy('restart', false);
      await refreshStatus();
      return refreshSite();

    case 'repair': {
      const result = await api.repairProject(current.name);
      if (!result.ok) return toast(result.error, 'bad');
      toast(result.changes.length ? `Repaired: ${result.changes.join('; ')}` : 'Nothing to repair.', 'ok');
      return refreshProjects();
    }

    case 'add-hosts': {
      const result = await api.addHostsEntry(current.name);
      if (result.ok) toast(result.already ? 'Hosts entry already present.' : `Added ${current.domain} to the hosts file.`, 'ok');
      else if (result.needsElevation) toast('Approve the Windows administrator prompt, then press ⟳.', 'warn');
      else toast(result.error, 'bad');
      return refreshProjects();
    }

    case 'reload-logs':
      return refreshLogs();

    case 'create-db':
      state.tab = 'database';
      return renderMain();

    case 'submit-db': {
      const button = els.main.querySelector('[data-act="submit-db"]');
      const progress = els.main.querySelector('#db-status');
      const body = {
        name: current.name,
        database: fieldValue('#db-name'),
        login: fieldValue('#db-login'),
        password: fieldValue('#db-password'),
        countryCode: fieldValue('#db-country'),
        demo: els.main.querySelector('#db-demo')?.checked || false,
      };
      if (!body.database || !body.login || !body.password) return toast('Database name, login and password are required.', 'bad');

      button.disabled = true;
      button.innerHTML = '<span class="spinner"></span> Creating… (30-90s)';
      if (progress) progress.textContent = 'Odoo is installing its base modules. Keep dooext open.';

      const result = await api.createDatabase(body);
      if (!result.ok) {
        button.disabled = false;
        button.textContent = 'Create database';
        if (progress) progress.textContent = '';
        return toast(result.error, 'bad');
      }
      toast(`Database "${result.database}" created. Sign in at ${current.siteUrl || current.localUrl}/web/login`, 'ok');
      state.tab = 'overview';
      await refreshSite();
      return renderMain();
    }

    case 'recheck-site':
      await refreshSite();
      if (state.site && !state.site.up) toast('Still no answer from Odoo.', 'warn');
      return undefined;

    case 'recheck-docker': {
      const result = await api.dockerInfo();
      if (result.ok) state.info = { ...(state.info || {}), docker: result.docker };
      return renderMain();
    }

    case 'export': {
      const result = await api.exportProject(current.name);
      if (!result.ok) return toast(result.error, 'bad');
      if (result.canceled) return undefined;
      toast(`Exported to ${result.path}`, 'ok');
      return undefined;
    }

    case 'open-addons':
    case 'open-location':
    case 'open-shell':
    case 'vscode': {
      const kind = action === 'vscode' ? 'vscode' : action.replace('open-', '');
      const result = await api.openPath(current.name, kind);
      if (!result.ok) toast(result.error, 'bad');
      return undefined;
    }

    case 'remove':
      return confirmRemove(current);

    default:
      return undefined;
  }
}

async function run(promise, successMessage, progressMessage) {
  const result = await promise;
  if (!result) return null;
  if (result.ok === false) {
    const detail = result.error || (result.log || '').trim().split('\n').slice(-3).join(' ');
    toast(detail || 'The operation failed.', 'bad');
    return result;
  }
  if (successMessage) toast(`${successMessage}${result.up === false ? ' (Odoo has not answered yet)' : ''}`, result.up === false ? 'warn' : 'ok');
  else if (progressMessage) toast(progressMessage);
  return result;
}

function confirmRemove(current) {
  modal({
    title: `Delete ${current.name}?`,
    description: `Runs <code>docker compose down -v</code> (removes the containers and its PostgreSQL data), deletes the project folder and removes the hosts entry.`,
    body: `<label class="checkbox"><input type="checkbox" id="keep-files" /> Keep the project folder on disk</label>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-remove">Delete</button>`,
  });
  document.querySelector('.modal footer [data-close]').addEventListener('click', closeModal);
  document.getElementById('do-remove').addEventListener('click', async () => {
    const keepFiles = document.getElementById('keep-files').checked;
    closeModal();
    const result = await api.removeProject(current.name, keepFiles);
    if (!result.ok) return toast(result.error, 'bad');
    toast(result.warnings.length ? `Deleted with warnings: ${result.warnings.join('; ')}` : 'Application deleted.', result.warnings.length ? 'warn' : 'ok');
    state.selected = null;
    state.status = null;
    state.site = null;
    return refreshProjects(false);
  });
}

function newProjectModal() {
  const versions = state.info?.versions || { odoo: ['odoo:latest'], db: ['postgres:latest'] };
  const options = (list) => list.map((image) => `<option value="${esc(image)}">${esc(image)}</option>`).join('');
  modal({
    title: 'New application',
    description: 'Creates a folder with docker-compose.yml, config/odoo.conf, addons/ and data/, picks free ports and adds a hosts entry.',
    body: `
      <div class="field">
        <label for="new-name">Name</label>
        <input id="new-name" placeholder="myproject" autocomplete="off" />
        <span class="hint">Lowercase letters, digits, "-" and "_". Also the container name and the domain &lt;name&gt;.local.</span>
      </div>
      <div class="form-grid">
        <div class="field"><label for="new-odoo">Odoo image</label><select id="new-odoo">${options(versions.odoo)}</select></div>
        <div class="field"><label for="new-db">PostgreSQL image</label><select id="new-db">${options(versions.db)}</select></div>
      </div>

      <h4 style="margin:20px 0 6px">Odoo database</h4>
      <p class="hint" style="margin:0 0 12px;max-width:560px">dooext starts the stack and installs this database for you, so "Open Site" lands on a login page. These are the credentials you sign in with. Country is required by Odoo.</p>
      <div class="form-grid">
        <div class="field"><label for="new-login">Admin login</label><input id="new-login" value="admin" autocomplete="off" /></div>
        <div class="field"><label for="new-password">Admin password</label><input id="new-password" type="text" value="admin" autocomplete="off" /></div>
        <div class="field"><label for="new-country">Country</label><select id="new-country">${countryOptions()}</select></div>
        <div class="field"><label for="new-dbname">Database name</label><input id="new-dbname" placeholder="same as the project name" autocomplete="off" /></div>
      </div>
      <label class="checkbox"><input type="checkbox" id="new-start" checked /> Start it and create the database now (1-2 min the first time)</label>
      <span class="hint" id="new-progress" data-progress></span>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="do-create">Create</button>`,
  });
  const input = document.getElementById('new-name');
  input.focus();
  document.querySelector('.modal footer [data-close]').addEventListener('click', closeModal);
  const submit = async () => {
    const button = document.getElementById('do-create');
    const progress = document.getElementById('new-progress');
    const name = input.value.trim();
    const odooLogin = document.getElementById('new-login').value.trim() || 'admin';
    const odooPassword = document.getElementById('new-password').value || 'admin';
    const countryCode = document.getElementById('new-country').value;
    const start = document.getElementById('new-start').checked;
    if (button.disabled) return undefined;

    button.disabled = true;
    button.innerHTML = `<span class="spinner"></span> ${start ? 'Creating and starting…' : 'Creating…'}`;
    if (progress && start) progress.textContent = 'Starting the containers…';

    const result = await api.createProject({
      name,
      odooImage: document.getElementById('new-odoo').value,
      dbImage: document.getElementById('new-db').value,
      odooLogin,
      odooPassword,
      countryCode,
      odooDatabase: document.getElementById('new-dbname').value.trim() || undefined,
      start,
    });
    if (!result.ok) {
      button.disabled = false;
      button.textContent = 'Create';
      if (progress) progress.textContent = '';
      return toast(result.error, 'bad');
    }
    closeModal();
    state.selected = result.project.name;
    state.tab = 'overview';
    state.progress = null;
    toast(`Created ${result.project.name} on port ${result.project.httpPort}.`, 'ok');
    if (result.provision && result.provision.ok) {
      toast(`Database "${result.provision.database}" is ready — sign in as ${odooLogin} / ${odooPassword}.`, 'ok');
    } else if (result.provision && result.provision.error) {
      toast(`Project created, but the Odoo database could not be set up: ${result.provision.error} Use the Database tab to retry.`, 'warn');
    }
    (result.notes || []).forEach((note) => toast(note, 'info'));
    await refreshProjects();
    await refreshSite();
    return undefined;
  };
  document.getElementById('do-create').addEventListener('click', submit);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') submit();
  });
}

function settingsModal() {
  const settings = state.info?.settings || {};
  const docker = state.info?.docker || {};
  modal({
    title: 'Settings',
    description: 'dooext reads any folder of docker-compose projects, so it can adopt an existing DevOdoo setup.',
    body: `
      <div class="rows" style="grid-template-columns:150px minmax(0,1fr)">
        <div class="label">Projects folder</div>
        <div class="value"><span class="text mono">${esc(settings.appsRoot || '')}</span><button class="copy" id="change-root">Change…</button></div>
        <div class="label">Settings file</div>
        <div class="value"><span class="text mono">${esc(settings.configPath || '')}</span></div>
        <div class="label">Docker</div>
        <div class="value"><span class="chip ${docker.ok ? 'ok' : 'bad'}">${esc(docker.ok ? `server ${docker.serverVersion}` : docker.error || 'unavailable')}</span><span class="chip">${esc(docker.compose || 'compose not found')}</span></div>
      </div>`,
    footer: `<button class="btn primary" data-close>Close</button>`,
  });
  document.querySelector('.modal footer [data-close]').addEventListener('click', closeModal);
  document.getElementById('change-root').addEventListener('click', async () => {
    const result = await api.chooseAppsRoot();
    if (result.canceled) return undefined;
    if (!result.ok) return toast(result.error, 'bad');
    closeModal();
    state.info = { ...(state.info || {}), settings: { ...settings, ...result.settings } };
    return refreshProjects(false);
  });
}

/* ---------------- boot ---------------- */

async function boot() {
  const info = await api.info();
  if (!info.ok) {
    toast(info.error, 'bad');
    return;
  }
  state.info = info;
  els.newProject.addEventListener('click', newProjectModal);
  els.settings.addEventListener('click', settingsModal);
  els.main.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-act]');
    if (!trigger || trigger.disabled) return;
    onAction(trigger.dataset.act);
  });
  els.openRoot.addEventListener('click', async () => {
    // shell.openPath is the supported way to open a folder; a file:// URL is a
    // browser-style request and can be ignored by the shell.
    const result = await api.openRoot();
    if (!result.ok) toast(result.error, 'bad');
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !els.modal.hidden) closeModal();
  });
  api.onMenu((target) => {
    if (target === 'settings') settingsModal();
  });

  // Long operations (starting a stack, installing Odoo's base modules) report
  // what they are doing; paint it into whichever progress slot is on screen.
  api.onProgress((payload) => {
    state.progress = payload;
    document.querySelectorAll('[data-progress]').forEach((node) => {
      node.textContent = payload.message || '';
    });
  });

  await refreshProjects(false);
  await refreshSite();

  // Light polling: container state every tick, site/database state every third
  // tick, logs only while that tab is open. Skipped while a dialog is open.
  let tick = 0;
  setInterval(async () => {
    if (state.busy.size || !els.modal.hidden) return;
    tick += 1;
    await refreshStatus();
    if (tick % 3 === 0) await refreshSite();
    if (state.tab === 'logs' && state.logs.auto) await refreshLogs();
  }, 5000);
}

boot();
