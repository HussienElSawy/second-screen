'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const vm = require('node:vm');
const { createServer, tlsCredentialsForAddress, accessCodeForToken } = require('./server');
const { createDisplayController } = require('./display-controller');

const token = 'a'.repeat(48);
const loopback = [127, 0, 0, 1].join('.');
const otherLoopback = [127, 0, 0, 2].join('.');
const exampleHost = [192, 0, 2, 1].join('.');
const otherExampleHost = [192, 0, 2, 2].join('.');
const invalidHost = [999, 0, 0, 1].join('.');

async function listen(server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return server.address().port;
}

function request(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: loopback, port, path }, resolve).on('error', reject);
  });
}

test('only the configured client and secret URL can access the page', async (t) => {
  const server = createServer({ clientAddress: loopback, token });
  t.after(() => server.close());
  const port = await listen(server);
  const denied = await request(port, '/not-the-token/');
  assert.equal(denied.statusCode, 404);
  denied.resume();
  const allowed = await request(port, `/${token}/`);
  assert.equal(allowed.statusCode, 200);
  allowed.resume();
  const premature = await request(port, `/${token}/ready`);
  assert.equal(premature.statusCode, 409);
  premature.resume();
  const idleHealth = await request(port, `/${token}/health`);
  assert.equal(idleHealth.statusCode, 409);
  idleHealth.resume();

  const other = createServer({ clientAddress: exampleHost, token });
  t.after(() => other.close());
  const otherPort = await listen(other);
  const wrongClient = await request(otherPort, `/${token}/`);
  assert.equal(wrongClient.statusCode, 404);
  wrongClient.resume();
});

test('short codes resolve to the private viewer and persist across restarts without expiry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const code = accessCodeForToken(token);
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  const server = createServer({ clientAddress: loopback, token });
  t.after(() => server.close());
  const port = await listen(server);
  const paired = await request(port, `/pair/${code.toLowerCase()}/`);
  assert.equal(paired.statusCode, 303);
  assert.equal(paired.headers.location, `/${token}/`);
  assert.equal(paired.headers['cache-control'], 'no-store');
  paired.resume();
  const withoutSlash = await request(port, `/pair/${code}`);
  assert.equal(withoutSlash.statusCode, 303);
  assert.equal(withoutSlash.headers.location, `/${token}/`);
  withoutSlash.resume();
  const viewer = await request(port, paired.headers.location);
  assert.equal(viewer.statusCode, 200);
  viewer.resume();
  await new Promise((resolve) => server.close(resolve));

  t.mock.timers.tick(365 * 24 * 60 * 60 * 1000);
  const restarted = createServer({ clientAddress: loopback, token });
  t.after(() => restarted.close());
  const restartedPort = await listen(restarted);
  const reused = await request(restartedPort, `/pair/${code}/`);
  assert.equal(reused.statusCode, 303);
  reused.resume();

  const other = createServer({ clientAddress: exampleHost, token });
  t.after(() => other.close());
  const otherPort = await listen(other);
  const denied = await request(otherPort, `/pair/${code}/`);
  assert.equal(denied.statusCode, 404);
  assert.equal(denied.headers.location, undefined);
  denied.resume();
});

test('incorrect pairing codes are limited without expiring the code or blocking saved secret URLs', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const server = createServer({ clientAddress: loopback, token });
  t.after(() => server.close());
  const port = await listen(server);
  const code = accessCodeForToken(token);
  const incorrect = (code[0] === 'A' ? 'B' : 'A') + code.slice(1);
  for (const value of ['invalid', '00000000', 'IIIIIIII', incorrect, incorrect]) {
    const denied = await request(port, `/pair/${value}/`);
    assert.equal(denied.statusCode, 404);
    assert.equal(denied.headers.location, undefined);
    const chunks = [];
    for await (const chunk of denied) chunks.push(chunk);
    assert.match(Buffer.concat(chunks).toString(), /second-screen-change-connection/);
  }
  const limited = await request(port, `/pair/${code}/`);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['retry-after'], '60');
  limited.resume();
  const saved = await request(port, `/${token}/`);
  assert.equal(saved.statusCode, 200);
  saved.resume();
  t.mock.timers.tick(60000);
  const retry = await request(port, `/pair/${code}/`);
  assert.equal(retry.statusCode, 303);
  retry.resume();
});

test('a new connection link replaces stale saved details without overriding later edits', () => {
  const page = fs.readFileSync(path.join(__dirname, 'app.html'), 'utf8');
  const elements = {
    connection: {}, host: {}, port: {}, token: {}, protocol: {}, notice: {}, message: {},
    welcome: { style: {} }, viewer: { style: {} }, detailsButton: {},
    connectionDetails: { style: {} }, saveWarning: { style: {} }
  };
  const saved = new Map([
    ['secondScreenHost', otherExampleHost], ['secondScreenPort', '1234'],
    ['secondScreenToken', 'ABCDEFGH'], ['secondScreenProtocol', 'http:']
  ]);
  const code = accessCodeForToken(token);
  const browser = {
    location: { hostname: exampleHost, port: '8766', protocol: 'https:', hash: `#${code}` },
    document: { getElementById: (id) => elements[id] },
    window: { localStorage: { getItem: (key) => saved.get(key),
      setItem: (key, value) => saved.set(key, value) }, addEventListener() {} }
  };
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(script, browser);
  assert.equal(elements.token.value, code);
  assert.equal(elements.host.value, exampleHost);
  assert.equal(elements.port.value, '8766');
  assert.equal(elements.protocol.value, 'https:');
  elements.token.value = 'ABCDEFGH';
  elements.connection.onsubmit({ preventDefault() {} });
  vm.runInNewContext(script, browser);
  assert.equal(elements.token.value, 'ABCDEFGH');
});

