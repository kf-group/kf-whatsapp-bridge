// GET /voice: the small recorder window of the KF WhatsApp Chat page. Google does not let the chat page itself
// use the microphone, so it opens this window, which hands the recording back to the chat. Nothing is stored here.
const crypto = require('crypto');

const SCRIPT = String.raw`
const $ = id => document.getElementById(id), chat = window.opener, FROM = /^https:\/\/[a-z0-9-]+-script\.googleusercontent\.com$/;
let origin = '', rec, stream, ctx, parts, timer, started, file, dropped;
const say = t => { $('say').textContent = t; };
const show = (...ids) => ['start', 'stop', 'again', 'send', 'play'].forEach(i => { $(i).hidden = !ids.includes(i); });
window.addEventListener('message', e => {                     // only the chat page that opened this window
  if (!chat || e.source !== chat || !FROM.test(e.origin) || !e.data || e.data.kf !== 'voice-for') return;
  origin = e.origin; $('who').textContent = 'For ' + String(e.data.name || '').slice(0, 80); if (!rec) start();
});
async function start() {
  file = null; parts = []; dropped = false; show(); say('Allow the microphone if the browser asks.');
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } }); }
  catch (e) { show('start'); return say(e.name === 'NotAllowedError' ? 'The microphone is blocked. Allow it from the icon in the address bar, then press Record.' : 'No microphone was found on this device.'); }
  ctx = new AudioContext(); const out = ctx.createMediaStreamDestination(); out.channelCount = 1; ctx.createMediaStreamSource(stream).connect(out);   // one channel, as WhatsApp needs
  const type = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/mp4'].find(t => MediaRecorder.isTypeSupported(t));
  rec = new MediaRecorder(out.stream, { mimeType: type, audioBitsPerSecond: 24000 });
  rec.ondataavailable = e => { if (e.data.size) parts.push(e.data); }; rec.onstop = done; rec.start(500);
  started = Date.now(); clearInterval(timer); timer = setInterval(tick, 250); tick(); show('stop'); say('Recording…'); document.body.classList.add('on');
}
function tick() { const s = Math.floor((Date.now() - started) / 1000); $('time').textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); if (s >= 600) stop(); }
function stop() { if (rec && rec.state !== 'inactive') rec.stop(); }
async function done() {
  clearInterval(timer); document.body.classList.remove('on'); stream.getTracks().forEach(t => t.stop()); ctx.close();
  if (dropped) return;
  try {
    const type = rec.mimeType.split(';')[0]; let b = new Uint8Array(await new Blob(parts).arrayBuffer());
    if (type === 'audio/webm') b = toOgg(b);
    file = type === 'audio/mp4' ? { data: b.buffer, mime: 'audio/mp4', name: 'Voice note.m4a' } : { data: b.buffer, mime: 'audio/ogg', name: 'Voice note.ogg' };
    $('play').src = URL.createObjectURL(new Blob([file.data], { type: file.mime })); show('play', 'again', 'send'); say('Listen to it, then send.');
  } catch (e) { show('again'); say('The recording did not work. Try again.'); }
}
$('start').onclick = $('again').onclick = start; $('stop').onclick = stop;
$('cancel').onclick = () => { dropped = true; stop(); window.close(); };
$('send').onclick = () => {
  if (!file || !chat || chat.closed) return say('The chat page was closed. Open it again and record from there.');
  chat.postMessage(Object.assign({ kf: 'voice' }, file), origin); window.close();
};
if (chat) { chat.postMessage({ kf: 'voice-ready' }, '*'); say('Connecting to the chat…'); } else { show(); say('Open this window with the microphone button in the KF WhatsApp Chat.'); }

// Browsers record Opus sound in a WebM box; WhatsApp wants the same sound in an Ogg box. The sound itself is not changed.
function toOgg(b) {
  const packets = []; let head = null, i = 0;
  const num = keep => { let n = 1, m = 128; while (n < 9 && !(b[i] & m)) { n++; m >>= 1; } let v = keep ? b[i] : b[i] & (m - 1); for (let k = 1; k < n; k++) v = v * 256 + b[i + k]; i += n; return v; };
  while (i < b.length) {
    const id = num(true), size = num(false);
    if ([0x18538067, 0x1F43B675, 0x1654AE6B, 0xAE, 0xA0].includes(id)) continue;       // look inside these
    if (id === 0x63A2) head = b.slice(i, i + size);
    if (id === 0xA3 || id === 0xA1) packets.push(b.slice(i + 4, i + size));
    i += size;
  }
  if (!head || !packets.length) throw new Error('no sound');
  const table = Array.from({ length: 256 }, (_, n) => { let r = n << 24; for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1; return r >>> 0; });
  const samples = p => { const c = p[0] >> 3, f = c < 12 ? [480, 960, 1920, 2880][c & 3] : c < 16 ? [480, 960][c & 1] : [120, 240, 480, 960][c & 3], k = p[0] & 3; return f * (k === 0 ? 1 : k < 3 ? 2 : p[1] & 63); };
  const pages = [], serial = Math.floor(Math.random() * 2 ** 31); let seq = 0;
  const page = (list, at, flag) => {
    const seg = []; list.forEach(p => { let n = p.length; while (n >= 255) { seg.push(255); n -= 255; } seg.push(n); });
    const g = new Uint8Array(27 + seg.length + list.reduce((s, p) => s + p.length, 0)), v = new DataView(g.buffer);
    g.set([79, 103, 103, 83, 0, flag]); v.setUint32(6, at % 2 ** 32, true); v.setUint32(10, Math.floor(at / 2 ** 32), true); v.setUint32(14, serial, true); v.setUint32(18, seq++, true);
    g[26] = seg.length; g.set(seg, 27); let o = 27 + seg.length; list.forEach(p => { g.set(p, o); o += p.length; });
    let c = 0; for (const x of g) c = ((c << 8) ^ table[(c >>> 24) ^ x]) >>> 0; v.setUint32(22, c, true); pages.push(g);
  };
  page([head], 0, 2); page([new TextEncoder().encode('OpusTags\x07\0\0\0kf-chat\0\0\0\0')], 0, 0);
  let at = 0, list = [], segs = 0;
  packets.forEach((p, n) => {
    const need = Math.floor(p.length / 255) + 1; if (list.length === 50 || segs + need > 255) { page(list, at, 0); list = []; segs = 0; }
    list.push(p); segs += need; at += samples(p); if (n === packets.length - 1) page(list, at, 4);
  });
  const out = new Uint8Array(pages.reduce((s, p) => s + p.length, 0)); let o = 0; pages.forEach(p => { out.set(p, o); o += p.length; }); return out;
}
`;

