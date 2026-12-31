'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { createDisplayController } = require('./display-controller');

const MAX_FRAME = 4 * 1024 * 1024;
const captureScript = path.join(__dirname, 'capture.ps1');
const icon = fs.readFileSync(path.join(__dirname, 'icon.png'));
const app = fs.readFileSync(path.join(__dirname, 'app.html'));
const appManifest = 'CACHE MANIFEST\n# Second Screen app shell v5\nCACHE:\n/app/\n/app/icon.png\nNETWORK:\n*\n';
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function isLocalAddress(address) {
  return net.isIP(address) === 4 && Object.values(os.networkInterfaces())
    .flat().some((item) => item && item.family === 'IPv4' && item.address === address);
}

function tlsCredentialsForAddress(address, certPath, keyPath) {
  const cert = fs.readFileSync(certPath);
  const certificate = new crypto.X509Certificate(cert);
  if (!certificate.checkIP(address)) {
    throw new Error('The TLS certificate does not include the computer IP address.');
  }
  const now = Date.now();
  const validFrom = Date.parse(certificate.validFrom);
  const validTo = Date.parse(certificate.validTo);
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now > validTo) {
    throw new Error('The TLS certificate is not currently valid.');
  }
  return { cert, key: fs.readFileSync(keyPath) };
}

