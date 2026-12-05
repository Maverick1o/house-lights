// End-to-end tests for the House Lights backend.
//
// A simulated passkey authenticator (like Face ID) generates a real P-256 key
// and signs genuine WebAuthn responses, so sign-in is tested with real
// cryptography — nothing about passkey verification is mocked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../lib/server.js';
import { createMemoryStore } from '../lib/store.js';
import { planFor } from '../public/shared/schedule-core.js';

const ORIGIN = 'http://localhost:3000';
const ENV = {
  LIFX_TOKEN_HOME: 'tok-home',
  LIFX_TOKEN_MOM_AND_DAD: 'tok-parents',
  SETUP_CODE: 'open sesame',
  ALLOW_LOCALHOST: '1',
};

// ---------- minimal CBOR encoder (enough for WebAuthn) ----------

function cborHead(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
function cbor(v) {
  if (typeof v === 'number') return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([cborHead(3, b.length), b]); }
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.concat([cborHead(2, v.length), Buffer.from(v)]);
  if (v instanceof Map) return Buffer.concat([cborHead(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('unsupported');
}

const sha256 = d => crypto.createHash('sha256').update(d).digest();
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };

class FakeAuthenticator {
  constructor() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    this.privateKey = privateKey;
    this.x = Buffer.from(jwk.x, 'base64url');
    this.y = Buffer.from(jwk.y, 'base64url');
    this.credId = crypto.randomBytes(16);
  }

  register(options, { origin = ORIGIN, userVerified = true } = {}) {
    this.userHandle = options.user.id;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false }));
    const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, this.x], [-3, this.y]]));
    const flags = 0x01 | (userVerified ? 0x04 : 0) | 0x40;
    const authData = Buffer.concat([sha256(options.rp.id), Buffer.from([flags]), u32(0), Buffer.alloc(16), u16(this.credId.length), this.credId, cose]);
    const attestationObject = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return {
      id: this.credId.toString('base64url'),
      rawId: this.credId.toString('base64url'),
      type: 'public-key',
      response: { clientDataJSON: clientDataJSON.toString('base64url'), attestationObject: attestationObject.toString('base64url'), transports: ['internal', 'hybrid'] },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }

  login(options, { origin = ORIGIN, userVerified = true, tamper = false } = {}) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin, crossOrigin: false }));
    const authData = Buffer.concat([sha256(options.rpId), Buffer.from([0x01 | (userVerified ? 0x04 : 0)]), u32(0)]);
    let signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), this.privateKey);
    if (tamper) signature = crypto.sign('sha256', Buffer.from('something else'), this.privateKey);
    return {
      id: this.credId.toString('base64url'),
      rawId: this.credId.toString('base64url'),
      type: 'public-key',
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
        userHandle: this.userHandle,
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }
}

// ---------- harness ----------

function setup({ env = ENV, withStore = true, lifxFails = false, lights = null } = {}) {
  let clock = Date.parse('2026-11-23T12:00:00Z');
  const now = () => clock;
  const store = withStore ? createMemoryStore(now) : null;
  const lifxCalls = [];
  const fetchImpl = async (url, init) => {
    lifxCalls.push({ url, method: init.method, token: init.headers.authorization, body: init.body ? JSON.parse(init.body) : null });
    if (lifxFails) return new Response('{"error":"offline"}', { status: 503 });
    if (init.headers.authorization === 'Bearer tok-bad') return new Response('{"error":"Bad token"}', { status: 401 });
    if (init.method === 'GET') return new Response(JSON.stringify(lights ? lights() : [{ id: 'd073', label: 'Roofline' }]), { status: 200 });
    return new Response('{"results":[{"id":"d073","status":"ok"}]}', { status: 207 });
  };
  const timerInstalls = [];
  const app = createApp({
    store, env, fetchImpl, now,
    verifyCron: async ({ signature, url }) => signature.startsWith('good') && url.endsWith('/api/cron/tick'),
    timer: { configured: () => true, install: async destination => { timerInstalls.push(destination); }, status: async () => ({ destination: timerInstalls.at(-1) || null, paused: false }) },
  });
  return { app, store, lifxCalls, timerInstalls, advance: ms => (clock += ms), setClock: t => (clock = t) };
}