const page = nonce => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Voice note</title>
<style nonce="${nonce}">
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:20px;box-sizing:border-box;text-align:center;font:16px/1.4 "Segoe UI",Roboto,Arial,sans-serif;background:#111b1a;color:#e6eeec}
h1{font-size:20px;margin:0}#who,#say{color:#9db0ab;overflow-wrap:anywhere}#time{font-size:44px;font-variant-numeric:tabular-nums}.on #time{color:#ff9a92}
audio{width:100%;max-width:320px}.row{display:flex;gap:10px;flex-wrap:wrap;justify-content:center}[hidden]{display:none!important}
button{font:inherit;font-weight:600;color:inherit;background:none;border:1px solid #9db0ab;border-radius:24px;padding:11px 22px;cursor:pointer}#send,#stop,#start{background:#1a9a74;border-color:#1a9a74;color:#fff}
</style></head><body><h1>Voice note</h1><div id="who"></div><div id="time">0:00</div><div id="say" role="status"></div><audio id="play" controls hidden></audio>
<div class="row"><button id="cancel">Cancel</button><button id="again" hidden>Record again</button><button id="start" hidden>Record</button><button id="stop" hidden>Stop</button><button id="send" hidden>Send</button></div>
<script nonce="${nonce}">${SCRIPT}</script></body></html>`;

module.exports = app => app.get('/voice', (_req, res) => {
  const nonce = crypto.randomBytes(16).toString('base64');
  res.set({ 'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; media-src blob:; frame-ancestors 'none'; base-uri 'none'`,
    'Permissions-Policy': 'microphone=(self)', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' }).type('html').send(page(nonce));
});