test('connection app validates and remembers connection details', async (t) => {
  const server = createServer({ clientAddress: loopback, token });
  t.after(() => server.close());
  const serverPort = await listen(server);
  const response = await request(serverPort, '/app/');
  assert.equal(response.statusCode, 200);
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  const page = Buffer.concat(chunks).toString('utf8');
  assert.doesNotMatch(page, new RegExp(token));
  assert.match(page, /manifest="\/app\/manifest.appcache"/);
  const manifest = await request(serverPort, '/app/manifest.appcache');
  assert.match(manifest.headers['content-type'], /^text\/cache-manifest/);
  const manifestChunks = [];
  for await (const chunk of manifest) manifestChunks.push(chunk);
  assert.match(Buffer.concat(manifestChunks).toString('utf8'), /NETWORK:\n\*/);

  const elements = {
    connection: {}, host: {}, port: {}, token: {}, protocol: {}, notice: {}, message: {},
    welcome: { style: {} }, viewer: { style: {}, contentWindow: {}, removeAttribute() { this.src = ''; } },
    detailsButton: {}, connectionDetails: { style: { display: 'none' } },
    saveWarning: { style: {} }
  };
  const saved = new Map();
  let onMessage;
  const location = { hostname: exampleHost, port: '8766', protocol: 'http:', hash: `#${token}` };
  const browser = {
    location,
    document: { getElementById: (id) => elements[id] },
    window: { localStorage: { getItem: (key) => saved.get(key),
      setItem: (key, value) => saved.set(key, value), removeItem: (key) => saved.delete(key) },
      addEventListener: (name, callback) => { if (name === 'message') onMessage = callback; } }
  };
  vm.runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], browser);
  assert.equal(elements.token.value, token);
  assert.equal(elements.connectionDetails.style.display, 'none');
  elements.detailsButton.onclick();
  assert.equal(elements.connectionDetails.style.display, 'block');
  const submit = () => elements.connection.onsubmit({ preventDefault() {} });
  elements.host.value = invalidHost;
  submit();
  assert.match(elements.message.textContent, /valid IPv4/);
  assert.equal(elements.viewer.src, undefined);
  elements.host.value = otherExampleHost;
  elements.port.value = '65536';
  submit();
  assert.match(elements.message.textContent, /valid IPv4/);
  elements.port.value = '8766';
  submit();
  assert.equal(elements.viewer.src, `http://${otherExampleHost}:8766/${token}/`);
  assert.equal(saved.get('secondScreenHost'), otherExampleHost);
  assert.equal(saved.get('secondScreenToken'), token);
  onMessage({ source: {}, origin: `http://${otherExampleHost}:8766`, data: 'second-screen-change-connection' });
  onMessage({ source: elements.viewer.contentWindow, origin: 'http://evil.invalid',
    data: 'second-screen-change-connection' });
  assert.notEqual(elements.viewer.src, '');
  onMessage({ source: elements.viewer.contentWindow, origin: `http://${otherExampleHost}:8766`,
    data: 'second-screen-change-connection' });
  assert.equal(elements.viewer.src, '');
  assert.equal(elements.welcome.style.display, 'block');
  assert.equal(elements.connectionDetails.style.display, 'block');
  elements.port.value = '080';
  submit();
  assert.equal(elements.viewer.src, `http://${otherExampleHost}/${token}/`);
  onMessage({ source: elements.viewer.contentWindow, origin: `http://${otherExampleHost}`,
    data: 'second-screen-change-connection' });
  assert.equal(elements.viewer.src, '');
  elements.port.value = '8766';
  saved.set('secondScreenPort', '8766');
  saved.set('secondScreenToken', 'b'.repeat(48));
  vm.runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], browser);
  assert.equal(elements.token.value, 'b'.repeat(48));
  location.protocol = 'https:';
  submit();
  assert.match(elements.message.textContent, /HTTPS app/);
  assert.equal(elements.viewer.src, '');
  location.protocol = 'http:';
  browser.window.localStorage.setItem = () => { throw new Error('storage blocked'); };
  submit();
  assert.match(elements.saveWarning.textContent, /could not be saved/);
  assert.equal(elements.saveWarning.style.display, 'block');
  assert.equal(elements.viewer.src, `http://${otherExampleHost}:8766/${'b'.repeat(48)}/`);
  browser.window.localStorage.setItem = (key, value) => saved.set(key, value);
  const shortCode = accessCodeForToken(token);
  elements.token.value = shortCode.slice(0, -1);
  submit();
  assert.match(elements.message.textContent, /8-character access code/);
  elements.token.value = '  ' + shortCode.toLowerCase() + '  ';
  submit();
  assert.equal(elements.viewer.src, `http://${otherExampleHost}:8766/pair/${shortCode}/`);
  assert.equal(saved.get('secondScreenToken'), shortCode);
  saved.delete('secondScreenToken');
  location.hash = '#' + shortCode;
  vm.runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], browser);
  assert.equal(elements.token.value, shortCode);
  submit();
  assert.equal(elements.viewer.src, `http://${exampleHost}:8766/pair/${shortCode}/`);
  onMessage({ source: elements.viewer.contentWindow, origin: `http://${exampleHost}:8766`,
    data: 'second-screen-code-rejected' });
  assert.match(elements.message.textContent, /Incorrect access code/);
  assert.equal(elements.connectionDetails.style.display, 'block');
  assert.equal(saved.has('secondScreenToken'), false);
});

