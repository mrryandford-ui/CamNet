/* Camera-disabled emulator only. Requires ADB reverse to isolated Nexus and
 * disposable CAMNET_EVENT_TOKEN supplied by the test process environment. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');
const [adbPath, serial, port, evidence] = process.argv.slice(2);
assert.match(serial, /^emulator-\d+$/);
assert.ok(process.env.CAMNET_EVENT_TOKEN);
const adb = (...args) => execFileSync(adbPath, ['-s', serial, ...args], {stdio: ['ignore','pipe','pipe']});
const source = fs.readFileSync(path.join(__dirname,'solo-fixture.js'),'utf8');
const fixture = source.slice(0, source.indexOf('  window.savedSnapshots =')) + '\n})();';

async function run() {
  const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const ws = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
  await once(ws,'open');
  let seq = 0;
  const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const call = (method,params={}) => new Promise((resolve,reject) => {
    const id = ++seq;
    pending.set(id,m => m.error ? reject(Error(m.error.message)) : resolve(m.result));
    ws.send(JSON.stringify({id,method,params}));
  });
  const evalJS = async expression => {
    const r = await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if (r.exceptionDetails) throw Error('WebView evaluation failed');
    return r.result.value;
  };
  async function waitFor(expression,limit=30000) {
    const deadline=Date.now()+limit;
    while(Date.now()<deadline) {
      try { const value=await evalJS(expression); if(value) return value; } catch {}
      await delay(300);
    }
    throw Error('WebView condition timed out: '+expression);
  }
  function tap(bounds) {
    const [x1,y1,x2,y2]=bounds.match(/\d+/g).map(Number);
    adb('shell','input','tap',String((x1+x2)>>1),String((y1+y2)>>1));
  }
  try {
    await call('Page.enable');
    await waitFor("!!document.querySelector('button[onclick=\"AndroidBridge.startSolo()\"]')");
    await call('Page.addScriptToEvaluateOnNewDocument',{source:fixture});
    await evalJS("document.querySelector('button[onclick=\"AndroidBridge.startSolo()\"]').click()");
    await waitFor("document.getElementById('soloVideo')?.videoWidth > 0");
    const bounds=n=>n.match(/bounds="([^"]+)"/)[1];
    const dumpNodes=async()=>{
      for(let attempt=0;attempt<4;attempt++){
        try {
          adb('shell','uiautomator','dump','--compressed','/sdcard/phase2-dialog.xml');
          const xml=adb('shell','cat','/sdcard/phase2-dialog.xml').toString();
          return Array.from(xml.matchAll(/<node [^>]+>/g),m=>m[0]);
        } catch(error) {
          if(attempt===3) throw error;
          await delay(1200);
        }
      }
    };
    let nodes;
    await evalJS("document.getElementById('soloSettingsBtn').click(); document.getElementById('soloNexusSettings').click()");
    for(let attempt=0;attempt<5;attempt++) {
      await delay(1000);
      nodes=await dumpNodes();
      if(nodes.some(n=>n.includes('class="android.widget.EditText"'))) break;
      const overlay=nodes.find(n=>n.includes('text="Got it"') || n.includes('text="Wait"'));
      if (overlay) tap(bounds(overlay));
    }
    if(await evalJS("!!AndroidBridge.nexusDeviceId()")) {
      const disable=nodes.find(n=>n.includes('text="Disable"') || n.includes('text="DISABLE"'));
      assert.ok(disable,'Previous disposable credential must be cleared');
      tap(bounds(disable));
      await waitFor("!AndroidBridge.nexusDeviceId()");
      await evalJS("document.getElementById('soloNexusSettings').click()");
      await delay(800);
      nodes=await dumpNodes();
    }
    const fields=nodes.filter(n=>n.includes('class="android.widget.EditText"'));
    const save=nodes.find(n=>n.includes('text="Save"') || n.includes('text="SAVE"'));
    assert.equal(fields.length,2,'Nexus settings dialog must expose two input fields');
    assert.ok(save);
    tap(bounds(fields[0]));
    const endpoint='http://127.0.0.1:18765/api/camnet/v1/events';
    if(!fields[0].includes('text="'+endpoint+'"')) {
      adb('shell','input','text',endpoint);
    }
    await delay(500);
    nodes=await dumpNodes();
    const updatedFields=nodes.filter(n=>n.includes('class="android.widget.EditText"'));
    assert.equal(updatedFields.length,2);
    tap(bounds(updatedFields[1]));
    adb('shell','input','text',process.env.CAMNET_EVENT_TOKEN);
    await delay(500);
    const ime=adb('shell','dumpsys','input_method').toString();
    if (/mInputShown=true|mIsInputViewShown=true/.test(ime)) {
      adb('shell','input','keyevent','4');
      await delay(500);
    }
    // Use the dialog's current measured geometry; opening the keyboard can resize it.
    nodes=await dumpNodes();
    const updatedSave=nodes.find(n=>n.includes('text="Save"') || n.includes('text="SAVE"'));
    assert.ok(updatedSave,'Save button must remain visible');
    tap(bounds(updatedSave));
    await waitFor("!!AndroidBridge.nexusDeviceId()");
    await evalJS("ntfyUrl=''; recordOnMotion=false; autoSnapEnabled=false");
    await evalJS("document.getElementById('soloCameraSelect').value='synthetic'; document.getElementById('soloCameraSelect').dispatchEvent(new Event('change'))");
    await waitFor("!mediaBusy && !!localStream && document.getElementById('soloVideo').videoWidth > 0");
    const start=Date.now();
    const prior=await evalJS("events[0]?.time || ''");
    const fresh="events[0]?.time !== "+JSON.stringify(prior);
    await evalJS("document.getElementById('soloArmBtn').click()");
    await waitFor(fresh+" && events[0]?.nexus");
    await evalJS("setArmed(false)");
    const result=await waitFor(fresh+" && events[0]?.nexus && events[0].nexus !== 'Pending' && events[0]",180000);
    fs.writeFileSync(path.join(evidence,'solo-nexus-result.json'),JSON.stringify(result,null,2));
    console.log('Solo result elapsed_ms='+ (Date.now()-start) + ' result=' + result.nexus);
    if (process.env.CAMNET_PHASE2_MODE === 'real') {
      assert.ok(result.nexus && !/STUB:|unavailable|HTTP \d+|timed out|Invalid AI response/.test(result.nexus));
    } else {
      assert.match(result.nexus,/STUB: Synthetic alternating test frame/);
    }
    adb('shell','cmd','statusbar','expand-notifications');
    await delay(3000);
    fs.writeFileSync(path.join(evidence,'notification.png'),adb('exec-out','screencap','-p'));
    adb('shell','cmd','statusbar','collapse');
    if(process.env.CAMNET_PHASE2_MODE === 'real') return;
    async function inject(label, confidence, expected) {
      await evalJS("onMotionDetected("+JSON.stringify(label)+","+JSON.stringify(confidence)+")");
      const result=await waitFor("events[0]?.nexus && events[0].nexus !== 'Pending' && events[0]",180000);
      assert.match(result.nexus,expected);
      console.log('Synthetic injection result='+result.nexus);
    }
    const scenario=path.join(evidence,'stub-scenario.txt');
    fs.writeFileSync(scenario,'lost-ack');
    await inject(null,null,/STUB: Synthetic alternating test frame/);
    fs.writeFileSync(scenario,'');
    await inject('invalid-class',0.8,/Nexus HTTP 400/);
    fs.writeFileSync(scenario,'timeout');
    await inject(null,null,/Nexus HTTP 502/);
    fs.writeFileSync(scenario,'');
    adb('reverse','--remove','tcp:18765');
    try { await inject(null,null,/Nexus unreachable or timed out/); }
    finally { adb('reverse','tcp:18765','tcp:18765'); }
  } finally { ws.close(); }
}
run().catch(e=>{
  const secret=process.env.CAMNET_EVENT_TOKEN;
  console.error(String(e.message).split(secret).join('[redacted]'));
  process.exitCode=1;
});
