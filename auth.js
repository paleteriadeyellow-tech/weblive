// Autenticación sin base de datos: usuarios y sesiones en archivos JSON.
// Contraseñas con scrypt (node:crypto). Cada usuario tiene una "roomKey" pública
// que usan los overlays de OBS para conectarse a SU room (sin iniciar sesión).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BADGE_LIVE_MIN_MS, MANUAL_BADGE_IDS, buildBadgesForUser, dayKey, emptyBadgeStats,
  gameKeyFromExecTipo, pickCardBadges, prevDayKey,
} from './badges.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Mismo criterio que server.js: en hosting usamos el disco persistente (DATA_DIR),
// en local la carpeta "data" del proyecto. Así las cuentas no se pierden online.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const DESKTOP_LAST_SESSION_FILE = path.join(DATA_DIR, 'desktop-last-session.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

const SESSION_COOKIE = 'hokey_sid';
const SESSION_TTL = 30 * 24 * 60 * 60 * 1000; // 30 días sin usarse → caduca
// Sesión que se renueva sola: cada vez que se usa (máx. 1 vez al día) se mueve `lastSeen`.
// Así la app de PC, que consulta /api/me seguido, no pierde la sesión de la nube a los 30 días.
// Tope de seguridad: aunque se use a diario, una sesión no dura más de 180 días.
const SESSION_MAX_AGE = 180 * 24 * 60 * 60 * 1000;
const SESSION_RENEW_EVERY = 24 * 60 * 60 * 1000;
const ADMIN_USERNAME = 'jesus'; // admin histórico
const EXTRA_ADMIN_USERNAMES = ['albertoreyesyt'];
function isReservedAdminUsername(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return false;
  if (n === ADMIN_USERNAME || EXTRA_ADMIN_USERNAMES.includes(n)) return true;
  const extra = String(process.env.ADMIN_USERNAME || process.env.ADMIN_USERNAMES || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return extra.includes(n);
}
/** Solo el admin histórico (jesus) puede mover cuentas entre subpestañas y gestionar las
    subpestañas. El otro admin (albertoreyesyt) NO ve ni puede usar esa opción. */
export function canMoveAdminGroups(user) {
  return !!(user && user.isAdmin) && String(user.username || '').trim().toLowerCase() === ADMIN_USERNAME;
}
/** Semilla inicial (solo si el flag aún no existe); el admin puede quitar el acceso después. */
const SPOTIFY_SEED_USERS = ['albertoyt', 'alee367', 'albertoreyesyt'];

let users = load(USERS_FILE, []);
let sessions = new Map(Object.entries(load(SESSIONS_FILE, {})));

// Normaliza usuarios existentes: marca al admin y asegura el campo `active`.
// Las cuentas nuevas quedan inactivas hasta que el admin las active.
(function normalizeUsers() {
  let changed = false;
  for (const u of users) {
    if (isReservedAdminUsername(u.username)) {
      if (!u.isAdmin) { u.isAdmin = true; changed = true; }
      if (u.active !== true) { u.active = true; changed = true; }
    }
    if (u.active === undefined) { u.active = true; changed = true; }
    if (u.lastLogin === undefined) { u.lastLogin = 0; changed = true; }
    if (u.plan === undefined) { u.plan = u.isAdmin ? 'premium' : 'free'; changed = true; }
    if (u.premiumUntil === undefined) { u.premiumUntil = 0; changed = true; } // 0 = sin caducidad (fijo)
    // Juegos activos por defecto; el admin puede desactivarlos a un usuario concreto.
    if (u.gamesEnabled === undefined) { u.gamesEnabled = true; changed = true; }
    // Spotify: una sola vez. Si el admin quita el acceso, no se vuelve a forzar.
    if (u.spotifyEnabled === undefined) {
      const uname = normalizeUsername(u.username);
      u.spotifyEnabled = !!u.isAdmin || SPOTIFY_SEED_USERS.includes(uname);
      changed = true;
    }
    if (u.baileOverlayEnabled === undefined) {
      u.baileOverlayEnabled = !!u.isAdmin;
      changed = true;
    }
    // Migración: ya no se requiere activación. Activamos UNA sola vez a las cuentas
    // antiguas que quedaron pendientes; después el admin puede desactivar y persiste.
    if (!u.activatedByDefault) { u.active = true; u.activatedByDefault = true; changed = true; }
  }
  if (assignMissingAccountNos()) changed = true;
  if (changed) saveUsers();
})();

function load(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveUsers() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const payload = JSON.stringify(users, null, 2);
    const tmp = USERS_FILE + '.tmp';
    fs.writeFileSync(tmp, payload, 'utf8');
    try { fs.renameSync(tmp, USERS_FILE); }
    catch {
      fs.writeFileSync(USERS_FILE, payload, 'utf8');
      try { fs.unlinkSync(tmp); } catch {}
    }
    return true;
  } catch (e) {
    try { console.error('[auth] No se pudo guardar users.json:', e && e.message); } catch {}
    return false;
  }
}
function saveSessions() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(Object.fromEntries(sessions)), 'utf8');
  } catch (e) {
    try { console.error('[auth] No se pudo guardar sessions.json:', e && e.message); } catch {}
  }
}