test('serves an iOS home screen app that fits the display', async (t) => {
  const server = createServer({ clientAddress: loopback, token });
  t.after(() => server.close());
  const port = await listen(server);
  const response = await request(port, `/${token}/`);
  assert.match(response.headers['content-security-policy'], /connect-src 'self'/);
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  const page = Buffer.concat(chunks).toString('utf8');
  assert.match(page, /id="touchEnabled" type="checkbox" disabled/);
  assert.match(page, /id="touchControls" hidden/);
  assert.match(page, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(page, /name="apple-mobile-web-app-status-bar-style" content="black-translucent"/);
  assert.match(page, new RegExp(`rel="apple-touch-icon" href="/${token}/icon.png"`));
  assert.match(page, /max-width:100%;max-height:100%/);
  const icon = await request(port, `/${token}/icon.png`);
  assert.equal(icon.statusCode, 200);
  assert.equal(icon.headers['content-type'], 'image/png');
  icon.resume();

  let image;
  const imageParent = { replaceChild(next) { image = next; image.parentNode = imageParent; elements.display = image; } };
  function makeImage() {
    return { naturalWidth: 0, naturalHeight: 0, style: {}, parentNode: imageParent, listeners: {},
      addEventListener(name, callback) { this.listeners[name] = callback; },
      getBoundingClientRect() { return { left: 20, top: 30, right: 820, bottom: 630, width: 800, height: 600 }; },
      removeAttribute() { this.src = ''; } };
  }
  image = makeImage();
  const status = { style: {} };
  const gear = { style: {}, offsetWidth: 44, offsetHeight: 44, listeners: {},
    setAttribute(name, value) { this[name] = value; },
    addEventListener(name, callback) { this.listeners[name] = callback; },
    getBoundingClientRect() { return { left: 972, top: 716 }; } };
  const elements = {
    display: image, status, settingsButton: gear, settingsPanel: { hidden: true },
    scaling: { value: 'fit' }, resolution: { value: 'server' },
    imageQuality: { value: 'server' }, frameRate: { value: 'server' },
    touchEnabled: { checked: false, disabled: true }, touchStatus: {},
    keepAwake: { checked: false }, wakeControls: { hidden: true }, wakeStatus: {},
    preferencesStatus: {}, reconnect: {}, changeConnection: { hidden: true }, closeSettings: {}
  };
  const saved = new Map([['secondScreenScaling', 'stretch']]);
  const resizeCallbacks = [];
  let parentMessage;
  let check, heartbeat, retry, report, visibility, probe;
  const document = { hidden: false, documentElement: { clientWidth: 1024, clientHeight: 768 },
    getElementById: (id) => elements[id],
    createElement: (tag) => { assert.equal(tag, 'img'); return makeImage(); },
    addEventListener: (event, callback) => { if (event === 'visibilitychange') visibility = callback; } };
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  const browser = {
    document, navigator: {},
    window: { localStorage: { getItem: (key) => saved.get(key),
      setItem: (key, value) => saved.set(key, value) },
      parent: { postMessage: (message, origin) => { parentMessage = [message, origin]; } },
      addEventListener: (name, callback) => { if (name === 'resize') resizeCallbacks.push(callback); } },
    Image: function () { return { set src(value) { report = value; } }; },
    XMLHttpRequest: function () {
      probe = this;
      this.open = (method, url) => { this.method = method; this.url = url; };
      this.headers = {};
      this.setRequestHeader = (key, value) => { this.headers[key] = value; };
      this.send = (body) => { this.body = body; };
      this.abort = () => { this.aborted = true; };
    },
    setInterval: (callback, delay) => {
      if (delay === 500) check = callback;
      else if (delay === 10000) heartbeat = callback;
      else assert.fail(`Unexpected interval: ${delay}`);
    },
    setTimeout: (callback, delay) => { assert.equal(delay, 3000); retry = callback; },
    clearTimeout: () => {}
  };
  Object.defineProperty(browser, 'status', { get: () => '', set: () => {} });
  vm.runInNewContext(script, browser);
  assert.equal(elements.changeConnection.hidden, false);
  elements.changeConnection.onclick();
  assert.deepEqual(parentMessage, ['second-screen-change-connection', '*']);
  const touch = (id, x, y) => ({ identifier: id, clientX: x, clientY: y });
  const touchEvent = (touches, changedTouches = []) => ({ touches, changedTouches, preventDefault() {} });
  gear.listeners.touchstart(touchEvent([touch(1, 980, 724)]));
  gear.listeners.touchend(touchEvent([], [touch(1, 980, 724)]));
  assert.equal(elements.settingsPanel.hidden, false);
  elements.closeSettings.onclick();
  assert.equal(elements.settingsPanel.hidden, true);
  gear.listeners.touchstart(touchEvent([touch(1, 980, 724)]));
  gear.listeners.touchcancel(touchEvent([]));
  gear.listeners.touchend(touchEvent([], [touch(1, 980, 724)]));
  assert.equal(elements.settingsPanel.hidden, true);
  gear.listeners.touchstart(touchEvent([touch(1, 980, 724)]));
  gear.listeners.touchmove(touchEvent([touch(1, -100, 2000)]));
  gear.listeners.touchend(touchEvent([], [touch(1, -100, 2000)]));
  assert.equal(elements.settingsPanel.hidden, true);
  assert.equal(gear.style.left, '0px');
  assert.equal(gear.style.top, '724px');
  assert.deepEqual(JSON.parse(saved.get('secondScreenGearPosition')), { x: 0, y: 1 });
  document.documentElement.clientWidth = 768;
  document.documentElement.clientHeight = 1024;
  resizeCallbacks.forEach((callback) => callback());
  assert.equal(gear.style.left, '0px');
  assert.equal(gear.style.top, '980px');
  document.documentElement.clientWidth = 1024;
  document.documentElement.clientHeight = 768;
  assert.equal(image.style.width, '100%');
  assert.match(elements.wakeStatus.textContent, /Not supported/);
  assert.equal(elements.keepAwake.disabled, true);
  assert.equal(elements.wakeControls.hidden, true);
  elements.keepAwake.checked = true;
  elements.keepAwake.onchange();
  assert.equal(elements.keepAwake.checked, false);
  elements.scaling.value = 'stretch';
  elements.scaling.onchange();
  assert.equal(image.style.width, '100%');
  assert.equal(image.style.height, '100%');
  elements.scaling.value = 'fit';
  elements.scaling.onchange();
  assert.equal(image.style.width, 'auto');
  assert.equal(saved.get('secondScreenScaling'), 'fit');
  let releases = 0;
  const sentinel = { release: () => { releases++; return Promise.resolve(); },
    addEventListener: () => {} };
  browser.navigator.wakeLock = { request: () => Promise.resolve(sentinel) };
  elements.keepAwake.disabled = false;
  elements.keepAwake.checked = true;
  elements.keepAwake.onchange();
  await Promise.resolve();
  assert.equal(saved.get('secondScreenKeepAwake'), 'true');
  assert.match(elements.wakeStatus.textContent, /stay awake/);
  elements.keepAwake.checked = false;
  elements.keepAwake.onchange();
  assert.equal(releases, 1);
  assert.equal(saved.get('secondScreenKeepAwake'), 'false');
  assert.match(elements.wakeStatus.textContent, /sleep normally/);
  assert.equal(image.src, `/${token}/stream`);
  image.onerror();
  assert.match(status.innerHTML, /Retrying/);
  image.src = '';
  retry();
  assert.equal(image.src, `/${token}/stream`);
  image.naturalWidth = 512;
  image.naturalHeight = 384;
  check();
  assert.equal(image.style.width, '1024px');
  assert.equal(image.style.height, '768px');
  document.documentElement.clientWidth = 768;
  document.documentElement.clientHeight = 1024;
  elements.scaling.onchange();
  assert.equal(image.style.width, '768px');
  assert.equal(image.style.height, '576px');
  assert.equal(status.style.display, 'none');
  assert.equal(report, `/${token}/ready`);
  document.hidden = true;
  visibility();
  assert.equal(image.src, '');
  document.hidden = false;
  visibility();
  assert.equal(image.src, `/${token}/stream`);
  image.src = 'old-stream';
  elements.reconnect.onclick();
  assert.equal(image.src, `/${token}/stream`);
  elements.resolution.value = '75';
  elements.resolution.onchange();
  assert.equal(image.src, `/${token}/stream?scale=75`);
  assert.equal(image.naturalWidth, 0);
  check();
  assert.match(status.innerHTML, /Connecting/);
  assert.equal(saved.get('secondScreenResolution'), '75');
  elements.frameRate.value = '60';
  elements.frameRate.onchange();
  assert.equal(image.src, `/${token}/stream?scale=75&fps=60`);
  assert.equal(saved.get('secondScreenFrameRate'), '60');
  elements.imageQuality.value = '60';
  elements.imageQuality.onchange();
  assert.equal(image.src, `/${token}/stream?scale=75&quality=60&fps=60`);
  assert.equal(saved.get('secondScreenQuality'), '60');
  browser.window.localStorage.setItem = () => { throw new Error('storage blocked'); };
  elements.scaling.onchange();
  assert.match(elements.preferencesStatus.textContent, /could not be saved/);
  browser.window.localStorage.setItem = (key, value) => saved.set(key, value);
  saved.set('secondScreenScaling', 'stretch');
  saved.set('secondScreenKeepAwake', 'true');
  elements.scaling.value = 'fit';
  elements.imageQuality.value = 'server';
  elements.keepAwake.checked = false;
  vm.runInNewContext(script, browser);
  await Promise.resolve();
  assert.equal(elements.wakeControls.hidden, false);
  assert.equal(gear.style.left, '0px');
  assert.equal(gear.style.top, '980px');
  assert.equal(image.style.width, '100%');
  assert.equal(elements.imageQuality.value, '60');
  assert.equal(elements.keepAwake.checked, true);
  assert.match(elements.wakeStatus.textContent, /stay awake/);
  image.naturalWidth = 1024;
  image.naturalHeight = 768;
  check();
  heartbeat();
  assert.equal(probe.method, 'GET');
  assert.equal(probe.url, `/${token}/health`);
  assert.equal(probe.timeout, 5000);
  probe.status = 204;
  probe.onload();
  assert.equal(status.style.display, 'none');
  heartbeat();
  const interruptedProbe = probe;
  document.hidden = true;
  visibility();
  assert.equal(interruptedProbe.aborted, true);
  interruptedProbe.onerror();
  assert.equal(image.src, '');
  document.hidden = false;
  visibility();
  image.naturalWidth = 1024;
  image.naturalHeight = 768;
  check();
  heartbeat();
  probe.status = 409;
  probe.onload();
  assert.match(status.innerHTML, /Connection lost/);
  assert.equal(image.src, '');
  retry();
  assert.equal(image.src, `/${token}/stream?scale=75&quality=60&fps=60`);
  image.naturalWidth = 1024;
  image.naturalHeight = 768;
  check();
  elements.touchEnabled.disabled = false;
  elements.touchEnabled.checked = true;
  elements.touchEnabled.onchange();
  let prevented = 0;
  const start = { identifier: 5, clientX: 100, clientY: 90 };
  image.listeners.touchstart({ touches: [start], preventDefault() { prevented++; } });
  const end = { identifier: 5, clientX: 500, clientY: 390 };
  image.listeners.touchend({ touches: [], changedTouches: [end], preventDefault() { prevented++; } });
  assert.equal(prevented, 2);
  assert.equal(probe.method, 'POST');
  assert.equal(probe.url, `/${token}/touch`);
  assert.equal(probe.headers['X-Second-Screen-Input'], '1');
  assert.deepEqual(JSON.parse(probe.body), { x0: 1000, y0: 1000, x1: 6000, y1: 6000 });
  probe.status = 204;
  probe.onload();
  assert.match(elements.touchStatus.textContent, /on/);
  image.listeners.touchstart({ touches: [start], preventDefault() {} });
  image.listeners.touchstart({ touches: [start, end], preventDefault() {} });
  image.listeners.touchend({ touches: [end], changedTouches: [start], preventDefault() {} });
  assert.equal(probe.status, 204);
  image.listeners.touchstart({ touches: [start], preventDefault() {} });
  image.listeners.touchend({ touches: [], changedTouches: [end], preventDefault() {} });
  probe.ontimeout();
  assert.equal(elements.touchEnabled.checked, false);
  assert.match(elements.touchStatus.textContent, /may have been sent/);

  let openedLegacyConnection = false;
  const legacyButton = { style: { display: 'block' },
    onclick() { openedLegacyConnection = true; } };
  const legacyDetails = { style: { display: 'none' } };
  const legacyFrame = {};
  browser.window.frameElement = legacyFrame;
  browser.window.parent.document = { getElementById(id) {
    return { viewer: legacyFrame, change: legacyButton, connectionDetails: legacyDetails }[id];
  } };
  vm.runInNewContext(script, browser);
  assert.equal(legacyButton.style.display, 'none');
  elements.changeConnection.onclick();
  assert.equal(openedLegacyConnection, true);
  assert.equal(legacyDetails.style.display, 'block');
  Object.defineProperty(browser.window.parent, 'document', { get() {
    const error = new Error('Cross-origin frame');
    error.name = 'SecurityError';
    throw error;
  } });
  vm.runInNewContext(script, browser);
  elements.changeConnection.onclick();
  assert.deepEqual(parentMessage, ['second-screen-change-connection', '*']);
});

test('forwards complete framed images and stops capture on disconnect', async (t) => {
  let child;
  let settings;
  const stopped = new Promise((resolve) => {
    child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(_chunk, _encoding, callback) { callback(); },
      final(callback) {
        callback();
        resolve();
        child.emit('close', 0, null);
      }
    });
  });
  const server = createServer({ clientAddress: loopback, token, fps: 8, quality: 75, scale: 50,
    capture: (options) => { settings = options; return child; } });
  t.after(() => server.close());
  const port = await listen(server);
  const invalid = await request(port, `/${token}/stream?scale=101`);
  assert.equal(invalid.statusCode, 404);
  invalid.resume();
  const duplicate = await request(port, `/${token}/stream?scale=75&scale=100`);
  assert.equal(duplicate.statusCode, 404);
  duplicate.resume();
  const invalidQuality = await request(port, `/${token}/stream?quality=90`);
  assert.equal(invalidQuality.statusCode, 404);
  invalidQuality.resume();
  const duplicateQuality = await request(port, `/${token}/stream?quality=70&quality=80`);
  assert.equal(duplicateQuality.statusCode, 404);
  duplicateQuality.resume();
  const response = await request(port, `/${token}/stream?scale=75&quality=60&fps=60`);
  t.after(() => response.destroy());
  assert.equal(response.statusCode, 200);
  assert.deepEqual(settings, { fps: 60, quality: 60, scale: 75 });
  const busy = await request(port, `/${token}/stream`);
  assert.equal(busy.statusCode, 409);
  busy.resume();
  const frame = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(frame.length);
  child.stdout.write(length.subarray(0, 2));
  child.stdout.write(Buffer.concat([length.subarray(2), frame]));
  const [data] = await once(response, 'data');
  assert.match(data.toString('latin1'), /Content-Length: 4\r\n\r\n/);
  assert.ok(data.includes(frame));
  const ready = await request(port, `/${token}/ready`);
  assert.equal(ready.statusCode, 204);
  ready.resume();
  const activeHealth = await request(port, `/${token}/health`);
  assert.equal(activeHealth.statusCode, 204);
  activeHealth.resume();
  response.destroy();
  await stopped;
});

