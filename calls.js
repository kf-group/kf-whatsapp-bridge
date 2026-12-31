// Phone calls through Tata Smartflo. Off (404) until TATA_TOKEN and CALL_SECRET both have a value.
// POST /call/start   from the KF WhatsApp Chat page: writes the Call Log row, then Tata rings the staff member and next the customer.
// POST /call/result  Tata's webhook at the end of a call: fills that row, or adds one for a call that came in.
// Both secrets live in Secret Manager. Tata sends CALL_SECRET back as the header or body value "x-kf-key".
const crypto = require('crypto');
const express = require('express');

const TATA = 'https://api-smartflo.tatateleservices.com/v1/click_to_call';
const LOG = 'Call Log';
const digits = x => String(x || '').replace(/\D/g, '');
const last10 = x => digits(x).slice(-10);
const same = (a, b) => { const h = x => crypto.createHash('sha256').update(String(x || '')).digest(); return crypto.timingSafeEqual(h(a), h(b)); };

module.exports = (app, { readTable, appendRow, setCells, trusted, parseIst, ist, log }) => {
  const { TATA_TOKEN, CALL_SECRET } = process.env;
  if (!TATA_TOKEN || !CALL_SECRET) return;
  let line = Promise.resolve();                                    // one at a time, so a call never gets two rows
  const inLine = job => { const p = line.then(job); line = p.catch(() => {}); return p; };
  const refs = new Map();                                          // Tata's ref_id -> our call_id

  app.post('/call/start', async (req, res) => {
    if (!(await trusted(req))) return res.sendStatus(401);
    const c = req.body || {}, phone = digits(c.customer_phone);
    if (!/^[0-9a-f]{8}$/.test(c.call_id) || !/^[1-9]\d{8,14}$/.test(phone)) return res.sendStatus(400);
    try {
      const code = await inLine(async () => {
        const table = await readTable(LOG);
        if (table.rows.some(r => r.get('call_id') === c.call_id)) return 200;   // pressed twice: never dial twice
        const me = (await readTable('Calling Team')).rows.find(r => r.get('staff_email').toLowerCase() === String(c.staff_email).toLowerCase() && /^(yes|true)$/i.test(r.get('active')));
        if (!me || !digits(me.get('agent_id')) || !digits(me.get('caller_number'))) return 409;
        await appendRow(LOG, table.head, { ...c, customer_phone: phone, time: ist(new Date()), source: 'Tata', direction: 'out', status: 'started' });
        let r;
        try {
          r = await fetch(TATA, { method: 'POST', signal: AbortSignal.timeout(20000),
            headers: { Authorization: 'Bearer ' + TATA_TOKEN, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ agent_number: digits(me.get('agent_id')), destination_number: phone, caller_id: digits(me.get('caller_number')), async: 1, custom_identifier: { callid: c.call_id } }) });
        } catch (e) { log('call', c.call_id, 'no answer from Tata:', e.message); return 200; }   // it may still ring: the result decides
        const a = await r.json().catch(() => ({}));
        if (r.ok && a.success) { if (a.ref_id) refs.set(String(a.ref_id), c.call_id); return 200; }
        log('call', c.call_id, 'refused by Tata:', r.status, a.message || '');
        await fill(c.call_id, { status: 'failed' });
        return 502;
      });
      res.sendStatus(code);
    } catch (e) { log('call start error', e.stack || e); res.sendStatus(500); }
  });

  async function fill(id, values) {                                // the row is found by call_id again, just before writing
    const t = await readTable(LOG), row = t.rows.find(r => r.get('call_id') === id);
    if (row) await setCells(LOG, t.head, row.row, values);
    return Boolean(row);
  }

  app.post('/call/result', express.urlencoded({ extended: true, limit: '1mb' }), async (req, res) => {
    const b = req.body || {};
    if (!same(req.get('x-kf-key') || b['x-kf-key'], CALL_SECRET)) return res.sendStatus(401);
    try { await inLine(() => result(b)); res.sendStatus(200); }
    catch (e) { log('call result error', e.stack || e); res.sendStatus(500); }   // Tata tries once more
  });

  async function result(b) {
    const answered = String(b.call_connected ?? '') === '1' || /^answered$/i.test(b.call_status || '');
    const url = String(b.recording_url || '');
    const values = { status: answered ? 'answered' : 'missed', duration_s: String(answered ? Number(b.billsec || b.duration) || 0 : 0) };
    if (/^https:\/\//.test(url)) values.recording_url = url;
    const inbound = /^inbound$/i.test(b.direction || '');
    const phone = digits(b.customer_number_with_prefix || b.customer_no_with_prefix || b.customer_number || (inbound ? b.caller_id_number : b.call_to_number));
    const t = await readTable(LOG);
    if (!inbound) {
      const text = typeof b.custom_identifier === 'string' ? b.custom_identifier : JSON.stringify(b.custom_identifier || '');
      let id = refs.get(String(b.ref_id)) || (t.rows.find(r => r.get('call_id') && text.includes(r.get('call_id'))) || { get: () => '' }).get('call_id');
      if (!id) {                                                   // last resort: the only open call to this customer in the past 2 hours
        const open = t.rows.filter(r => r.get('status') === 'started' && last10(r.get('customer_phone')) === last10(phone) && Date.now() - (parseIst(r.get('time')) || 0) < 2 * 3600e3);
        if (open.length === 1) id = open[0].get('call_id');
      }
      if (id && await fill(id, values)) return;
    }
    const mark = b.uuid || b.call_id;
    if (!mark || !phone) return log('call result without a match');
    const id = crypto.createHash('sha256').update(String(mark)).digest('hex').slice(0, 8);   // the same call twice gives the same id
    if (await fill(id, values)) return;
    const team = (await readTable('Calling Team')).rows.find(r => r.get('caller_number') && last10(r.get('caller_number')) === last10(inbound ? b.call_to_number : b.caller_id_number));
    const lead = (await readTable('Lead')).rows.filter(r => last10(r.get('contact')) === last10(phone)).sort((x, y) => (parseIst(y.get('created_at')) || 0) - (parseIst(x.get('created_at')) || 0))[0];
    await appendRow(LOG, t.head, { call_id: id, time: ist(new Date()), source: 'Tata', direction: inbound ? 'in' : 'out', staff_email: team ? team.get('staff_email') : '', customer_phone: phone,
      lead_id: lead ? lead.get('id') : '', company: lead ? lead.get('company_id') : '', call_type: lead ? 'lead' : 'other', ...values });
  }
};