/** Número de cuenta: #1 = la primera creada. No se reutiliza al borrar. */
function nextAccountNo() {
  let max = 0;
  for (const u of users) {
    const n = Number(u?.n) || 0;
    if (n > max) max = n;
  }
  return max + 1;
}
function assignMissingAccountNos() {
  const missing = users.filter((u) => !(Number(u?.n) > 0));
  if (!missing.length) return false;
  missing.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)
    || String(a.username || '').localeCompare(String(b.username || '')));
  const taken = new Set(users.map((u) => Number(u?.n) || 0).filter((n) => n > 0));
  let next = 1;
  for (const u of missing) {
    while (taken.has(next)) next += 1;
    u.n = next;
    taken.add(next);
    next += 1;
  }
  return true;
}
export function getAccountNo(user) {
  return Number(user?.n) || 0;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function normalizeUsername(name) {
  return String(name || '').trim().toLowerCase();
}

export function listUsers() {
  return users.map((u) => ({ id: u.id, username: u.username, roomKey: u.roomKey }));
}
/** Claves de minijuegos (.exe) que el admin puede activar por usuario. */
export const GAME_FEATURE_KEYS = [
  'game_minecraft', 'game_mcservidor', 'game_mcparkour', 'game_mconeblock', 'game_mcsandwall', 'game_mckoth', 'game_mcfarm', 'game_mcshooter',
  'game_bedrock', 'game_sandbox', 'game_roblox', 'game_roblox3', 'game_mariobros', 'game_smb3', 'game_smw',
  'game_mari0', 'game_plantasvszombies', 'game_pvzhybrid', 'game_repo', 'game_l4d', 'game_unturned',
  'game_gtavkoth', 'game_gtavchaos', 'game_gtavchiliad', 'game_crashctr', 'game_flappybird', 'game_pvzfusion', 'game_mk64', 'game_stacktower', 'game_crossyroad', 'game_bitearena', 'game_hillclimb', 'game_supermarket', 'game_peak', 'game_overcooked2', 'game_bottlebattle', 'game_pvzge', 'game_metalslug', 'game_geometrydash',
  'game_robloxmt', 'game_barredora', 'game_cardetailing', 'game_poolcleaner', 'game_zombiewars', 'game_bolitas',
  'game_orbixface', 'game_mowmania', 'game_cashrecolected', 'game_instapick', 'game_printchef', 'game_snakeinteractivo',
  'game_carracing', 'game_carreraanimales', 'game_kaboom', 'game_versusball', 'game_pushwall', 'game_prizerain',
  'game_duelobandos', 'game_penaltyarena', 'game_clashofcoins', 'game_ageoflivecoins', 'game_hillclimb2', 'game_parkourland',
  'game_lagrantorre', 'game_towerblocks', 'game_barberia', 'game_twistrush', 'game_megawrap', 'game_moonnations', 'game_conquistacastillo', 'game_pixelchef', 'game_wallbattle', 'game_cieloinfierno',
];

function normalizeAllowedGames(list) {
  if (!Array.isArray(list)) return null;
  const set = new Set(GAME_FEATURE_KEYS);
  return [...new Set(list.map(String).filter((k) => set.has(k)))];
}

// Detalle para el panel de administración (sin exponer salt/hash).
export function listUsersDetailed() {
  return users.map((u) => ({
    id: u.id,
    username: u.username,
    roomKey: u.roomKey,
    active: !!u.active,
    isAdmin: !!u.isAdmin,
    plan: u.plan || 'free',
    premiumUntil: u.premiumUntil || 0,
    gamesEnabled: u.isAdmin ? true : u.gamesEnabled !== false,
    allowedGames: u.isAdmin ? null : (Array.isArray(u.allowedGames) ? normalizeAllowedGames(u.allowedGames) : null),
    spotifyEnabled: u.isAdmin ? true : !!u.spotifyEnabled,
    baileOverlayEnabled: u.isAdmin ? true : !!u.baileOverlayEnabled,
    maxEnabled: u.isAdmin ? true : !!u.maxEnabled,
    manualBadges: Array.isArray(u.manualBadges) ? u.manualBadges.slice() : [],
    badgeStats: { ...emptyBadgeStats(), ...(u.badgeStats || {}) },
    adminNotes: String(u.adminNotes || '').slice(0, 2000),
    desktopAppVersion: String(u.desktopAppVersion || '').slice(0, 32),
    desktopAppVersionAt: Number(u.desktopAppVersionAt) || 0,
    createdAt: u.createdAt || 0,
    lastLogin: u.lastLogin || 0,
    email: String(u.email || ''),
    emailVerified: !!u.emailVerified,
    googleEmail: String(u.googleEmail || ''),
    credentialLog: Array.isArray(u.credentialLog) ? u.credentialLog.slice(-10) : [],
    adminGroup: String(u.adminGroup || ''),
    paidSince: (u.paid && Number(u.paid.since)) || 0,
    paidAt: (u.paid && Number(u.paid.at)) || 0,
    paidClearedAt: (u.paid && Number(u.paid.clearedAt)) || 0,
    paidProvider: String((u.paid && u.paid.provider) || ''),
    paidPlan: String((u.paid && u.paid.plan) || ''),
    n: Number(u.n) || 0,
  }));
}
/** Marca que la cuenta consiguió su plan PAGANDO desde la app (Mercado Pago / PayPal).
    No cambia el plan (eso ya lo hace grant*); solo deja la huella para el panel. */
export function markPaidPlan(id, meta = {}) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  const now = Date.now();
  const p = (u.paid && typeof u.paid === 'object') ? u.paid : {};
  if (!p.since) p.since = now;
  p.at = now;
  if (meta.provider) p.provider = String(meta.provider);
  if (meta.plan) p.plan = String(meta.plan);
  if (meta.amount) p.lastAmount = String(meta.amount);
  if (meta.currency) p.currency = String(meta.currency);
  delete p.clearedAt; // un pago nuevo reabre la marca aunque el admin la hubiera atendido
  u.paid = p;
  saveUsers();
  return true;
}
export function isUserActive(user) {
  return !!(user && (user.isAdmin || user.active));
}
export function setUserActive(id, active) {
  const u = users.find((x) => x.id === id);
  if (!u) return false;
  if (u.isAdmin) { u.active = true; return true; } // el admin no se puede desactivar
  u.active = !!active;
  saveUsers();
  return true;
}
/** Normaliza plan guardado: free | pro | premium | founder */
export function normalizeStoredPlan(plan) {
  const p = String(plan || '').toLowerCase();
  if (p === 'premium' || p === 'founder' || p === 'pro') return p;
  return 'free';
}
/** Plan de pago (mismos límites que Premium). */
export function isPaidPlanName(plan) {
  const p = String(plan || '').toLowerCase();
  return p === 'premium' || p === 'founder' || p === 'pro' || p === 'admin';
}
// Plan efectivo del usuario ('premium' para el admin). Si el Premium tenía fecha de
// caducidad y ya pasó, lo baja a 'free' de forma persistente (y devuelve 'free').
// 'founder' = mismos caps que premium; solo etiqueta / asignación admin.
export function getUserPlan(user) {
  if (!user) return 'free';
  if (user.isAdmin) {
    // Admin sigue con caps totales; si le pusiste Founder, respeta la etiqueta.
    if (user.plan === 'founder') return 'founder';
    return 'premium';
  }
  // Premium, Founder o PRO por días: al caducar pasa a Gratis. premiumUntil = 0 => fijo.
  // 'pro' = todo lo de Premium menos los juegos interactivos (lo recorta capsForUser).
  if (user.plan === 'premium' || user.plan === 'founder' || user.plan === 'pro') {
    if (user.premiumUntil && user.premiumUntil > 0 && Date.now() > user.premiumUntil) {
      user.plan = 'free';
      user.premiumUntil = 0;
      saveUsers();
      return 'free';
    }
    return user.plan;
  }
  return 'free';
}
// Cambia el plan. days > 0 => Premium temporal que caduca en N días.
// days = 0/null => si es premium, queda FIJO (sin caducidad).
// plan = 'founder' => Founder (mismos caps que premium); con days > 0 caduca igual que Premium.
/** opts.noMembership: no marcar «ya fue Founder» (precio Founder de por vida). Lo usan los códigos de activación. */
export function setUserPlan(id, plan, days, opts = {}) {
  const u = users.find((x) => x.id === id);
  if (!u) return false;
  // Admin cambia un Founder fijo que nunca pagó Founder: al perderlo no conserva la mensualidad de Founder.
  if (opts.manual && u.plan === 'founder' && !(Number(u.premiumUntil) > 0) && !u.founderPaidAt && !opts.paidFounder) {
    u.founderManual = true;
  }
  if (plan === 'founder' || plan === 'premium' || plan === 'pro') {
    u.plan = plan;
    // Quien ya fue Founder renueva a precio Founder para siempre (aunque se le pase un mes).
    if (plan === 'founder') markFounder(u, { ...opts, notPaid: true }, Date.now());
    const n = Number(days);
    u.premiumUntil = (Number.isFinite(n) && n > 0) ? Date.now() + n * 24 * 60 * 60 * 1000 : 0;
  } else {
    u.plan = 'free';
    u.premiumUntil = 0;
  }
  saveUsers();
  return true;
}
/** Suma o resta días a un plan CON fecha (códigos de activación desde Admin).
    Si al restar ya no le quedan días, la cuenta pasa a Gratis. No toca planes fijos ni Gratis. */