test('keeps computer JPEG quality when only image detail is overridden', async (t) => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let finish;
  const stopped = new Promise((resolve) => { finish = resolve; });
  child.stdin = new Writable({
    write(_chunk, _encoding, callback) { callback(); },
    final(callback) { callback(); child.emit('close', 0, null); finish(); }
  });
  let options;
  const server = createServer({ clientAddress: loopback, token, quality: 75,
    capture: (value) => { options = value; return child; } });
  t.after(() => server.close());
  const port = await listen(server);
  const response = await request(port, `/${token}/stream?scale=100`);
  assert.equal(response.statusCode, 200);
  assert.equal(options.quality, 75);
  response.destroy();
  await stopped;
});

test('activates only an authenticated stream and waits before starting capture', async (t) => {
  let activate;
  let idle;
  let idleCount = 0;
  let captureCount = 0;
  const activation = new Promise((resolve) => { activate = resolve; });
  const released = new Promise((resolve) => { idle = resolve; });
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({
    write(_chunk, _encoding, callback) { callback(); },
    final(callback) { callback(); child.emit('close', 0, null); }
  });
  let enableCount = 0;
  const server = createServer({ clientAddress: loopback, token,
    displayControl: {
      enable() { enableCount++; return activation; },
      idle() { idleCount++; idle(); },
      close() {}
    },
    capture() { captureCount++; return child; }
  });
  t.after(() => server.close());
  const port = await listen(server);
  for (const url of ['/app/', '/wrong/stream', `/${token}/stream?scale=101`]) {
    const response = await request(port, url);
    response.resume();
  }
  assert.equal(enableCount, 0);
  const streaming = request(port, `/${token}/stream`);
  while (enableCount === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(captureCount, 0);
  const busy = await request(port, `/${token}/stream`);
  assert.equal(busy.statusCode, 409);
  busy.resume();
  activate();
  const response = await streaming;
  assert.equal(response.statusCode, 200);
  assert.equal(captureCount, 1);
  response.destroy();
  await released;
  assert.equal(idleCount, 1);
});

test('reports activation failures instead of starting capture', async (t) => {
  let captured = false;
  const server = createServer({ clientAddress: loopback, token,
    displayControl: { enable: async () => { throw new Error('test activation failure'); }, close() {} },
    capture() { captured = true; }
  });
  t.after(() => server.close());
  const port = await listen(server);
  const response = await request(port, `/${token}/stream`);
  assert.equal(response.statusCode, 503);
  response.resume();
  assert.equal(captured, false);
});

test('cancels activation when the viewer leaves before the display is ready', async (t) => {
  let activate;
  let began;
  let released;
  let captured = false;
  const activation = new Promise((resolve) => { activate = resolve; });
  const started = new Promise((resolve) => { began = resolve; });
  const idle = new Promise((resolve) => { released = resolve; });
  const server = createServer({ clientAddress: loopback, token,
    displayControl: {
      enable() { began(); return activation; },
      idle() { released(); },
      close() {}
    },
    capture() { captured = true; }
  });
  t.after(() => server.close());
  const port = await listen(server);
  const req = http.get({ host: loopback, port, path: `/${token}/stream` });
  req.on('error', () => {});
  await started;
  const closed = new Promise((resolve) => req.once('close', resolve));
  req.destroy();
  await closed;
  await new Promise((resolve) => setTimeout(resolve, 20));
  activate();
  await idle;
  assert.equal(captured, false);
});

test('stops a silent viewer after its heartbeat lease expires', { timeout: 10000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let released;
  const idle = new Promise((resolve) => { released = resolve; });
  child.stdin = new Writable({
    write(_chunk, _encoding, callback) { callback(); },
    final(callback) { callback(); child.emit('close', 0, null); }
  });
  const server = createServer({ clientAddress: loopback, token,
    displayControl: { enable: async () => {}, idle: released, close() {} },
    capture: () => child
  });
  t.after(() => server.close());
  const port = await listen(server);
  const response = await request(port, `/${token}/stream`);
  response.on('error', () => {});
  t.after(() => response.destroy());
  t.mock.timers.tick(31000);
  await idle;
  assert.equal(child.stdin.writableEnded, true);
});

test('display controller keeps reconnects active and disconnects after the idle grace period', async (t) => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const commands = [];
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      for (const command of chunk.toString().trim().split('\n')) {
        commands.push(command);
        if (command === 'ENABLE' || command === 'DISABLE')
          setImmediate(() => child.stdout.write(command === 'ENABLE' ? 'ENABLED\n' : 'DISABLED\n'));
      }
      callback();
    },
    final(callback) { callback(); setImmediate(() => child.emit('close', 0)); }
  });
  const errors = [];
  const control = createDisplayController({ start: () => child, idleDelay: 40,
    onError: (message) => errors.push(message) });
  t.after(() => control.close());
  child.stdout.write('READY\n');
  await control.ready;
  await control.enable();
  control.idle();
  await control.enable();
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.deepEqual(commands, ['ENABLE']);
  control.idle();
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.deepEqual(commands, ['ENABLE', 'DISABLE']);
  await control.enable();
  assert.deepEqual(commands, ['ENABLE', 'DISABLE', 'ENABLE']);
  control.close();
  assert.equal(commands.at(-1), 'QUIT');
  assert.deepEqual(errors, []);
});

