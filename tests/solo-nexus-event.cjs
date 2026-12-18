const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');

const calls = [];
const window = {AndroidBridge: {
  nexusDeviceId: () => 'synthetic-device',
  submitSoloNexus: event => { calls.push(JSON.parse(event)); return true; }
}};
const context = {
  window, crypto: {randomUUID}, saveEventLog() {},
  document: { getElementById: id => id === 'soloVideo'
    ? {videoWidth: 640, videoHeight: 480}
    : {addEventListener() {}} }
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../public/js/nexus-event.js'),'utf8'),context);
const event = {time: '2026-12-18T12:00:00Z'};
assert.equal(window.CamNetNexus.submit(event,null,undefined,'data:image/jpeg;base64,/9j/'),true);
assert.equal(calls.length,1);
assert.equal(calls[0].source,'motion');
assert.equal(calls[0].detected_at,event.time);
assert.equal(calls[0].snapshot.width,320);
assert.equal(calls[0].snapshot.height,240);
assert.equal(calls[0].clip_supported,false);
assert.equal(event.nexus,'Pending');
window.__soloNexusResult(calls[0].event_id,'STUB: synthetic frame');
assert.equal(event.nexus,'STUB: synthetic frame');
window.__soloNexusResult(calls[0].event_id,'duplicate callback');
assert.equal(event.nexus,'STUB: synthetic frame');
const smart = {time:event.time};
assert.equal(window.CamNetNexus.submit(smart,'car',0.91,'data:image/jpeg;base64,/9j/'),true);
assert.equal(calls[1].confidence,0.91);
assert.equal(calls[1].label,'car');
assert.equal(window.CamNetNexus.submit({},null,undefined,''),false);
window.AndroidBridge.submitSoloNexus=()=>{ throw Error('simulated bridge failure'); };
assert.equal(window.CamNetNexus.submit({time:event.time},null,undefined,'data:image/jpeg;base64,/9j/'),false);
console.log('PASS Solo motion/smart envelopes and duplicate callback suppression (synthetic JS test)');