export function shiftUserPlanDays(id, deltaDays) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return { ok: false, error: 'cuenta no encontrada' };
  const n = Math.round(Number(deltaDays) || 0);
  if (!n || Math.abs(n) > 3650) return { ok: false, error: 'días no válidos' };
  const plan = normalizeStoredPlan(u.plan);
  const until = Number(u.premiumUntil) || 0;
  if (plan === 'free') return { ok: false, error: 'La cuenta está en Gratis.' };
  if (until <= 0) return { ok: false, error: 'El plan es fijo (sin fecha): no se le pueden sumar ni restar días.' };
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  // Sumar a un plan ya vencido cuenta desde hoy; restar siempre desde su fecha.
  const next = n > 0 ? Math.max(until, now) + n * DAY : until + n * DAY;
  if (next <= now) {
    u.plan = 'free';
    u.premiumUntil = 0;
  } else {
    u.premiumUntil = next;
  }
  saveUsers();
  return { ok: true, plan: u.plan, premiumUntil: u.premiumUntil };
}

/** Suma N días de Premium (si ya tiene días, se alargan). Founder/admin no se tocan. */
export function grantPremiumDays(id, days) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return { ok: false, error: 'cuenta no encontrada' };
  // Founder fijo no se toca; Founder por días suma los días a su Founder.
  if (u.isAdmin || (u.plan === 'founder' && !(Number(u.premiumUntil) > 0))) {
    return { ok: true, skipped: true, plan: u.isAdmin ? 'admin' : 'founder', premiumUntil: u.premiumUntil || 0 };
  }
  const n = Math.max(1, Math.round(Number(days) || 30));
  const addMs = n * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const currentUntil = Number(u.premiumUntil) || 0;
  if (u.plan === 'premium' && currentUntil === 0) {
    return { ok: true, skipped: true, plan: 'premium', premiumUntil: 0, forever: true };
  }
  const active = (u.plan === 'premium' || u.plan === 'founder') && currentUntil > now;
  const base = active ? currentUntil : now;
  u.plan = (u.plan === 'founder' && active) ? 'founder' : 'premium';
  u.premiumUntil = base + addMs;
  saveUsers();
  return { ok: true, plan: u.plan, premiumUntil: u.premiumUntil, days: n };
}
/** true salvo que el admin haya desactivado los juegos a ese usuario (admin siempre sí). */
/** ¿Ya fue Founder alguna vez? Entonces su mensualidad Founder es la barata para siempre. */
/** Founder pagado (o puesto por el admin) → miembro para siempre. Por código → solo mientras dure. */
function markFounder(u, opts, now) {
  if (opts && opts.noMembership) {
    if (!u.founderSince) u.founderByCode = true;
  } else {
    if (!u.founderSince) u.founderSince = now;
    delete u.founderByCode;
    // Solo un pago real (grantFounderDays) marca que pagó; setUserPlan no.
    if (!(opts && opts.notPaid)) {
      u.founderPaidAt = now;
      delete u.founderManual;
    }
  }
}
export function isFounderMember(id) {
  const u = users.find((x) => String(x.id) === String(id));
  // Founder fijo regalado desde Admin al que se le quitó el plan: no pagó, así que no tiene la mensualidad.
  if (u && u.founderManual) return false;
  // Founder recibido por código de activación (founderByCode) NO cuenta: la mensualidad Founder
  // de por vida es para quien pagó Founder.
  return !!(u && (u.founderSince || (u.plan === 'founder' && !u.founderByCode)));
}
/** Suma N días de Founder (pago PayPal: $50 la 1.ª vez, luego la mensualidad Founder).
    Si tenía VIP/PRO activo, sus días restantes se respetan y el Founder se suma encima. */
/** opts.noMembership: dar Founder sin marcar «ya fue Founder» (lo usan los códigos de activación). */
export function grantFounderDays(id, days, opts = {}) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return { ok: false, error: 'cuenta no encontrada' };
  if (u.isAdmin) return { ok: true, skipped: true, plan: 'admin', premiumUntil: u.premiumUntil || 0 };
  const now = Date.now();
  const currentUntil = Number(u.premiumUntil) || 0;
  if (u.plan === 'founder' && currentUntil === 0) {
    return { ok: true, skipped: true, plan: 'founder', premiumUntil: 0, forever: true };
  }
  // VIP/PRO fijo (sin fecha) que paga Founder: queda Founder fijo, nunca pierde su plan sin fecha.
  if ((u.plan === 'premium' || u.plan === 'pro') && currentUntil === 0) {
    u.plan = 'founder';
    markFounder(u, opts, now);
    saveUsers();
    return { ok: true, plan: 'founder', premiumUntil: 0, forever: true };
  }
  const n = Math.max(1, Math.round(Number(days) || 30));
  const paidActive = (u.plan === 'founder' || u.plan === 'premium' || u.plan === 'pro') && currentUntil > now;
  const first = !u.founderSince && u.plan !== 'founder';
  u.plan = 'founder';
  u.premiumUntil = (paidActive ? currentUntil : now) + n * 24 * 60 * 60 * 1000;
  markFounder(u, opts, now);
  saveUsers();
  return { ok: true, plan: 'founder', premiumUntil: u.premiumUntil, days: n, first };
}
/** Suma N días de PRO (pago PayPal de $12). Si ya tiene VIP/Founder, los días se suman a ese plan
    (nunca se le baja de plan por comprar el más barato). */
/** Prueba gratis de PRO: marca la cuenta para que no la vuelva a pedir. */
export function markUserProTrial(id, at) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  u.proTrialAt = Number(at) || Date.now();
  saveUsers();
  return true;
}
export function grantProDays(id, days) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return { ok: false, error: 'cuenta no encontrada' };
  const now = Date.now();
  const currentUntil = Number(u.premiumUntil) || 0;
  if (u.isAdmin || u.plan === 'premium' || u.plan === 'founder') {
    if (u.isAdmin || currentUntil === 0 || currentUntil > now) return grantPremiumDays(id, days);
  }
  const n = Math.max(1, Math.round(Number(days) || 30));
  if (u.plan === 'pro' && currentUntil === 0) {
    return { ok: true, skipped: true, plan: 'pro', premiumUntil: 0, forever: true };
  }
  const active = u.plan === 'pro' && currentUntil > now;
  u.plan = 'pro';
  u.premiumUntil = (active ? currentUntil : now) + n * 24 * 60 * 60 * 1000;
  saveUsers();
  return { ok: true, plan: 'pro', premiumUntil: u.premiumUntil, days: n };
}
export function isUserGamesEnabled(user) {
  if (!user) return true;
  if (user.isAdmin) return true;
  return user.gamesEnabled !== false;
}
/**
 * null = todos los juegos del plan; array = solo esos (puede estar vacío).
 * Si gamesEnabled es false, se trata como lista vacía.
 */
