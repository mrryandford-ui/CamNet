/* Synthetic camera fixture used by the standalone browser regression only.
   This file lives outside public/ and Android assets. */
(() => {
  const source = document.createElement('canvas');
  source.width = 320;
  source.height = 240;
  const ctx = source.getContext('2d');
  let tick = 0;
  const paint = () => {
    ctx.fillStyle = ['#000', '#fff', '#444', '#ccc'][tick++ % 4];
    ctx.fillRect(0, 0, source.width, source.height);
  };
  paint();
  setInterval(paint, 400);
  const camera = { kind: 'videoinput', deviceId: 'synthetic', label: 'Synthetic test camera' };
  let available = true;
  window.setSyntheticCameraAvailable = value => { available = value; };
  Object.defineProperty(navigator, 'mediaDevices', { value: {
    enumerateDevices: async () => [camera],
    getUserMedia: async () => {
      if (!available) throw new DOMException('Test permission denied', 'NotAllowedError');
      return source.captureStream(20);
    },
  }});
  window.savedSnapshots = [];
  window.AndroidBridge = {
    saveSnapshot: (data, filename) => window.savedSnapshots.push({ data, filename }),
    fireMotionAlert: () => {},
    startStreaming: () => {},
    stopStreaming: () => {},
  };
})();
