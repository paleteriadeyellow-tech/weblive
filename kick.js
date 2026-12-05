// Kick (multichat) — API oficial de Kick, vive SOLO en Render.
//
// Flujo:
//  1. El .exe pide un ticket (POST /api/kick/ticket, con su sesión de Livecoins) y abre el navegador en
//     /api/kick/login?t=… → Kick (OAuth 2.1 + PKCE, scope user:read) → /api/kick/callback.
//  2. Render guarda { userId, name, picture } de Kick en el usuario y suscribe ese canal (token de app)
//     a chat.message.sent por webhook.
//  3. Kick manda los mensajes a POST /api/kick/webhook (firma RSA verificada) y Render los reenvía al
//     .exe por GET /api/kick/stream (Server-Sent Events, autenticado con la sesión).
//
// Environment (Render): KICK_CLIENT_ID, KICK_CLIENT_SECRET, KICK_REDIRECT_URI
//   (= https://<tu-dominio>/api/kick/callback, igual que en kick.com/settings/developer).
//   Opcional: KICK_PUBLIC_URL (base para el enlace de login; si falta se toma del request).
// El secreto NUNCA va en el .exe.
import crypto from 'node:crypto';
import express from 'express';

const ID_HOST = 'https://id.kick.com';
const API = 'https://api.kick.com/public/v1';
const EVENTS = [
  { name: 'chat.message.sent', version: 1 },
  // Para Eventos de Kick (Follow, Subscribe, subs regaladas, Kicks). Si Kick rechaza alguno, el chat sigue.
  { name: 'channel.followed', version: 1 },
  { name: 'channel.subscription.new', version: 1 },
  { name: 'channel.subscription.renewal', version: 1 },
  { name: 'channel.subscription.gifts', version: 1 },
  { name: 'kicks.gifted', version: 1 },
];
const MAX_STREAMS_PER_USER = 3;

function env(k) { return String(process.env[k] || '').trim(); }
export function isKickConfigured() {
  return !!(env('KICK_CLIENT_ID') && env('KICK_CLIENT_SECRET') && env('KICK_REDIRECT_URI'));
}

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rnd = (n = 32) => b64url(crypto.randomBytes(n));
const escHtml = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function sweep(map, now = Date.now()) {
  for (const [k, v] of map) if (!v || v.exp < now) map.delete(k);
}

