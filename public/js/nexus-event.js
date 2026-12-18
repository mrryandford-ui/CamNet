/* Solo sends a single immutable detection envelope. Authentication stays native. */
(() => {
  let sequence = 0;
  const pending = new Map();
  const bridge = () => window.AndroidBridge;
  function submitEvent(historyEvent, detectedClass, confidence, snapshot) {
    const native = bridge();
    if (!native?.nexusDeviceId || !snapshot) return false;
    const deviceId = native.nexusDeviceId();
    if (!deviceId) return false;
    const video = document.getElementById('soloVideo');
    const eventId = crypto.randomUUID();
    const data = snapshot.split(',')[1];
    if (!data || data.length > 699052) return false;
    const event = {
      api_version: '1', device_id: deviceId, event_id: eventId,
      detected_at: historyEvent.time, source: detectedClass ? 'smart' : 'motion',
      label: detectedClass || 'motion', sequence: ++sequence,
      snapshot: { mime: 'image/jpeg', data, width: 320,
        height: Math.round(320 * video.videoHeight / video.videoWidth) },
      clip_supported: false
    };
    if (detectedClass) event.confidence = confidence;
    if (!native.submitSoloNexus(JSON.stringify(event))) return false;
    historyEvent.nexus = 'Pending';
    pending.set(eventId, historyEvent);
    saveEventLog();
    return true;
  }
  function submit(historyEvent, detectedClass, confidence, snapshot) {
    try {
      return submitEvent(historyEvent, detectedClass, confidence, snapshot);
    } catch (_) {
      // Local motion alerts must survive a disabled or failing Nexus bridge.
      return false;
    }
  }
  window.__soloNexusResult = (eventId, result) => {
    const event = pending.get(eventId);
    if (!event) return;
    pending.delete(eventId);
    event.nexus = result;
    saveEventLog();
  };
  document.getElementById('soloNexusSettings').addEventListener('click', () => {
    bridge()?.configureSoloNexus?.();
  });
  window.CamNetNexus = { submit };
})();