test('display controller fails pending activation if its helper exits', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  const errors = [];
  const control = createDisplayController({ start: () => child, onError: (message) => errors.push(message) });
  child.stdout.write('READY\n');
  await control.ready;
  const enabling = control.enable();
  await new Promise((resolve) => setImmediate(resolve));
  child.emit('close', 1);
  await assert.rejects(enabling, /exited with 1/);
  assert.equal(errors.length, 1);
  control.close();
});

test('rejects invalid client addresses and tokens', () => {
  assert.throws(() => createServer({ clientAddress: 'invalid', token }), /IPv4/);
  assert.throws(() => createServer({ clientAddress: loopback, token: 'short' }), /token/);
  assert.throws(() => createServer({ clientAddress: loopback, token, fps: 0 }), /Frame rate/);
  assert.throws(() => createServer({ clientAddress: loopback, token, fps: 61 }), /Frame rate/);
  assert.throws(() => createServer({ clientAddress: loopback, token, fps: 1.5 }), /Frame rate/);
  assert.throws(() => createServer({ clientAddress: loopback, token, quality: 91 }), /quality/);
  assert.throws(() => createServer({ clientAddress: loopback, token, scale: 24 }), /Scale/);
  assert.throws(() => createServer({ clientAddress: loopback, token, scale: 101 }), /Scale/);
  assert.throws(() => createServer({ clientAddress: loopback, token, scale: 50.5 }), /Scale/);
  assert.throws(() => createServer({ clientAddress: loopback, token, tls: { key: 'key' } }), /certificate/);
  assert.throws(() => createServer({ clientAddress: loopback, token, allowTouch: true }), /requires HTTPS/);
});

