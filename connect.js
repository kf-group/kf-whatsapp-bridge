// Connect page: links ONE business number that is already on the WhatsApp Business phone app to the
// Cloud API and keeps the phone app working (Meta calls this "coexistence").
//
//   GET  /connect         the page (switched off unless ES_CONFIG_ID and CONNECT_NUMBER are set)
//   POST /connect/finish  { waba_id, code } after Meta's popup closes; safe to repeat without a code
//
// Config:
//   ES_CONFIG_ID    Facebook Login for Business configuration (login variation: WhatsApp Embedded Signup)
//   CONNECT_NUMBER  the only number this page may connect, with country code, e.g. 919633444790
//   CONNECT_APP_ID, CONNECT_APP_SECRET  the Meta app that links the number. Meta refuses an app that belongs to the
//                   same business portfolio as the number (error 3441170), so 790 and 723 need KF Business Messaging.
//
// It never calls Meta's /register: that would take the number away from the phone app.

const tokens = require('./tokens');

const digits = x => String(x || '').replace(/\D/g, '');
const last10 = x => digits(x).slice(-10);

module.exports = function connect(app, { GRAPH, readTable, setCells, log }) {
  const { ES_CONFIG_ID, CONNECT_NUMBER, CONNECT_APP_ID: APP_ID, CONNECT_APP_SECRET: APP_SECRET } = process.env;
  const on = /^\d+$/.test(APP_ID || '') && Boolean(APP_SECRET) && /^\d+$/.test(ES_CONFIG_ID || '') && /^\d{11,15}$/.test(CONNECT_NUMBER || '');

  async function graph(path, { token, method = 'GET', body } = {}) {
    const r = await fetch(`${GRAPH}/${path}`, {
      method, headers: { ...(token && { Authorization: 'Bearer ' + token }), ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = j.error || {}; throw new Error(`Meta said: ${e.code || r.status} ${e.message || ''}`.trim()); }
    return j;
  }

  async function ledgerRow() {
    const t = await readTable('WA Number');
    return { head: t.head, row: t.rows.find(r => last10(r.get('phone')) === last10(CONNECT_NUMBER)) };
  }

  // The popup's code lasts 30 seconds and works once. The token it gives is kept in memory for "Try again",
  // and in Secret Manager once we know that it belongs to the right number.
  const waiting = {};
  async function tokenFor(waba, code) {
    if (code) {
      const q = new URLSearchParams({ client_id: APP_ID, client_secret: APP_SECRET, code });
      waiting[waba] = (await graph('oauth/access_token?' + q)).access_token;
    }
    const { row } = waiting[waba] ? {} : await ledgerRow();
    const id = row && row.get('phone_number_id');
    const token = waiting[waba] || (id && await tokens.has(id) && await tokens.tokenOf(id));
    if (!token) throw new Error('The time for this step ran out. Press "Connect this number" again.');
    return token;
  }

  async function finish({ waba_id, code }) {
    if (!/^\d{5,25}$/.test(String(waba_id))) throw new Error('Meta did not return the WhatsApp account. Try again.');
    if (code !== undefined && typeof code !== 'string') throw new Error('Unexpected reply from Meta. Try again.');
    const token = await tokenFor(waba_id, code);

    const list = await graph(`${waba_id}/phone_numbers?fields=id,display_phone_number,is_on_biz_app,platform_type&limit=100`, { token });
    const num = (list.data || []).find(n => digits(n.display_phone_number) === CONNECT_NUMBER);
    if (!num) throw new Error(`This page may only connect +${CONNECT_NUMBER}, and that number is not in the account you chose. Nothing was changed.`);
    if (num.is_on_biz_app !== true || num.platform_type !== 'CLOUD_API') {
      throw new Error('Meta does not show this number as working on both the phone app and the API yet. Wait a minute, then press Try again.');
    }

    const { head, row } = await ledgerRow();
    if (!row) throw new Error('Add this number to WA Number in KF Ledger first, then press Try again.');

    await tokens.save(num.id, token);
    await graph(`${waba_id}/subscribed_apps`, { token, method: 'POST' });

    // Meta wants both of these asked for within 24 hours, and allows each only once.
    const notes = [];
    for (const [sync_type, what] of [['smb_app_state_sync', 'Contacts'], ['history', 'Chat history']]) {
      try {
        const r = await graph(`${num.id}/smb_app_data`, { token, method: 'POST', body: { messaging_product: 'whatsapp', sync_type } });
        log('connect:', sync_type, 'request_id', r.request_id);
      } catch (e) { notes.push(`${what} sync: ${e.message}`); log('connect:', sync_type, e.message); }
    }

    // Last step: from here on the bridge accepts and sends messages for this number.
    await setCells('WA Number', head, row.row, { phone_number_id: num.id, status: 'active' });
    delete waiting[waba_id];
    log('connect: number connected', num.id);
    return { ok: true, phone: num.display_phone_number, notes };
  }

  let busy = false;
  app.post('/connect/finish', async (req, res) => {
    if (!on) return res.sendStatus(404);
    if (busy) return res.status(409).json({ ok: false, error: 'Already working on it. Wait a moment.' });
    busy = true;
    try { res.json(await finish(req.body || {})); }
    catch (e) { log('connect error', e.message); res.status(400).json({ ok: false, error: e.message }); }
    finally { busy = false; }
  });

  app.get('/connect', async (_req, res) => {
    if (!on) return res.sendStatus(404);
    try {
      const { row } = await ledgerRow();
      const state = !row ? 'missing' : row.get('phone_number_id') ? 'done' : 'ready';
      res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Robots-Tag': 'noindex' })
        .type('html').send(page({ appId: APP_ID, configId: ES_CONFIG_ID, number: CONNECT_NUMBER, state, version: GRAPH.split('/').pop() }));
    } catch (e) { log('connect page', e.message); res.status(500).send('KF Ledger could not be read. Try again in a minute.'); }
  });
};

function page(cfg) {
  const shown = '+' + cfg.number.replace(/^91(\d{5})(\d{5})$/, '91 $1 $2');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect ${shown}</title><style>
body{margin:0;background:#f3f5f9;color:#0b1f4d;font:16px/1.5 system-ui,sans-serif}
main{max-width:560px;margin:0 auto;padding:32px 20px}
h1{font-size:26px;line-height:1.2;margin:0 0 8px}ul{padding-left:20px;margin:12px 0}li{margin:6px 0}
.card{background:#fff;border:1px solid #d9dfeb;border-radius:12px;padding:20px;margin:20px 0}
label{display:flex;gap:10px;align-items:flex-start;margin:16px 0}input{width:20px;height:20px;margin:2px 0 0;flex:none}
button{font:600 16px system-ui,sans-serif;padding:12px 20px;min-height:48px;border:0;border-radius:8px;background:#0b1f4d;color:#fff;cursor:pointer}
button:disabled{background:#5d6880;cursor:not-allowed}button:focus-visible,input:focus-visible{outline:3px solid #f5a623;outline-offset:2px}
#msg{margin-top:16px;font-weight:600;white-space:pre-line}#msg.bad{color:#a4161a}#msg.good{color:#12663b}[hidden]{display:none!important}
</style></head><body><main>
<h1>Connect ${shown} to KF Ledger</h1>
<p>The WhatsApp Business app on the phone keeps working with the same number.</p>
<div class="card"><strong>Before you start</strong><ul>
<li>Keep the phone with this number in your hand, with the WhatsApp Business app updated and open.</li>
<li>All linked computers are logged out once. Link them again afterwards.</li>
<li>WhatsApp for Windows stops working for this number. Use WhatsApp Web.</li>
<li>Broadcast lists on the phone become read-only.</li>
<li>In Meta's window, choose to connect your <b>existing WhatsApp Business app</b>. Do not register it as a new number.</li></ul>
<label><input type="checkbox" id="ok"><span>I understand, and the phone is with me.</span></label>
<button id="go" disabled>Connect this number</button> <button id="again" hidden>Try again</button>
<div id="msg" role="status" aria-live="polite"></div></div></main>
<script>
const CFG=${JSON.stringify(cfg)};
const $=id=>document.getElementById(id);let account=null,code=null,sent=false,ready=false;
const say=(t,c)=>{$('msg').textContent=t;$('msg').className=c||''};
const buttons=()=>{$('go').disabled=!(ready&&$('ok').checked&&CFG.state==='ready')};
if(CFG.state==='missing'){$('ok').disabled=true;say('First add this number to WA Number in KF Ledger, then reload this page.','bad')}
if(CFG.state==='done'){$('ok').disabled=true;say('This number is already connected.','good')}
$('ok').onchange=buttons;
window.fbAsyncInit=()=>{FB.init({appId:CFG.appId,autoLogAppEvents:true,xfbml:false,version:CFG.version});ready=true;buttons()};
addEventListener('message',e=>{
  let host;try{host=new URL(e.origin).hostname}catch(x){return}
  if(host!=='facebook.com'&&!host.endsWith('.facebook.com'))return;
  let m;try{m=JSON.parse(e.data)}catch(x){return}
  if(!m||m.type!=='WA_EMBEDDED_SIGNUP')return;const d=m.data||{};
  if(m.event==='CANCEL'||m.event==='ERROR'){say(d.error_message?'Meta stopped: '+d.error_message:'You closed Meta\\'s window before the end. Nothing was connected.','bad');return}
  if(String(m.event).startsWith('FINISH')){account=(d.messaging_account_ids||[])[0]||d.waba_id||null;done()}
});
$('go').onclick=()=>{account=code=null;sent=false;say('Follow the steps in Meta\\'s window.');
  FB.login(r=>{if(r&&r.authResponse&&r.authResponse.code){code=r.authResponse.code;done()}
    else if(!account)say('Meta\\'s window closed before the end. Nothing was connected.','bad')},
    {config_id:CFG.configId,response_type:'code',override_default_response_type:true,extras:{version:'v5',setup:{}}})};
function done(){if(account&&code&&!sent){sent=true;finish({waba_id:account,code})}}
$('again').onclick=()=>finish({waba_id:account});
async function finish(body){
  $('go').disabled=true;$('again').hidden=true;say('Finishing the connection. Keep the phone app open.');
  try{const r=await fetch('/connect/finish',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const j=await r.json();if(!j.ok)throw new Error(j.error);
    say(['Connected: '+j.phone+'. Link your computers again on the phone, under Linked devices.'].concat(j.notes).join('\\n'),j.notes.length?'':'good');
    $('ok').disabled=true;
  }catch(e){say(e.message||'No answer from the bridge.','bad');$('again').hidden=false}
}
</script><script async defer crossorigin="anonymous" src="https://connect.facebook.net/en_US/sdk.js"></script></body></html>`;
}
