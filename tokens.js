// Which key talks to Meta for which number.
//
// A number that was linked on the /connect page is reached with the business token Meta gives at that moment
// (Tech Provider rule). Those tokens live only in Secret Manager, as JSON {"<phone_number_id>": "<token>"},
// and are never logged. Every other number (the test number) uses META_TOKEN.
//
// Config:
//   NUMBER_TOKENS_SECRET  projects/<project>/secrets/<name>; when empty, only META_TOKEN is used

const { google } = require('googleapis');

const NAME = process.env.NUMBER_TOKENS_SECRET || '';
let saved;                                                         // read once; the bridge runs as a single instance

async function versions() {
  const auth = new google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  return google.secretmanager({ version: 'v1', auth }).projects.secrets;
}

async function load() {
  if (saved) return saved;
  if (!NAME) return (saved = {});
  try {
    const r = await (await versions()).versions.access({ name: NAME + '/versions/latest' });
    saved = JSON.parse(Buffer.from(r.data.payload.data, 'base64').toString());
  } catch (e) {
    if (Number(e.code || e.status) !== 404) throw new Error('The saved WhatsApp keys could not be read.');   // 404: nothing saved yet
    saved = {};
  }
  return saved;
}

const tokenOf = async phoneNumberId => (await load())[phoneNumberId] || process.env.META_TOKEN;
const allTokens = async () => [...new Set([process.env.META_TOKEN, ...Object.values(await load())])].filter(Boolean);
const has = async phoneNumberId => Boolean((await load())[phoneNumberId]);

async function save(phoneNumberId, token) {
  if (!NAME) throw new Error('There is no place set up to keep the key of this number.');
  const next = { ...(await load()), [phoneNumberId]: token };
  await (await versions()).addVersion({ parent: NAME, requestBody: { payload: { data: Buffer.from(JSON.stringify(next)).toString('base64') } } });
  saved = next;
}

module.exports = { tokenOf, allTokens, has, save };
