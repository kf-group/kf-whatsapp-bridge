// KF WhatsApp Bridge
// Meta WhatsApp Cloud API  <->  KF Ledger (Google Sheet behind the AppSheet app)
//
//   GET  /webhook  Meta webhook verification
//   POST /webhook  incoming messages, delivery statuses, coexistence echoes -> WA Message rows (+ Lead)
//   POST /sweep    called every minute by Cloud Scheduler -> sends the queued WA Message rows via Meta
//                  (AppSheet cannot call us: the Workspace policy blocks webhooks and stops the whole app loading)
//   POST /media    the KF WhatsApp Chat page: uploads a PDF, picture, video or audio file to WhatsApp, answers its media id
//   GET  /media/:id  the KF WhatsApp Chat page: reads a file that was sent or received
//   GET  /voice    the KF WhatsApp Chat page: its voice note recorder window (voice.js)
//   GET  /connect  page that links a phone-app number to the API (connect.js; off by default)
//   GET  /health   liveness
//
// Secrets come from environment variables (mounted from Google Secret Manager on Cloud Run):
//   META_TOKEN    permanent system-user token (KF Ledger Bridge); numbers linked on /connect have their own, see tokens.js
//   APP_SECRET    Meta app secret (to check X-Hub-Signature-256)
//   APP_SECRET_2  the same for the second Meta app, KF Business Messaging (optional)
//   VERIFY_TOKEN  random string also entered in the Meta webhook settings
// Config:
//   LEDGER_ID     KF Ledger spreadsheet ID
//   GRAPH_VERSION e.g. v25.0
//   SCHEDULER_SA  service account whose Google identity token /sweep accepts
//   CHAT_AUD, CHAT_USER  the KF WhatsApp Chat page: its OAuth client id and the account it runs as (may also call /sweep and /media)

const express = require('express');
const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { google } = require('googleapis');
const { tokenOf, allTokens } = require('./tokens');

const LEDGER_ID = process.env.LEDGER_ID || '18PMXUzfN_KcZ2z5pgtuE7k9G_CBBK_5dH_8M4-1bMrw';
const GRAPH = 'https://graph.facebook.com/' + (process.env.GRAPH_VERSION || 'v25.0');
const REUSE_DAYS = Number(process.env.REUSE_DAYS || 30);       // reuse an open lead for this phone if newer than this
const CUSTOMER_REUSE_DAYS = 7;                                   // existing customers: one new lead per 7 days
const HIRING_ID = process.env.HIRING_ID || '1WamEO7tV2ETcnkb_l_jxBAl1WAN-UZVPVrdDI5hD7Hs'; // Hiring_Pipeline, read only
const CLOSED = ['converted', 'lost', 'onboard as customer'];

