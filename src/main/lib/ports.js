'use strict';

const net = require('net');

const INTERNAL_HTTP = 8069; // odoo web port inside the container
const INTERNAL_DB = 5432; // postgres port inside the container

/** Pull the host-side port out of a compose file for one container port. */
function hostPortFor(composeText, containerPort) {
  const re = new RegExp(`(?:^|[\\s'"-])(\\d{2,5}):${containerPort}(?:['"\\s]|$)`, 'm');
  const m = re.exec(String(composeText || ''));
  return m ? Number(m[1]) : null;
}

function readHostPorts(composeText) {
  return {
    http: hostPortFor(composeText, INTERNAL_HTTP),
    db: hostPortFor(composeText, INTERNAL_DB),
  };
}

/** First port in [start, end] that is neither claimed nor in use locally. */
/**
 * Host ports published by running containers, parsed from
 * `docker ps --format '{{.Ports}}'` output such as
 * `0.0.0.0:9000->8069/tcp, [::]:9000->8069/tcp`.
 */
function parsePublishedPorts(text) {
  const found = new Set();
  const matches = String(text || '').matchAll(/(?:^|[,\s])(?:[\d.]+|\[::\]|:::)?:(\d{2,5})->/g);
  for (const match of matches) found.add(Number(match[1]));
  return [...found];
}

function pickFreePort({ claimed = [], start, end, isFree }) {
  for (let port = start; port <= end; port += 1) {
    if (!claimed.includes(port) && (isFree ? isFree(port) : true)) return port;
  }
  return null;
}

function probeFree(port, host = '0.0.0.0') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen({ port, host, exclusive: true });
  });
}

async function pickFreePortAsync({ claimed, start, end }) {
  for (let port = start; port <= end; port += 1) {
    if (claimed.includes(port)) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await probeFree(port)) return port;
  }
  return null;
}

module.exports = {
  INTERNAL_HTTP,
  INTERNAL_DB,
  hostPortFor,
  readHostPorts,
  parsePublishedPorts,
  pickFreePort,
  pickFreePortAsync,
  probeFree,
};