export function getUserAllowedGames(user) {
  if (!user || user.isAdmin) return null;
  if (!isUserGamesEnabled(user)) return [];
  if (!Array.isArray(user.allowedGames)) return null;
  return normalizeAllowedGames(user.allowedGames) || [];
}
/** Activa o desactiva todos los minijuegos. Al activar → modo “todos”; al desactivar se conserva la lista. */
export function setUserGamesEnabled(id, enabled) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  if (u.isAdmin) { u.gamesEnabled = true; delete u.allowedGames; saveUsers(); return true; }
  if (enabled) {
    u.gamesEnabled = true;
    delete u.allowedGames;
  } else {
    u.gamesEnabled = false;
  }
  saveUsers();
  return true;
}
/** Lista concreta de juegos (null/'all' = todos). */
export function setUserAllowedGames(id, allowedGames) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  if (u.isAdmin) { u.gamesEnabled = true; delete u.allowedGames; saveUsers(); return true; }
  if (allowedGames === null || allowedGames === 'all') {
    u.gamesEnabled = true;
    delete u.allowedGames;
  } else {
    const list = normalizeAllowedGames(allowedGames) || [];
    u.allowedGames = list;
    u.gamesEnabled = list.length > 0;
  }
  saveUsers();
  return true;
}
/** Activa o quita un solo juego. Si estaba en “todos”, pasa a lista personalizada. */
export function setUserGameAllowed(id, gameKey, enabled) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  if (!GAME_FEATURE_KEYS.includes(gameKey)) return false;
  if (u.isAdmin) return true;
  let list;
  if (Array.isArray(u.allowedGames)) {
    list = normalizeAllowedGames(u.allowedGames) || [];
  } else if (u.gamesEnabled === false) {
    list = [];
  } else {
    list = GAME_FEATURE_KEYS.slice();
  }
  if (enabled) {
    if (!list.includes(gameKey)) list.push(gameKey);
  } else {
    list = list.filter((k) => k !== gameKey);
  }
  if (list.length === GAME_FEATURE_KEYS.length) {
    u.gamesEnabled = true;
    delete u.allowedGames;
  } else {
    u.allowedGames = list;
    u.gamesEnabled = list.length > 0;
  }
  saveUsers();
  return true;
}
/** Acceso a la pestaña Spotify (admin siempre; resto según flag del admin). */
export function isUserSpotifyEnabled(user) {
  if (!user) return false;
  if (user.isAdmin) return true;
  return !!user.spotifyEnabled;
}
export function setUserSpotifyEnabled(id, enabled) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  if (u.isAdmin) { u.spotifyEnabled = true; saveUsers(); return true; }
  u.spotifyEnabled = !!enabled;
  saveUsers();
  return true;
}
/** Acceso a Overlay baile (admin siempre; resto según lista del admin). */
export function isUserBaileOverlayEnabled(user) {
  if (!user) return false;
  if (user.isAdmin) return true;
  return !!user.baileOverlayEnabled;
}
export function setUserBaileOverlayEnabled(id, enabled) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  if (u.isAdmin) { u.baileOverlayEnabled = true; saveUsers(); return true; }
  u.baileOverlayEnabled = !!enabled;
  saveUsers();
  return true;
}
/** Plan MAX: extra que el admin activa a mano. Solo abre los juegos MAX (no cambia el plan). */
export function isUserMaxEnabled(user) {
  if (!user) return false;
  if (user.isAdmin) return true;
  return !!user.maxEnabled;
}
export function setUserMaxEnabled(id, enabled) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  if (u.isAdmin) { u.maxEnabled = true; saveUsers(); return true; }
  u.maxEnabled = !!enabled;
  saveUsers();
  return true;
}

/** Notas internas del admin (no se muestran al usuario). */
/** Subpestaña de Admin a la que pertenece la cuenta ('' = General). Solo clasifica: no toca plan ni permisos. */
/** Mover de grupo = marcar el pago como atendido: sale de "Pagaron" y pierde la 💳.
    Si vuelve a pagar, markPaidPlan reabre la marca. No borra el historial de pago. */
function acknowledgePaidOnMove(u) {
  const prev = (u.paid && typeof u.paid === 'object') ? u.paid.clearedAt : undefined;
  if (u.paid && typeof u.paid === 'object') u.paid.clearedAt = Date.now();
  return prev;
}
function restorePaidClearedAt(u, prev) {
  if (!u.paid || typeof u.paid !== 'object') return;
  if (prev === undefined) delete u.paid.clearedAt; else u.paid.clearedAt = prev;
}
export function setUserAdminGroup(id, group) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  const next = String(group || '').slice(0, 40);
  if (String(u.adminGroup || '') === next) return true;
  const prev = u.adminGroup;
  const prevCleared = acknowledgePaidOnMove(u);
  if (next) u.adminGroup = next; else delete u.adminGroup;
  if (saveUsers() === false) {
    if (prev === undefined) delete u.adminGroup; else u.adminGroup = prev;
    restorePaidClearedAt(u, prevCleared);
    return false;
  }
  return true;
}
/** Mueve varias cuentas de una vez (un solo guardado). Si no se puede guardar, no cambia ninguna. */
export function setUsersAdminGroup(ids, group) {
  const next = String(group || '').slice(0, 40);
  const wanted = new Set((Array.isArray(ids) ? ids : []).map(String));
  const undo = [];
  for (const u of users) {
    if (!wanted.has(String(u.id)) || String(u.adminGroup || '') === next) continue;
    const prevCleared = acknowledgePaidOnMove(u);
    undo.push([u, u.adminGroup, prevCleared]);
    if (next) u.adminGroup = next; else delete u.adminGroup;
  }
  if (undo.length && saveUsers() === false) {
    for (const [u, prev, prevCleared] of undo) {
      if (prev === undefined) delete u.adminGroup; else u.adminGroup = prev;
      restorePaidClearedAt(u, prevCleared);
    }
    return { error: true };
  }
  return { moved: undo.length };
}
/** Al borrar una subpestaña sus cuentas vuelven a General. */
export function clearAdminGroup(group) {
  let n = 0;
  for (const u of users) {
    if (u.adminGroup === group) { delete u.adminGroup; n += 1; }
  }
  if (n) saveUsers();
  return n;
}

export function setUserAdminNotes(id, notes) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  const next = String(notes || '').slice(0, 2000);
  if (String(u.adminNotes || '') === next) return true;
  u.adminNotes = next;
  saveUsers();
  return true;
}

/** Última versión .exe reportada por el cliente (aditivo; no borra otros campos). */
export function setUserDesktopAppVersion(id, version) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  const v = String(version || '').trim().slice(0, 32);
  if (!v) return false;
  // Evita reescribir users.json en cada refresh / live-report si no cambió.
  if (String(u.desktopAppVersion || '') === v) return true;
  u.desktopAppVersion = v;
  u.desktopAppVersionAt = Date.now();
  saveUsers();
  return true;
}

/** Cuenta de Kick vinculada (multichat). null = desvincular. Aditivo: no toca otros campos. */
export function setUserKickLink(id, link) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  if (!link) {
    if (!u.kick) return true;
    delete u.kick;
  } else {
    u.kick = {
      userId: Number(link.userId) || 0,
      name: String(link.name || '').slice(0, 60),
      picture: String(link.picture || '').slice(0, 500),
      at: Date.now(),
    };
  }
  saveUsers();
  return true;
}

