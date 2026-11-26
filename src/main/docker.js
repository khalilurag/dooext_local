'use strict';

const { spawn } = require('child_process');
const path = require('path');

const { parsePublishedPorts } = require('./lib/ports');

/**
 * Thin wrapper around the docker CLI. Everything is async and never throws for
 * an expected failure (docker not installed, container missing): callers get a
 * result object they can show to the user.
 */

let composeCommand = null; // ['docker','compose'] or ['docker-compose']

function run(command, args, { cwd, timeoutMs = 180000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { cwd, windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error.message || error), command, args });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      resolve({ code: -1, stdout, stderr: `${stderr}\n[timed out after ${timeoutMs}ms]`, timedOut: true, command, args });
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${error.message}`, command, args });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code == null ? -1 : code, stdout, stderr, command, args });
    });
  });
}

async function detectCompose() {
  if (composeCommand) return composeCommand;
  const plugin = await run('docker', ['compose', 'version'], { timeoutMs: 30000 });
  const pluginText = `${plugin.stdout}${plugin.stderr}`;
  if (plugin.code === 0 && /Docker Compose version/i.test(pluginText)) {
    composeCommand = ['docker', 'compose'];
    return composeCommand;
  }
  const legacy = await run('docker-compose', ['version'], { timeoutMs: 30000 });
  const legacyText = `${legacy.stdout}${legacy.stderr}`;
  if (legacy.code === 0 && /docker-compose version/i.test(legacyText)) {
    composeCommand = ['docker-compose'];
    return composeCommand;
  }
  return null;
}

async function info() {
  const [version, compose] = await Promise.all([run('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 30000 }), detectCompose()]);
  const text = `${version.stdout}${version.stderr}`.trim();
  return {
    ok: version.code === 0 && !!text,
    serverVersion: version.code === 0 ? text : null,
    compose: compose ? compose.join(' ') : null,
    error: version.code === 0 ? null : text || 'Docker CLI not found',
  };
}

function composeArgs(project, args) {
  return [...(composeCommand || ['docker', 'compose']).slice(1), '-f', path.join(project.dir, 'docker-compose.yml'), ...args];
}

function composeBase(project) {
  const base = (composeCommand || ['docker', 'compose'])[0];
  return { base, args: composeArgs(project, []) };
}

async function compose(project, args, options = {}) {
  await detectCompose();
  const { base, args: prefix } = composeBase(project);
  return run(base, [...prefix, ...args], { cwd: project.dir, ...options });
}

async function up(project) {
  return compose(project, ['up', '-d'], { timeoutMs: 300000 });
}

async function stop(project) {
  return compose(project, ['stop'], { timeoutMs: 180000 });
}

async function down(project, { volumes = false } = {}) {
  return compose(project, volumes ? ['down', '-v'] : ['down'], { timeoutMs: 180000 });
}

async function restart(project) {
  const result = await compose(project, ['restart'], { timeoutMs: 240000 });
  if (result.code === 0) return result;
  // Fall back to up -d (works when the stack was never created).
  return up(project);
}

/**
 * Host ports published by *any* running container. A local bind probe cannot
 * see Docker's port proxy on Windows, so two running stacks can otherwise be
 * handed the same port and the second `up` fails with "port is already
 * allocated".
 */
async function publishedPorts() {
  const result = await run('docker', ['ps', '--format', '{{.Ports}}'], { timeoutMs: 30000 });
  if (result.code !== 0) return [];
  return parsePublishedPorts(result.stdout);
}

/** Names of running containers; null when docker is unavailable (unknown, not empty). */
async function runningContainers() {
  const result = await run('docker', ['ps', '--format', '{{.Names}}'], { timeoutMs: 30000 });
  if (result.code !== 0) return null;
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function containerState(containerName) {
  const result = await run('docker', ['inspect', '--format', '{{.State.Status}}', containerName], { timeoutMs: 30000 });
  if (result.code !== 0) return 'missing';
  const status = result.stdout.trim();
  return status || 'unknown';
}

async function status(project) {
  const [web, db] = await Promise.all([containerState(project.webContainer), containerState(project.dbContainer)]);
  return { web, db, running: web === 'running' };
}

async function logs(containerName, { tail = 300 } = {}) {
  const result = await run('docker', ['logs', '--tail', String(tail), containerName], { timeoutMs: 30000 });
  return {
    ok: result.code === 0,
    text: `${result.stdout}${result.stderr}` || (result.code === 0 ? '' : `No logs (${result.stderr.trim() || 'container not found'})`),
  };
}

async function exec(containerName, args, { timeoutMs = 600000 } = {}) {
  return run('docker', ['exec', containerName, ...args], { timeoutMs });
}

module.exports = { run, detectCompose, info, compose, up, stop, down, restart, status, containerState, publishedPorts, runningContainers, logs, exec };