const app = express();
app.use(express.json({ limit: '5mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

// ---------------- Google Sheets helpers ----------------
let sheetsApi;
async function sheets() {
  if (!sheetsApi) {
    const auth = new google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
    sheetsApi = google.sheets({ version: 'v4', auth });
  }
  return sheetsApi;
}
async function readTable(name, spreadsheetId = LEDGER_ID, columns = '') {      // columns: 'A:E' reads only those
  const s = await sheets();
  const r = await s.spreadsheets.values.get({ spreadsheetId, range: `'${name}'${columns && '!' + columns}`, valueRenderOption: 'FORMATTED_VALUE' });
  const rows = r.data.values || [];
  const head = (rows[0] || []).map(String);
  return { head, rows: rows.slice(1).map((v, i) => ({ row: i + 2, v, get: k => String(v[head.indexOf(k)] ?? '') })) };
}
function colLetter(n) { let s = ''; n++; while (n) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }
// Customers write these texts: a leading = + - @ must stay text, never become a sheet formula.
// So must a row id such as 661e0007, which Sheets would read as the number 6.61E+09.
const safe = x => (typeof x === 'string' && /^([=+\-@']|\d+e\d+$)/i.test(x) ? "'" + x : x);
async function appendRow(name, head, obj) {
  const s = await sheets();
  const row = head.map(h => (obj[h] === undefined ? '' : safe(obj[h])));
  await s.spreadsheets.values.append({ spreadsheetId: LEDGER_ID, range: `'${name}'!A1`, valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS', requestBody: { values: [row] } });
}
async function setCells(name, head, rowNum, obj) {
  const s = await sheets();
  const data = Object.keys(obj).filter(k => head.indexOf(k) >= 0)
    .map(k => ({ range: `'${name}'!${colLetter(head.indexOf(k))}${rowNum}`, values: [[safe(obj[k])]] }));
  if (data.length) await s.spreadsheets.values.batchUpdate({ spreadsheetId: LEDGER_ID, requestBody: { valueInputOption: 'USER_ENTERED', data } });
}

// ---------------- small utils ----------------
const id8 = () => crypto.randomBytes(4).toString('hex');
const last10 = p => String(p || '').replace(/\D/g, '').slice(-10);
const pad = n => String(n).padStart(2, '0');
function ist(d) { // dd-mm-yyyy hh:mm:ss in India time (matches existing KF Ledger rows)
  const t = new Date(d.getTime() + 330 * 60000);
  return `${pad(t.getUTCDate())}-${pad(t.getUTCMonth() + 1)}-${t.getUTCFullYear()} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}`;
}
function istDate(d) { return ist(d).slice(0, 10); }
function parseIst(s) { // dd-mm-yyyy[ hh:mm[:ss]] or dd/mm/yyyy
  const m = String(s).match(/(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - 330 * 60000);
}
const log = (...a) => console.log(JSON.stringify({ t: new Date().toISOString(), msg: a.map(String).join(' ') }));

// ---------------- Meta signature check ----------------
function signatureOk(req) {
  const sig = req.get('x-hub-signature-256') || '';
  return [process.env.APP_SECRET, process.env.APP_SECRET_2].filter(Boolean).some(secret => {   // one per Meta app
    const mac = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody || '').digest('hex');
    return sig.length === mac.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(mac));
  });
}

// ---------------- webhook verification ----------------
app.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && process.env.VERIFY_TOKEN && req.query['hub.verify_token'] === process.env.VERIFY_TOKEN) {
    return res.status(200).send(String(req.query['hub.challenge'] || ''));
  }
  res.sendStatus(403);
});

// ---------------- incoming events ----------------
// Answer Meta only after the rows are written: Cloud Run stops giving CPU once the reply is sent, and a
// failed write must return 500 so Meta sends the event again (repeats are skipped by wamid).
app.post('/webhook', async (req, res) => {
  if (!signatureOk(req)) { log('bad signature'); return res.sendStatus(401); }
  // Old chats come in hundreds of events at once: they are saved together, beside the line, so new messages never wait for them.
  const all = ((req.body || {}).entry || []).flatMap(e => e.changes || []);
  const old = all.length > 0 && all.every(ch => ch.field === 'history');
  const job = old ? processEvents(req.body) : queue.then(() => processEvents(req.body));
  if (!old) queue = job.catch(() => {});
  try { await job; res.sendStatus(200); }
  catch (e) { log('webhook error', e.stack || e); res.sendStatus(500); }
});

// events are handled one at a time (deploy with max 1 instance) so two quick messages never create two leads
let queue = Promise.resolve();
async function processEvents(body) {
  const req = { body };
  {
    for (const entry of req.body.entry || []) {
      for (const ch of entry.changes || []) {
        const v = ch.value || {};
        if (ch.field === 'messages') {
          for (const m of v.messages || []) await handleInbound(v, m);
          for (const s of v.statuses || []) await handleStatus(s);
        } else if (ch.field === 'smb_message_echoes') {      // coexistence: replies typed on the phone app
          for (const m of v.message_echoes || []) await handleEcho(v, m);
        } else if (ch.field === 'history') {                 // coexistence: chats from before the number was connected
          await handleHistory(v);
        } else if (ch.field === 'account_update') {          // e.g. the number was disconnected in the phone app
          log('account_update', entry.id, v.event, v.phone_number || '');
        }
      }
    }
  }
}

// media_link in the Ledger: "meta-media:<id>", with "/<file name>" behind it when the file has one
const mediaLink = (id, name) => (id ? 'meta-media:' + id + (name ? '/' + name : '') : '');
function mediaOf(link) {
  const m = String(link).match(/^meta-media:(\d+)(?:\/([\s\S]+))?$/);
  return m ? { id: m[1], name: m[2] || '' } : null;
}

function describe(m) {
  const t = m.type;
  const o = m[t] || {};
  switch (t) {
    case 'text': return { type: 'text', body: o.body || '' };
    case 'image': case 'video': case 'document': case 'audio': case 'sticker':
      return { type: t, body: o.caption || o.filename || '', media: mediaLink(o.id, o.filename) };
    case 'location': return { type: 'location', body: [o.name, o.address, `${o.latitude},${o.longitude}`].filter(Boolean).join(' – ') };
    case 'button': return { type: 'button', body: o.text || '' };
    case 'interactive': return { type: 'button', body: (o.button_reply || o.list_reply || {}).title || '' };
    case 'contacts': return { type: 'contacts', body: (m.contacts || []).map(c => (c.name || {}).formatted_name).join(', ') };
    case 'reaction': return { type: 'reaction', body: o.emoji || '' };
    default: return { type: t || 'unknown', body: '' };
  }
}

async function numberFor(phoneNumberId) {
  const t = await readTable('WA Number');
  return t.rows.find(r => r.get('phone_number_id') === String(phoneNumberId));
}

// Someone changed or deleted a message they sent before. The row keeps the old text, for the record.
// Answers the message to save as a new row when there is nothing to update (an edit of a message we never got).
async function handleChange(m, msgs, who) {
  const c = m[m.type] || {};
  const r = msgs.rows.find(x => x.get('wamid') === c.original_message_id);
  const now = m.type === 'edit' ? describe(c.message || {}) : null;
  if (!r) return now && now.type !== 'unknown' ? { ...c.message, id: m.id, from: m.from, to: m.to, timestamp: m.timestamp } : null;
  const old = r.get('body'), body = now ? `${now.body}\n(edited, before: ${old})` : `(deleted by ${who}) ${old}`.trim();
  if (now ? old.startsWith(now.body + '\n(edited, before: ') : old.startsWith('(deleted by ')) return null;   // delivered twice
  await setCells('WA Message', msgs.head, r.row, { body });
  log(m.type, c.original_message_id);
  return null;
}

// A customer with a WhatsApp username can hide the phone number. Meta then sends only an ID like "IN.925870496910941".
// We keep that ID in brackets behind the name and leave the phone empty: the chat page would take its digits for a phone.
const idTag = uid => (uid ? `[${uid}]` : '');

async function handleInbound(v, m) {
  const msgs = await readTable('WA Message');
  if (m.type === 'edit' || m.type === 'revoke') { m = await handleChange(m, msgs, 'the customer'); if (!m) return; }
  if (msgs.rows.some(r => r.get('wamid') === m.id)) return; // duplicate delivery
  const num = await numberFor(v.metadata && v.metadata.phone_number_id);
  if (!num) { log('unknown phone_number_id', v.metadata && v.metadata.phone_number_id); return; }
  const uid = m.from ? '' : m.from_user_id || '';
  const contact = (v.contacts || []).find(c => (uid ? c.user_id === uid : c.wa_id === m.from)) || {};
  const profile = contact.profile || {};
  const name = [profile.name, uid && profile.username && '@' + profile.username].filter(Boolean).join(' ');
  // "Log only" numbers have a team that adds the leads itself: link to a lead that exists, never create one.
  const d = describe(m);
  const ad = m.referral || {};                               // set when the customer came from a click-to-WhatsApp ad
  const wants = num.get('mode').trim().toLowerCase() !== 'log only' && !['reaction', 'unsupported', 'system', 'unknown'].includes(d.type);
  const leadId = await leadFor(m.from, name, num, d.body, wants && !aboutJob(m, msgs) && !(d.type === 'text' && !m.referral && plainReply(d.body)), ad.headline || ad.body, uid);
  await appendRow('WA Message', msgs.head, {
    id: id8(), wamid: m.id, number_id: num.get('id'), direction: 'In',
    customer_phone: m.from, customer_name: [name, idTag(uid)].filter(Boolean).join(' '), lead_id: leadId,
    type: d.type, body: d.body, media_link: d.media || '', sent_by: '', status: 'received',
    timestamp: ist(new Date(Number(m.timestamp) * 1000))
  });
  log('inbound', m.id, 'lead', leadId);
}

async function handleEcho(v, m) { // message the business sent from the phone app (coexistence)
  const msgs = await readTable('WA Message');
  if (m.type === 'edit' || m.type === 'revoke') { m = await handleChange(m, msgs, 'us'); if (!m) return; }
  if (msgs.rows.some(r => r.get('wamid') === m.id)) return;
  const num = await numberFor(v.metadata && v.metadata.phone_number_id);
  if (!num) return;
  // Staff also message drivers, colleagues and vendors from the phone: never create a Lead from an outgoing message.
  const uid = m.to ? '' : m.to_user_id || '';
  const leadId = await leadFor(m.to, '', num, '', false, '', uid);
  const d = describe(m);
  await appendRow('WA Message', msgs.head, {
    id: id8(), wamid: m.id, number_id: num.get('id'), direction: 'Out',
    customer_phone: m.to, customer_name: idTag(uid), lead_id: leadId, type: d.type, body: d.body,
    media_link: d.media || '', sent_by: 'Phone app', status: 'sent',
    timestamp: ist(new Date(Number(m.timestamp) * 1000))
  });
}

async function handleStatus(s) {
  const msgs = await readTable('WA Message');
  const r = msgs.rows.find(x => x.get('wamid') === s.id);
  if (!r) return;
  const order = ['queued', 'sending', 'sent', 'delivered', 'read'];
  const cur = r.get('status'), to = s.status === 'played' ? 'read' : s.status;   // voice messages also report "played"
  if (s.status === 'failed') {
    const e = (s.errors || [])[0] || {};
    return setCells('WA Message', msgs.head, r.row, { status: 'failed', error: `${e.code || ''} ${e.title || ''} ${(e.error_data || {}).details || ''}`.trim() });
  }
  if (order.indexOf(to) > order.indexOf(cur)) await setCells('WA Message', msgs.head, r.row, { status: to });
}

// Old chats, sent once by Meta after a number is linked with "share chats". They only go to the tab "WA History",
// which the chat page shows above the live messages: no lead, no alert and no reply ever comes from them.
const HISTORY = ['wamid', 'number_id', 'customer_phone', 'direction', 'type', 'body', 'media_link', 'status', 'timestamp'];
const HISTORY_EVERY = Number(process.env.HISTORY_EVERY || 8000);   // ms; Google Sheets allows 60 reads and 60 writes a minute
let waitingOld = [];
function handleHistory(v) {                                  // answers when the event is in the sheet; a failure makes Meta send it again
  return new Promise((ok, no) => {
    waitingOld.push({ v, ok, no });
    if (waitingOld.length === 1) setTimeout(flushHistory, HISTORY_EVERY);
  });
}
let flushing = Promise.resolve();
function flushHistory() {
  flushing = flushing.then(async () => {
    const group = waitingOld; waitingOld = [];
    try { await saveHistory(group.map(g => g.v)); group.forEach(g => g.ok()); }
    catch (e) { group.forEach(g => g.no(e)); }
  });
}
async function saveHistory(events) {
  // tens of thousands of old messages: only the columns up to the type are read, never the texts
  const numbers = await readTable('WA Number'), old = await readTable('WA History', LEDGER_ID, 'A:E'), row = new Map(old.rows.map(r => [r.get('wamid'), r]));
  const live = new Set((await readTable('WA Message')).rows.map(r => r.get('wamid')));
  const add = new Map(), change = new Map();
  for (const v of events) collectHistory(v, numbers, { row, live, add, change });
  const s = await sheets(), data = [];
  for (const [n, now] of change) for (const k of Object.keys(now)) data.push({ range: `'WA History'!${colLetter(HISTORY.indexOf(k))}${n}`, values: [[now[k]]] });
  // RAW: these texts are stored as they are and never read as a formula
  if (data.length) await s.spreadsheets.values.batchUpdate({ spreadsheetId: LEDGER_ID, requestBody: { valueInputOption: 'RAW', data } });
  if (add.size) await s.spreadsheets.values.append({ spreadsheetId: LEDGER_ID, range: "'WA History'!A1", valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [...add.values()].map(o => HISTORY.map(h => o[h] ?? '')) } });
  log('history: events', events.length, 'saved', add.size, 'updated', change.size);
}
function collectHistory(v, numbers, { row, live, add, change }) {
  const meta = v.metadata || {}, own = String(meta.display_phone_number || '').replace(/\D/g, '');
  const num = numbers.rows.find(r => r.get('phone_number_id') === String(meta.phone_number_id)) ||   // the id is saved at the end of linking, old chats may come before that
    (own && numbers.rows.find(r => r.get('phone').replace(/\D/g, '') === own));
  if (!num) return log('history: unknown number', meta.phone_number_id);
  const take = (m, phone) => {
    if (!m.id || live.has(m.id) || ['system', 'unsupported', 'errors'].includes(m.type)) return;
    const d = m.type === 'media_placeholder' ? { type: 'media', body: '' } : describe(m), known = add.get(m.id) || row.get(m.id);
    if (known) {                                              // files of the last 14 days follow in an event of their own
      const type = known.get ? known.get('type') : known.type;
      if (type !== 'media' || d.type === 'media') return;
      const now = { type: d.type, body: d.body, media_link: d.media || '' };
      return known.get ? change.set(known.row, now) : Object.assign(known, now);
    }
    const out = last10(m.from) === last10(own);
    phone = phone || (out ? m.to : m.from);
    if (!/^\d{8,15}$/.test(phone || '')) return;               // hidden number: nothing to file it under
    add.set(m.id, { wamid: m.id, number_id: num.get('id'), customer_phone: phone, direction: out ? 'Out' : 'In', type: d.type, body: d.body,
      media_link: d.media || '', status: ((m.history_context || {}).status || '').toLowerCase(), timestamp: ist(new Date(Number(m.timestamp) * 1000)) });
  };
  for (const h of v.history || []) {
    for (const e of h.errors || []) log('history: not shared', e.code, e.title || e.message);
    for (const t of h.threads || []) for (const m of t.messages || []) take(m, t.id);
    if (h.metadata) log('history: phase', h.metadata.phase, 'chunk', h.metadata.chunk_order, 'progress', h.metadata.progress);
  }
  for (const m of v.messages || []) take(m);
}

// ---------------- who is not a customer ----------------
// "Ok", "Thank you sir", a thumbs-up: an answer, not an enquiry. It joins an open lead but never starts a new one.
const PLAIN = new Set(('ok okay okey oky k kk okk thanks thank you thankyou thx tnx tq ty so much very done noted sure fine good great super nice welcome ' +
  'yes no yeah ya yep nope alright received its it s all right problem sir madam mam maam mem bro chetta chechi ശരി നന്ദി ഓക്കെ ഓകെ ഒക്കെ').split(' '));
function plainReply(text) {
  if (!text.trim() || text.includes('?')) return false;
  return (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || []).every(w => PLAIN.has(w));   // only emojis or signs also counts
}
// Job seekers: the message, the ad they clicked, or an earlier message of theirs is about a job.
const JOB = /\b(jobs?|vacanc(y|ies)|hiring|resume|cv|bio-?data|interview)\b|ജോലി|ഒഴിവ്/i;
function aboutJob(m, msgs) {
  const ad = m.referral || {}, p10 = last10(m.from), tag = m.from ? '' : idTag(m.from_user_id);
  const same = r => (tag ? r.get('customer_name').endsWith(tag) : p10 && last10(r.get('customer_phone')) === p10);
  return JOB.test([describe(m).body, ad.headline, ad.body].filter(Boolean).join(' ')) ||
    msgs.rows.some(r => r.get('direction') === 'In' && !r.get('lead_id') && same(r) && JOB.test(r.get('body')));
}
// Staff and our own numbers: never a lead, even when the number is also saved as a customer.
const OURS = [['Staff Alert Numbers', ['official_number', 'personal_number']], ['Lead Routing Team', ['whatsapp_numbers']], ['WA Number', ['phone']]];
// Drivers, partners and people already in Hiring: no lead, unless they are also a customer.
const NOT_CUSTOMERS = [['Driver', ['contact']], ['Partner', ['contact']], ['Candidates', ['Phone Number'], HIRING_ID]];
async function foundIn(tabs, p10) {
  if (p10.length !== 10) return '';
  for (const [tab, cols, file] of tabs) {
    try {
      const t = await readTable(tab, file);
      // some customers were added to WA Number by hand: only WAN- rows are our own numbers
      if (t.rows.some(r => (tab !== 'WA Number' || r.get('id').startsWith('WAN-')) && cols.some(c => r.get(c).split(/[,;/]/).some(x => last10(x) === p10)))) return tab;
    } catch (e) { log('could not read', tab, e.message); }   // better one lead too many than a missed customer
  }
  return '';
}

// When a lead was made, or last worked on by a staff member while it is still open. A customer whose trip the team
// is arranging stays in that lead, however old it is.
function lastWorked(r) {
  const made = parseIst(r.get('created_at')) || new Date(0);
  if (CLOSED.includes(r.get('status').toLowerCase()) || !r.get('last_action_by').includes('@')) return made;
  const worked = parseIst(r.get('last_action_at'));
  return worked && worked > made && worked <= new Date() ? worked : made;
}

// A booking that is not over yet (or ended less than a day ago).
async function tripToCome(customerId, now) {
  try {
    return (await readTable('Booking')).rows.some(b => b.get('customer_id') === customerId && ['confirmed', 'requested'].includes(b.get('status').toLowerCase()) &&
      (parseIst(b.get('trip_end_datetime')) || parseIst(b.get('trip_start_datetime')) || 0) > now - 86400000);
  } catch (e) { log('could not read Booking', e.message); return false; }
}

// Find the Lead this conversation belongs to, or create one (Option 1: leads only).
async function leadFor(waPhone, name, num, firstText, create = true, adText = '', uid = '') {
  const p10 = last10(waPhone);
  const ours = await foundIn(OURS, p10);
  if (ours) { log('no lead, phone is in', ours); return ''; }
  const leads = await readTable('Lead');
  const now = new Date();
  // hidden number: the leads of this person's earlier messages
  const earlier = new Set(uid ? (await readTable('WA Message')).rows.filter(r => r.get('lead_id') && r.get('customer_name').endsWith(idTag(uid))).map(r => r.get('lead_id')) : []);
  const mine = leads.rows.filter(r => (uid ? earlier.has(r.get('id')) : last10(r.get('contact')) === p10 && p10.length === 10))
    .map(r => ({ r, at: lastWorked(r) }))
    .sort((a, b) => b.at - a.at);

  const customers = await readTable('Customer');
  const cust = customers.rows.find(c => last10(c.get('contact')) === p10 && p10.length === 10);

  const recent = mine[0];
  if (recent) {
    const ageDays = (now - recent.at) / 86400000;
    const open = !CLOSED.includes(recent.r.get('status').toLowerCase());
    const limit = cust ? CUSTOMER_REUSE_DAYS : REUSE_DAYS;
    if (open && ageDays <= limit) {
      if (!recent.r.get('wa_number_id')) await setCells('Lead', leads.head, recent.r.row, { wa_number_id: num.get('id') });
      return recent.r.get('id');
    }
  }
  if (!create) return '';
  const known = cust || uid ? '' : await foundIn(NOT_CUSTOMERS, p10);
  if (known) { log('no lead, phone is in', known); return ''; }
  // create a new lead; several people in assign_to ("a@.., b@..") take turns
  const owners = num.get('assign_to').split(',').map(x => x.trim()).filter(Boolean);
  const before = leads.rows.filter(r => r.get('wa_number_id') === num.get('id') && r.get('notes').startsWith('via WhatsApp ')).pop();
  // a customer with a trip still to come stays with the person who looks after them
  const keeper = mine[0] ? mine[0].r.get('assigned_to') : '';
  const theirs = cust && keeper && await tripToCome(cust.get('id'), now) &&
    (await readTable('WA Number')).rows.some(n => n.get('assign_to').split(',').some(x => x.trim() === keeper));   // still takes leads
  const owner = theirs ? keeper : owners[(owners.indexOf(before ? before.get('assigned_to') : '') + 1) % owners.length] || '';
  const acc = (await readTable('WA Account')).rows.find(a => a.get('id') === num.get('account_id'));
  const company = acc ? acc.get('company_id') : '';
  const id = id8();
  await appendRow('Lead', leads.head, {
    id, created_at: ist(now), customer_type: cust ? 'Existing Customer' : 'New Customer',
    customer_id: cust ? cust.get('id') : '',
    lead_name: name || (cust ? cust.get('name') : '') || ('WA ' + (uid || p10)),
    contact: p10, company_id: company, source: 'Social Media',   // same as the desk: shared evenly by lead routing
    requirement: [adText && 'Ad: ' + adText, firstText || 'WhatsApp enquiry'].filter(Boolean).join(' | ').slice(0, 300),
    status: 'Follow-up', assigned_to: owner,
    notes: `via WhatsApp ${num.get('display_name') || ''} (${num.get('phone')}) – new customer message, ${uid ? 'phone number hidden by the customer: reply on the WhatsApp phone and ask for the number' : 'team to call or reply'}. Auto-created by KF WhatsApp Bridge`,
    'follow up date': istDate(now), wa_number_id: num.get('id')
  });
  log('new lead', id, 'for', uid || p10);
  return id;
}

// ---------------- outgoing (queued rows, picked up every minute) ----------------
// Two callers may ask for a sweep: the every-minute job, and the KF WhatsApp Chat page right after someone presses Send.
async function trusted(req) {
  const token = (req.get('authorization') || '').replace(/^Bearer /, '');
  if (!token) return false;
  for (const [audience, email] of [['kf-whatsapp-bridge', process.env.SCHEDULER_SA], [process.env.CHAT_AUD, process.env.CHAT_USER]]) {
    if (!audience || !email) continue;
    try {
      const p = (await new google.auth.OAuth2().verifyIdToken({ idToken: token, audience })).getPayload();
      if (p.email_verified === true && p.email === email) return true;
    } catch (e) { /* not this caller */ }
  }
  return false;
}

app.post('/sweep', async (req, res) => {
  if (!(await trusted(req))) return res.sendStatus(401);
  const job = queue.then(sendQueued);   // same line as incoming events, so two sweeps never overlap
  queue = job.catch(() => {});
  try { res.json({ ok: true, handled: await job }); }
  catch (e) { log('sweep error', e.stack || e); res.sendStatus(500); }
});

// ---------------- files (only for the KF WhatsApp Chat page) ----------------
const MB = 1024 * 1024;
const MP4 = /^.{8}66747970/;
const SENDABLE = {                                                 // first bytes (hex), size limit, file ending
  'application/pdf': [/^25504446/, 15 * MB, 'pdf'], 'image/jpeg': [/^ffd8ff/, 5 * MB, 'jpg'], 'image/png': [/^89504e47/, 5 * MB, 'png'],
  'video/mp4': [MP4, 16 * MB, 'mp4'], 'video/3gpp': [MP4, 16 * MB, '3gp'], 'audio/mp4': [MP4, 16 * MB, 'm4a'],
  'audio/mpeg': [/^(494433|ff[ef])/, 16 * MB, 'mp3'], 'audio/ogg': [/^4f676753/, 16 * MB, 'ogg'],
  'audio/aac': [/^(fff[0189]|494433)/, 16 * MB, 'aac'], 'audio/amr': [/^2321414d52/, 16 * MB, 'amr']
};
const bearer = token => ({ Authorization: 'Bearer ' + token });
const onlyTrusted = async (req, res, next) => ((await trusted(req)) ? next() : res.sendStatus(401));

async function toMeta(num, file, type, ending) {                   // gives a file to WhatsApp; the answer holds its media id
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', type);
  form.append('file', new Blob([file], { type }), 'file.' + ending);
  const r = await fetch(`${GRAPH}/${num.get('phone_number_id')}/media`, { method: 'POST', headers: bearer(await tokenOf(num.get('phone_number_id'))), body: form });
  return { r, j: await r.json() };
}

app.post('/media', onlyTrusted, express.raw({ type: Object.keys(SENDABLE), limit: '16mb' }), async (req, res) => {
  try {
    const type = (req.get('content-type') || '').split(';')[0], rule = SENDABLE[type], file = req.body;
    if (!rule || !Buffer.isBuffer(file) || !rule[0].test(file.toString('hex', 0, 12))) return res.status(400).json({ error: 'WhatsApp does not take this kind of file' });
    if (file.length > rule[1]) return res.status(400).json({ error: `this file is over ${rule[1] / MB} MB` });
    const num = (await readTable('WA Number')).rows.find(n => n.get('id') === req.query.number);
    if (!num || !num.get('phone_number_id')) return res.status(400).json({ error: 'number not connected to the WhatsApp API' });
    const { r, j } = await toMeta(num, file, type, rule[2]);
    if (!r.ok || !j.id) { log('media upload failed', r.status, (j.error || {}).message); return res.status(502).json({ error: 'WhatsApp did not take this file: ' + ((j.error || {}).message || r.status) }); }
    log('media uploaded', j.id, type, file.length);
    res.json({ id: j.id });
  } catch (e) { log('media upload error', e.stack || e); res.sendStatus(500); }
});

app.get('/media/:id', onlyTrusted, async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id)) return res.sendStatus(400);
    let r, token;
    for (token of await allTokens()) {                             // only the number that got the file may read it
      r = await fetch(`${GRAPH}/${req.params.id}`, { headers: bearer(token) });
      if (r.ok) break;
    }
    if (!r || !r.ok) return res.sendStatus(404);                         // WhatsApp keeps files for a limited time only
    const info = await r.json();
    if (Number(info.file_size) > 16 * MB) return res.sendStatus(413);
    if (!/(^|\.)(fbsbx|facebook|fbcdn|whatsapp)\.(com|net)$/.test(new URL(info.url).hostname)) throw new Error('unexpected media host');   // the token goes to Meta only
    const f = await fetch(info.url, { headers: bearer(token) });
    if (!f.ok) return res.sendStatus(404);
    res.type(String(info.mime_type || 'application/octet-stream').split(';')[0]).send(Buffer.from(await f.arrayBuffer()));
  } catch (e) { log('media read error', e.stack || e); res.sendStatus(500); }
});