function ensureBadgeStats(u) {
  if (!u.badgeStats || typeof u.badgeStats !== 'object') u.badgeStats = emptyBadgeStats();
  const s = u.badgeStats;
  if (!Array.isArray(s.gamesUsed)) s.gamesUsed = [];
  return s;
}

/** Payload de insignias para /api/me y panel. */
export function getUserBadgesPayload(user) {
  if (!user) return { badges: [], cardBadges: [], stats: emptyBadgeStats(), manualBadges: [] };
  const plan = getUserPlan(user);
  const badges = buildBadgesForUser(user, plan);
  return {
    badges,
    cardBadges: pickCardBadges(badges),
    stats: { ...emptyBadgeStats(), ...(user.badgeStats || {}) },
    manualBadges: Array.isArray(user.manualBadges) ? user.manualBadges.slice() : [],
  };
}

/** Live válida ≥15 min, máx. 1 por día. */
export function recordBadgeLive(id, { durationMs = 0, peakViewers = 0 } = {}) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  const dur = Number(durationMs) || 0;
  if (dur < BADGE_LIVE_MIN_MS) return false;
  const s = ensureBadgeStats(u);
  const today = dayKey();
  const viewers = Math.max(0, Math.floor(Number(peakViewers) || 0));
  if (s.lastLiveDay === today) {
    // Misma sesión/día: no suma otra live, pero sí puede aportar viewers una vez más si subió el pico.
    return false;
  }
  const yesterday = prevDayKey(today);
  if (s.lastLiveDay === yesterday) s.streak = (s.streak || 0) + 1;
  else s.streak = 1;
  s.bestStreak = Math.max(s.bestStreak || 0, s.streak || 0);
  s.lastLiveDay = today;
  s.livesCount = (s.livesCount || 0) + 1;
  s.viewersTotal = (s.viewersTotal || 0) + viewers;
  saveUsers();
  return true;
}

export function markBadgeDirectory(id) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  const s = ensureBadgeStats(u);
  if (s.seenInDirectory) return false;
  s.seenInDirectory = true;
  saveUsers();
  return true;
}

export function markBadgeDesktop(id) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  const s = ensureBadgeStats(u);
  if (s.usedDesktop) return false;
  s.usedDesktop = true;
  saveUsers();
  return true;
}

export function markBadgeGame(id, gameKeyOrTipo, hintUrl = '') {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  let key = String(gameKeyOrTipo || '');
  if (!key.startsWith('game_')) key = gameKeyFromExecTipo(key, hintUrl);
  if (!key) return false;
  const s = ensureBadgeStats(u);
  if (s.gamesUsed.includes(key)) return false;
  s.gamesUsed.push(key);
  saveUsers();
  return true;
}

export function markBadgeDailyTop1(id) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  const s = ensureBadgeStats(u);
  if (s.dailyTop1) return false;
  s.dailyTop1 = true;
  saveUsers();
  return true;
}

export function setUserManualBadge(id, badgeId, enabled) {
  const u = users.find((x) => String(x.id) === String(id));
  if (!u) return false;
  const bid = String(badgeId || '');
  if (!MANUAL_BADGE_IDS.includes(bid)) return false;
  if (!Array.isArray(u.manualBadges)) u.manualBadges = [];
  const has = u.manualBadges.includes(bid);
  if (enabled && !has) u.manualBadges.push(bid);
  if (!enabled && has) u.manualBadges = u.manualBadges.filter((x) => x !== bid);
  saveUsers();
  return true;
}

// Elimina una cuenta (no admin). Cierra sus sesiones en sessions.json.
export function deleteUser(id) {
  const idx = users.findIndex((x) => x.id === id);
  if (idx < 0) return false;
  if (users[idx].isAdmin) return false;
  users.splice(idx, 1);
  for (const [token, s] of sessions.entries()) {
    if (s.userId === id) sessions.delete(token);
  }
  saveUsers();
  saveSessions();
  return true;
}
export function touchLogin(id) {
  const u = users.find((x) => x.id === id);
  if (u) { u.lastLogin = Date.now(); saveUsers(); }
}
export function isFirstUser() {
  return users.length === 0;
}
export function getUserById(id) {
  return users.find((u) => u.id === id) || null;
}
export function getUserByRoomKey(roomKey) {
  return users.find((u) => u.roomKey === roomKey) || null;
}
export function getUserByUsername(username) {
  const uname = normalizeUsername(username);
  return users.find((u) => u.username === uname) || null;
}

export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/** Email verificado ligado a la cuenta (recuperación de contraseña). */
export function getUserByVerifiedEmail(email) {
  const mail = normalizeEmail(email);
  if (!mail) return null;
  return users.find((u) => u.emailVerified && normalizeEmail(u.email) === mail) || null;
}

export function isEmailTaken(email, exceptUserId) {
  const mail = normalizeEmail(email);
  if (!mail) return false;
  return users.some((u) =>
    u.id !== exceptUserId
    && u.emailVerified
    && normalizeEmail(u.email) === mail);
}

export function publicEmailFields(user) {
  if (!user) return { email: null, emailVerified: false };
  if (user.emailVerified && user.email) {
    return { email: normalizeEmail(user.email), emailVerified: true };
  }
  return { email: null, emailVerified: false };
}

/** Solo escribe email tras verificar el código. No toca contraseña ni roomKey. */
export function setUserVerifiedEmail(id, email) {
  const u = users.find((x) => x.id === id);
  if (!u) return false;
  const mail = normalizeEmail(email);
  if (!mail || !mail.includes('@')) return false;
  u.email = mail;
  u.emailVerified = true;
  if (!saveUsers()) return false;
  return true;
}

/** Copia email verificado de la nube al espejo local (.exe) sin tocar otros campos. */
export function syncMirrorVerifiedEmail(id, email, emailVerified) {
  if (!emailVerified || !email) return false;
  const u = users.find((x) => x.id === id);
  if (!u) return false;
  const mail = normalizeEmail(email);
  if (!mail || !mail.includes('@')) return false;
  if (u.emailVerified && normalizeEmail(u.email) === mail) return false;
  u.email = mail;
  u.emailVerified = true;
  saveUsers();
  return true;
}

/** Historial de cambios de acceso (fecha y origen; NUNCA la contraseña). Solo lo ve el admin. */
function logCredentialChange(u, entry) {
  const list = Array.isArray(u.credentialLog) ? u.credentialLog : [];
  list.push({ at: Date.now(), ...entry });
  u.credentialLog = list.slice(-20);
}
/** meta: { source: 'admin' | 'correo', by: usuario admin }. Si no se pudo guardar en disco, no cambia nada y avisa. */
export function setUserPassword(id, password, meta = {}) {
  const u = users.find((x) => x.id === id);
  if (!u) return false;
  if (String(password || '').length < 4) return false;
  const before = { salt: u.salt, hash: u.hash, log: u.credentialLog };
  const { salt, hash } = hashPassword(password);
  u.salt = salt;
  u.hash = hash;
  logCredentialChange(u, { kind: 'password', source: meta.source || 'otro', by: meta.by || '' });
  if (!saveUsers()) {
    u.salt = before.salt;
    u.hash = before.hash;
    if (before.log === undefined) delete u.credentialLog; else u.credentialLog = before.log;
    return false;
  }
  return true;
}
/** Solo para Admin: ¿esta clave es la vigente? No inicia sesión ni cambia nada. */
export function checkUserPassword(id, password) {
  const u = users.find((x) => x.id === id);
  if (!u || !u.salt || !u.hash) return false;
  const { hash } = hashPassword(String(password || ''), u.salt);
  return safeEqual(hash, u.hash);
}