export function mountKickRoutes(app, { userFromRequest, getUserById, setUserKickLink }) {
  const tickets = new Map(); // ticket -> { uid, exp }
  const pending = new Map(); // state -> { uid, verifier, exp }
  const streams = new Map(); // kickUserId(string) -> Set<{ res, uid }>
  const seenMsg = new Map(); // Kick-Event-Message-Id -> exp
  const subOkAt = new Map(); // kickUserId -> ts de la última suscripción confirmada
  let appToken = null; // { token, exp }
  let pubKey = null; // { key, at }

  /* ---------------------------- Tokens / API ---------------------------- */
  async function getAppToken() {
    if (appToken && appToken.exp > Date.now() + 60000) return appToken.token;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: env('KICK_CLIENT_ID'),
      client_secret: env('KICK_CLIENT_SECRET'),
    });
    const r = await fetch(`${ID_HOST}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error(`token de app (${r.status})`);
    const ttl = Math.max(300, Number(j.expires_in) || 3600) * 1000;
    appToken = { token: j.access_token, exp: Date.now() + ttl };
    return appToken.token;
  }

  async function api(method, pathQ, { token, json } = {}) {
    const tk = token || await getAppToken();
    const r = await fetch(`${API}${pathQ}`, {
      method,
      headers: {
        Authorization: `Bearer ${tk}`,
        Accept: 'application/json',
        ...(json ? { 'Content-Type': 'application/json' } : {}),
      },
      body: json ? JSON.stringify(json) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 401 && !token) appToken = null;
    const j = r.status === 204 ? {} : await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${pathQ.split('?')[0]} (${r.status}) ${j?.message || ''}`.trim());
    return j;
  }

  /** Asegura la suscripción del canal (Kick la quita sola si el webhook falla más de un día). */
  async function ensureSubscribed(kickUserId) {
    const key = String(kickUserId);
    const last = subOkAt.get(key) || 0;
    if (Date.now() - last < 6 * 3600 * 1000) return;
    const cur = await api('GET', `/events/subscriptions?broadcaster_user_id=${encodeURIComponent(key)}`);
    const have = new Set((cur?.data || []).map((s) => s.event));
    const missing = EVENTS.filter((e) => !have.has(e.name));
    if (missing.length) {
      const r = await api('POST', '/events/subscriptions', {
        json: { events: missing, method: 'webhook', broadcaster_user_id: Number(kickUserId) },
      });
      const bad = (r?.data || []).filter((x) => x.error);
      // Solo el chat es imprescindible; los demás eventos se avisan en el log y no cortan la conexión.
      const chatErr = bad.filter((x) => x.name === 'chat.message.sent');
      const other = bad.filter((x) => x.name !== 'chat.message.sent');
      if (other.length) console.error('  [kick] eventos no aceptados:', other.map((x) => `${x.name}: ${x.error}`).join('; '));
      if (chatErr.length) throw new Error(chatErr.map((x) => `${x.name}: ${x.error}`).join('; '));
    }
    subOkAt.set(key, Date.now());
  }

  async function unsubscribe(kickUserId) {
    subOkAt.delete(String(kickUserId));
    const cur = await api('GET', `/events/subscriptions?broadcaster_user_id=${encodeURIComponent(String(kickUserId))}`);
    const ids = (cur?.data || []).map((s) => s.id).filter(Boolean);
    if (!ids.length) return;
    await api('DELETE', `/events/subscriptions?${ids.map((id) => `id=${encodeURIComponent(id)}`).join('&')}`);
  }

  async function getPublicKey(force = false) {
    if (pubKey && !force && Date.now() - pubKey.at < 6 * 3600 * 1000) return pubKey.key;
    const r = await fetch(`${API}/public-key`, { signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    const pem = j?.data?.public_key;
    if (!r.ok || !pem) throw new Error(`public-key (${r.status})`);
    pubKey = { key: crypto.createPublicKey(pem), at: Date.now() };
    return pubKey.key;
  }

  async function verifySignature(req, raw) {
    const id = String(req.get('Kick-Event-Message-Id') || '');
    const ts = String(req.get('Kick-Event-Message-Timestamp') || '');
    const sig = String(req.get('Kick-Event-Signature') || '');
    if (!id || !ts || !sig) return false;
    const data = Buffer.concat([Buffer.from(`${id}.${ts}.`), raw]);
    const check = (key) => crypto.verify('sha256', data, key, Buffer.from(sig, 'base64'));
    if (check(await getPublicKey())) return true;
    // La clave puede rotar: reintentar una vez con la nueva.
    if (pubKey && Date.now() - pubKey.at > 10 * 60 * 1000) return check(await getPublicKey(true));
    return false;
  }

  /* ------------------------------ Streams ------------------------------ */
  function linkOf(uid) {
    const u = getUserById(uid);
    const k = u && u.kick;
    return k && k.userId ? k : null;
  }
  function statePayload(uid) {
    const k = linkOf(uid);
    return { configured: isKickConfigured(), linked: !!k, name: k?.name || '', picture: k?.picture || '' };
  }
  function sse(res, event, data) {
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* ignore */ }
  }
  function streamsOfUser(uid) {
    const out = [];
    for (const set of streams.values()) for (const s of set) if (s.uid === uid) out.push(s);
    return out;
  }
  /** Tras vincular/desvincular: cerrar los streams del usuario para que el .exe reconecte con el canal nuevo. */
  function resetUserStreams(uid) {
    for (const s of streamsOfUser(uid)) {
      sse(s.res, 'state', statePayload(uid));
      try { s.res.end(); } catch { /* ignore */ }
    }
  }

  function normalizeChat(d) {
    const s = d?.sender || {};
    const content = String(d?.content || '');
    const badges = Array.isArray(s.identity?.badges) ? s.identity.badges.map((b) => String(b?.type || '')).filter(Boolean) : [];
    return {
      id: String(d?.message_id || ''),
      user: String(s.username || ''),
      slug: String(s.channel_slug || ''),
      photo: String(s.profile_picture || ''),
      color: String(s.identity?.username_color || ''),
      badges,
      content,
      // Emotes van en línea como [emote:<id>:<NOMBRE>] → texto legible.
      text: content.replace(/\[emote:\d+:([^\]]*)\]/g, '$1').trim(),
      replyTo: String(d?.replies_to?.sender?.username || ''),
    };
  }

  /** Follow / sub / subs regaladas / Kicks → { kind, id, user, display, photo, amount, giftName }. */
  function normalizeEvent(type, d, msgId) {
    const who = (u) => ({ user: String(u?.username || ''), display: String(u?.username || ''), photo: String(u?.profile_picture || '') });
    if (type === 'channel.followed') return { kind: 'follow', id: msgId, ...who(d?.follower) };
    if (type === 'channel.subscription.new' || type === 'channel.subscription.renewal') {
      return { kind: 'subscribe', id: msgId, ...who(d?.subscriber), isSub: true };
    }
    if (type === 'channel.subscription.gifts') {
      const g = d?.gifter || {};
      const u = g.is_anonymous ? { user: 'Anónimo', display: 'Anónimo', photo: '' } : who(g);
      return { kind: 'subGift', id: msgId, ...u, amount: Array.isArray(d?.giftees) ? Math.max(1, d.giftees.length) : 1 };
    }
    if (type === 'kicks.gifted') {
      const gift = d?.gift || {};
      return { kind: 'kicksGift', id: msgId, ...who(d?.sender), amount: Number(gift.amount) || 0, giftName: String(gift.name || '') };
    }
    return null;
  }

  /* ------------------------------- Rutas ------------------------------- */
  app.get('/api/kick/status', (req, res) => {
    const user = userFromRequest(req);
    if (!user) return res.status(401).json({ ok: false, error: 'no_auth' });
    res.json({ ok: true, ...statePayload(user.id) });
  });

  app.post('/api/kick/ticket', express.json({ limit: '2kb' }), (req, res) => {
    const user = userFromRequest(req);
    if (!user) return res.status(401).json({ ok: false, error: 'no_auth', message: 'Inicia sesión en Livecoins.' });
    if (!isKickConfigured()) return res.status(503).json({ ok: false, error: 'sin_config', message: 'Kick aún no está configurado en el servidor.' });
    sweep(tickets);
    const t = rnd(24);
    tickets.set(t, { uid: user.id, exp: Date.now() + 10 * 60 * 1000 });
    const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
    const base = (env('KICK_PUBLIC_URL') || `${proto}://${req.get('host')}`).replace(/\/+$/, '');
    res.json({ ok: true, url: `${base}/api/kick/login?t=${encodeURIComponent(t)}` });
  });

  app.get('/api/kick/login', (req, res) => {
    const t = String(req.query.t || '');
    const tk = tickets.get(t);
    tickets.delete(t);
    if (!tk || tk.exp < Date.now() || !isKickConfigured()) {
      return res.status(400).send(page('El enlace caducó', 'Vuelve a Livecoins y pulsa otra vez <b>Conectar cuenta de Kick</b>.'));
    }
    sweep(pending);
    const verifier = rnd(48);
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = rnd(24);
    pending.set(state, { uid: tk.uid, verifier, exp: Date.now() + 10 * 60 * 1000 });
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: env('KICK_CLIENT_ID'),
      redirect_uri: env('KICK_REDIRECT_URI'),
      scope: 'user:read',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    });
    res.redirect(`${ID_HOST}/oauth/authorize?${q}`);
  });

  app.get('/api/kick/callback', async (req, res) => {
    const st = pending.get(String(req.query.state || ''));
    pending.delete(String(req.query.state || ''));
    if (!st || st.exp < Date.now()) {
      return res.status(400).send(page('El enlace caducó', 'Vuelve a Livecoins y pulsa otra vez <b>Conectar cuenta de Kick</b>.'));
    }
    if (req.query.error || !req.query.code) {
      return res.status(400).send(page('No se conectó', 'Cancelaste el permiso en Kick. Puedes intentarlo de nuevo desde Livecoins.'));
    }
    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: env('KICK_CLIENT_ID'),
        client_secret: env('KICK_CLIENT_SECRET'),
        redirect_uri: env('KICK_REDIRECT_URI'),
        code_verifier: st.verifier,
        code: String(req.query.code),
      });
      const r = await fetch(`${ID_HOST}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(15000),
      });
      const tok = await r.json().catch(() => ({}));
      if (!r.ok || !tok.access_token) throw new Error(`token (${r.status})`);
      const me = await api('GET', '/users', { token: tok.access_token });
      const k = me?.data?.[0];
      if (!k || !k.user_id) throw new Error('sin usuario');
      const prev = linkOf(st.uid);
      setUserKickLink(st.uid, { userId: k.user_id, name: k.name, picture: k.profile_picture });
      // Solo necesitábamos saber quién es: el token del usuario no se guarda.
      fetch(`${ID_HOST}/oauth/revoke?token=${encodeURIComponent(tok.access_token)}&token_hint_type=access_token`, { method: 'POST' }).catch(() => {});
      if (prev && String(prev.userId) !== String(k.user_id)) unsubscribe(prev.userId).catch(() => {});
      subOkAt.delete(String(k.user_id));
      await ensureSubscribed(k.user_id).catch((e) => console.error('  [kick] suscripción', k.name, e.message));
      resetUserStreams(st.uid);
      console.log('  [kick] vinculado', st.uid, '→', k.name);
      res.send(page('¡Kick conectado!', `Cuenta: <b>${escHtml(k.name)}</b>. Ya puedes cerrar esta pestaña y volver a Livecoins.`));
    } catch (e) {
      console.error('  [kick] callback:', e.message);
      res.status(500).send(page('No se pudo conectar', 'Kick no respondió bien. Inténtalo de nuevo en un momento.'));
    }
  });

  app.post('/api/kick/unlink', express.json({ limit: '2kb' }), async (req, res) => {
    const user = userFromRequest(req);
    if (!user) return res.status(401).json({ ok: false, error: 'no_auth' });
    const prev = linkOf(user.id);
    setUserKickLink(user.id, null);
    resetUserStreams(user.id);
    if (prev && isKickConfigured()) unsubscribe(prev.userId).catch(() => {});
    res.json({ ok: true, ...statePayload(user.id) });
  });

  app.get('/api/kick/stream', (req, res) => {
    const user = userFromRequest(req);
    if (!user) return res.status(401).json({ ok: false, error: 'no_auth' });
    if (!isKickConfigured()) return res.status(503).json({ ok: false, error: 'sin_config' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    sse(res, 'state', statePayload(user.id));
    const k = linkOf(user.id);
    if (!k) { res.end(); return; }
    const key = String(k.userId);
    // Tope de streams por cuenta: cerrar los más viejos.
    const mine = streamsOfUser(user.id);
    while (mine.length >= MAX_STREAMS_PER_USER) {
      const old = mine.shift();
      try { old.res.end(); } catch { /* ignore */ }
    }
    const entry = { res, uid: user.id };
    if (!streams.has(key)) streams.set(key, new Set());
    streams.get(key).add(entry);
    ensureSubscribed(key)
      .then(() => sse(res, 'ready', { ok: true }))
      .catch((e) => {
        console.error('  [kick] suscripción', k.name, e.message);
        sse(res, 'ready', { ok: false, message: 'Kick no aceptó la suscripción. Reintentando…' });
        setTimeout(() => { try { res.end(); } catch { /* ignore */ } }, 15000);
      });
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 25000);
    const done = () => {
      clearInterval(ping);
      const set = streams.get(key);
      if (set) { set.delete(entry); if (!set.size) streams.delete(key); }
    };
    res.on('close', done);
    res.on('error', done);
  });

  app.post('/api/kick/webhook', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    try {
      if (!(await verifySignature(req, raw))) return res.status(401).end();
    } catch (e) {
      console.error('  [kick] firma:', e.message);
      return res.status(500).end();
    }
    res.status(200).end();
    const msgId = String(req.get('Kick-Event-Message-Id') || '');
    const now = Date.now();
    if (seenMsg.has(msgId)) return;
    seenMsg.set(msgId, now + 10 * 60 * 1000);
    if (seenMsg.size > 20000) sweep(seenMsg, now);
    let d;
    try { d = JSON.parse(raw.toString('utf8')); } catch { return; }
    const type = String(req.get('Kick-Event-Type') || '');
    const set = streams.get(String(d?.broadcaster?.user_id || ''));
    if (!set || !set.size) return;
    let out = null;
    if (type === 'chat.message.sent') out = { type: 'chat', data: normalizeChat(d) };
    else {
      const e = normalizeEvent(type, d, msgId);
      if (e && e.user) out = { type: 'event', data: e };
    }
    if (!out) return;
    for (const s of set) sse(s.res, 'kick', out);
  });
}

function page(title, html) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Livecoins</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#141414;color:#eee;font:16px/1.5 system-ui,sans-serif}
.c{max-width:420px;padding:28px 30px;border-radius:16px;background:#1e1e1e;border:1px solid #2c2c2c;text-align:center}
h1{margin:0 0 8px;font-size:22px;color:#53fc18}</style></head><body><div class="c"><h1>${title}</h1><p>${html}</p></div></body></html>`;
}
