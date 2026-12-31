'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const { createInterface } = require('node:readline');

function createDisplayController({ start, idleDelay = 10000, onError = console.error } = {}) {
  const child = start ? start() : spawn(path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'capture.ps1'), '-ManageDisplay'],
  { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let pending;
  let failure;
  let closed = false;
  let idleTimer;
  let enabled = false;
  let queue = Promise.resolve();
  function fail(error) {
    if (failure) return;
    failure = error;
    clearTimeout(idleTimer);
    clearInterval(heartbeat);
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      pending = null;
    }
    onError(`Display controller failed: ${error.message}`);
    child.stdin.end();
  }
  function waitFor(expected, command) {
    return new Promise((resolve, reject) => {
      if (failure || closed) { reject(failure || new Error('Display controller is closed.')); return; }
      pending = { expected, resolve, reject, timer: setTimeout(() =>
        fail(new Error(`Timed out waiting for ${expected}.`)), 15000) };
      if (command) child.stdin.write(command + '\n');
    });
  }
  const heartbeat = setInterval(() => {
    if (!closed && !failure) child.stdin.write('PING\n');
  }, 5000);
  heartbeat.unref();
  const ready = waitFor('READY');
  // An idle server must still report a startup failure without an unhandled rejection.
  ready.catch(() => {});
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    if (!pending || line !== pending.expected) {
      fail(new Error('Unexpected display controller response.'));
      return;
    }
    clearTimeout(pending.timer);
    pending.resolve();
    pending = null;
  });
  child.stderr.on('data', (data) => process.stderr.write(data));
  child.stdin.on('error', fail);
  child.on('error', fail);
  child.on('close', (code) => {
    clearInterval(heartbeat);
    lines.close();
    if (pending || !closed || code !== 0) fail(new Error(`Display controller exited with ${code}.`));
  });
  function setEnabled(value) {
    queue = queue.then(async () => {
      await ready;
      if (failure) throw failure;
      if (enabled === value) return;
      await waitFor(value ? 'ENABLED' : 'DISABLED', value ? 'ENABLE' : 'DISABLE');
      enabled = value;
    });
    return queue;
  }
  return {
    ready,
    enable() {
      clearTimeout(idleTimer);
      return setEnabled(true);
    },
    idle() {
      clearTimeout(idleTimer);
      if (closed || failure) return;
      idleTimer = setTimeout(() => { setEnabled(false).catch(fail); }, idleDelay);
      idleTimer.unref();
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(idleTimer);
      clearInterval(heartbeat);
      child.stdin.end('QUIT\n');
    }
  };
}

module.exports = { createDisplayController };