export function destroySessionsForUser(userId) {
  let changed = 0;
  for (const [token, s] of sessions.entries()) {
    if (s.userId === userId) {
      sessions.delete(token);
      changed++;
    }
  }
  if (changed) saveSessions();
  return changed;
}

// "Espejo" de una cuenta de la web (login delegado en la app .exe). Si la cuenta no
// existe localmente la crea; si existe, refresca su contraseña/plan/estado con lo que
// devolvió el servidor remoto. Así el mismo usuario/clave de la web funciona en el .exe
// y, una vez logueado, también puede entrar sin internet (queda cacheado en local).
export function upsertMirrorUser({ username, password, plan, isAdmin, active }) {
  const uname = normalizeUsername(username);
  let user = users.find((u) => u.username === uname);
  const { salt, hash } = hashPassword(password);
  if (!user) {
    user = {
      id: crypto.randomUUID(),
      username: uname,
      salt,
      hash,
      roomKey: crypto.randomBytes(9).toString('base64url'),
      createdAt: Date.now(),
      lastLogin: Date.now(),
      isAdmin: !!isAdmin || isReservedAdminUsername(uname),
      active: active !== false,
      activatedByDefault: true,
      plan: normalizeStoredPlan(plan),
      premiumUntil: 0,
      gamesEnabled: true,
      spotifyEnabled: false,
      baileOverlayEnabled: false,
      mirror: true,
      n: nextAccountNo(),
    };
    users.push(user);
  } else {
    // refresca credenciales (por si cambió la clave en la web) y datos de plan/estado
    user.salt = salt;
    user.hash = hash;
    user.isAdmin = !!isAdmin || isReservedAdminUsername(uname);
    user.active = active !== false;
    user.plan = normalizeStoredPlan(plan);
    if (user.gamesEnabled === undefined) user.gamesEnabled = true;
    user.premiumUntil = 0;
    user.mirror = true;
  }
  saveUsers();
  return user;
}

// Actualiza SOLO el plan/estado de un usuario espejo (sin tocar la contraseña).
// Se usa en el .exe para refrescar el plan que el admin cambió en Render, sin
// necesidad de que el usuario vuelva a iniciar sesión. Devuelve true si cambió algo.
export function updateMirrorPlan(id, { plan, isAdmin, active, premiumUntil, gamesEnabled, allowedGames, spotifyEnabled, baileOverlayEnabled, maxEnabled, manualBadges, badgeStats } = {}) {
  const u = users.find((x) => x.id === id);
  if (!u) return false;
  let changed = false;
  const newPlan = normalizeStoredPlan(plan);
  if (u.plan !== newPlan) { u.plan = newPlan; changed = true; }
  const pu = Number(premiumUntil);
  const newPu = Number.isFinite(pu) && pu > 0 ? pu : 0;
  if ((u.premiumUntil || 0) !== newPu) { u.premiumUntil = newPu; changed = true; }
  if (isAdmin !== undefined && !!u.isAdmin !== !!isAdmin) { u.isAdmin = !!isAdmin; changed = true; }
  if (active !== undefined && !!u.active !== (active !== false)) { u.active = active !== false; changed = true; }
  if (gamesEnabled !== undefined) {
    const next = u.isAdmin ? true : !!gamesEnabled;
    const prevOn = u.gamesEnabled !== false;
    if (prevOn !== next) { u.gamesEnabled = next; changed = true; }
  }
  if (allowedGames !== undefined) {
    if (allowedGames === null) {
      if (u.allowedGames !== undefined) { delete u.allowedGames; changed = true; }
    } else {
      const next = normalizeAllowedGames(allowedGames) || [];
      const prev = Array.isArray(u.allowedGames) ? (normalizeAllowedGames(u.allowedGames) || []) : null;
      if (!prev || prev.length !== next.length || next.some((k, i) => k !== prev[i])) {
        u.allowedGames = next;
        changed = true;
      }
    }
  }
  if (spotifyEnabled !== undefined) {
    const next = u.isAdmin ? true : !!spotifyEnabled;
    const prevOn = !!u.spotifyEnabled;
    if (prevOn !== next) { u.spotifyEnabled = next; changed = true; }
  }
  if (baileOverlayEnabled !== undefined) {
    const next = u.isAdmin ? true : !!baileOverlayEnabled;
    const prevOn = !!u.baileOverlayEnabled;
    if (prevOn !== next) { u.baileOverlayEnabled = next; changed = true; }
  }
  if (maxEnabled !== undefined) {
    const next = u.isAdmin ? true : !!maxEnabled;
    if (!!u.maxEnabled !== next) { u.maxEnabled = next; changed = true; }
  }
  if (manualBadges !== undefined) {
    const next = Array.isArray(manualBadges) ? manualBadges.map(String).filter(Boolean) : [];
    const prev = Array.isArray(u.manualBadges) ? u.manualBadges.map(String) : [];
    if (next.length !== prev.length || next.some((k, i) => k !== prev[i])) {
      u.manualBadges = next;
      changed = true;
    }
  }
  if (badgeStats && typeof badgeStats === 'object') {
    const cur = ensureBadgeStats(u);
    const keys = ['livesCount', 'lastLiveDay', 'streak', 'bestStreak', 'seenInDirectory', 'viewersTotal', 'dailyTop1', 'usedDesktop', 'gamesUsed'];
    for (const k of keys) {
      if (badgeStats[k] === undefined) continue;
      const nv = badgeStats[k];
      const ov = cur[k];
      if (k === 'gamesUsed') {
        const a = Array.isArray(ov) ? ov.map(String) : [];
        const b = Array.isArray(nv) ? nv.map(String) : [];
        const merged = [...new Set([...a, ...b])];
        if (JSON.stringify(merged) !== JSON.stringify(a)) {
          cur[k] = merged;
          changed = true;
        }
        continue;
      }
      if (k === 'usedDesktop' || k === 'dailyTop1' || k === 'seenInDirectory') {
        const merged = !!(ov || nv);
        if (merged !== !!ov) { cur[k] = merged; changed = true; }
        continue;
      }
      if (k === 'livesCount' || k === 'streak' || k === 'bestStreak' || k === 'viewersTotal') {
        const merged = Math.max(Number(ov) || 0, Number(nv) || 0);
        if (merged !== (Number(ov) || 0)) { cur[k] = merged; changed = true; }
        continue;
      }
      // lastLiveDay: quedarse con el más reciente (string YYYY-MM-DD)
      if (k === 'lastLiveDay') {
        const a = String(ov || '');
        const b = String(nv || '');
        const pick = (!a || (b && b > a)) ? b : a;
        if (pick !== a) { cur[k] = pick; changed = true; }
        continue;
      }
      if (JSON.stringify(nv) !== JSON.stringify(ov)) {
        cur[k] = nv;
        changed = true;
      }
    }
  }
  if (changed) saveUsers();
  return changed;
}