function startCapture({ fps, quality, scale, allowTouch }) {
  const args = ['-NoProfile', '-NonInteractive', '-File', captureScript,
    '-Fps', String(fps), '-Quality', String(quality), '-ScalePercent', String(scale)];
  if (allowTouch) args.push('-AllowTouch');
  return spawn(powershell, args,
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

function accessCodeForToken(token) {
  if (!/^[a-f0-9]{48}$/.test(token)) throw new Error('A 48-character access token is required.');
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.createHash('sha256').update('second-screen-access-code-v1:').update(token).digest();
  return Array.from(bytes.subarray(0, 8), (byte) => alphabet[byte & 31]).join('');
}

function createServer({ clientAddress, token, fps = 30, quality = 80, scale = 100, tls,
  allowTouch = false, capture = startCapture, displayControl }) {
  if (net.isIP(clientAddress) !== 4) throw new Error('The iPad address must be IPv4.');
  if (!/^[a-f0-9]{48}$/.test(token)) throw new Error('A 48-character access token is required.');
  if (!Number.isInteger(fps) || fps < 1 || fps > 60) throw new Error('Frame rate must be an integer from 1 to 60.');
  if (!Number.isInteger(quality) || quality < 20 || quality > 90) throw new Error('JPEG quality must be an integer from 20 to 90.');
  if (!Number.isInteger(scale) || scale < 25 || scale > 100) throw new Error('Scale must be an integer from 25 to 100.');
  if (tls && (!tls.key || !tls.cert)) throw new Error('Both TLS key and certificate are required.');
  if (typeof allowTouch !== 'boolean') throw new Error('Touch must be enabled explicitly.');
  if (allowTouch && !tls) throw new Error('Touch requires HTTPS.');
  const root = `/${token}/`;
  const accessCode = Buffer.from(accessCodeForToken(token));
  let failedPairings = [];
  const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Second Screen">
<link rel="apple-touch-icon" href="${root}icon.png">
<title>iPad second screen</title>
<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000;color:#fff;text-align:center}
img{position:absolute;top:0;right:0;bottom:0;left:0;margin:auto;max-width:100%;max-height:100%}
#status{position:absolute;top:40%;width:100%}
#settingsButton{box-sizing:border-box;position:absolute;z-index:4;right:8px;bottom:8px;width:44px;height:44px;padding:0;border:1px solid #aaa;border-radius:22px;background:rgba(34,34,34,.8)}
#settingsButton svg{position:absolute;left:50%;top:50%;width:38px;height:38px;-webkit-transform:translate(-50%,-50%);transform:translate(-50%,-50%);pointer-events:none}
button,select{font-size:16px;min-height:44px}
#settingsPanel{box-sizing:border-box;position:absolute;z-index:3;top:50%;left:50%;-webkit-transform:translate(-50%,-50%);transform:translate(-50%,-50%);width:320px;max-width:calc(100% - 24px);max-height:calc(100% - 24px);padding:12px;background:#222;text-align:left;overflow-y:auto;-webkit-overflow-scrolling:touch}
#settingsPanel label{display:block;margin:8px 0}
#settingsPanel span{display:block;margin:8px 0}</style>
</head><body><p id="status">Connecting to the virtual display...</p>
<img id="display" alt="">
<button id="settingsButton" type="button" aria-label="Settings and connection" aria-expanded="false"><svg viewBox="-16 -16 32 32" aria-hidden="true" focusable="false"><path fill="#fff" fill-rule="evenodd" d="M-4.02 -9.70 L-2.80 -14.43 L2.80 -14.43 L4.02 -9.70 L8.22 -12.19 L12.19 -8.22 L9.70 -4.02 L14.43 -2.80 L14.43 2.80 L9.70 4.02 L12.19 8.22 L8.22 12.19 L4.02 9.70 L2.80 14.43 L-2.80 14.43 L-4.02 9.70 L-8.22 12.19 L-12.19 8.22 L-9.70 4.02 L-14.43 2.80 L-14.43 -2.80 L-9.70 -4.02 L-12.19 -8.22 L-8.22 -12.19 Z M5 0 A5 5 0 1 0 -5 0 A5 5 0 1 0 5 0 Z"/></svg></button>
<div id="settingsPanel" hidden>
<label>Image detail <select id="resolution"><option value="server">Computer default</option><option value="50">Faster (50% size)</option><option value="75">Balanced (75% size)</option><option value="100">Sharpest (100% size)</option></select></label>
<label>JPEG quality <select id="imageQuality"><option value="server">Computer default</option><option value="60">Less bandwidth (60)</option><option value="70">Balanced (70)</option><option value="80">Sharper image (80)</option></select></label>
<label>Frame-rate target <select id="frameRate"><option value="server">Computer default</option><option value="30">30 FPS</option><option value="60">60 FPS</option></select></label>
<span>Higher detail or JPEG quality may reduce speed. FPS is a target, not a guarantee.</span>
<label>Scaling <select id="scaling"><option value="fit">Fit</option><option value="stretch">Stretch</option></select></label>
<div id="touchControls"${allowTouch ? '' : ' hidden'}>
<label><input id="touchEnabled" type="checkbox"${allowTouch ? '' : ' disabled'}> Touch control</label>
<span id="touchStatus">${allowTouch ? 'Off by default. Tap or drag; a drag is sent when you lift your finger.' : 'Unavailable: HTTPS and computer opt-in are required.'}</span>
</div>
<div id="wakeControls" hidden>
<label><input id="keepAwake" type="checkbox"> Keep screen awake</label>
<span id="wakeStatus"></span>
</div>
<span id="preferencesStatus"></span>
<button id="reconnect" type="button">Reconnect</button>
<button id="changeConnection" type="button" hidden>Connection details</button>
<button id="closeSettings" type="button">Done</button>
</div>
<script>
var image = document.getElementById('display');
var statusElement = document.getElementById('status');
var settingsButton = document.getElementById('settingsButton');
var settingsPanel = document.getElementById('settingsPanel');
var scaling = document.getElementById('scaling');
var resolution = document.getElementById('resolution');
var imageQuality = document.getElementById('imageQuality');
var frameRate = document.getElementById('frameRate');
var touchEnabled = document.getElementById('touchEnabled');
var touchStatus = document.getElementById('touchStatus');
var wakeControls = document.getElementById('wakeControls');
var keepAwake = document.getElementById('keepAwake');
var wakeStatus = document.getElementById('wakeStatus');
var preferencesStatus = document.getElementById('preferencesStatus');
var reconnect = document.getElementById('reconnect');
var changeConnection = document.getElementById('changeConnection');
var closeSettings = document.getElementById('closeSettings');
var connected = false;
var retryTimer = null;
var healthRequest = null;
var touchRequest = null;
var trackingTouch = null;
var wakeSentinel = null;
var wakeGeneration = 0;
var storage = null;
try {
  storage = window.localStorage;
  var savedScaling = storage.getItem('secondScreenScaling');
  if (savedScaling === 'fit' || savedScaling === 'stretch') scaling.value = savedScaling;
  var savedResolution = storage.getItem('secondScreenResolution');
  if (savedResolution === '50' || savedResolution === '75' || savedResolution === '100')
    resolution.value = savedResolution;
  var savedQuality = storage.getItem('secondScreenQuality');
  if (savedQuality === '60' || savedQuality === '70' || savedQuality === '80') imageQuality.value = savedQuality;
  var savedFrameRate = storage.getItem('secondScreenFrameRate');
  if (savedFrameRate === '30' || savedFrameRate === '60') frameRate.value = savedFrameRate;
  keepAwake.checked = storage.getItem('secondScreenKeepAwake') === 'true';
} catch (error) {
  storage = null;
  preferencesStatus.textContent = 'Settings cannot be saved on this device.';
}
function savePreferences() {
  if (!storage) return;
  try {
    storage.setItem('secondScreenScaling', scaling.value);
    storage.setItem('secondScreenResolution', resolution.value);
    storage.setItem('secondScreenQuality', imageQuality.value);
    storage.setItem('secondScreenFrameRate', frameRate.value);
    storage.setItem('secondScreenKeepAwake', keepAwake.checked ? 'true' : 'false');
    preferencesStatus.textContent = '';
  } catch (error) {
    preferencesStatus.textContent = 'Settings could not be saved on this device.';
  }
}
function toggleSettings() {
  settingsPanel.hidden = !settingsPanel.hidden;
  settingsButton.setAttribute('aria-expanded', settingsPanel.hidden ? 'false' : 'true');
}
settingsButton.onclick = toggleSettings;
closeSettings.onclick = toggleSettings;
if (window.parent !== window) {
  var legacyConnection = null;
  var legacyDetails = null;
  try {
    var parentFrame = window.frameElement;
    if (parentFrame) {
      var parentDocument = window.parent.document;
      var oldButton = parentDocument.getElementById('change');
      if (parentDocument.getElementById('viewer') === parentFrame && oldButton &&
          typeof oldButton.onclick === 'function') {
        legacyConnection = oldButton;
        legacyDetails = parentDocument.getElementById('connectionDetails');
        legacyConnection.style.display = 'none';
      }
    }
  } catch (error) {
    if (error.name !== 'SecurityError') throw error;
  }
  changeConnection.hidden = false;
  changeConnection.onclick = function () {
    if (legacyConnection) {
      legacyConnection.onclick();
      if (legacyDetails) legacyDetails.style.display = 'block';
    } else {
      window.parent.postMessage('second-screen-change-connection', '*');
    }
  };
}
var gearPosition = null;
var gearTouch = null;
function positionGear(x, y) {
  var maxX = Math.max(0, document.documentElement.clientWidth - settingsButton.offsetWidth);
  var maxY = Math.max(0, document.documentElement.clientHeight - settingsButton.offsetHeight);
  x = Math.max(0, Math.min(maxX, x));
  y = Math.max(0, Math.min(maxY, y));
  settingsButton.style.left = x + 'px';
  settingsButton.style.top = y + 'px';
  settingsButton.style.right = 'auto';
  settingsButton.style.bottom = 'auto';
  gearPosition = { x: maxX ? x / maxX : 0, y: maxY ? y / maxY : 0 };
}
try {
  if (storage) {
    var savedGear = JSON.parse(storage.getItem('secondScreenGearPosition') || 'null');
    if (savedGear && typeof savedGear.x === 'number' && typeof savedGear.y === 'number' &&
        isFinite(savedGear.x) && isFinite(savedGear.y) &&
        savedGear.x >= 0 && savedGear.x <= 1 && savedGear.y >= 0 && savedGear.y <= 1) {
      positionGear(savedGear.x * Math.max(0, document.documentElement.clientWidth - settingsButton.offsetWidth),
        savedGear.y * Math.max(0, document.documentElement.clientHeight - settingsButton.offsetHeight));
    }
  }
} catch (error) {
  preferencesStatus.textContent = 'Button position could not be restored.';
}
settingsButton.addEventListener('touchstart', function (event) {
  if (event.touches.length !== 1) { gearTouch = null; return; }
  var touch = event.touches[0];
  var rect = settingsButton.getBoundingClientRect();
  gearTouch = { id: touch.identifier, x: touch.clientX, y: touch.clientY,
    left: rect.left, top: rect.top, moved: false };
  event.preventDefault();
}, false);
settingsButton.addEventListener('touchmove', function (event) {
  if (!gearTouch) return;
  if (event.touches.length !== 1 || event.touches[0].identifier !== gearTouch.id) {
    gearTouch = null;
    return;
  }
  var dx = event.touches[0].clientX - gearTouch.x;
  var dy = event.touches[0].clientY - gearTouch.y;
  if (Math.abs(dx) > 6 || Math.abs(dy) > 6) gearTouch.moved = true;
  if (gearTouch.moved) positionGear(gearTouch.left + dx, gearTouch.top + dy);
  event.preventDefault();
}, false);
settingsButton.addEventListener('touchend', function (event) {
  if (!gearTouch) return;
  var ended = false;
  for (var i = 0; i < event.changedTouches.length; i++)
    if (event.changedTouches[i].identifier === gearTouch.id) ended = true;
  if (ended && event.touches.length === 0) {
    if (!gearTouch.moved) toggleSettings();
    else if (storage) {
      try { storage.setItem('secondScreenGearPosition', JSON.stringify(gearPosition)); }
      catch (error) { preferencesStatus.textContent = 'Button position could not be saved.'; }
    }
  }
  gearTouch = null;
  event.preventDefault();
}, false);
settingsButton.addEventListener('touchcancel', function () { gearTouch = null; }, false);
window.addEventListener('resize', function () {
  if (gearPosition) positionGear(
    gearPosition.x * Math.max(0, document.documentElement.clientWidth - settingsButton.offsetWidth),
    gearPosition.y * Math.max(0, document.documentElement.clientHeight - settingsButton.offsetHeight));
});
function applyScaling() {
  if (scaling.value === 'stretch') {
    image.style.width = '100%';
    image.style.height = '100%';
  } else if (image.naturalWidth && image.naturalHeight) {
    var width = document.documentElement.clientWidth;
    var height = document.documentElement.clientHeight;
    var factor = Math.min(width / image.naturalWidth, height / image.naturalHeight);
    image.style.width = Math.round(image.naturalWidth * factor) + 'px';
    image.style.height = Math.round(image.naturalHeight * factor) + 'px';
  } else {
    image.style.width = 'auto';
    image.style.height = 'auto';
  }
}
scaling.onchange = function () { applyScaling(); savePreferences(); };
window.addEventListener('resize', applyScaling);
applyScaling();
function updateWakeLock() {
  var generation = ++wakeGeneration;
  var previous = wakeSentinel;
  wakeSentinel = null;
  if (previous) previous.release().catch(function (error) {
    wakeStatus.textContent = 'Could not release wake lock: ' + error.message;
  });
  if (!keepAwake.checked) {
    wakeStatus.textContent = 'Screen may sleep normally.';
    return;
  }
  if (!navigator.wakeLock || !navigator.wakeLock.request) {
    keepAwake.checked = false;
    wakeStatus.textContent = 'Not supported by this browser. Use the iPad Auto-Lock setting instead.';
    savePreferences();
    return;
  }
  if (document.hidden) {
    wakeStatus.textContent = 'Wake lock paused while the app is hidden.';
    return;
  }
  wakeStatus.textContent = 'Requesting wake lock...';
  navigator.wakeLock.request('screen').then(function (sentinel) {
    if (generation !== wakeGeneration || !keepAwake.checked || document.hidden) {
      sentinel.release().catch(function (error) {
        wakeStatus.textContent = 'Could not release wake lock: ' + error.message;
      });
      return;
    }
    wakeSentinel = sentinel;
    wakeStatus.textContent = 'Screen will stay awake while this app is visible.';
    sentinel.addEventListener('release', function () {
      if (wakeSentinel === sentinel) {
        wakeSentinel = null;
        wakeStatus.textContent = 'Wake lock released by the system.';
      }
    });
  }).catch(function (error) {
    if (generation === wakeGeneration) {
      keepAwake.checked = false;
      wakeStatus.textContent = 'Could not keep screen awake: ' + error.message;
      savePreferences();
    }
  });
}
keepAwake.onchange = function () { savePreferences(); updateWakeLock(); };
if (!navigator.wakeLock || !navigator.wakeLock.request) {
  keepAwake.disabled = true;
  wakeStatus.textContent = 'Not supported by this browser. Use the iPad Auto-Lock setting instead.';
} else {
  wakeControls.hidden = false;
}
if (keepAwake.checked) updateWakeLock();
function cancelTouch() {
  trackingTouch = null;
  if (!touchRequest) return false;
  var oldRequest = touchRequest;
  touchRequest = null;
  oldRequest.abort();
  touchEnabled.checked = false;
  touchStatus.textContent = 'Touch stopped; the last gesture may have been sent.';
  return true;
}
touchEnabled.onchange = function () {
  if (!touchEnabled.checked) {
    if (!cancelTouch()) touchStatus.textContent = 'Touch control is off.';
  } else {
    touchStatus.textContent = 'Touch control is on. Drags are sent when you lift your finger.';
  }
};
function touchPoint(touch, rect) {
  var x = Math.max(0, Math.min(1, (touch.clientX - rect.left) / rect.width));
  var y = Math.max(0, Math.min(1, (touch.clientY - rect.top) / rect.height));
  return { x: Math.round(x * 10000), y: Math.round(y * 10000) };
}
function attachTouch(target) {
  target.addEventListener('touchstart', function (event) {
    if (event.touches.length !== 1) { trackingTouch = null; return; }
    if (!touchEnabled.checked || !connected || document.hidden || touchRequest) return;
    var touch = event.touches[0];
    var rect = target.getBoundingClientRect();
    if (!rect.width || !rect.height || touch.clientX < rect.left || touch.clientX >= rect.right ||
        touch.clientY < rect.top || touch.clientY >= rect.bottom) return;
    var start = touchPoint(touch, rect);
    trackingTouch = { identifier: touch.identifier, x: start.x, y: start.y,
      clientX: touch.clientX, clientY: touch.clientY };
    event.preventDefault();
  }, false);
  target.addEventListener('touchmove', function (event) {
    if (!trackingTouch) return;
    if (event.touches.length !== 1 || event.touches[0].identifier !== trackingTouch.identifier) {
      trackingTouch = null;
      return;
    }
    event.preventDefault();
  }, false);
  target.addEventListener('touchcancel', function () { trackingTouch = null; }, false);
  target.addEventListener('touchend', function (event) {
    if (!trackingTouch || !touchEnabled.checked || !connected || document.hidden || touchRequest) return;
    if (event.touches.length !== 0) { trackingTouch = null; return; }
    var endTouch = null;
    for (var i = 0; i < event.changedTouches.length; i++) {
      if (event.changedTouches[i].identifier === trackingTouch.identifier) endTouch = event.changedTouches[i];
    }
    if (!endTouch) return;
    var rect = target.getBoundingClientRect();
    if (!rect.width || !rect.height) { trackingTouch = null; return; }
    var end = touchPoint(endTouch, rect);
    if (Math.abs(endTouch.clientX - trackingTouch.clientX) < 6 &&
        Math.abs(endTouch.clientY - trackingTouch.clientY) < 6)
      end = { x: trackingTouch.x, y: trackingTouch.y };
    var gesture = { x0: trackingTouch.x, y0: trackingTouch.y, x1: end.x, y1: end.y };
    trackingTouch = null;
    event.preventDefault();
    var request = new XMLHttpRequest();
    touchRequest = request;
    function finish(ok) {
      if (touchRequest !== request) return;
      touchRequest = null;
      if (ok) touchStatus.textContent = 'Touch control is on.';
      else {
        touchEnabled.checked = false;
        touchStatus.textContent = 'Touch failed or timed out; the gesture may have been sent. Touch is off.';
      }
    }
    request.open('POST', '${root}touch', true);
    request.timeout = 5000;
    request.setRequestHeader('Content-Type', 'application/json');
    request.setRequestHeader('X-Second-Screen-Input', '1');
    request.onload = function () { finish(request.status === 204); };
    request.onerror = function () { finish(false); };
    request.ontimeout = function () { finish(false); };
    touchStatus.textContent = 'Sending touch...';
    request.send(JSON.stringify(gesture));
  }, false);
}
function connect() {
  if (document.hidden) return;
  cancelHealthRequest();
  var touchUncertain = cancelTouch();
  touchEnabled.checked = false;
  if (!touchUncertain && !touchEnabled.disabled) touchStatus.textContent = 'Touch control is off.';
  var nextImage = document.createElement('img');
  nextImage.id = 'display';
  nextImage.alt = '';
  image.onerror = null;
  image.parentNode.replaceChild(nextImage, image);
  image = nextImage;
  image.onerror = imageError;
  attachTouch(image);
  connected = false;
  applyScaling();
  statusElement.innerHTML = 'Connecting to the virtual display...';
  statusElement.style.display = 'block';
  var options = [];
  if (resolution.value !== 'server') options.push('scale=' + resolution.value);
  if (imageQuality.value !== 'server') options.push('quality=' + imageQuality.value);
  if (frameRate.value !== 'server') options.push('fps=' + frameRate.value);
  image.src = '${root}stream' + (options.length ? '?' + options.join('&') : '');
}
function imageError() {
  connected = false;
  cancelHealthRequest();
  cancelTouch();
  if (document.hidden) return;
  statusElement.innerHTML = 'Display disconnected or busy. Retrying...';
  statusElement.style.display = 'block';
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, 3000);
}
function cancelHealthRequest() {
  if (!healthRequest) return;
  var oldRequest = healthRequest;
  healthRequest = null;
  oldRequest.abort();
}
function checkConnection() {
  if (!connected || document.hidden || healthRequest) return;
  var currentImage = image;
  var request = new XMLHttpRequest();
  healthRequest = request;
  function finish(ok) {
    if (healthRequest !== request) return;
    healthRequest = null;
    if (ok || image !== currentImage || document.hidden) return;
    connected = false;
    cancelTouch();
    image.onerror = null;
    image.removeAttribute('src');
    statusElement.innerHTML = 'Connection lost. Retrying...';
    statusElement.style.display = 'block';
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, 3000);
  }
  request.open('GET', '${root}health', true);
  request.timeout = 5000;
  request.onload = function () { finish(request.status === 204); };
  request.onerror = function () { finish(false); };
  request.ontimeout = function () { finish(false); };
  request.send();
}
reconnect.onclick = function () {
  clearTimeout(retryTimer);
  connected = false;
  image.removeAttribute('src');
  connect();
};
resolution.onchange = function () { savePreferences(); reconnect.onclick(); };
imageQuality.onchange = function () { savePreferences(); reconnect.onclick(); };
frameRate.onchange = function () { savePreferences(); reconnect.onclick(); };
document.addEventListener('visibilitychange', function () {
  clearTimeout(retryTimer);
  connected = false;
  cancelHealthRequest();
  cancelTouch();
  if (document.hidden) touchEnabled.checked = false;
  if (document.hidden) image.removeAttribute('src');
  else connect();
  if (keepAwake.checked) updateWakeLock();
});
setInterval(function () {
  if (!connected && image.naturalWidth && image.naturalHeight) {
    connected = true;
    applyScaling();
    statusElement.style.display = 'none';
    var report = new Image();
    report.src = '${root}ready';
  }
}, 500);
setInterval(checkConnection, 10000);
connect();
</script>
</body></html>`;
  let active = null;
  let starting = false;
  let activeReady = false;
  let pendingTouch = null;
  let touchId = 0;

  function pairingError(res, status, message, headers = {}) {
    res.writeHead(status, {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'"
    }).end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Second Screen</title></head><body><p>${message}</p>
<button onclick="parent.postMessage('second-screen-change-connection', '*')">Change connection details</button>
<p>Or return to the connection app and enter the code shown on the computer.</p>
${status === 404 ? "<script>parent.postMessage('second-screen-code-rejected', '*');</script>" : ''}
</body></html>`);
  }

  function finishTouch(status, message, child) {
    if (!pendingTouch || (child && pendingTouch.child !== child)) return;
    const pending = pendingTouch;
    pendingTouch = null;
    clearTimeout(pending.timer);
    if (!pending.response.destroyed) {
      pending.response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain' }).end(message);
    }
  }

  const handler = async (req, res) => {
    if (req.socket.remoteAddress !== clientAddress) {
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'POST' && req.url === root + 'touch') {
      if (!allowTouch || !req.socket.encrypted) {
        res.writeHead(404).end();
        req.resume();
        return;
      }
      const origin = req.headers.origin;
      if ((origin && origin !== `https://${req.headers.host}`) ||
          req.headers['x-second-screen-input'] !== '1' ||
          (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
        res.writeHead(403).end();
        req.resume();
        return;
      }
      if (!active || !activeReady) {
        res.writeHead(409).end('No decoded viewer is active.');
        req.resume();
        return;
      }
      const child = active;
      let bytes = 0;
      const chunks = [];
      req.setTimeout(5000, () => {
        if (!res.headersSent) res.writeHead(408).end('Touch request timed out.');
        req.destroy();
      });
      req.on('error', (error) => {
        console.error(`Touch request failed: ${error.message}`);
        if (!res.headersSent && !res.destroyed) res.writeHead(400).end('Touch request failed.');
      });
      req.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes <= 256) chunks.push(chunk);
        else if (!res.headersSent) res.writeHead(413).end();
      });
      req.on('end', () => {
        if (res.destroyed || res.headersSent) return;
        if (bytes > 256) {
          res.writeHead(413).end();
          return;
        }
        let gesture;
        try {
          gesture = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          res.writeHead(400).end('Invalid touch data.');
          return;
        }
        const keys = ['x0', 'y0', 'x1', 'y1'];
        if (!gesture || typeof gesture !== 'object' || Array.isArray(gesture) ||
            Object.keys(gesture).length !== keys.length ||
            !keys.every((key) => Number.isInteger(gesture[key]) && gesture[key] >= 0 && gesture[key] <= 10000)) {
          res.writeHead(400).end('Invalid touch data.');
          return;
        }
        if (active !== child || !activeReady || child.stdin.destroyed) {
          res.writeHead(409).end('The viewer disconnected.');
          return;
        }
        if (pendingTouch) {
          res.writeHead(429).end('A touch gesture is still pending.');
          return;
        }
        touchId = touchId % 2147483647 + 1;
        const id = touchId;
        const timer = setTimeout(() => {
          finishTouch(504, 'Touch result is unknown; the gesture may have been sent.', child);
          if (!child.stdin.destroyed) child.stdin.end('\n');
        }, 5000);
        pendingTouch = { id, child, response: res, timer };
        child.stdin.write(`T ${id} ${gesture.x0} ${gesture.y0} ${gesture.x1} ${gesture.y1}\n`, (error) => {
          if (error) finishTouch(503, 'Touch result is unknown; the gesture may have been sent.', child);
        });
      });
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(404).end();
      req.resume();
      return;
    }
    if (req.url.startsWith('/pair/')) {
      const now = Date.now();
      failedPairings = failedPairings.filter((time) => now - time < 60000);
      if (failedPairings.length >= 5) {
        const retryAfter = Math.max(1, Math.ceil((60000 - (now - failedPairings[0])) / 1000));
        pairingError(res, 429, 'Too many incorrect codes. Try again in ' + retryAfter + ' seconds.',
          { 'Retry-After': String(retryAfter) });
        return;
      }
      const match = /^\/pair\/([A-HJ-NP-Z2-9]{8})\/?$/i.exec(req.url);
      if (!match || !crypto.timingSafeEqual(Buffer.from(match[1].toUpperCase()), accessCode)) {
        failedPairings.push(now);
        pairingError(res, 404, 'Incorrect access code.');
        return;
      }
      res.writeHead(303, {
        Location: root,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer'
      }).end();
      return;
    }
    if (req.url === '/app/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; img-src 'self'; frame-src http: https:; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff'
      }).end(app);
      return;
    }
    if (req.url === '/app/manifest.appcache') {
      res.writeHead(200, {
        'Content-Type': 'text/cache-manifest; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      }).end(appManifest);
      return;
    }
    let streamOptions = null;
    if (req.url === root + 'stream') {
      streamOptions = { fps, quality, scale };
    } else if (req.url.startsWith(root + 'stream?')) {
      const params = new URLSearchParams(req.url.slice((root + 'stream?').length));
      const entries = [...params.entries()];
      if (entries.length > 0 && entries.length <= 3 &&
          entries.every(([key, value]) =>
            (key === 'scale' && ['50', '75', '100'].includes(value)) ||
            (key === 'quality' && ['60', '70', '80'].includes(value)) ||
            (key === 'fps' && ['30', '60'].includes(value))) &&
          params.getAll('scale').length <= 1 && params.getAll('quality').length <= 1 &&
          params.getAll('fps').length <= 1) {
        streamOptions = {
          fps: params.has('fps') ? Number(params.get('fps')) : fps,
          quality: params.has('quality') ? Number(params.get('quality')) : quality,
          scale: params.has('scale') ? Number(params.get('scale')) : scale
        };
      }
    }
    if (req.url !== root && !streamOptions && req.url !== root + 'ready' && req.url !== root + 'health' &&
        req.url !== root + 'icon.png' && req.url !== '/app/icon.png') {
      res.writeHead(404).end();
      return;
    }
    if (req.url === root) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; img-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff'
      }).end(page);
      return;
    }
    if (req.url === root + 'icon.png' || req.url === '/app/icon.png') {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff'
      }).end(icon);
      return;
    }
    if (req.url === root + 'ready') {
      if (!active) {
        res.writeHead(409).end();
        return;
      }
      activeReady = true;
      lastHealth = Date.now();
      console.log('The iPad decoded a frame from the virtual display.');
      res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (req.url === root + 'health') {
      if (active) lastHealth = Date.now();
      res.writeHead(active ? 204 : 409, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (active || starting) {
      res.writeHead(409, { 'Content-Type': 'text/plain' }).end('A viewer is already connected.');
      return;
    }
    if (displayControl) {
      starting = true;
      try {
        await displayControl.enable();
      } catch (error) {
        console.error(`Display activation failed: ${error.message}`);
        if (!res.destroyed) res.writeHead(503).end('Could not activate the virtual display.');
        return;
      } finally {
        starting = false;
      }
      if (res.destroyed) {
        displayControl.idle();
        return;
      }
    }
    const captureOptions = { fps: streamOptions.fps, quality: streamOptions.quality, scale: streamOptions.scale };
    if (allowTouch) captureOptions.allowTouch = true;
    let child;
    try { child = capture(captureOptions); }
    catch (error) {
      console.error(`Capture failed: ${error.message}`);
      if (displayControl) displayControl.idle();
      res.writeHead(503).end('Could not start virtual display capture.');
      return;
    }
    active = child;
    lastHealth = Date.now();
    activeReady = false;
    let bytes = Buffer.alloc(0);
    let frameSize = null;
    let blocked = false;
    let failed = false;
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.flushHeaders();

    function fail(message) {
      if (failed) return;
      failed = true;
      console.error(`Capture failed: ${message}`);
      stopCapture();
      res.destroy();
    }
    const lease = displayControl ? setInterval(() => {
      if (Date.now() - lastHealth > 30000) fail('viewer heartbeat timed out');
    }, 5000) : null;
    if (lease) lease.unref();
    let stopTimer;
    let captureClosed = false;
    function stopCapture() {
      if (captureClosed) return;
      if (!stopTimer) {
        stopTimer = setTimeout(() => {
          console.error('Capture did not stop after disconnect; terminating the capture process.');
          child.kill();
        }, 5000);
        stopTimer.unref();
      }
      if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end('\n');
    }
    res.on('drain', () => { blocked = false; });
    res.on('close', () => {
      if (active === child) activeReady = false;
      finishTouch(503, 'Touch result is unknown; the gesture may have been sent.', child);
      stopCapture();
    });
    res.on('error', (error) => fail(error.message));
    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE') fail(error.message);
    });
    let stderrBuffer = '';
    child.stderr.on('data', (data) => {
      stderrBuffer += data.toString('utf8');
      let newline;
      while ((newline = stderrBuffer.indexOf('\n')) !== -1) {
        const line = stderrBuffer.slice(0, newline).replace(/\r$/, '');
        stderrBuffer = stderrBuffer.slice(newline + 1);
        const match = /^TOUCH (\d+) OK$/.exec(line);
        if (allowTouch && match && pendingTouch && pendingTouch.child === child &&
            pendingTouch.id === Number(match[1])) finishTouch(204, '', child);
        else process.stderr.write(line + '\n');
      }
      if (stderrBuffer.length > 65536) {
        process.stderr.write(stderrBuffer);
        stderrBuffer = '';
      }
    });
    child.on('error', (error) => fail(error.message));
    child.on('close', (code, signal) => {
      captureClosed = true;
      clearInterval(lease);
      clearTimeout(stopTimer);
      if (stderrBuffer) process.stderr.write(stderrBuffer);
      if (active === child) { active = null; activeReady = false; }
      if (displayControl) displayControl.idle();
      finishTouch(503, 'Touch result is unknown; the gesture may have been sent.', child);
      if (!res.destroyed) {
        if (code !== 0) fail(`process exited with ${signal || code}`);
        else res.end();
      }
    });
    child.stdout.on('error', (error) => fail(error.message));
    child.stdout.on('data', (chunk) => {
      if (failed || res.destroyed) return;
      bytes = Buffer.concat([bytes, chunk]);
      while (true) {
        if (frameSize === null) {
          if (bytes.length < 4) return;
          frameSize = bytes.readUInt32LE(0);
          bytes = bytes.subarray(4);
          if (frameSize === 0 || frameSize > MAX_FRAME) {
            fail('invalid encoded frame length');
            return;
          }
        }
        if (bytes.length < frameSize) return;
        const frame = bytes.subarray(0, frameSize);
        bytes = bytes.subarray(frameSize);
        frameSize = null;
        if (!blocked) {
          const header = Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`);
          blocked = !res.write(Buffer.concat([header, frame, Buffer.from('\r\n')]));
        }
      }
    });
  };
  let lastHealth = 0;
  const server = tls
    ? https.createServer({ key: tls.key, cert: tls.cert, minVersion: 'TLSv1.2' }, handler)
    : http.createServer(handler);
  if (displayControl) {
    server.on('close', () => displayControl.close());
  }
  return server;
}

if (require.main === module) {
  const [address, clientAddress, portText = '8766'] = process.argv.slice(2);
  const port = Number(portText);
  const fps = process.env.IPAD_CAPTURE_FPS === undefined ? 30 : Number(process.env.IPAD_CAPTURE_FPS);
  const quality = process.env.IPAD_CAPTURE_QUALITY === undefined ? 80 : Number(process.env.IPAD_CAPTURE_QUALITY);
  const scale = process.env.IPAD_CAPTURE_SCALE === undefined ? 100 : Number(process.env.IPAD_CAPTURE_SCALE);
  const certPath = process.env.IPAD_TLS_CERT;
  const keyPath = process.env.IPAD_TLS_KEY;
  const touchSetting = process.env.IPAD_ENABLE_TOUCH;
  const allowTouch = touchSetting === '1';
  const hasCert = certPath !== undefined;
  const hasKey = keyPath !== undefined;
  if (!isLocalAddress(address) || net.isIP(clientAddress) !== 4 ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      !Number.isInteger(fps) || fps < 1 || fps > 60 ||
      !Number.isInteger(quality) || quality < 20 || quality > 90 ||
      !Number.isInteger(scale) || scale < 25 || scale > 100 ||
      (touchSetting !== undefined && touchSetting !== '0' && touchSetting !== '1') ||
      (allowTouch && !hasCert) ||
      hasCert !== hasKey || (hasCert && (!certPath || !keyPath))) {
    console.error('Usage: node server.js <local-wifi-ip> <ipad-ip> [port]');
    console.error('IPAD_CAPTURE_FPS must be 1-60; IPAD_CAPTURE_QUALITY must be 20-90.');
    console.error('IPAD_CAPTURE_SCALE must be 25-100 percent.');
    console.error('Set both IPAD_TLS_CERT and IPAD_TLS_KEY for HTTPS, or neither for HTTP.');
    console.error('IPAD_ENABLE_TOUCH must be 0 or 1; touch requires HTTPS.');
    process.exitCode = 1;
  } else {
    let check = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-File', captureScript, '-CheckAvailable'],
      { encoding: 'utf8', windowsHide: true });
    if (check.error || check.status !== 0) {
      const repair = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-File',
        path.join(__dirname, 'ensure-vdd.ps1'), '-Repair'], { encoding: 'utf8', windowsHide: false });
      if (!repair.error && repair.status === 0) {
        check = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-File', captureScript, '-CheckAvailable'],
          { encoding: 'utf8', windowsHide: true });
      }
    }
    if (check.error || check.status !== 0) {
      console.error('Virtual display check failed:', check.error ? check.error.message : check.stderr.trim());
      process.exitCode = 1;
    } else {
      const token = process.env.IPAD_DISPLAY_TOKEN === undefined
        ? crypto.randomBytes(24).toString('hex') : process.env.IPAD_DISPLAY_TOKEN;
      const tls = hasCert ? tlsCredentialsForAddress(address, certPath, keyPath) : undefined;
      let controller;
      const displayControl = {
        async enable() {
          if (!controller) throw new Error('Display controller is not ready.');
          await controller.enable();
        },
        idle() { if (controller) controller.idle(); },
        close() { if (controller) controller.close(); }
      };
      const server = createServer({ clientAddress, token, fps, quality, scale, tls, allowTouch, displayControl });
      function stop() {
        displayControl.close();
        server.close();
        server.closeAllConnections();
      }
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      process.once('exit', () => displayControl.close());
      server.on('error', (error) => {
        console.error(`Streaming server failed: ${error.message}`);
        process.exitCode = 1;
      });
      server.listen(port, address, () => {
        controller = createDisplayController({ onError(message) {
          console.error(message);
          process.exitCode = 1;
          stop();
        } });
        console.log(check.stdout.trim());
        console.log(`Capture target: ${fps} FPS, ${scale}% size, JPEG quality ${quality}.`);
        const accessCode = accessCodeForToken(token);
        console.log(`Access code: ${accessCode}`);
        console.log(`iPad URL: ${tls ? 'https' : 'http'}://${address}:${port}/pair/${accessCode}/`);
        console.log(`Connection app: ${tls ? 'https' : 'http'}://${address}:${port}/app/#${accessCode}`);
        console.log(tls
          ? 'Use only a certificate trusted and verified on the iPad. Press Ctrl+C to stop.'
          : 'The stream is unencrypted; use only trusted Wi-Fi. Press Ctrl+C to stop.');
        if (allowTouch) console.log('Touch is enabled for this HTTPS server; the iPad must opt in.');
      });
    }
  }
}

module.exports = { createServer, tlsCredentialsForAddress, accessCodeForToken };
