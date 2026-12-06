// Prueba gratis de PRO (5 días) para cuentas nuevas.
// Vive en la nube (Render), igual que cuentas, pagos y códigos. El .exe reenvía todo con la cookie de la nube.
//
// Reglas (para que no se repita con cuentas nuevas):
// - Solo cuentas en plan Gratis que nunca pagaron ni probaron.
// - Hay que conectar la cuenta de TikTok en la app (.exe): se guarda su ID fijo (secUid), no el @,
//   porque el @ se puede cambiar.
// - UNA prueba por cuenta de TikTok, UNA por PC (ID de Windows cifrado) y UNA por cuenta de Livecoins.
// - Al terminar los días, la cuenta vuelve sola a Gratis (getUserPlan).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'pro-trials.json');
const PAY_LEDGERS = [
  { file: path.join(DATA_DIR, 'mercadopago-payments.json'), key: 'orders' },
  { file: path.join(DATA_DIR, 'paypal-payments.json'), key: 'captures' },
];
export const PRO_TRIAL_DAYS = 5;
// Freno extra: máximo de pruebas desde la misma red (IP) en 30 días (contra scripts con IDs inventados).
const MAX_PER_IP = 3;
const IP_WINDOW_MS = 30 * 24 * 3600 * 1000;
const ipHash = (ip) => (ip ? crypto.createHash('sha256').update(`livecoins-trial-ip:${ip}`).digest('hex').slice(0, 32) : '');

let db = null;
function load() {
  if (db) return db;
  let raw = null;
  try { raw = fs.readFileSync(FILE, 'utf8'); } catch (err) {
    // Existe pero no se pudo leer: NO empezar vacío (el siguiente guardado borraría el registro).
    if (err && err.code !== 'ENOENT') throw new Error('La prueba no está disponible en este momento. Intenta en un rato.');
  }
  if (raw != null) {
    let j = null;
    try { j = JSON.parse(raw); } catch {}
    if (!j || typeof j !== 'object' || !Array.isArray(j.claims)) {
      const aside = `${FILE}.danado-${Date.now()}`;
      try { fs.copyFileSync(FILE, aside); } catch {}
      console.error('[pro-trial] pro-trials.json dañado; copia en', aside);
      throw new Error('La prueba no está disponible en este momento. Avisa al administrador.');
    }
    db = j;
  }
  if (!db) db = { claims: [] };
  return db;
}
function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, FILE);
}

function paidUser(userId) {
  for (const { file, key } of PAY_LEDGERS) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const r of (j && j[key] ? Object.values(j[key]) : [])) if (r && String(r.userId) === String(userId)) return true;
    } catch {}
  }
  return false;
}

const cleanSecUid = (v) => { const s = String(v || '').trim(); return /^MS4wLjAB[A-Za-z0-9_-]{20,200}$/.test(s) ? s : ''; };
const cleanTtUid = (v) => { const s = String(v || '').trim(); return /^\d{5,25}$/.test(s) ? s : ''; };
const cleanHandle = (v) => String(v || '').replace(/^@+/, '').trim().slice(0, 40);
const cleanDevice = (v) => { const s = String(v || '').trim(); return /^[a-f0-9]{32,128}$/i.test(s) ? s.toLowerCase() : ''; };

/** ¿Puede esta cuenta pedir la prueba? (sin mirar TikTok ni PC; eso se revisa al pedirla). */
function accountCheck(full, getUserPlan) {
  if (!full) return { ok: false, reason: 'login', error: 'Inicia sesión.' };
  if (full.isAdmin) return { ok: false, reason: 'admin', error: 'Las cuentas admin no necesitan la prueba.' };
  const d = load();
  if (full.proTrialAt || d.claims.some((c) => String(c.userId) === String(full.id))) {
    return { ok: false, reason: 'used', error: 'Esta cuenta ya usó su prueba gratis.' };
  }
  const plan = getUserPlan ? getUserPlan(full) : String(full.plan || 'free');
  if (plan !== 'free') return { ok: false, reason: 'plan', error: 'La prueba es solo para cuentas en plan Gratis.' };
  if (full.founderPaidAt || paidUser(full.id)) return { ok: false, reason: 'paid', error: 'La prueba es solo para cuentas nuevas.' };
  return { ok: true };
}

