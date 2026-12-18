const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const evidence = path.resolve(process.argv[2]);
const chrome = process.argv[3];
const fixture = fs.readFileSync(path.join(__dirname, 'solo-fixture.js'), 'utf8');
const page = fs.readFileSync(path.join(root, 'public/solo.html'), 'utf8');
const html = page.replace('<head>', '<head><script src="/fixture.js"></script>');
assert.notEqual(page, html);
const server = http.createServer((req, res) => {
  if (req.url === '/solo.html') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(html); }
  if (req.url === '/fixture.js') { res.setHeader('Content-Type', 'application/javascript'); return res.end(fixture); }
  if (req.url === '/css/app.css') {
    res.setHeader('Content-Type', 'text/css');
    return res.end(fs.readFileSync(path.join(root, 'public/css/app.css')));
  }
  if (req.url === '/js/solo.js') {
    res.setHeader('Content-Type', 'application/javascript');
    return res.end(fs.readFileSync(path.join(root, 'public/js/solo.js')));
  }
  res.writeHead(404).end();
});
async function waitFor(fn, description, timeout = 18000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return;
    await delay(200);
  }
  throw Error('Timed out: ' + description);
}
async function main() {
  fs.mkdirSync(evidence, { recursive: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const profile = fs.mkdtempSync(path.join(evidence, 'browser-profile-'));
  const target = 'http://127.0.0.1:' + server.address().port + '/solo.html';
  const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'],
    { windowsHide: true, stdio: 'ignore' });
  let ws;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    await waitFor(() => fs.existsSync(portFile), 'Chrome debugging endpoint');
    const port = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
    const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
    await once(ws, 'open');
    const pending = new Map();
    const exceptions = [];
    let id = 0;
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
      if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.text);
    };
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const token = ++id;
      pending.set(token, m => m.error ? reject(Error(m.error.message)) : resolve(m.result));
      ws.send(JSON.stringify({ id: token, method, params }));
    });
    const evaluate = async expression => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    await call('Runtime.enable');
    await call('Page.enable');
    await call('Emulation.setDeviceMetricsOverride', { width: 430, height: 932, deviceScaleFactor: 1, mobile: true });
    await call('Page.navigate', { url: target });
    await waitFor(() => evaluate("document.getElementById('soloVideo')?.videoWidth > 0 && document.getElementById('soloCameraSelect')?.options.length === 2"), 'synthetic video and camera selector');
    console.log('PASS synthetic camera list and video');
    await evaluate("document.getElementById('soloSettingsBtn').click(); document.getElementById('soloCameraSelect').value = 'synthetic'; document.getElementById('soloCameraSelect').dispatchEvent(new Event('change')); document.getElementById('soloAutoSnapToggle').click()");
    await waitFor(() => evaluate("document.getElementById('soloVideo').videoWidth > 0 && !mediaBusy && !!localStream"), 'selected camera video');
    await evaluate("if (!document.getElementById('soloArmBtn').classList.contains('armed')) document.getElementById('soloArmBtn').click()");
    try {
      await waitFor(() => evaluate("window.savedSnapshots.length > 0 && document.getElementById('soloEventLog').innerText.includes('Motion')"), 'motion and snapshot');
    } catch (error) {
      console.error('Detector state:', await evaluate("({armed, motionRunning, motionConsec, soloMotionCount, autoSnapEnabled, videoWidth: document.getElementById('soloVideo').videoWidth, exceptions: window.savedSnapshots.length})"));
      console.error('Page errors:', exceptions);
      throw error;
    }
    const result = await evaluate("({events: JSON.parse(localStorage.getItem('camnet.solo.events')), snapshot: window.savedSnapshots[0]})");
    assert.match(result.snapshot.data, /^data:image\/jpeg;base64,/);
    assert.equal(result.events[0].snapshot, result.snapshot.filename);
    console.log('PASS detected synthetic motion, JPEG snapshot requested and event recorded:', result.events[0]);
    fs.writeFileSync(path.join(evidence, 'synthetic-snapshot.jpg'), Buffer.from(result.snapshot.data.split(',')[1], 'base64'));
    await evaluate("document.getElementById('soloEventLog').scrollIntoView({block:'center'})");
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(evidence, 'solo-browser-detection.png'), Buffer.from(shot.data, 'base64'));
    await call('Page.reload');
    await waitFor(() => evaluate("document.getElementById('soloEventLog')?.innerText.includes('Motion') && document.getElementById('soloCameraSelect')?.value === 'synthetic'"), 'persisted history and camera');
    assert.equal(await evaluate("JSON.parse(localStorage.getItem('camnet.solo.autoSnapEnabled'))"), true);
    assert.deepEqual(exceptions, []);
    console.log('PASS camera, settings and event history persist after reload; no uncaught JavaScript exceptions');
    await evaluate("setSyntheticCameraAvailable(false); document.getElementById('soloCameraRetry').click()");
    await waitFor(() => evaluate("!mediaBusy && !localStream && document.getElementById('_solo_toast')?.innerText.includes('Allow camera access')"), 'permission-denial explanation');
    await evaluate("document.getElementById('soloArmBtn').click()");
    assert.equal(await evaluate("armed"), false);
    await evaluate("setSyntheticCameraAvailable(true); document.getElementById('soloCameraRetry').click()");
    await waitFor(() => evaluate("!mediaBusy && !!localStream && document.getElementById('soloVideo').videoWidth > 0"), 'camera retry');
    assert.deepEqual(exceptions, []);
    console.log('PASS camera denial explanation, arm guard and successful retry');
  } finally {
    ws?.close();
    child.kill();
    server.closeAllConnections();
    server.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; server.close(); });