test('touch requires HTTPS, explicit opt-in, a ready viewer, and valid gestures', async (t) => {
  const openssl = process.env.IPAD_TEST_OPENSSL || 'openssl';
  const probe = spawnSync(openssl, ['version'], { stdio: 'ignore' });
  if (probe.error && probe.error.code === 'ENOENT') {
    t.skip('OpenSSL is required for this integration test');
    return;
  }
  assert.equal(probe.status, 0, 'OpenSSL is not usable');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipad-touch-test-'));
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  t.after(() => {
    if (fs.existsSync(keyFile)) fs.unlinkSync(keyFile);
    if (fs.existsSync(certFile)) fs.unlinkSync(certFile);
    fs.rmdirSync(dir);
  });
  const generated = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  assert.equal(generated.status, 0, 'Could not create temporary test certificate');
  const key = fs.readFileSync(keyFile);
  const cert = fs.readFileSync(certFile);
  const httpServer = createServer({ clientAddress: loopback, token });
  t.after(() => httpServer.close());
  const httpPort = await listen(httpServer);
  const httpTouch = await new Promise((resolve, reject) => {
    const req = http.request({ host: loopback, port: httpPort, path: `/${token}/touch`,
      method: 'POST', headers: { 'X-Second-Screen-Input': '1', 'Content-Type': 'application/json' } }, resolve);
    req.on('error', reject);
    req.end('{}');
  });
  assert.equal(httpTouch.statusCode, 404);
  httpTouch.resume();
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let commandResolve;
  const commandReceived = new Promise((resolve) => { commandResolve = resolve; });
  const commands = [];
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      const command = chunk.toString();
      commands.push(command);
      if (command.startsWith('T ')) commandResolve(command);
      callback();
    },
    final(callback) { callback(); child.emit('close', 0, null); }
  });
  let captureOptions;
  const server = createServer({ clientAddress: loopback, token, tls: { key, cert }, allowTouch: true,
    capture: (options) => { captureOptions = options; return child; } });
  t.after(() => server.close());
  const port = await listen(server);
  const tlsRequest = (url, method = 'GET', body, headers = {}) => new Promise((resolve, reject) => {
    const req = https.request({ host: loopback, port, path: url, method, ca: cert,
      servername: 'localhost', headers }, resolve);
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
  const touchPath = `/${token}/touch`;
  const viewerPage = await tlsRequest(`/${token}/`);
  const viewerChunks = [];
  for await (const chunk of viewerPage) viewerChunks.push(chunk);
  assert.match(Buffer.concat(viewerChunks).toString('utf8'), /id="touchControls">/);
  const headers = { 'Content-Type': 'application/json', 'X-Second-Screen-Input': '1',
    Origin: `https://${loopback}:${port}` };
  const gesture = JSON.stringify({ x0: 0, y0: 10000, x1: 5000, y1: 4000 });
  const early = await tlsRequest(touchPath, 'POST', gesture, headers);
  assert.equal(early.statusCode, 409);
  early.resume();
  const stream = await tlsRequest(`/${token}/stream`);
  t.after(() => stream.destroy());
  assert.equal(stream.statusCode, 200);
  assert.equal(captureOptions.allowTouch, true);
  const notReady = await tlsRequest(touchPath, 'POST', gesture, headers);
  assert.equal(notReady.statusCode, 409);
  notReady.resume();
  const ready = await tlsRequest(`/${token}/ready`);
  assert.equal(ready.statusCode, 204);
  ready.resume();
  const crossOrigin = await tlsRequest(touchPath, 'POST', gesture, { ...headers, Origin: 'https://other.invalid' });
  assert.equal(crossOrigin.statusCode, 403);
  crossOrigin.resume();
  const noHeader = await tlsRequest(touchPath, 'POST', gesture, { 'Content-Type': 'application/json' });
  assert.equal(noHeader.statusCode, 403);
  noHeader.resume();
  const invalid = await tlsRequest(touchPath, 'POST',
    JSON.stringify({ x0: -1, y0: 0, x1: 0, y1: 0 }), headers);
  assert.equal(invalid.statusCode, 400);
  invalid.resume();
  const malformed = await tlsRequest(touchPath, 'POST', '{', headers);
  assert.equal(malformed.statusCode, 400);
  malformed.resume();
  const wrongToken = await tlsRequest(`/${'b'.repeat(48)}/touch`, 'POST', gesture, headers);
  assert.equal(wrongToken.statusCode, 404);
  wrongToken.resume();
  const tooLarge = await tlsRequest(touchPath, 'POST', ' '.repeat(257), headers);
  assert.equal(tooLarge.statusCode, 413);
  tooLarge.resume();
  assert.equal(commands.length, 0);
  const pending = tlsRequest(touchPath, 'POST', gesture, headers);
  const command = await commandReceived;
  assert.equal(command, 'T 1 0 10000 5000 4000\n');
  const busy = await tlsRequest(touchPath, 'POST', gesture, headers);
  assert.equal(busy.statusCode, 429);
  busy.resume();
  child.stderr.write('TOUCH 1 OK\n');
  const done = await pending;
  assert.equal(done.statusCode, 204);
  done.resume();
  const nextCommand = new Promise((resolve) => { commandResolve = resolve; });
  const interrupted = tlsRequest(touchPath, 'POST', gesture, headers);
  await nextCommand;
  stream.destroy();
  const failed = await interrupted;
  assert.equal(failed.statusCode, 503);
  failed.resume();
});

test('does not silently downgrade an invalid TLS configuration to HTTP', () => {
  const child = spawnSync(process.execPath, [path.join(__dirname, 'server.js'), loopback, loopback],
    { env: { ...process.env, IPAD_TLS_CERT: '', IPAD_TLS_KEY: '' }, encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /both IPAD_TLS_CERT and IPAD_TLS_KEY/);
});

test('launcher rejects an incomplete TLS directory', (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows launcher requires PowerShell');
    return;
  }
  const missing = path.join(os.tmpdir(), `ipad-missing-tls-${crypto.randomUUID()}`);
  const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
    path.join(__dirname, 'start-viewer.ps1'), '-Check', '-TlsDirectory', missing],
  { encoding: 'utf8', timeout: 10000 });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /must contain server-cert\.pem and server-key\.pem/);
  const noTls = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
    path.join(__dirname, 'start-viewer.ps1'), '-Check', '-AllowTouch'],
  { env: { ...process.env, IPAD_TLS_CERT: '', IPAD_TLS_KEY: '' }, encoding: 'utf8', timeout: 10000 });
  assert.notEqual(noTls.status, 0);
  assert.match(noTls.stderr, /Touch requires an HTTPS certificate and key/);
});

test('launcher keeps HTTPS pairing separate from the HTTP token', (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows launcher requires PowerShell and DPAPI');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipad-launcher-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const local = path.join(dir, 'local');
  const tlsDir = path.join(dir, 'tls');
  fs.mkdirSync(local);
  fs.mkdirSync(tlsDir);
  fs.copyFileSync(path.join(__dirname, 'start-viewer.ps1'), path.join(dir, 'start-viewer.ps1'));
  fs.writeFileSync(path.join(dir, 'capture.ps1'), 'exit 0\n');
  fs.writeFileSync(path.join(dir, 'ensure-vdd.ps1'), 'exit 0\n');
  fs.writeFileSync(path.join(dir, 'server.js'),
    "console.log('TOKEN_HASH=' + require('node:crypto').createHash('sha256')" +
    ".update(process.env.IPAD_DISPLAY_TOKEN).digest('hex'));\n" +
    "console.log('TLS_CERT_FILE=' + (process.env.IPAD_TLS_CERT || 'none'));\n");
  fs.writeFileSync(path.join(tlsDir, 'server-cert.pem'), 'test');
  fs.writeFileSync(path.join(tlsDir, 'server-key.pem'), 'test');
  const interactiveDir = path.join(local, 'SecondScreen', 'certificate-b');
  for (const name of ['certificate-a', 'certificate-b']) {
    const certificateDir = path.join(local, 'SecondScreen', name);
    fs.mkdirSync(certificateDir, { recursive: true });
    fs.writeFileSync(path.join(certificateDir, 'server-cert.pem'), 'test');
    fs.writeFileSync(path.join(certificateDir, 'server-key.pem'), 'test');
  }
  const run = (tls, interactiveTls = false) => {
    const args = ['-NoProfile', '-File', path.join(dir, 'start-viewer.ps1')];
    if (tls) args.push('-TlsDirectory', tlsDir);
    const connectionInput = tls ? '' : interactiveTls ? '2\n2\n' : '1\n';
    const child = spawnSync('powershell.exe', args, {
      env: { ...process.env, LOCALAPPDATA: local, IPAD_TLS_CERT: '', IPAD_TLS_KEY: '' },
      input: `${connectionInput}1\n${otherLoopback}\n8766\n1\n`, encoding: 'utf8', timeout: 30000
    });
    assert.equal(child.status, 0, child.stderr);
    const match = child.stdout.match(/TOKEN_HASH=([a-f0-9]{64})/);
    assert.ok(match, child.stdout);
    const expectedCert = tls ? path.join(tlsDir, 'server-cert.pem') :
      interactiveTls ? path.join(interactiveDir, 'server-cert.pem') : 'none';
    assert.ok(child.stdout.includes(`TLS_CERT_FILE=${expectedCert}`), child.stdout);
    return match[1];
  };
  const httpToken = run(false);
  const httpsToken = run(true);
  assert.notEqual(httpToken, httpsToken);
  assert.equal(run(false), httpToken);
  assert.equal(run(true), httpsToken);
  assert.equal(run(false, true), httpsToken);
  const invalid = spawnSync('powershell.exe', ['-NoProfile', '-File', path.join(dir, 'start-viewer.ps1')], {
    env: { ...process.env, LOCALAPPDATA: local, IPAD_TLS_CERT: '', IPAD_TLS_KEY: '' },
    input: '2\n9\n', encoding: 'utf8', timeout: 30000
  });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Invalid certificate selection/);
  assert.doesNotMatch(invalid.stdout, /TOKEN_HASH=/);
});