async function sendQueued() {
  const isQueued = r => r.get('direction') === 'Out' && r.get('status') === 'queued' && !r.get('wamid') && r.get('id');
  const ids = (await readTable('WA Message')).rows.filter(isQueued).map(r => r.get('id'));
  for (const id of ids) await sendOne(id);
  return ids.length;
}

async function sendOne(id) {
  // read again just before writing, so the row position is current
  const msgs = await readTable('WA Message');
  const r = msgs.rows.find(x => x.get('id') === id);
  if (!r || r.get('status') !== 'queued') return;
  // Claimed before sending: if anything breaks afterwards the row stays "sending" and is never sent twice.
  await setCells('WA Message', msgs.head, r.row, { status: 'sending' });
  try {
    const { to, wamid } = await sendToMeta(r, msgs);
    await setCells('WA Message', msgs.head, r.row, { wamid, status: 'sent', customer_phone: to, error: '' });
    log('sent', id);
  } catch (e) {
    if (!e.notSent) throw e;
    await setCells('WA Message', msgs.head, r.row, { status: 'failed', error: e.message.slice(0, 300) });
    log('send failed', id, e.message);
  }
}

// Throws an error marked notSent when it is certain that the customer got nothing.
async function sendToMeta(r, msgs) {
  const stop = msg => { throw Object.assign(new Error(msg), { notSent: true }); };
  const num = (await readTable('WA Number')).rows.find(n => n.get('id') === r.get('number_id'));
  if (!num || !num.get('phone_number_id')) stop('number not connected to the WhatsApp API');

  let to = r.get('customer_phone').replace(/\D/g, '');
  if (!to && r.get('lead_id')) {
    const lead = (await readTable('Lead')).rows.find(l => l.get('id') === r.get('lead_id'));
    to = lead ? lead.get('contact').replace(/\D/g, '') : '';
  }
  if (to.length === 10) to = '91' + to;
  if (!to) stop('no customer phone');

  let payload;
  if (r.get('template_id')) {
    const tpl = (await readTable('WA Template')).rows.find(t => t.get('id') === r.get('template_id'));
    if (!tpl) stop('template not found');
    const params = r.get('body') ? r.get('body').split('|').map(x => ({ type: 'text', text: x.trim() })) : [];
    payload = { messaging_product: 'whatsapp', to, type: 'template',
      template: { name: tpl.get('name'), language: { code: tpl.get('language') || 'en' },
        components: params.length ? [{ type: 'body', parameters: params }] : [] } };
  } else if (['image', 'document', 'video', 'audio'].includes(r.get('type'))) {
    let file = mediaOf(r.get('media_link'));
    const text = r.get('body').trim(), card = r.get('media_link').match(/^kfgo-card:([A-Z]+)$/);
    if (card) {                                                      // a route card kept in the cards folder
      const name = `kfGo_Route_Card_${card[1]}.png`, png = await fs.readFile(path.join(__dirname, 'cards', name)).catch(() => stop('no such route card'));
      const up = await toMeta(num, png, 'image/png', 'png').catch(e => stop('card upload: ' + e.message));
      if (!up.r.ok || !up.j.id) stop('card upload: ' + ((up.j.error || {}).message || up.r.status));
      file = { id: up.j.id, name };
      await setCells('WA Message', msgs.head, r.row, { media_link: mediaLink(file.id, name) });
    }
    if (!file) stop('file missing');
    const part = { id: file.id };
    if (text && text !== file.name && r.get('type') !== 'audio') part.caption = text;   // without a caption the row shows the file name
    if (r.get('type') === 'audio' && file.name === 'Voice note.ogg') part.voice = true;   // recorded in the chat: shows as a voice message
    if (r.get('type') === 'document') part.filename = file.name || 'Document.pdf';
    payload = { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: r.get('type'), [r.get('type')]: part };
  } else {
    if (!r.get('body').trim()) stop('empty message');
    payload = { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: true, body: r.get('body') } };
  }

  const token = await tokenOf(num.get('phone_number_id')).catch(e => stop(e.message));
  const resp = await fetch(`${GRAPH}/${num.get('phone_number_id')}/messages`, {
    method: 'POST', headers: { ...bearer(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const j = await resp.json();
  if (!resp.ok) {
    const e = j.error || {};
    stop(`${e.code || resp.status} ${e.message || ''} ${(e.error_data || {}).details || ''}`.trim());
  }
  return { to, wamid: j.messages[0].id };
}

require('./voice')(app);
require('./calls')(app, { readTable, appendRow, setCells, trusted, parseIst, ist, log });
require('./connect')(app, { GRAPH, readTable, setCells, log });

app.get('/health', (_req, res) => res.json({ ok: true, service: 'kf-whatsapp-bridge' }));

const port = process.env.PORT || 8080;
app.listen(port, () => log('listening on', port));