export function mountProTrialRoutes(app, {
  userFromRequest,
  getUserById,
  getUserPlan,
  grantProDays,
  markUserTrial,
  AUTH_REMOTE,
  getRemoteCookie,
  getDeviceId,
  afterRemoteChange,
  onPlanChanged,
  clientIp,
} = {}) {
  const base = String(AUTH_REMOTE || '').replace(/\/+$/, '');
  const safe = (fn) => async (req, res, next) => {
    try { await fn(req, res, next); } catch (err) {
      console.error('[pro-trial]', req.method, req.path, err && err.message);
      if (!res.headersSent) {
        const msg = err && err.message && /prueba/i.test(err.message) ? err.message : 'No se pudo completar. Intenta de nuevo.';
        res.status(500).json({ error: msg });
      }
    }
  };

  // .exe: se hace en la nube con la cookie de esa cuenta. El ID de la PC lo pone el .exe (no el panel).
  async function proxy(req, res, pathname, method = 'GET') {
    const user = userFromRequest(req);
    if (!user) { res.status(401).json({ error: 'Inicia sesión.' }); return; }
    const cookie = getRemoteCookie ? getRemoteCookie(user.id) : '';
    if (!cookie) { res.status(503).json({ error: 'Sin sesión con la nube. Cierra sesión y vuelve a entrar.' }); return; }
    const headers = { Accept: 'application/json', Cookie: cookie };
    let body;
    if (method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      const device = getDeviceId ? await getDeviceId().catch(() => '') : '';
      body = JSON.stringify({ ...(req.body || {}), deviceId: device });
    }
    try {
      const r = await fetch(`${base}${pathname}`, { method, headers, body });
      const data = await r.json().catch(() => ({}));
      if (r.ok && method !== 'GET' && afterRemoteChange) { try { await afterRemoteChange(user); } catch {} }
      res.status(r.status).json(data);
    } catch {
      res.status(503).json({ error: 'Sin conexión con el servidor. Revisa tu internet.' });
    }
  }

  app.get('/api/pro-trial/status', safe(async (req, res) => {
    if (base) return proxy(req, res, '/api/pro-trial/status', 'GET');
    const user = userFromRequest(req);
    if (!user) return res.status(401).json({ error: 'Inicia sesión.' });
    const full = (getUserById && getUserById(user.id)) || user;
    const chk = accountCheck(full, getUserPlan);
    res.json({ ok: true, eligible: chk.ok, reason: chk.reason || '', days: PRO_TRIAL_DAYS });
  }));

  const recent = new Map(); // userId -> últimos intentos (freno simple)
  app.post('/api/pro-trial/claim', express.json(), safe(async (req, res) => {
    if (base) return proxy(req, res, '/api/pro-trial/claim', 'POST');
    const user = userFromRequest(req);
    if (!user) return res.status(401).json({ error: 'Inicia sesión.' });
    const now = Date.now();
    const tries = (recent.get(String(user.id)) || []).filter((t) => now - t < 3600e3);
    if (tries.length >= 15) return res.status(429).json({ error: 'Demasiados intentos. Prueba en una hora.' });
    tries.push(now); recent.set(String(user.id), tries);

    const full = (getUserById && getUserById(user.id)) || user;
    const chk = accountCheck(full, getUserPlan);
    if (!chk.ok) return res.status(400).json({ error: chk.error, reason: chk.reason });

    const body = req.body || {};
    const secUid = cleanSecUid(body.secUid);
    const ttUid = cleanTtUid(body.ttUserId);
    const handle = cleanHandle(body.uniqueId);
    const device = cleanDevice(body.deviceId);
    if (!secUid) return res.status(400).json({ error: 'Conecta tu cuenta de TikTok en la app de PC para activar la prueba.', reason: 'tiktok' });
    if (!device) return res.status(400).json({ error: 'La prueba se activa desde la app de PC de Livecoins.', reason: 'device' });

    // Todo lo que sigue es síncrono: nadie más puede usar la misma cuenta de TikTok o PC en medio.
    const d = load();
    if (d.claims.some((c) => c.secUid === secUid || (ttUid && c.ttUid === ttUid))) {
      return res.status(400).json({ error: 'Esa cuenta de TikTok ya usó su prueba gratis.', reason: 'tiktok_used' });
    }
    if (d.claims.some((c) => c.device === device)) {
      return res.status(400).json({ error: 'En esta PC ya se usó una prueba gratis.', reason: 'device_used' });
    }
    const ipH = ipHash(clientIp ? clientIp(req) : '');
    if (ipH && d.claims.filter((c) => c.ip === ipH && now - (Number(c.at) || 0) < IP_WINDOW_MS).length >= MAX_PER_IP) {
      return res.status(400).json({ error: 'Desde esta red ya se usaron varias pruebas gratis.', reason: 'ip_used' });
    }

    // 1) Se registra primero (aunque algo falle después, no queda libre para otra cuenta).
    const claim = { at: now, userId: String(user.id), username: full.username || '', email: full.email || '', secUid, ttUid, handle, device, ip: ipH };
    d.claims.push(claim);
    save();
    // 2) Activar PRO por 5 días.
    let granted = null;
    try { granted = grantProDays ? grantProDays(user.id, PRO_TRIAL_DAYS) : null; } catch (err) { console.error('[pro-trial] grant:', err && err.message); }
    if (!granted || granted.ok === false || granted.skipped) {
      d.claims = d.claims.filter((c) => c !== claim);
      try { save(); } catch {}
      return res.status(400).json({ error: 'No se pudo activar la prueba. Intenta de nuevo.' });
    }
    try { if (markUserTrial) markUserTrial(user.id, now); } catch {}
    try { if (onPlanChanged) onPlanChanged(user.id); } catch {}
    res.json({ ok: true, plan: 'pro', days: PRO_TRIAL_DAYS, premiumUntil: granted.premiumUntil, message: `¡Listo! Tienes PRO gratis por ${PRO_TRIAL_DAYS} días.` });
  }));
}

/** ID de esta PC para la prueba (solo .exe): MachineGuid de Windows cifrado; nunca se envía en claro. */
export function makeDeviceIdGetter(execFileFn) {
  let cached = null;
  return async () => {
    if (cached) return cached;
    const guid = await new Promise((resolve) => {
      try {
        execFileFn('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { windowsHide: true, timeout: 5000 }, (err, out) => {
          const m = !err && String(out || '').match(/MachineGuid\s+REG_SZ\s+([0-9a-f-]{20,})/i);
          resolve(m ? m[1].toLowerCase() : '');
        });
      } catch { resolve(''); }
    });
    if (!guid) return '';
    cached = crypto.createHash('sha256').update(`livecoins-pro-trial:${guid}`).digest('hex');
    return cached;
  };
}