test('per-user setup preserves existing files and pairing data', (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows setup requires PowerShell and Windows shortcuts');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipad-install-test-'));
  const local = path.join(dir, 'local');
  const roaming = path.join(dir, 'roaming');
  const programs = path.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const install = path.join(local, 'Programs', 'Second Screen');
  const shortcut = path.join(programs, 'Second Screen.lnk');
  const pairing = path.join(local, 'SecondScreen', 'viewer-token.bin');
  const files = ['README.md', 'Start Second Screen.cmd', 'start-viewer.ps1', 'new-certificate.ps1',
    'install.ps1', 'app.html', 'icon.png', 'capture.ps1', 'display-controller.js', 'ensure-vdd.ps1',
    'server.js', 'installed-files.json'];
  fs.mkdirSync(programs, { recursive: true });
  fs.mkdirSync(path.dirname(pairing), { recursive: true });
  fs.writeFileSync(pairing, 'existing pairing');
  t.after(() => {
    if (fs.existsSync(shortcut)) fs.unlinkSync(shortcut);
    for (const name of files) {
      const file = path.join(install, name);
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    if (fs.existsSync(install)) fs.rmdirSync(install);
    const directories = [path.join(local, 'Programs'), path.dirname(pairing),
      path.join(local, 'Microsoft', 'Windows', 'Caches'), path.join(local, 'Microsoft', 'Windows'),
      path.join(local, 'Microsoft'), local, programs,
      path.dirname(programs), path.dirname(path.dirname(programs)),
      path.join(roaming, 'Microsoft'), roaming, dir];
    if (fs.existsSync(pairing)) fs.unlinkSync(pairing);
    for (const directory of directories) if (fs.existsSync(directory)) fs.rmdirSync(directory);
  });
  const args = ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'install.ps1')];
  const options = { env: { ...process.env, LOCALAPPDATA: local, APPDATA: roaming },
    encoding: 'utf8', timeout: 30000 };
  const first = spawnSync('powershell.exe', args, options);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(fs.existsSync(shortcut));
  const repeat = spawnSync('powershell.exe', args, options);
  assert.notEqual(repeat.status, 0);
  assert.match(repeat.stderr, /already exists/);
  const target = path.join(install, 'app.html');
  const original = fs.readFileSync(target);
  fs.writeFileSync(target, 'user modification');
  const refused = spawnSync('powershell.exe', [...args, '-Uninstall'], options);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /modified/);
  assert.ok(fs.existsSync(shortcut));
  fs.writeFileSync(target, original);
  const removed = spawnSync('powershell.exe', [...args, '-Uninstall'], options);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(fs.existsSync(shortcut), false);
  assert.equal(fs.existsSync(install), false);
  assert.equal(fs.readFileSync(pairing, 'utf8'), 'existing pairing');
});

test('builds an allowlisted archive without overwriting existing files', (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows packaging requires PowerShell');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipad-archive-test-'));
  const archive = path.join(dir, 'experimental.zip');
  t.after(() => {
    if (fs.existsSync(archive)) fs.unlinkSync(archive);
    fs.rmdirSync(dir);
  });
  const args = ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'build-archive.ps1'),
    '-Destination', archive];
  const built = spawnSync('powershell.exe', args, { encoding: 'utf8', timeout: 30000 });
  assert.equal(built.status, 0, built.stderr);
  const original = fs.readFileSync(archive);
  const existing = spawnSync('powershell.exe', args, { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(existing.status, 0);
  assert.match(existing.stderr, /already exists/);
  assert.deepEqual(fs.readFileSync(archive), original);

  const listing = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
      '$zip = [IO.Compression.ZipFile]::OpenRead($env:IPAD_TEST_ARCHIVE); ' +
      'try { $items = @($zip.Entries | ForEach-Object { ' +
      '$stream = $_.Open(); $sha = [Security.Cryptography.SHA256]::Create(); ' +
      'try { [pscustomobject]@{name=$_.FullName; hash=[Convert]::ToBase64String($sha.ComputeHash($stream))} } ' +
      'finally { $stream.Dispose(); $sha.Dispose() } }); ConvertTo-Json -InputObject $items -Compress } ' +
      'finally { $zip.Dispose() }'],
  { env: { ...process.env, IPAD_TEST_ARCHIVE: archive }, encoding: 'utf8', timeout: 10000 });
  assert.equal(listing.status, 0, listing.stderr);
  const entries = JSON.parse(listing.stdout);
  const expected = ['README.md', 'Start Second Screen.cmd', 'start-viewer.ps1', 'new-certificate.ps1',
    'install.ps1', 'build-archive.ps1', 'app.html', 'icon.png', 'capture.ps1', 'display-controller.js',
    'ensure-vdd.ps1', 'server.js', 'server.test.js'];
  assert.deepEqual(entries.map((item) => item.name).sort(), expected.sort());
  for (const entry of entries) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, entry.name))).digest('base64');
    assert.equal(entry.hash, hash, entry.name);
  }
});