function client(app, origin = ORIGIN) {
  let cookie = null;
  const c = {
    bearer: null,
    async call(method, path, body, { headerOrigin = origin, useCookie = true, host = origin } = {}) {
      const headers = {};
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (method !== 'GET' && headerOrigin) headers.origin = headerOrigin;
      if (cookie && useCookie) headers.cookie = cookie;
      if (c.bearer) headers.authorization = `Bearer ${c.bearer}`;
      const res = await app(new Request(`${host}/api/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0].endsWith('=') ? null : set.split(';')[0];
      return { status: res.status, body: await res.json(), setCookie: set };
    },
    hasCookie: () => !!cookie,
    dropCookie: () => { cookie = null; },
  };
  return c;
}

async function setUpAdmin(app) {
  const admin = client(app);
  const auth = new FakeAuthenticator();
  const opts = await admin.call('POST', 'auth/setup/options', { code: 'open sesame', name: 'Kevin' });
  assert.equal(opts.status, 200);
  const done = await admin.call('POST', 'auth/register/verify', { flowId: opts.body.flowId, response: auth.register(opts.body.options) });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  return { admin, auth };
}

async function invitePerson(app, admin, houses, name = 'Mom') {
  const inv = await admin.call('POST', 'family/invites', { houses, label: name });
  assert.equal(inv.status, 201);
  const person = client(app);
  const auth = new FakeAuthenticator();
  const opts = await person.call('POST', 'auth/invite/options', { invite: inv.body.code, name });
  assert.equal(opts.status, 200, JSON.stringify(opts.body));
  const done = await person.call('POST', 'auth/register/verify', { flowId: opts.body.flowId, response: auth.register(opts.body.options) });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  return { person, auth, code: inv.body.code };
}

async function login(app, auth, opts = {}) {
  const c = client(app);
  const o = await c.call('POST', 'auth/login/options', {});
  const res = await c.call('POST', 'auth/login/verify', { flowId: o.body.flowId, response: auth.login(o.body.options, opts) });
  return { c, res };
}

// ---------- tests ----------

test('first launch asks for setup; wrong setup code is refused', async () => {
  const { app } = setup();
  const c = client(app);
  const me = await c.call('GET', 'me');
  assert.equal(me.status, 401);
  assert.equal(me.body.setupNeeded, true);
  assert.equal(me.body.housesConfigured, 2);
  const bad = await c.call('POST', 'auth/setup/options', { code: 'nope', name: 'X' });
  assert.equal(bad.status, 403);
  assert.equal(bad.body.error, 'wrong_setup_code');
});

test('setup code guessing is rate limited', async () => {
  const { app } = setup();
  const c = client(app);
  for (let i = 0; i < 10; i++) assert.equal((await c.call('POST', 'auth/setup/options', { code: 'x' })).status, 403);
  assert.equal((await c.call('POST', 'auth/setup/options', { code: 'open sesame' })).status, 429);
});

test('admin sets up with a passkey, sees every house, and setup cannot run twice', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  assert.ok(admin.hasCookie());
  const me = await admin.call('GET', 'me');
  assert.equal(me.status, 200);
  assert.deepEqual(me.body.user.admin, true);
  assert.deepEqual(me.body.houses.map(h => h.name), ['Home', 'Mom And Dad']);
  const again = await client(app).call('POST', 'auth/setup/options', { code: 'open sesame' });
  assert.equal(again.status, 409);
});

test('session cookie is HttpOnly, SameSite=Strict and Secure on https', async () => {
  const env = { ...ENV, APP_ORIGIN: 'https://lights.example.com' };
  const { app } = setup({ env });
  const c = client(app, 'https://lights.example.com');
  const auth = new FakeAuthenticator();
  const o = await c.call('POST', 'auth/setup/options', { code: 'open sesame', name: 'K' });
  const done = await c.call('POST', 'auth/register/verify', { flowId: o.body.flowId, response: auth.register(o.body.options, { origin: 'https://lights.example.com' }) });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.match(done.setCookie, /HttpOnly/);
  assert.match(done.setCookie, /SameSite=Strict/);
  assert.match(done.setCookie, /Secure/);
});

test('a passkey without Face ID / passcode verification is refused', async () => {
  const { app } = setup();
  const c = client(app);
  const o = await c.call('POST', 'auth/setup/options', { code: 'open sesame', name: 'K' });
  const res = await c.call('POST', 'auth/register/verify', { flowId: o.body.flowId, response: new FakeAuthenticator().register(o.body.options, { userVerified: false }) });
  assert.equal(res.status, 400);
  // and setup is still possible afterwards
  const again = await c.call('POST', 'auth/setup/options', { code: 'open sesame', name: 'K' });
  assert.equal(again.status, 200);
});

test('invited family member only reaches their own house; invite is single use', async () => {
  const { app, lifxCalls } = setup();
  const { admin } = await setUpAdmin(app);
  const { person, code } = await invitePerson(app, admin, ['mom_and_dad']);

  const me = await person.call('GET', 'me');
  assert.equal(me.body.user.admin, false);
  assert.deepEqual(me.body.houses.map(h => h.key), ['mom_and_dad']);

  assert.equal((await person.call('GET', 'lifx/home/lights/all')).status, 403);
  const ok = await person.call('GET', 'lifx/mom_and_dad/lights/all');
  assert.equal(ok.status, 200);
  assert.equal(lifxCalls.at(-1).token, 'Bearer tok-parents');
  assert.equal(lifxCalls.at(-1).url, 'https://api.lifx.com/v1/lights/all');

  const reuse = await client(app).call('POST', 'auth/invite/options', { invite: code, name: 'Sneaky' });
  assert.equal(reuse.status, 410);
});

test('invites expire after a week', async () => {
  const { app, advance } = setup();
  const { admin } = await setUpAdmin(app);
  const inv = await admin.call('POST', 'family/invites', { houses: ['home'], label: 'Bob' });
  advance(8 * 86400 * 1000);
  const res = await client(app).call('POST', 'auth/invite/options', { invite: inv.body.code, name: 'Bob' });
  assert.equal(res.status, 410);
});

test('non-admins cannot manage the family or invite people', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  const { person } = await invitePerson(app, admin, ['mom_and_dad']);
  assert.equal((await person.call('GET', 'family')).status, 403);
  assert.equal((await person.call('POST', 'family/invites', { houses: ['home'] })).status, 403);
  assert.equal((await person.call('PUT', 'houses/home', { name: 'Mine now' })).status, 403);
});

test('signing in again with Face ID works without any saved cookie, and by bearer token', async () => {
  const { app } = setup();
  const { auth } = await setUpAdmin(app);
  const { c, res } = await login(app, auth);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await c.call('GET', 'me')).status, 200);

  // Cookies blocked: the app keeps the session token in memory instead.
  c.dropCookie();
  assert.equal((await c.call('GET', 'me')).status, 401);
  c.bearer = res.body.sessionToken;
  assert.equal((await c.call('GET', 'me')).status, 200);
});

test('tampered signatures, wrong origins, missing verification and replays are refused', async () => {
  const { app } = setup();
  const { auth } = await setUpAdmin(app);
  assert.equal((await login(app, auth, { tamper: true })).res.status, 401);
  assert.equal((await login(app, auth, { origin: 'https://evil.example' })).res.status, 401);
  assert.equal((await login(app, auth, { userVerified: false })).res.status, 401);
  assert.equal((await login(app, new FakeAuthenticator())).res.status, 401); // unknown passkey

  // A captured response can't be replayed: the challenge is single use.
  const c = client(app);
  const o = await c.call('POST', 'auth/login/options', {});
  const response = auth.login(o.body.options);
  assert.equal((await c.call('POST', 'auth/login/verify', { flowId: o.body.flowId, response })).status, 200);
  assert.equal((await c.call('POST', 'auth/login/verify', { flowId: o.body.flowId, response })).status, 400);
});

test('a passkey prompt left open more than 5 minutes expires', async () => {
  const { app, advance } = setup();
  const { auth } = await setUpAdmin(app);
  const c = client(app);
  const o = await c.call('POST', 'auth/login/options', {});
  advance(6 * 60 * 1000);
  const res = await c.call('POST', 'auth/login/verify', { flowId: o.body.flowId, response: auth.login(o.body.options) });
  assert.equal(res.status, 400);
});

test('sessions last 90 days of inactivity and are extended when used', async () => {
  const { app, advance } = setup();
  const { admin } = await setUpAdmin(app);
  advance(60 * 86400 * 1000);
  assert.equal((await admin.call('GET', 'me')).status, 200); // used at day 60 → extended
  advance(60 * 86400 * 1000);
  assert.equal((await admin.call('GET', 'me')).status, 200); // day 120, still fine
  advance(91 * 86400 * 1000);
  assert.equal((await admin.call('GET', 'me')).status, 401); // 91 days unused
});

test('requests from other sites or hosts are refused', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  assert.equal((await admin.call('PUT', 'lifx/home/lights/all/state', { power: 'off' }, { headerOrigin: 'https://evil.example' })).status, 403);
  assert.equal((await admin.call('PUT', 'lifx/home/lights/all/state', { power: 'off' }, { headerOrigin: null })).status, 403);
  const strangeHost = await admin.call('GET', 'me', undefined, { host: 'https://evil.example' });
  assert.equal(strangeHost.status, 400);
});

test('only the LIFX calls the app needs are forwarded, with selectors intact', async () => {
  const { app, lifxCalls } = setup();
  const { admin } = await setUpAdmin(app);
  const sel = encodeURIComponent('group_id:abc123');
  const zone = encodeURIComponent('id:d073d5|0-14');

  assert.equal((await admin.call('PUT', `lifx/home/lights/${sel}/state`, { power: 'on' })).status, 207);
  assert.equal(lifxCalls.at(-1).url, 'https://api.lifx.com/v1/lights/group_id%3Aabc123/state');
  assert.deepEqual(lifxCalls.at(-1).body, { power: 'on' });
  assert.equal(lifxCalls.at(-1).token, 'Bearer tok-home');

  assert.equal((await admin.call('PUT', 'lifx/home/lights/states', { states: [{ selector: 'id:d073d5|0-14', color: 'red' }] })).status, 207);
  assert.equal((await admin.call('POST', `lifx/home/lights/${sel}/effects/move`, { period: 2 })).status, 207);
  assert.equal((await admin.call('POST', `lifx/home/lights/${zone}/effects/off`, {})).status, 207);
  assert.equal((await admin.call('POST', `lifx/home/lights/${sel}/effects/breathe`, { color: 'brightness:0.05', period: 3 })).status, 207);
  assert.equal((await admin.call('POST', `lifx/home/lights/${sel}/effects/pulse`, { color: 'red', period: 1 })).status, 207);

  const before = lifxCalls.length;
  for (const [method, path] of [
    ['GET', 'lifx/home/scenes'],
    ['DELETE', 'lifx/home/lights/all'],
    ['POST', 'lifx/home/lights/all/effects/flame'],
    ['PUT', 'lifx/home/lights/all%2F..%2Fscenes/state'],
    ['GET', 'lifx/nowhere/lights/all'],
  ]) {
    const res = await admin.call(method, path, method === 'GET' || method === 'DELETE' ? undefined : {});
    assert.ok(res.status >= 400, `${method} ${path} should be refused, got ${res.status}`);
  }
  assert.equal(lifxCalls.length, before, 'refused calls never reach LIFX');
});

test('a broken house token is reported without signing anyone out', async () => {
  const { app } = setup({ env: { ...ENV, LIFX_TOKEN_HOME: 'tok-bad' } });
  const { admin } = await setUpAdmin(app);
  const res = await admin.call('GET', 'lifx/home/lights/all');
  assert.equal(res.status, 424);
  assert.equal(res.body.error, 'house_token_invalid');
  assert.equal((await admin.call('GET', 'me')).status, 200);
});

test('settings sync: per-person patterns and per-house strip order, with access control', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  const { person } = await invitePerson(app, admin, ['mom_and_dad']);

  assert.equal((await admin.call('PUT', 'prefs/user', { prefs: { patterns: [{ name: 'Candy' }] } })).status, 200);
  assert.deepEqual((await admin.call('GET', 'prefs/user')).body.prefs, { patterns: [{ name: 'Candy' }] });
  assert.deepEqual((await person.call('GET', 'prefs/user')).body.prefs, {}); // patterns are per person

  // Strip order is per house and shared by everyone who can reach it.
  assert.equal((await admin.call('PUT', 'prefs/house/mom_and_dad', { prefs: { groups: { g1: { order: ['a', 'b'] } } } })).status, 200);
  assert.deepEqual((await person.call('GET', 'prefs/house/mom_and_dad')).body.prefs.groups.g1.order, ['a', 'b']);
  assert.equal((await person.call('GET', 'prefs/house/home')).status, 403);
  assert.equal((await person.call('PUT', 'prefs/house/home', { prefs: {} })).status, 403);

  const huge = { blob: 'x'.repeat(210 * 1024) };
  assert.equal((await admin.call('PUT', 'prefs/user', { prefs: huge })).status, 413);
});

test('admin can rename houses, change access, and remove people (which signs them out everywhere)', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  const { person, auth } = await invitePerson(app, admin, ['mom_and_dad']);

  assert.equal((await admin.call('PUT', 'houses/mom_and_dad', { name: "Mom & Dad's" })).status, 200);
  assert.deepEqual((await person.call('GET', 'me')).body.houses.map(h => h.name), ["Mom & Dad's"]);

  const fam = await admin.call('GET', 'family');
  const mom = fam.body.users.find(u => !u.admin);
  assert.equal(mom.passkeys, 1);
  assert.equal((await admin.call('PUT', `family/users/${mom.id}`, { houses: ['home', 'mom_and_dad'] })).status, 200);
  assert.equal((await person.call('GET', 'me')).body.houses.length, 2);

  const self = fam.body.users.find(u => u.admin);
  assert.equal((await admin.call('DELETE', `family/users/${self.id}`)).status, 400); // can't lock yourself out

  assert.equal((await admin.call('DELETE', `family/users/${mom.id}`)).status, 200);
  assert.equal((await person.call('GET', 'me')).status, 401);
  assert.equal((await login(app, auth)).res.status, 401); // her passkey no longer works
});

test('admin can cancel an unused invite', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  const inv = await admin.call('POST', 'family/invites', { houses: ['home'], label: 'Bob' });
  assert.equal((await admin.call('GET', 'family')).body.invites.length, 1);
  assert.equal((await admin.call('DELETE', `family/invites/${inv.body.id}`)).status, 200);
  assert.equal((await admin.call('GET', 'family')).body.invites.length, 0);
  assert.equal((await client(app).call('POST', 'auth/invite/options', { invite: inv.body.code })).status, 410);
});

test('invites can only include houses that exist', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  assert.equal((await admin.call('POST', 'family/invites', { houses: ['narnia'] })).status, 400);
});

test('logout ends the session', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  assert.equal((await admin.call('POST', 'auth/logout', {})).status, 200);
  assert.equal((await admin.call('GET', 'me')).status, 401);
});

test('without storage configured, the app explains instead of crashing', async () => {
  const { app } = setup({ withStore: false });
  const c = client(app);
  const me = await c.call('GET', 'me');
  assert.equal(me.status, 401);
  assert.equal(me.body.storageConfigured, false);
  assert.equal((await c.call('POST', 'auth/login/options', {})).status, 503);
});

test('requests routed through the Vercel rewrite (?route=) work the same', async () => {
  const { app } = setup();
  const res = await app(new Request(`${ORIGIN}/api/handler?route=me`));
  assert.equal(res.status, 401);
  assert.equal((await res.json()).setupNeeded, true);
});


// ---------- schedules ----------

const NYC = { lat: 40.7128, lon: -74.006, tz: 'America/New_York' };
const schedule = (extra = {}) => ({
  groupId: 'g-holiday', groupName: 'Holiday', enabled: true,
  on: { mode: 'sunset', offsetMin: 0, time: '17:00', fadeMin: 60 },
  off: { time: '23:00', fadeMin: 30 },
  days: [0, 1, 2, 3, 4, 5, 6], season: null, skipDates: [], level: 0.8,
  location: NYC,
  pattern: {
    name: 'Candy',
    states: [{ selector: 'id:d073|0-4', color: 'hue:0 saturation:1', brightness: 1 }, { selector: 'id:d073|5-9', color: 'kelvin:4000 saturation:0', brightness: 0.5 }],
    motion: { type: 'chase', dir: 'forward', speed: 0.5 },
  },
  ...extra,
});
const tickReq = (app, signature) => app(new Request(`${ORIGIN}/api/cron/tick`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'upstash-signature': signature }, body: '{}',
}));

test('schedules: save, list, validate, and keep houses separate', async () => {
  const { app, timerInstalls } = setup();
  const { admin } = await setUpAdmin(app);
  const { person } = await invitePerson(app, admin, ['mom_and_dad']);

  const saved = await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule({ location: { lat: 40.712812, lon: -74.006015, tz: NYC.tz } }) });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.schedule.location, { lat: 40.71, lon: -74.01, tz: NYC.tz }, 'only a town-level location is kept');
  assert.equal(timerInstalls.length, 1);
  assert.match(timerInstalls[0], /\/api\/cron\/tick$/);
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule() });
  assert.equal(timerInstalls.length, 1, 'the timer is only installed once');

  const list = await admin.call('GET', 'schedules/home');
  assert.equal(list.body.schedules.length, 1);
  assert.equal(list.body.timer.configured, true);

  for (const broken of [
    { on: { mode: 'moon', offsetMin: 0, time: '17:00', fadeMin: 60 } },
    { off: { time: '25:00', fadeMin: 30 } },
    { days: [] },
    { level: 3 },
    { location: { lat: 40, lon: -74, tz: 'Mars/Olympus' } },
    { pattern: { name: 'x', states: [{ selector: 'all', color: 'red', brightness: 1 }] } },
    { pattern: { name: 'x', states: [{ selector: 'id:abc', color: '<script>', brightness: 1 }] } },
  ]) {
    const res = await admin.call('PUT', 'schedules/home/evening02', { schedule: schedule(broken) });
    assert.equal(res.status, 400, `should refuse ${JSON.stringify(broken)}`);
  }

  assert.equal((await person.call('GET', 'schedules/home')).status, 403);
  assert.equal((await person.call('PUT', 'schedules/home/evening01', { schedule: schedule() })).status, 403);
  assert.equal((await person.call('PUT', 'schedules/mom_and_dad/evening01', { schedule: schedule() })).status, 200);
  assert.equal((await admin.call('DELETE', 'schedules/home/evening01')).status, 200);
  assert.equal((await admin.call('GET', 'schedules/home')).body.schedules.length, 0);
});

test('the timer only accepts signed calls and refuses replays', async () => {
  const { app } = setup();
  assert.equal((await tickReq(app, '')).status, 401);
  assert.equal((await tickReq(app, 'forged')).status, 401);
  const ok = await tickReq(app, 'good-1');
  assert.equal(ok.status, 200);
  assert.equal((await (await tickReq(app, 'good-1')).json()).replay, true);
});

test('timer fades on by sunset, starts the motion, then fades off — each exactly once', async () => {
  const { app, lifxCalls, setClock } = setup();
  const { admin } = await setUpAdmin(app);
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule() });
  const plan = planFor({ ...schedule(), location: NYC }, { y: 2026, m: 12, d: 21 });
  let n = 0;
  const tickAt = async t => { setClock(t); return (await tickReq(app, `good-${n++}`)).json(); };

  lifxCalls.length = 0;
  let r = await tickAt(plan.fadeInStart.getTime() + 2 * 60000);
  assert.deepEqual(r.ran.map(x => x.kind), ['fade-in']);
  const [off, dark, up] = lifxCalls;
  assert.equal(off.url, 'https://api.lifx.com/v1/lights/group_id%3Ag-holiday/effects/off');
  assert.equal(off.token, 'Bearer tok-home');
  assert.deepEqual(dark.body.states.map(st => st.brightness), [0, 0]);
  assert.deepEqual(dark.body.defaults, { power: 'on', duration: 0 });
  assert.deepEqual(up.body.states.map(st => st.brightness), [0.8, 0.4], 'scaled by the schedule brightness');
  assert.ok(Math.abs(up.body.defaults.duration - 58 * 60) <= 1, 'started 2 minutes late, still finishes at sunset');

  r = await tickAt(plan.fadeInStart.getTime() + 7 * 60000);
  assert.deepEqual(r.ran, [], 'not run twice');

  lifxCalls.length = 0;
  r = await tickAt(plan.fullOn.getTime() + 60000);
  assert.deepEqual(r.ran.map(x => x.kind), ['motion']);
  assert.match(lifxCalls.at(-1).url, /effects\/move$/);

  lifxCalls.length = 0;
  r = await tickAt(plan.fadeOutStart.getTime() + 3 * 60000);
  assert.deepEqual(r.ran.map(x => x.kind), ['fade-out']);
  assert.deepEqual(lifxCalls.at(-1).body, { power: 'off', duration: 27 * 60 });
});

test('a fade that fails (lights offline) is retried on the next tick', async () => {
  const env = { ...ENV };
  const first = setup({ env, lifxFails: true });
  const { admin } = await setUpAdmin(first.app);
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule() });
  const plan = planFor({ ...schedule(), location: NYC }, { y: 2026, m: 12, d: 21 });
  first.setClock(plan.fadeOutStart.getTime() + 60000);
  const r = await (await tickReq(first.app, 'good-a')).json();
  assert.equal(r.ran[0].kind, 'fade-out');
  assert.ok(r.ran[0].error);
  first.setClock(plan.fadeOutStart.getTime() + 6 * 60000);
  const again = await (await tickReq(first.app, 'good-b')).json();
  assert.equal(again.ran[0].kind, 'fade-out', 'tried again');
});

test('a schedule shows its pattern as it is at fade-in, not a stale copy', async () => {
  const { app, lifxCalls, setClock } = setup();
  const { admin } = await setUpAdmin(app);
  const candy = { id: 'p-candy', name: 'Candy', loop: [{ c: 'hue:0 saturation:1', b: 1 }], motion: { type: 'none' } };
  await admin.call('PUT', 'prefs/user', { prefs: { patterns: [candy] } });
  const saved = await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule({ pattern: { ...schedule().pattern, source: 'saved', id: 'p-candy', name: 'Candy' } }) });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  // Edit the pattern after the schedule was saved: now blue, and breathing.
  await admin.call('PUT', 'prefs/user', { prefs: { patterns: [{ ...candy, loop: [{ c: 'hue:225 saturation:1', b: 1 }], motion: { type: 'breathe', speed: 0.5 } }] } });

  const plan = planFor({ ...schedule(), location: NYC }, { y: 2026, m: 12, d: 21 });
  setClock(plan.fadeInStart.getTime() + 60000);
  lifxCalls.length = 0;
  await tickReq(app, 'good-live-1');
  const up = lifxCalls.filter(c => c.body?.states).at(-1);
  assert.deepEqual(up.body.states, [{ selector: 'id:d073', color: 'hue:225 saturation:1', brightness: 0.8 }]);
  setClock(plan.fullOn.getTime() + 60000);
  lifxCalls.length = 0;
  await tickReq(app, 'good-live-2');
  assert.match(lifxCalls.at(-1).url, /effects\/breathe$/, 'uses the edited motion');
});

test('"whatever you played last" uses the house’s last-played pattern, and falls back when there is none', async () => {
  const { app, lifxCalls, setClock } = setup();
  const { admin } = await setUpAdmin(app);
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule({ pattern: { ...schedule().pattern, source: 'last', name: 'Last played' } }) });
  const plan = planFor({ ...schedule(), location: NYC }, { y: 2026, m: 12, d: 21 });

  setClock(plan.fadeInStart.getTime() + 60000);
  lifxCalls.length = 0;
  await tickReq(app, 'good-last-1');
  assert.equal(lifxCalls.filter(c => c.body?.states).at(-1).body.states.length, 2, 'nothing played yet: the saved colours');

  await admin.call('PUT', 'prefs/house/home', { prefs: { groups: { 'g-holiday': { last: { name: 'Snow', cells: [{ c: 'kelvin:4000 saturation:0', b: 1 }], effect: { type: 'none' }, at: 1 } } } } });
  setClock(plan.fadeInStart.getTime() + 86400000 + 60000); // the next evening
  lifxCalls.length = 0;
  await tickReq(app, 'good-last-2');
  assert.deepEqual(lifxCalls.filter(c => c.body?.states).at(-1).body.states.map(s => s.color), ['kelvin:4000 saturation:0']);
});

test('a deleted pattern falls back to the colours saved with the schedule', async () => {
  const { app, lifxCalls, setClock } = setup();
  const { admin } = await setUpAdmin(app);
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule({ pattern: { ...schedule().pattern, source: 'saved', id: 'p-gone', name: 'Gone' } }) });
  const plan = planFor({ ...schedule(), location: NYC }, { y: 2026, m: 12, d: 21 });
  setClock(plan.fadeInStart.getTime() + 60000);
  lifxCalls.length = 0;
  const r = await (await tickReq(app, 'good-gone')).json();
  assert.equal(r.ran[0].error, undefined);
  assert.deepEqual(lifxCalls.filter(c => c.body?.states).at(-1).body.states.map(s => s.selector), ['id:d073|0-4', 'id:d073|5-9']);
});

test('a saved pattern stays its owner’s when someone else edits the schedule', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  const { person } = await invitePerson(app, admin, ['home']);
  const ref = { ...schedule().pattern, source: 'saved', id: 'p-candy', name: 'Candy' };
  const first = await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule({ pattern: { ...ref, owner: 'someone-else' } }) });
  const ownerId = first.body.schedule.pattern.owner;
  assert.notEqual(ownerId, 'someone-else', 'the owner can’t be chosen by the phone');
  const edited = await person.call('PUT', 'schedules/home/evening01', { schedule: schedule({ level: 0.5, pattern: ref }) });
  assert.equal(edited.body.schedule.pattern.owner, ownerId);
  const switched = await person.call('PUT', 'schedules/home/evening01', { schedule: schedule({ pattern: { ...ref, id: 'p-theirs' } }) });
  assert.notEqual(switched.body.schedule.pattern.owner, ownerId);
  assert.equal((await person.call('PUT', 'schedules/home/evening01', { schedule: schedule({ pattern: { ...ref, source: 'moon' } }) })).status, 400);
});

test('a quiet schedule timer is set up again when the app opens, at most every 10 minutes', async () => {
  const { app, timerInstalls, advance } = setup();
  const { admin } = await setUpAdmin(app);
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule() });
  assert.equal(timerInstalls.length, 1);
  await tickReq(app, 'good-heal-1'); // the timer checks in
  assert.equal((await admin.call('GET', 'schedules/home')).body.timer.repairing, undefined, 'healthy: left alone');
  advance(20 * 60000); // …then goes quiet
  const res = await admin.call('GET', 'schedules/home');
  assert.equal(res.body.timer.repaired, true);
  assert.equal(timerInstalls.length, 2);
  await admin.call('GET', 'schedules/home');
  assert.equal(timerInstalls.length, 2, 'not again straight away');
  advance(11 * 60000);
  await admin.call('GET', 'schedules/home');
  assert.equal(timerInstalls.length, 3);
});

test('timer health is admin-only and reports schedules per house', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  const { person } = await invitePerson(app, admin, ['home']);
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule() });
  assert.equal((await person.call('GET', 'timer')).status, 403);
  const t = await admin.call('GET', 'timer');
  assert.equal(t.status, 200);
  assert.deepEqual(t.body.schedules, { home: 1, mom_and_dad: 0 });
  assert.match(t.body.expected, /\/api\/cron\/tick$/);
});

// ---------- house library ----------

const timing = (extra = {}) => ({
  name: 'Evening', on: { mode: 'sunset', offsetMin: 0, time: '17:00', fadeMin: 60 }, off: { time: '23:00', fadeMin: 30 },
  days: [0, 1, 2, 3, 4, 5, 6], season: null, ...extra,
});

test('a house library is shared by everyone who can reach the house, and only them', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  const { person } = await invitePerson(app, admin, ['home']);
  const { person: other } = await invitePerson(app, admin, ['mom_and_dad'], 'Dad');
  assert.equal((await admin.call('PUT', 'prefs/library/home', { prefs: { patterns: [{ id: 'p-1', name: 'Candy' }] } })).status, 200);
  assert.deepEqual((await person.call('GET', 'prefs/library/home')).body.prefs.patterns.map(p => p.name), ['Candy']);
  assert.equal((await other.call('GET', 'prefs/library/home')).status, 403);
});

test('editing a library schedule updates every group using it; deleting removes it from them', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  assert.equal((await admin.call('PUT', 'timings/home/tevening1', { timing: timing() })).status, 200);
  assert.equal((await admin.call('PUT', 'timings/home/tevening1', { timing: timing({ days: [] }) })).status, 400);
  const a = await admin.call('PUT', 'schedules/home/sholiday1', { schedule: schedule({ timingId: 'tevening1', off: { time: '01:00', fadeMin: 5 } }) });
  assert.equal(a.status, 200);
  assert.equal(a.body.schedule.off.time, '23:00', 'times come from the library, not the phone');
  await admin.call('PUT', 'schedules/home/soffice01', { schedule: schedule({ groupId: 'g-office', timingId: 'tevening1' }) });
  assert.equal((await admin.call('PUT', 'schedules/home/sbroken1', { schedule: schedule({ timingId: 'tmissing' }) })).status, 400);

  const edit = await admin.call('PUT', 'timings/home/tevening1', { timing: timing({ off: { time: '22:30', fadeMin: 20 } }) });
  assert.equal(edit.body.schedules.length, 2);
  const list = await admin.call('GET', 'schedules/home');
  assert.deepEqual(list.body.schedules.map(s => s.off.time), ['22:30', '22:30']);
  assert.deepEqual(list.body.timings.map(t => t.name), ['Evening']);

  const del = await admin.call('DELETE', 'timings/home/tevening1');
  assert.deepEqual(del.body.removed.sort(), ['sholiday1', 'soffice01']);
  assert.equal((await admin.call('GET', 'schedules/home')).body.schedules.length, 0);
});

test('schedules from before the library become a library schedule their group uses', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule() });
  const first = await admin.call('GET', 'schedules/home');
  assert.equal(first.body.timings.length, 1);
  assert.equal(first.body.timings[0].name, 'Evening');
  assert.equal(first.body.schedules[0].timingId, first.body.timings[0].id);
  assert.equal(first.body.timings[0].off.time, '23:00');
  assert.equal((await admin.call('GET', 'schedules/home')).body.timings.length, 1, 'only once');
});

test('a schedule can show a pattern from the house library', async () => {
  const { app, lifxCalls, setClock } = setup();
  const { admin } = await setUpAdmin(app);
  await admin.call('PUT', 'prefs/library/home', { prefs: { patterns: [{ id: 'p-house', name: 'House blue', loop: [{ c: 'hue:225 saturation:1', b: 1 }] }] } });
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule({ pattern: { ...schedule().pattern, source: 'saved', id: 'p-house', name: 'House blue' } }) });
  const plan = planFor({ ...schedule(), location: NYC }, { y: 2026, m: 12, d: 21 });
  setClock(plan.fadeInStart.getTime() + 60000);
  lifxCalls.length = 0;
  await tickReq(app, 'good-house-lib');
  assert.deepEqual(lifxCalls.filter(c => c.body?.states).at(-1).body.states.map(s => s.color), ['hue:225 saturation:1']);
});

test('a pattern sent to another house lands in its inbox as plain data, for that house only', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  const { person: dad } = await invitePerson(app, admin, ['mom_and_dad'], 'Dad');
  const pattern = { name: "80's Christmas", loop: [{ c: 'hue:0 saturation:1', b: 1 }, { c: 'hue:120 saturation:1', b: 1 }], width: 2, gaps: 'dim', motion: { type: 'chase', speed: 0.4 }, evil: '<script>' };
  assert.equal((await admin.call('GET', 'me')).body.allHouses.length, 2);
  assert.equal((await admin.call('POST', 'shares/mom_and_dad', { from: 'home', pattern })).status, 201);
  assert.equal((await admin.call('POST', 'shares/home', { from: 'home', pattern })).status, 400, 'not to the same house');
  assert.equal((await admin.call('POST', 'shares/mom_and_dad', { from: 'home', pattern: { name: 'x', loop: [{ c: '<b>', b: 1 }] } })).status, 400);
  assert.equal((await dad.call('POST', 'shares/mom_and_dad', { from: 'home', pattern })).status, 403, 'can only send from a house you can reach');
  // Dad can send to a house he can't control.
  assert.equal((await dad.call('POST', 'shares/home', { from: 'mom_and_dad', pattern })).status, 201);

  const box = await dad.call('GET', 'inbox/mom_and_dad');
  assert.equal(box.body.items.length, 1);
  const item = box.body.items[0];
  assert.equal(item.fromName, 'Kevin');
  assert.equal(item.pattern.evil, undefined, 'unknown fields are dropped');
  assert.equal(item.pattern.width, 2);
  assert.equal(item.pattern.motion.type, 'chase');
  assert.equal((await dad.call('GET', 'inbox/home')).status, 403);
  assert.equal((await dad.call('DELETE', `inbox/mom_and_dad/${item.id}`)).status, 200);
  assert.equal((await dad.call('GET', 'inbox/mom_and_dad')).body.items.length, 0);
});

test('gradients can be sent to another house, and are checked like any pattern', async () => {
  const { app } = setup();
  const { admin } = await setUpAdmin(app);
  const gradient = { name: 'Aurora (mine)', layout: 'gradient', loop: [{ c: 'hue:160 saturation:1', b: 1 }], stops: [{ c: 'hue:160 saturation:1', b: 1, pos: 0 }, { c: 'hue:300 saturation:0.7', b: 1, pos: 1 }], repeat: 3, style: 'mirror', blend: 'rainbow' };
  assert.equal((await admin.call('POST', 'shares/mom_and_dad', { from: 'home', pattern: gradient })).status, 201);
  const item = (await admin.call('GET', 'inbox/mom_and_dad')).body.items[0];
  assert.deepEqual([item.pattern.layout, item.pattern.stops.length, item.pattern.repeat, item.pattern.blend], ['gradient', 2, 3, 'rainbow']);
  const broken = { ...gradient, stops: [{ c: 'hue:1 saturation:1', b: 1, pos: 2 }, { c: 'hue:2 saturation:1', b: 1, pos: 0 }] };
  assert.equal((await admin.call('POST', 'shares/mom_and_dad', { from: 'home', pattern: broken })).status, 400);
});

test('schedules accept the new motions and start them gently when fully on', async () => {
  const { app, lifxCalls, setClock } = setup();
  const { admin } = await setUpAdmin(app);
  const res = await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule({ pattern: { ...schedule().pattern, motion: { type: 'pulse', speed: 0.3, depth: 0.3 } } }) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.schedule.pattern.motion.depth, 0.3);
  assert.equal((await admin.call('PUT', 'schedules/home/evening02', { schedule: schedule({ pattern: { ...schedule().pattern, motion: { type: 'disco' } } }) })).status, 400);
  const old = await admin.call('PUT', 'schedules/home/evening03', { schedule: schedule({ pattern: { ...schedule().pattern, motion: { type: 'shimmer' } } }) });
  assert.equal(old.body.schedule.pattern.motion.type, 'twinkle', 'older shimmer becomes twinkle');
  await admin.call('DELETE', 'schedules/home/evening03');
  const plan = planFor({ ...schedule(), location: NYC }, { y: 2026, m: 12, d: 21 });
  setClock(plan.fullOn.getTime() + 60000);
  lifxCalls.length = 0;
  await tickReq(app, 'good-pulse');
  const call = lifxCalls.at(-1);
  assert.match(call.url, /effects\/pulse$/);
  assert.equal(call.body.color, 'brightness:0.7');
});

test('during a scheduled evening with motion, strips are lined up again once an hour', async () => {
  const { app, lifxCalls, setClock } = setup();
  const { admin } = await setUpAdmin(app);
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule() }); // chase, fully on at sunset
  const plan = planFor({ ...schedule(), location: NYC }, { y: 2026, m: 12, d: 21 });
  let n = 0;
  const tickAt = async t => { setClock(t); return (await tickReq(app, `good-rs-${n++}`)).json(); };
  assert.deepEqual((await tickAt(plan.fullOn.getTime() + 30 * 60000)).ran, [], 'not in the first hour');
  lifxCalls.length = 0;
  let r = await tickAt(plan.fullOn.getTime() + 61 * 60000);
  assert.deepEqual(r.ran.map(x => x.kind), ['resync']);
  assert.ok(lifxCalls.some(c => c.body?.states) && /effects\/move$/.test(lifxCalls.at(-1).url), 'repainted, then moving again');
  assert.deepEqual((await tickAt(plan.fullOn.getTime() + 70 * 60000)).ran, [], 'once per hour');
  // Someone picked something else tonight: leave it alone.
  await admin.call('PUT', 'prefs/house/home', { prefs: { groups: { 'g-holiday': { last: { name: 'Snow', cells: [{ c: 'kelvin:4000 saturation:0', b: 1 }], at: plan.fullOn.getTime() } } } } });
  lifxCalls.length = 0;
  r = await tickAt(plan.fullOn.getTime() + 121 * 60000);
  assert.equal(r.ran[0].skipped, true);
  assert.equal(lifxCalls.filter(c => c.method !== 'GET').length, 0);
});


// ---------- keeping motions moving ----------

const strip = (id, extra = {}) => ({
  id, label: id, power: 'on', connected: true, effect: 'OFF', brightness: 1,
  product: { capabilities: { has_multizone: true } }, zones: { count: 30 }, group: { id: 'g-holiday' }, ...extra,
});
const picked = (effect, at) => ({ groups: { 'g-holiday': { last: { name: 'Mine', cells: [{ c: 'hue:0 saturation:1', b: 1 }], effect, at } } } });

test('a motion picked by hand is started again on any strip that stopped moving', async () => {
  let lights = [strip('s1', { effect: 'MOVE' }), strip('s2')];
  const { app, lifxCalls, setClock } = setup({ lights: () => lights });
  const { admin } = await setUpAdmin(app);
  const t0 = Date.parse('2026-11-23T14:00:00Z');
  await admin.call('PUT', 'prefs/house/home', { prefs: picked({ type: 'comet', dir: 'forward', speed: 0.4, depth: 0.6 }, t0) });
  let n = 0;
  const tickAt = async t => { setClock(t); lifxCalls.length = 0; return (await tickReq(app, `good-km-${n++}`)).json(); };

  let r = await tickAt(t0 + 60000);
  assert.equal(lifxCalls.length, 0, 'left alone just after it was picked');

  r = await tickAt(t0 + 40 * 60000);
  const posts = lifxCalls.filter(c => c.method === 'POST');
  assert.deepEqual(posts.map(c => c.url.replace(/^.*\/lights\//, '')), ['id%3As2/effects/move'], 'only the strip standing still');
  assert.equal(posts[0].body.power_on, false, 'never turns lights on');
  assert.deepEqual(r.ran.map(x => [x.kind, x.motion, x.restarted]), [['keep-moving', 'comet', 1]]);

  lights = [strip('s1', { effect: 'MOVE' }), strip('s2', { effect: 'MOVE' })];
  r = await tickAt(t0 + 45 * 60000);
  assert.equal(lifxCalls.filter(c => c.method === 'POST').length, 0, 'all moving: nothing to do');

  // Offline strips are left for later; a strip that's off isn't turned on.
  lights = [strip('s1', { connected: false }), strip('s2', { power: 'off' }), strip('s3', { effect: 'MOVE' })];
  await tickAt(t0 + 50 * 60000);
  assert.equal(lifxCalls.filter(c => c.method === 'POST').length, 0);

  // Turned off by hand: the motion doesn't come back when they're turned on again.
  lights = [strip('s1', { power: 'off' }), strip('s2', { power: 'off' })];
  await tickAt(t0 + 55 * 60000);
  lights = [strip('s1'), strip('s2')];
  await tickAt(t0 + 60 * 60000);
  assert.equal(lifxCalls.filter(c => c.method === 'POST').length, 0, 'stays steady after being turned off');
});

test('motions picked by hand are not kept going forever, and steady or in-place ones are left alone', async () => {
  const lights = [strip('s1')];
  const { app, lifxCalls, setClock } = setup({ lights: () => lights });
  const { admin } = await setUpAdmin(app);
  const t0 = Date.parse('2026-11-23T14:00:00Z');
  for (const [effect, label] of [[{ type: 'none' }, 'steady'], [{ type: 'breathe', speed: 0.3 }, 'breathe']]) {
    await admin.call('PUT', 'prefs/house/home', { prefs: picked(effect, t0) });
    setClock(t0 + 30 * 60000);
    lifxCalls.length = 0;
    await tickReq(app, `good-${label}`);
    assert.equal(lifxCalls.length, 0, label);
  }
  await admin.call('PUT', 'prefs/house/home', { prefs: picked({ type: 'wave', speed: 0.3 }, t0) });
  setClock(t0 + 13 * 3600000);
  lifxCalls.length = 0;
  await tickReq(app, 'good-old');
  assert.equal(lifxCalls.length, 0, 'half a day later it is no longer looked after');
});

test('a scheduled evening keeps its motion going, and a motion picked during it wins until the fade-off', async () => {
  let lights = [strip('s1'), strip('s2', { effect: 'MOVE' })];
  const { app, lifxCalls, setClock } = setup({ lights: () => lights });
  const { admin } = await setUpAdmin(app);
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule() }); // chase
  const plan = planFor({ ...schedule(), location: NYC }, { y: 2026, m: 12, d: 21 });
  let n = 0;
  const tickAt = async t => { setClock(t); lifxCalls.length = 0; return (await tickReq(app, `good-se-${n++}`)).json(); };
  await tickAt(plan.fadeInStart.getTime() + 60000);
  await tickAt(plan.fullOn.getTime() + 60000); // the scheduled motion starts

  let r = await tickAt(plan.fullOn.getTime() + 20 * 60000);
  assert.deepEqual(r.ran.map(x => [x.kind, x.motion, x.restarted]), [['keep-moving', 'chase', 1]]);

  // Someone picks Comet: that's what's kept going now.
  await admin.call('PUT', 'prefs/house/home', { prefs: picked({ type: 'comet', speed: 0.4, depth: 0.6 }, plan.fullOn.getTime() + 25 * 60000) });
  r = await tickAt(plan.fullOn.getTime() + 35 * 60000);
  assert.deepEqual(r.ran.map(x => [x.kind, x.motion]), [['keep-moving', 'comet']]);

  // Once the schedule fades the lights off, nothing is started again.
  await tickAt(plan.fadeOutStart.getTime() + 60000);
  r = await tickAt(plan.fadeOutStart.getTime() + 10 * 60000);
  assert.equal(lifxCalls.filter(c => c.method === 'POST' && /effects\/move/.test(c.url)).length, 0);
  assert.deepEqual(r.ran, []);
});

test('the scheduled motion does not replace one picked while the lights faded on', async () => {
  const { app, lifxCalls, setClock } = setup();
  const { admin } = await setUpAdmin(app);
  await admin.call('PUT', 'schedules/home/evening01', { schedule: schedule() }); // chase
  const plan = planFor({ ...schedule(), location: NYC }, { y: 2026, m: 12, d: 21 });
  setClock(plan.fadeInStart.getTime() + 60000);
  await tickReq(app, 'good-pf-1');
  await admin.call('PUT', 'prefs/house/home', { prefs: picked({ type: 'twinkle', speed: 0.25 }, plan.fadeInStart.getTime() + 10 * 60000) });
  setClock(plan.fullOn.getTime() + 60000);
  lifxCalls.length = 0;
  const r = await (await tickReq(app, 'good-pf-2')).json();
  assert.deepEqual(r.ran.map(x => [x.kind, !!x.skipped]), [['motion', true]]);
  assert.equal(lifxCalls.filter(c => c.method === 'POST').length, 0);
});
