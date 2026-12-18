const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const evidence = path.resolve(process.argv[2]);
const port = Number(fs.readFileSync(path.join(evidence, 'webview-test-port.txt'), 'utf8'));
const source = fs.readFileSync(path.join(__dirname, 'solo-fixture.js'), 'utf8');
// Keep the actual AndroidBridge, including its snapshot-to-MediaStore method.
const fixture = source.slice(0, source.indexOf('  window.savedSnapshots =')) + '\n})();';
async function main() {
  const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const ws = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
  await once(ws, 'open');
  let id = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const token = ++id;
    pending.set(token, m => m.error ? reject(Error(m.error.message)) : resolve(m.result));
    ws.send(JSON.stringify({id: token, method, params}));
  });
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  async function waitFor(expression, label) {
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      try { if (await evaluate(expression)) return; } catch {}
      await delay(400);
    }
    throw Error('Timed out: ' + label);
  }
  try {
    await call('Page.enable');
    await call('Runtime.enable');
    await waitFor("!!document.querySelector('button[onclick=\"AndroidBridge.startSolo()\"]')", 'Android Home');
    const injection = await call('Page.addScriptToEvaluateOnNewDocument', {source: fixture});
    await evaluate("document.querySelector('button[onclick=\"AndroidBridge.startSolo()\"]').click()");
    await waitFor("document.getElementById('soloVideo')?.videoWidth > 0 && document.getElementById('soloCameraSelect')?.options.length === 2", 'Android Solo synthetic input');
    console.log('PASS Android Home to Solo, synthetic video and camera list');
    await evaluate("document.getElementById('soloSettingsBtn').click(); document.getElementById('soloCameraSelect').value = 'synthetic'; document.getElementById('soloCameraSelect').dispatchEvent(new Event('change')); document.getElementById('soloAutoSnapToggle').click()");
    await waitFor("!mediaBusy && !!localStream && document.getElementById('soloVideo').videoWidth > 0", 'selected camera');
    await evaluate("document.getElementById('soloArmBtn').click()");
    await waitFor("events.length > 0 && !!events[0].snapshot", 'Android motion and snapshot request');
    const event = await evaluate('events[0]');
    assert.match(event.snapshot, /^CamNet_Solo_.*\.jpg$/);
    fs.writeFileSync(path.join(evidence, 'android-synthetic-event.json'), JSON.stringify(event, null, 2));
    console.log('PASS Android motion event and snapshot request:', event);
    await evaluate("document.getElementById('soloEventLog').scrollIntoView({block:'center'})");
    const screenshot = await call('Page.captureScreenshot', {format:'png'});
    fs.writeFileSync(path.join(evidence, 'android-synthetic-event.png'), Buffer.from(screenshot.data, 'base64'));
    await evaluate("document.getElementById('soloHomeBtn').click()");
    await waitFor("!!document.querySelector('button[onclick=\"AndroidBridge.startSolo()\"]')", 'Solo return Home');
    await evaluate("document.querySelector('button[onclick=\"AndroidBridge.startSolo()\"]').click()");
    await waitFor("document.getElementById('soloEventLog')?.textContent.includes('Motion') && document.getElementById('soloCameraSelect')?.value === 'synthetic'", 'persisted Android event history and camera selection');
    assert.equal(await evaluate("JSON.parse(localStorage.getItem('camnet.solo.autoSnapEnabled'))"), true);
    await evaluate("document.getElementById('soloHomeBtn').click()");
    await call('Page.removeScriptToEvaluateOnNewDocument', {identifier: injection.identifier});
    assert.deepEqual(errors, []);
    console.log('PASS Android Solo return Home, retained camera, settings and event history; no uncaught JavaScript exceptions');
  } finally {
    ws.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