test('creates a protected certificate for the selected address', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows certificate setup requires Windows ACLs');
    return;
  }
  const openssl = process.env.IPAD_TEST_OPENSSL || 'openssl';
  const probe = spawnSync(openssl, ['version'], { stdio: 'ignore' });
  if (probe.error && probe.error.code === 'ENOENT') {
    t.skip('OpenSSL is required for certificate setup');
    return;
  }
  assert.equal(probe.status, 0, 'OpenSSL is not usable');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipad-cert-test-'));
  const output = path.join(dir, 'certificate');
  t.after(() => {
    for (const name of ['server-key.pem', 'server-cert.pem', 'server-cert.cer',
      'root-key.pem', 'root-cert.pem', 'root-cert.cer',
      'server-request.pem', 'server-extensions.cnf', 'root-cert.srl']) {
      const file = path.join(output, name);
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    if (fs.existsSync(output)) fs.rmdirSync(output);
    fs.rmdirSync(dir);
  });
  const script = path.join(__dirname, 'new-certificate.ps1');
  const args = ['-NoProfile', '-NonInteractive', '-File', script, '-ComputerAddress', loopback,
    '-OutputDirectory', output];
  if (process.env.IPAD_TEST_OPENSSL) args.push('-OpenSslPath', openssl);
  const created = spawnSync('powershell.exe', args, { encoding: 'utf8', timeout: 30000 });
  assert.equal(created.status, 0, created.stderr);
  const cert = fs.readFileSync(path.join(output, 'server-cert.pem'));
  const key = fs.readFileSync(path.join(output, 'server-key.pem'));
  const root = fs.readFileSync(path.join(output, 'root-cert.pem'));
  const rootKey = fs.readFileSync(path.join(output, 'root-key.pem'));
  const parsed = new crypto.X509Certificate(cert);
  const parsedRoot = new crypto.X509Certificate(root);
  assert.equal(parsed.ca, false);
  assert.equal(parsedRoot.ca, true);
  assert.ok(parsed.checkIssued(parsedRoot));
  assert.ok(parsed.verify(parsedRoot.publicKey));
  assert.ok(parsedRoot.verify(parsedRoot.publicKey));
  assert.deepEqual(parsedRoot.publicKey.export({ type: 'spki', format: 'der' }),
    crypto.createPublicKey(rootKey).export({ type: 'spki', format: 'der' }));
  assert.equal(parsed.checkIP(loopback), loopback);
  assert.equal(parsed.checkIP(otherLoopback), undefined);
  assert.deepEqual(parsed.publicKey.export({ type: 'spki', format: 'der' }),
    crypto.createPublicKey(key).export({ type: 'spki', format: 'der' }));
  const certPath = path.join(output, 'server-cert.pem');
  const keyPath = path.join(output, 'server-key.pem');
  assert.throws(() => tlsCredentialsForAddress(otherLoopback, certPath, keyPath), /does not include/);
  const credentials = tlsCredentialsForAddress(loopback, certPath, keyPath);
  const fingerprint = crypto.createHash('sha256')
    .update(fs.readFileSync(path.join(output, 'root-cert.cer'))).digest('hex').toUpperCase();
  assert.ok(created.stdout.includes(fingerprint));
  const verify = spawnSync(openssl, ['verify', '-purpose', 'sslserver', '-verify_ip', loopback,
    '-CAfile', path.join(output, 'root-cert.pem'), certPath], { encoding: 'utf8' });
  assert.equal(verify.status, 0, verify.stderr);
  const acl = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$acl = Get-Acl -LiteralPath $env:IPAD_TEST_CERT_DIR; ' +
      '$keyAcl = Get-Acl -LiteralPath (Join-Path $env:IPAD_TEST_CERT_DIR "server-key.pem"); ' +
    '$rootKeyAcl = Get-Acl -LiteralPath (Join-Path $env:IPAD_TEST_CERT_DIR "root-key.pem"); ' +
      '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; ' +
      'if (-not $acl.AreAccessRulesProtected -or $acl.Access.Count -ne 1 -or ' +
      '$acl.Access[0].IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]) -ne $sid -or ' +
      '$acl.Access[0].AccessControlType -ne "Allow" -or $keyAcl.Access.Count -ne 1 -or ' +
      '$keyAcl.Access[0].IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]) -ne $sid -or ' +
      '$keyAcl.Access[0].AccessControlType -ne "Allow" -or $rootKeyAcl.Access.Count -ne 1 -or ' +
      '$rootKeyAcl.Access[0].IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]) -ne $sid -or ' +
      '$rootKeyAcl.Access[0].AccessControlType -ne "Allow") { exit 1 }'],
  { env: { ...process.env, IPAD_TEST_CERT_DIR: output }, encoding: 'utf8', timeout: 10000 });
  assert.equal(acl.status, 0, acl.stderr);
  const existing = spawnSync('powershell.exe', args, { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(existing.status, 0);
  assert.match(existing.stderr, /already exists/);

  const server = createServer({ clientAddress: loopback, token, tls: credentials });
  t.after(() => server.close());
  const port = await listen(server);
  const response = await new Promise((resolve, reject) => {
    https.get({ host: loopback, port, path: `/${token}/`, ca: root, maxVersion: 'TLSv1.2' }, resolve)
      .on('error', reject);
  });
  assert.equal(response.statusCode, 200);
  response.resume();
  await assert.rejects(new Promise((resolve, reject) => {
    https.get({ host: loopback, port, path: `/${token}/`, maxVersion: 'TLSv1.2' }, resolve)
      .on('error', reject);
  }), /unable to verify the first certificate/);
});

test('protects the viewer with TLS when a certificate is configured', async (t) => {
  const openssl = process.env.IPAD_TEST_OPENSSL || 'openssl';
  const probe = spawnSync(openssl, ['version'], { stdio: 'ignore' });
  if (probe.error && probe.error.code === 'ENOENT') {
    t.skip('OpenSSL is required for this integration test');
    return;
  }
  assert.equal(probe.status, 0, 'OpenSSL is not usable');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipad-tls-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  const generated = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  assert.equal(generated.status, 0, 'Could not create temporary test certificate');
  const key = fs.readFileSync(keyFile);
  const cert = fs.readFileSync(certFile);
  const server = createServer({ clientAddress: loopback, token, tls: { key, cert } });
  t.after(() => server.close());
  const port = await listen(server);
  const response = await new Promise((resolve, reject) => {
    https.get({ host: loopback, port, path: `/${token}/`, ca: cert,
      servername: 'localhost', maxVersion: 'TLSv1.2' }, resolve)
      .on('error', reject);
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.socket.getProtocol(), 'TLSv1.2');
  response.resume();
  const pairing = await new Promise((resolve, reject) => {
    https.get({ host: loopback, port, path: `/pair/${accessCodeForToken(token)}/`, ca: cert,
      servername: 'localhost', maxVersion: 'TLSv1.2' }, resolve).on('error', reject);
  });
  assert.equal(pairing.statusCode, 303);
  assert.equal(pairing.headers.location, `/${token}/`);
  assert.equal(pairing.socket.getProtocol(), 'TLSv1.2');
  pairing.resume();
  await assert.rejects(new Promise((resolve, reject) => {
    https.get({ host: loopback, port, path: `/${token}/`, servername: 'localhost' }, resolve)
      .on('error', reject);
  }), /self-signed certificate/);
});