// Guarda la roomKey de Render para que el .exe pueda reconectar al panel en la nube
// aunque caduque la cookie remota (el WebSocket usa esta clave, no la cookie).
export function updateMirrorCloudRoomKey(id, cloudRoomKey) {
  const u = users.find((x) => x.id === id);
  if (!u) return false;
  const key = String(cloudRoomKey || '').trim();
  if (!key || u.cloudRoomKey === key) return false;
  u.cloudRoomKey = key;
  saveUsers();
  return true;
}

// Crea un usuario. Devuelve { user } o { error }.
// opts.email: si viene ya verificado (código OK), se guarda como emailVerified.
export function registerUser(username, password, opts = {}) {
  const uname = normalizeUsername(username);
  if (!/^[a-z0-9_.]{3,20}$/.test(uname)) {
    return { error: 'El usuario debe tener 3-20 caracteres (letras, números, _ o .).' };
  }
  if (String(password || '').length < 4) {
    return { error: 'La contraseña debe tener al menos 4 caracteres.' };
  }
  if (users.some((u) => u.username === uname)) {
    return { error: 'Ese usuario ya existe.' };
  }
  const mail = normalizeEmail(opts.email);
  if (mail) {
    if (!mail.includes('@')) return { error: 'Correo inválido.' };
    if (isEmailTaken(mail)) return { error: 'Ese correo ya está vinculado a otra cuenta.' };
  }
  const { salt, hash } = hashPassword(password);
  const isAdmin = isReservedAdminUsername(uname);
  const user = {
    id: crypto.randomUUID(),
    username: uname,
    salt,
    hash,
    roomKey: crypto.randomBytes(9).toString('base64url'),
    createdAt: Date.now(),
    lastLogin: Date.now(),
    isAdmin,
    active: true, // ya no hace falta activación: pueden entrar al crear la cuenta
    activatedByDefault: true,
    plan: isAdmin ? 'premium' : 'free', // las cuentas nuevas empiezan en gratis
    premiumUntil: 0,
    gamesEnabled: true,
      spotifyEnabled: false,
      baileOverlayEnabled: false,
    n: nextAccountNo(),
  };
  if (mail) {
    user.email = mail;
    user.emailVerified = true;
  }
  users.push(user);
  saveUsers();
  return { user };
}

// Genera un nombre de usuario único a partir del correo (parte antes del @).
function uniqueUsernameFromEmail(email) {
  const raw = String(email || '').split('@')[0].toLowerCase().replace(/[^a-z0-9_.]/g, '');
  let base = raw.slice(0, 18) || 'user';
  if (base.length < 3) base = (base + 'user').slice(0, 18);
  let uname = base;
  let n = 1;
  while (users.some((u) => u.username === uname)) {
    n += 1;
    uname = (base.slice(0, 17) + n).slice(0, 20);
  }
  return uname;
}

// Inicio de sesión con Google. Las cuentas de Google se identifican SIEMPRE por el
// correo (campo googleEmail), nunca por el nombre de usuario, para que nadie pueda
// "robar" una cuenta de contraseña existente que tenga un nombre parecido al correo.
// Si el correo ya entró antes => devuelve esa misma cuenta. Si no => crea una nueva.
export function findOrCreateGoogleUser({ email, name } = {}) {
  const mail = normalizeUsername(email);
  if (!mail || !mail.includes('@')) return { error: 'Google no devolvió un correo válido.' };
  let user = users.find((u) => u.googleEmail === mail);
  if (user) {
    user.lastLogin = Date.now();
    saveUsers();
    return { user };
  }
  const uname = uniqueUsernameFromEmail(mail);
  const isAdmin = isReservedAdminUsername(uname);
  // Contraseña aleatoria e inservible: estas cuentas solo entran con Google.
  const { salt, hash } = hashPassword(crypto.randomBytes(24).toString('hex'));
  user = {
    id: crypto.randomUUID(),
    username: uname,
    salt,
    hash,
    googleEmail: mail,
    displayName: name || '',
    roomKey: crypto.randomBytes(9).toString('base64url'),
    createdAt: Date.now(),
    lastLogin: Date.now(),
    isAdmin,
    active: true,
    activatedByDefault: true,
    plan: isAdmin ? 'premium' : 'free',
    premiumUntil: 0,
    gamesEnabled: true,
      spotifyEnabled: false,
      baileOverlayEnabled: false,
    n: nextAccountNo(),
  };
  users.push(user);
  saveUsers();
  return { user };
}

// "Espejo" de una cuenta de Google de la web en la app .exe (login delegado). Como
// las cuentas de Google no tienen contraseña, este espejo no guarda credenciales
// usables: solo sirve para que el .exe tenga la sesión iniciada mientras hay internet.
export function upsertMirrorGoogleUser({ username, googleEmail, plan, isAdmin, active }) {
  const uname = normalizeUsername(username);
  const mail = normalizeUsername(googleEmail);
  let user = users.find((u) => (mail && u.googleEmail === mail) || u.username === uname);
  if (!user) {
    const { salt, hash } = hashPassword(crypto.randomBytes(24).toString('hex'));
    user = {
      id: crypto.randomUUID(),
      username: uname,
      salt,
      hash,
      googleEmail: mail,
      roomKey: crypto.randomBytes(9).toString('base64url'),
      createdAt: Date.now(),
      lastLogin: Date.now(),
      isAdmin: !!isAdmin || isReservedAdminUsername(uname),
      active: active !== false,
      activatedByDefault: true,
      plan: normalizeStoredPlan(plan),
      premiumUntil: 0,
      gamesEnabled: true,
      spotifyEnabled: false,
      baileOverlayEnabled: false,
      mirror: true,
      n: nextAccountNo(),
    };
    users.push(user);
  } else {
    if (mail) user.googleEmail = mail;
    user.isAdmin = !!isAdmin || isReservedAdminUsername(uname);
    user.active = active !== false;
    user.plan = normalizeStoredPlan(plan);
    user.premiumUntil = 0;
    user.lastLogin = Date.now();
    user.mirror = true;
  }
  saveUsers();
  return user;
}

// Verifica credenciales. Devuelve { user } o { error }.
export function verifyLogin(username, password) {
  const uname = normalizeUsername(username);
  const user = users.find((u) => u.username === uname);
  if (!user) return { error: 'Usuario o contraseña incorrectos.' };
  const { hash } = hashPassword(password, user.salt);
  if (!safeEqual(hash, user.hash)) return { error: 'Usuario o contraseña incorrectos.' };
  return { user };
}

/** Cambia el nombre de entrada de la misma cuenta. No toca el id ni la carpeta de datos. */
export function renameUsername(userId, nextName, { commit = true } = {}) {
  const uname = normalizeUsername(nextName);
  if (!/^[a-z0-9_.]{3,20}$/.test(uname)) {
    return { error: 'El usuario debe tener 3-20 caracteres (letras, números, _ o .).' };
  }
  const user = users.find((u) => u.id === userId);
  if (!user) return { error: 'Sesión no válida. Vuelve a entrar.' };
  if (user.username === uname) return { user, unchanged: true };
  if (isReservedAdminUsername(uname)) return { error: 'Ese usuario no está disponible.' };
  if (users.some((u) => u.id !== user.id && u.username === uname)) {
    return { error: 'Ese usuario ya existe.' };
  }
  if (!commit) return { user, username: uname };
  logCredentialChange(user, { kind: 'username', source: 'usuario', from: user.username, to: uname });
  user.username = uname;
  saveUsers();
  return { user };
}

export function createSession(userId) {
  const token = crypto.randomBytes(24).toString('base64url');
  sessions.set(token, { userId, createdAt: Date.now() });
  saveSessions();
  return token;
}

function sessionStillValid(s) {
  if (!s) return false;
  const now = Date.now();
  const created = Number(s.createdAt) || 0;
  const seen = Math.max(created, Number(s.lastSeen) || 0);
  return now - seen <= SESSION_TTL && now - created <= SESSION_MAX_AGE;
}

let sessionsSaveTimer = null;
/** Guarda sessions.json un momento después (varias renovaciones = una sola escritura). */
function saveSessionsSoon() {
  if (sessionsSaveTimer) return;
  sessionsSaveTimer = setTimeout(() => {
    sessionsSaveTimer = null;
    saveSessions();
  }, 5000);
  sessionsSaveTimer.unref?.();
}

export function findValidSessionTokenForUser(userId) {
  if (!userId) return null;
  for (const [token, s] of sessions.entries()) {
    if (s.userId === userId && sessionStillValid(s)) return token;
  }
  return null;
}

export function ensureSessionForUser(userId) {
  if (!userId || !getUserById(userId)) return null;
  return findValidSessionTokenForUser(userId) || createSession(userId);
}

export function remapSessionUserIds(idMap) {
  if (!idMap || !idMap.size) return 0;
  let changed = 0;
  for (const [, s] of sessions.entries()) {
    const next = idMap.get(s.userId);
    if (next && next !== s.userId) { s.userId = next; changed++; }
  }
  if (changed) saveSessions();
  return changed;
}

export function importSessionsFromRecord(record) {
  let added = 0;
  for (const [token, s] of Object.entries(record || {})) {
    if (!token || !s?.userId || sessions.has(token)) continue;
    if (!sessionStillValid(s)) continue;
    if (!getUserById(s.userId)) continue;
    const rec = { userId: s.userId, createdAt: s.createdAt || Date.now() };
    if (Number(s.lastSeen) > 0) rec.lastSeen = Number(s.lastSeen);
    sessions.set(token, rec);
    added++;
  }
  if (added) saveSessions();
  return added;
}

export function pruneInvalidSessions() {
  let changed = 0;
  for (const [token, s] of sessions.entries()) {
    if (!sessionStillValid(s) || !getUserById(s.userId)) {
      sessions.delete(token);
      changed++;
    }
  }
  if (changed) saveSessions();
  return changed;
}

export function hasAnyValidSession() {
  for (const [, s] of sessions.entries()) {
    if (sessionStillValid(s) && getUserById(s.userId)) return true;
  }
  return false;
}

export function saveDesktopLastLogin(userId) {
  const user = getUserById(userId);
  if (!user) return;
  try {
    fs.writeFileSync(DESKTOP_LAST_SESSION_FILE, JSON.stringify({
      userId: user.id,
      username: user.username,
      plan: getUserPlan(user),
      isAdmin: !!user.isAdmin,
      at: Date.now(),
    }, null, 2));
  } catch {}
}

export function clearDesktopLastLogin() {
  try { fs.unlinkSync(DESKTOP_LAST_SESSION_FILE); } catch {}
}

/** Usuario del último login en el .exe (para webhook / Stream Deck). */
export function getDesktopLastLoginUser() {
  let data = null;
  try { data = JSON.parse(fs.readFileSync(DESKTOP_LAST_SESSION_FILE, 'utf8')); } catch {}
  let user = data?.userId ? getUserById(data.userId) : null;
  if (!user && data?.username) user = getUserByUsername(data.username);
  if (user && isUserActive(user)) return user;
  const recent = users
    .filter((u) => u && isUserActive(u) && (u.lastLogin > 0))
    .sort((a, b) => (b.lastLogin || 0) - (a.lastLogin || 0));
  return recent[0] || null;
}

export function inferDesktopLastLoginFromUsers() {
  try {
    if (fs.existsSync(DESKTOP_LAST_SESSION_FILE)) return;
  } catch {}
  const recent = users
    .filter((u) => u.lastLogin > 0)
    .sort((a, b) => (b.lastLogin || 0) - (a.lastLogin || 0));
  if (recent[0]) saveDesktopLastLogin(recent[0].id);
}

export function bootstrapDesktopSessionToken() {
  let data = null;
  try { data = JSON.parse(fs.readFileSync(DESKTOP_LAST_SESSION_FILE, 'utf8')); } catch {}
  let user = data?.userId ? getUserById(data.userId) : null;
  if (!user && data?.username) user = getUserByUsername(data.username);
  // Si no hay "último login" guardado, usa la cuenta con lastLogin más reciente.
  if (!user) {
    const recent = users
      .filter((u) => u && (u.lastLogin > 0))
      .sort((a, b) => (b.lastLogin || 0) - (a.lastLogin || 0));
    user = recent[0] || null;
  }
  if (!user) return null;
  // Restaurar sesión aunque `active` sea false: el panel mostrará pending.html,
  // no el login (antes bootstrap fallaba y pedía usuario/clave otra vez).
  return ensureSessionForUser(user.id);
}
export function destroySession(token) {
  if (token && sessions.has(token)) {
    sessions.delete(token);
    saveSessions();
  }
}
export function getSessionUser(token) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (!sessionStillValid(s)) {
    sessions.delete(token);
    saveSessions();
    return null;
  }
  const user = getUserById(s.userId);
  // Se usó: renovar (como mucho una vez al día por sesión).
  if (user) {
    const now = Date.now();
    const seen = Math.max(Number(s.createdAt) || 0, Number(s.lastSeen) || 0);
    if (now - seen > SESSION_RENEW_EVERY) {
      s.lastSeen = now;
      saveSessionsSoon();
    }
  }
  return user;
}

export function parseCookies(cookieHeader) {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

// Devuelve el usuario a partir de la cookie de sesión de una petición HTTP / upgrade WS.
export function userFromRequest(req) {
  const cookies = parseCookies(req.headers?.cookie);
  const fromCookie = getSessionUser(cookies[SESSION_COOKIE]);
  if (fromCookie) return fromCookie;
  const hdr = req.headers?.['x-livecoins-sid'] || req.headers?.['X-Livecoins-Sid'];
  if (hdr) return getSessionUser(String(hdr).trim());
  return null;
}

export function sessionCookie(token) {
  const maxAge = Math.floor(SESSION_TTL / 1000);
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}
export function clearCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

export { SESSION_COOKIE };
