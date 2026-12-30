// Sistema de planes (Gratis / Premium) controlado por el administrador.
// El admin define, para cada plan: límites numéricos (cuántas alertas, videos, etc.)
// y qué características/overlays están disponibles. Cada cuenta tiene un plan asignado.
// La configuración se guarda en DATA_DIR/plans.json (disco persistente en hosting).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hmacHex, isDesktopCloudLock, sealsEqual } from './entitlement-lock.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PLANS_FILE = path.join(DATA_DIR, 'plans.json');
const PLANS_SEAL_FILE = path.join(DATA_DIR, 'plans.seal');

fs.mkdirSync(DATA_DIR, { recursive: true });

// Catálogo de TODO lo que se puede limitar/activar. El panel de admin se construye
// automáticamente a partir de esto, así que añadir algo aquí lo expone en el admin.
export const CAPABILITIES = {
  // Límites numéricos (máximo permitido). 0 = no permitido; un número alto = "ilimitado".
  limits: [
    { key: 'soundAlerts', label: 'Alertas sonoras (máx.)' },
    { key: 'videos', label: 'Videos (máx.)' },
    { key: 'battleAlerts', label: 'Animaciones de batalla (máx.)' },
    { key: 'actions', label: 'Acciones (máx.)' },
    { key: 'profiles', label: 'Perfiles del panel (máx.)' },
    // Acciones de algunos juegos (pestaña Juegos). Si el plan baja, solo funcionan las primeras N (no se borran).
    { key: 'mcActions', label: 'Acciones de Minecraft Survival (máx.)' },
    { key: 'bedrockActions', label: 'Acciones de Cubo TNT (máx.)' },
  ],
  // Pestañas del panel (se ocultan si no están permitidas).
  tabs: [
    { key: 'tab_alertas', label: 'Pestaña Alertas' },
    { key: 'tab_videos', label: 'Pestaña Videos' },
    { key: 'tab_batallas', label: 'Pestaña Batallas PK' },
    { key: 'tab_overlays', label: 'Pestaña Overlays' },
    { key: 'tab_tts', label: 'Pestaña Chat TTS' },
    { key: 'tab_timer', label: 'Pestaña Temporizador' },
    { key: 'tab_webhook', label: 'Pestaña Webhook y Configuración (.exe)' },
    { key: 'tab_spotify', label: 'Spotify Client ID / conexión (.exe)' },
    { key: 'tab_youtube', label: 'Pestaña YouTube Song Requests (.exe)' },
    { key: 'tab_editor_rapido', label: 'Pestaña Editor Pro (VIP / Founder)' },
    { key: 'tab_editor_overlays', label: 'Pestaña Editor de overlays (VIP / Founder)' },
  ],
  // Overlays individuales (se ocultan en la lista si no están permitidos).
  // El "path" enlaza con el data-path del overlay en el panel.
  overlays: [
    { key: 'ov_joindonorbolt', label: 'Join donador (rayo)', path: '/join-donor-bolt.html' },
    { key: 'ov_joinlive', label: 'Join al live', path: '/join-live.html' },
    { key: 'ov_joinestelar', label: 'Entrada estelar', path: '/entrada-estelar.html' },
    { key: 'ov_joinlivemc', label: 'Join al live (Minecraft)', path: '/join-live-minecraft.html' },
    { key: 'ov_joinlivedbz', label: 'Join al live (Dragon Ball Z)', path: '/join-live-dragonball.html' },
    { key: 'ov_joinlivemario', label: 'Join al live (Mario Bros)', path: '/join-live-mario.html' },
    { key: 'ov_alertvideo', label: 'Alertas + Videos', path: '/overlay.html' },
    { key: 'ov_perrito', label: 'Perrito', path: '/perrito.html' },
    { key: 'ov_jarron', label: 'Jarrón', path: '/jarron.html' },
    { key: 'ov_jarronliquido', label: 'Jarrón de líquido', path: '/jarron-liquido.html' },
    { key: 'ov_vaquita', label: 'Vaquita', path: '/vaquita.html' },
    { key: 'ov_marranito', label: 'Marranito', path: '/marranito.html' },
    { key: 'ov_pelotas', label: 'Pelotas de fans', path: '/pelotas.html' },
    { key: 'ov_topdonor', label: 'Top donador semanal', path: '/topdonor.html' },
    { key: 'ov_gcounter', label: 'Contador de meta', path: '/gcounter.html' },
    { key: 'ov_giftheart', label: 'Meta Heart Me', path: '/corazon-lava.html' },
    { key: 'ov_giftgoals', label: 'Metas de regalos', path: '/gift-metas.html' },
    { key: 'ov_winscounter', label: 'Contador de victorias', path: '/contador-wins.html' },
    { key: 'ov_contadorvidas', label: 'Contador de vidas', path: '/contador-vidas.html' },
    { key: 'ov_contadorcorazones', label: 'Contador de corazones', path: '/contador-corazones.html' },
    { key: 'ov_contadortotems', label: 'Contador de tótems', path: '/contador-totems.html' },
    { key: 'ov_contadoritems', label: 'Contador de ítems', path: '/contador-items.html' },
    { key: 'ov_winscountergamer', label: 'Contador de victorias (Gamer HUD)', path: '/contador-wins-gamer.html' },
    { key: 'ov_winscounterminecraft', label: 'Contador de victorias (Minecraft)', path: '/contador-wins-minecraft.html' },
    { key: 'ov_winscountermario', label: 'Contador de victorias (Mario Bros)', path: '/contador-wins-mario.html' },
    { key: 'ov_winscounterpro', label: 'Contador de victorias PRO (5 diseños)', path: '/contador-wins-pro.html' },
    { key: 'ov_giftvs', label: 'Gift VS', path: '/giftvs.html' },
    { key: 'ov_batallavs', label: 'Batalla VS', path: '/batalla-vs.html' },
    { key: 'ov_batallameta', label: 'Meta de la ronda (PK)', path: '/batalla-meta.html' },
    { key: 'ov_batallamvp', label: 'MVP de la batalla (PK)', path: '/batalla-mvp.html' },
    { key: 'ov_batallatop3', label: 'Top 3 de tu ejército (PK)', path: '/batalla-top3.html' },
    { key: 'ov_batallagiftball', label: 'Pelota de regalos', path: '/batalla-giftball.html' },
    { key: 'ov_baileronda', label: 'Overlay baile — Ronda', path: '/baile-ronda.html' },
    { key: 'ov_bailecombo', label: 'Overlay baile — Top combo', path: '/baile-combo.html' },
    { key: 'ov_bailerank', label: 'Overlay baile — Ranking OUT', path: '/baile-rank.html' },
    { key: 'ov_batallacoinbar', label: 'Contador de monedas (PK)', path: '/batalla-coinbar.html' },
    { key: 'ov_flowmeter', label: 'Overlay baile — Medidor de Flow', path: '/medidor-flow.html' },
    { key: 'ov_giftseq', label: 'Gift Sequence', path: '/giftseq.html' },
    { key: 'ov_habibitop', label: 'Habibi Top Donador', path: '/habibi-top.html' },
    { key: 'ov_giftshowcase', label: 'Banda de regalos', path: '/gift-banda.html' },
    { key: 'ov_barras', label: 'Barras rotativas', path: '/barras.html' },
    { key: 'ov_donorlevel', label: 'Nivel de donador', path: '/donor-level.html' },
    { key: 'ov_fanlevel', label: 'Nivel de fan', path: '/fan-level.html' },
    { key: 'ov_nivelfananim', label: 'Subida de nivel de fan (animación)', path: '/nivel-fan-animado.html' },
    { key: 'ov_giftsent', label: 'Regalo enviado', path: '/gift-sent.html' },
    { key: 'ov_giftfeed', label: 'Combo de regalos', path: '/gift-feed.html' },
    { key: 'ov_mejorregalo', label: 'Mejor regalo', path: '/mejorregalo.html' },
    { key: 'ov_regalosrotatorio', label: 'Mejor regalo rotatorio (3 en 1)', path: '/regalos-rotatorio.html' },
    { key: 'ov_ultimoregalo', label: 'Último regalo', path: '/ultimoregalo.html' },
    { key: 'ov_mejorracha', label: 'Mejor racha', path: '/mejorracha.html' },
    { key: 'ov_batallaregalos', label: 'Batalla de regalos', path: '/batallaregalos.html' },
    { key: 'ov_batallalikes', label: 'Batalla de likes', path: '/batallalikes.html' },
    { key: 'ov_coinmatch', label: 'Coin Match', path: '/coinmatch.html' },
    { key: 'ov_sorteos', label: 'Sorteos overlay', path: '/sorteos.html' },
    { key: 'ov_sorteospavos', label: 'Sorteo de puntos de usuario (!pavo)', path: '/sorteos-pavos.html' },
    { key: 'ov_sorteosvidas', label: 'Sorteos · vidas + eliminación rápida', path: '/sorteos-vidas.html' },
    { key: 'ov_topkills', label: 'Top kills', path: '/top-kills.html' },
    { key: 'ov_top1fire', label: 'Top 1 Donador Fuego', path: '/top1fire.html' },
    { key: 'ov_giftbanner', label: 'Meta de regalos (foto)', path: '/meta-regalos-foto.html' },
    { key: 'ov_meta', label: 'Barra de meta (Hype)', path: '/meta.html' },
    { key: 'ov_metapro', label: 'Barras de meta PRO', path: '/meta-pro.html' },
    { key: 'ov_metamc', label: 'Barra de meta (Minecraft)', path: '/meta-minecraft.html' },
    { key: 'ov_metamario', label: 'Barra de meta (Mario Bros)', path: '/meta-mario.html' },
    { key: 'ov_metadbz', label: 'Barra de meta (Dragon Ball Super)', path: '/meta-dragonball.html' },
    { key: 'ov_topaltrankneon', label: 'Top Likes / Diamantes (neón)', path: '/topalt-rank-neon.html' },
    { key: 'ov_topaltrank', label: 'Top Likes / Diamantes (alternado)', path: '/topalt-rank.html' },
    { key: 'ov_topmultirank', label: 'Top rotatorio (likes / coins / chat / puntos)', path: '/topmulti-rank.html' },
    { key: 'ov_pointslookup', label: 'Consulta de puntos (!puntos)', path: '/points-lookup.html' },
    { key: 'ov_pointslookuppro', label: 'Consulta de puntos PRO', path: '/points-lookup-pro.html' },
    { key: 'ov_topdonatorspro', label: 'Top donators (Cute / Fantasy / Voxel)', path: '/top-donators-pro.html' },
    { key: 'ov_toplikes', label: 'Top likes', path: '/toplikes.html' },
    { key: 'ov_topdiamantes', label: 'Top diamantes', path: '/topdiamantes.html' },
    { key: 'ov_toplikeslista', label: 'Ranking likes (lista)', path: '/toplikes-lista.html' },
    { key: 'ov_toplikespremio', label: 'Top likes premio', path: '/top-likes-premio.html' },
    { key: 'ov_topdiamanteslista', label: 'Ranking diamantes (lista)', path: '/topdiamantes-lista.html' },
    { key: 'ov_topdiampremio', label: 'Top diamantes premio', path: '/top-diamantes-premio.html' },
    { key: 'ov_topvivo', label: 'Top en vivo', path: '/top-vivo.html' },
    { key: 'ov_rankrotatorio', label: 'Ranking rotatorio likes / diamantes (Glass)', path: '/ranking-rotatorio-glass.html' },
    { key: 'ov_toplikesgamer', label: 'Ranking likes (gamer)', path: '/toplikes-gamer.html' },
    { key: 'ov_topdiamgamer', label: 'Ranking monedas (gamer)', path: '/topdiamantes-gamer.html' },
    { key: 'ov_toppoints', label: 'Top 3 puntos', path: '/toppoints.html' },
    { key: 'ov_contadorseguidores', label: 'Contador de seguidores', path: '/contador-seguidores.html' },
    { key: 'ov_tiempolive', label: 'Tiempo en live (Neon)', path: '/tiempo-live-neon.html' },
    { key: 'ov_fuegos', label: 'Fuegos artificiales', path: '/fuegos.html' },
    { key: 'ov_chatgamer', label: 'Chat Gamer', path: '/chat-gamer.html' },
    { key: 'ov_giftroulette', label: 'Ruleta de regalos', path: '/ruleta-regalos.html' },
    { key: 'ov_alertaregalo', label: 'Alerta de regalo', path: '/alerta-regalo.html' },
    { key: 'ov_alertalikes', label: 'Alerta de likes', path: '/alerta-likes.html' },
    { key: 'ov_alertaseguidor', label: 'Alerta de nuevo seguidor', path: '/alerta-seguidor.html' },
    { key: 'ov_nuevoseguidorv2', label: 'Nuevo seguidor v2', path: '/nuevo-seguidor-v2.html' },
    { key: 'ov_arbolnavidad', label: 'Árbol de Navidad (esferas con foto)', path: '/arbol-navidad.html' },
    { key: 'ov_timer', label: 'Temporizador (overlay)', path: '/timer.html' },
    { key: 'ov_top1', label: 'Top 1 Donador (MVP)', path: '/top1.html' },
    { key: 'ov_spotify', label: 'Spotify (lista)', path: '/spotify-overlay.html' },
    { key: 'ov_spotifyplayer', label: 'Spotify (reproductor)', path: '/spotify-player-overlay.html' },
    { key: 'ov_youtube', label: 'YouTube Song Requests (overlay)', path: '/youtube-overlay.html' },
    { key: 'ov_editorrapido', label: 'Editor Pro (overlay)', path: '/editor-rapido-overlay.html' },
    { key: 'ov_screenfx', label: 'Efectos pantalla (.exe)', path: '/screen-fx.html' },
    { key: 'ov_video', label: 'Videos (pantalla OBS)', path: '/video.html' },
    { key: 'ov_marcocamara', label: 'Marco de cámara', path: '/marco-camara.html' },
  ],
  // Minijuegos (pestaña "Juegos" del .exe). Se pueden bloquear como los overlays.
  games: [
    { key: 'game_minecraft', label: 'Juego: Minecraft' },
    { key: 'game_mcservidor', label: 'Juego: Servidor Minecraft' },
    { key: 'game_mcparadise', label: 'Juego: Minecraft Parkour Paradise' },
    { key: 'game_mcparkour', label: 'Juego: Minecraft Parkour' },
    { key: 'game_mconeblock', label: 'Juego: Minecraft OneBlock' },
    { key: 'game_mcsandwall', label: 'Juego: Minecraft SandWall' },
    { key: 'game_mckoth', label: 'Juego: Minecraft KOTH' },
    { key: 'game_mcfarm', label: 'Juego: Minecraft Farm' },
    { key: 'game_mcshooter', label: 'Juego: Minecraft Shooters' },
    { key: 'game_bedrock', label: 'Juego: Bedrock (Cubo TNT)' },
    { key: 'game_sandbox', label: 'Juego: Sandbox' },
    { key: 'game_roblox', label: 'Juego: Roblox' },
    { key: 'game_roblox3', label: 'Juego: Roblox parkour' },
    { key: 'game_mariobros', label: 'Juego: Mario Bros' },
    { key: 'game_smb3', label: 'Juego: Super Mario Bros. 3' },
    { key: 'game_smw', label: 'Juego: Super Mario World' },
    { key: 'game_mari0', label: 'Juego: Mari0' },
    { key: 'game_plantasvszombies', label: 'Juego: Plants vs Zombies' },
    { key: 'game_pvzhybrid', label: 'Juego: Plants vs Zombies Pack' },
    { key: 'game_repo', label: 'Juego: R.E.P.O.' },
    { key: 'game_l4d', label: 'Juego: Left 4 Dead 2' },
    { key: 'game_gtavkoth', label: 'Juego: GTA V King of the Hill' },
    { key: 'game_gtavchaos', label: 'Juego: GTA V Mod Chaos' },
    { key: 'game_gtavchiliad', label: 'Juego: GTA V Chiliad' },
    { key: 'game_unturned', label: 'Juego: Unturned' },
    { key: 'game_crashctr', label: 'Juego: Crash Team Racing (CTR)' },
    { key: 'game_flappybird', label: 'Juego: Flappy Bird' },
    { key: 'game_pvzfusion', label: 'Juego: PvZ Fusion' },
    { key: 'game_mk64', label: 'Juego: Mario Kart 64' },
    { key: 'game_stacktower', label: 'Juego: Stack Tower' },
    { key: 'game_crossyroad', label: 'Juego: Crossy Road' },
    { key: 'game_bitearena', label: 'Juego: Bite Arena' },
    { key: 'game_hillclimb', label: 'Juego: Hill Climb' },
    { key: 'game_supermarket', label: 'Juego: Supermarket Together' },
    { key: 'game_peak', label: 'Juego: PEAK' },
    { key: 'game_overcooked2', label: 'Juego: Overcooked! 2' },
    { key: 'game_bottlebattle', label: 'Juego: Bottle Battle' },
    { key: 'game_pvzge', label: 'Juego: PvZ2 Gardendless' },
    { key: 'game_metalslug', label: 'Juego: Metal Slug by Livecoins' },
    { key: 'game_geometrydash', label: 'Juego: Geometry Dash' },
    { key: 'game_robloxmt', label: 'Juego: Hold the Summit' },
    { key: 'game_barredora', label: 'Juego: Clean Rush' },
    { key: 'game_cardetailing', label: 'Juego: Clean Car' },
    { key: 'game_poolcleaner', label: 'Juego: Pool Cleaner' },
    { key: 'game_zombiewars', label: 'Juego: Zombie Wars' },
    { key: 'game_bolitas', label: 'Juego: Orbix' },
    { key: 'game_orbixface', label: 'Juego: Orbix Face' },
    { key: 'game_mowmania', label: 'Juego: Mow Mania' },
    { key: 'game_cashrecolected', label: 'Juego: Cash Recolected' },
    { key: 'game_instapick', label: 'Juego: Insta Pick' },
    { key: 'game_printchef', label: 'Juego: PrintChef' },
    { key: 'game_snakeinteractivo', label: 'Juego: Snake Interactivo' },
    { key: 'game_carracing', label: 'Juego: Car Racing' },
    { key: 'game_carreraanimales', label: 'Juego: Carrera de Animales' },
    { key: 'game_kaboom', label: 'Juego: Kaboom' },
    { key: 'game_versusball', label: 'Juego: Versus Ball' },
    { key: 'game_pushwall', label: 'Juego: Push the Wall' },
    { key: 'game_prizerain', label: 'Juego: Prize Rain' },
    { key: 'game_duelobandos', label: 'Juego: Battle of Factions' },
    { key: 'game_penaltyarena', label: 'Juego: Penalty Arena' },
    { key: 'game_clashofcoins', label: 'Juego: Clash of Coins' },
    { key: 'game_ageoflivecoins', label: 'Juego: Age of Livecoins' },
    { key: 'game_hillclimb2', label: 'Juego: Hill Climb 2.0' },
    { key: 'game_parkourland', label: 'Juego: ParkourLand' },
    { key: 'game_lagrantorre', label: 'Juego: La Gran Torre' },
    { key: 'game_towerblocks', label: 'Juego: Tower Blocks' },
    { key: 'game_barberia', label: 'Juego: Barbería' },
    { key: 'game_twistrush', label: 'Juego: Rubik Rush' },
    { key: 'game_megawrap', label: 'Juego: Christmas Gift' },
    { key: 'game_moonnations', label: 'Juego: Moon Conquest' },
    { key: 'game_conquistacastillo', label: 'Juego: Castle Siege' },
    { key: 'game_pixelchef', label: 'Juego: Mosaic Chef' },
    { key: 'game_wallbattle', label: 'Juego: Wall Battle' },
    { key: 'game_cieloinfierno', label: 'Juego: Cielo o Infierno' },
  ],
  // Características sueltas.
  extras: [
    { key: 'tts_tiktok', label: 'Voces TikTok / Disney (TTS)' },
    { key: 'videos_ai', label: 'Videos AI (biblioteca de videos)' },
  ],
};

// Lista de todas las claves booleanas (tabs + overlays + games + extras).
function allFeatureKeys() {
  return [...CAPABILITIES.tabs, ...CAPABILITIES.overlays, ...CAPABILITIES.games, ...CAPABILITIES.extras].map((c) => c.key);
}
function allLimitKeys() {
  return CAPABILITIES.limits.map((c) => c.key);
}

const BIG = 9999; // "ilimitado" práctico

// Pack gratis de juegos: vacío = todos los juegos son Premium salvo que el admin los active en Planes.
const FREE_GAMES_PACK = 2;
const FREE_GAMES = new Set([]);

// Configuración por defecto: Premium todo desbloqueado; Gratis con lo básico.
function defaultConfig() {
  const features = {};
  for (const k of allFeatureKeys()) features[k] = true;
  const premiumLimits = {};
  for (const k of allLimitKeys()) premiumLimits[k] = BIG;

  // Gratis: límites bajos y solo overlays/pestañas básicos.
  const freeFeatures = {};
  for (const k of allFeatureKeys()) freeFeatures[k] = true;
  // Por defecto, en gratis bloqueamos las voces TikTok (suelen ser premium).
  freeFeatures.tts_tiktok = false;
  freeFeatures.videos_ai = false;
  freeFeatures.tab_spotify = false;
  freeFeatures.tab_youtube = false;
  freeFeatures.tab_editor_rapido = false;
  freeFeatures.tab_editor_overlays = false;
  freeFeatures.ov_spotify = false;
  freeFeatures.ov_spotifyplayer = false;
  freeFeatures.ov_youtube = false;
  freeFeatures.ov_editorrapido = false;
  freeFeatures.ov_arbolnavidad = false;
  // Juegos: cerrados en gratis salvo el pack básico. Cualquier juego nuevo = Premium.
  for (const g of CAPABILITIES.games) {
    freeFeatures[g.key] = FREE_GAMES.has(g.key);
  }

  return {
    free: {
      limits: { soundAlerts: 5, videos: 3, battleAlerts: 2, actions: 3, profiles: 1, mcActions: 7, bedrockActions: 7 },
      features: freeFeatures,
    },
    premium: {
      limits: premiumLimits,
      features: { ...features },
    },
  };
}

// true = la config en memoria es la de fábrica porque plans.json no se pudo leer
// (no se debe mostrar en Admin como si fuera la real ni guardarse encima).
let configIsFallback = false;
/* Claves nuevas que antes iban dentro de otra: heredan lo que el admin ya tenía puesto
   (el sorteo !pavo antes se controlaba con «Sorteos overlay»). */
// OJO: debe ir ANTES de loadConfig() (si va después, al arrancar falla y se pierde la config).
const FEATURE_INHERIT = {
  // Overlays nuevos: siguen lo que el admin ya tenía puesto en su parecido.
  ov_joinestelar: 'ov_joinlive',
  ov_regalosrotatorio: 'ov_mejorregalo',
  ov_toplikespremio: 'ov_toplikeslista',
  ov_topdiampremio: 'ov_topdiamanteslista',
  // Antes iban con otro overlay: heredan lo que el admin ya tenía marcado.
  ov_jarronliquido: 'ov_jarron',
  ov_metapro: 'ov_meta',
  // Nuevo: sigue lo que el admin ya tenía puesto en «Nivel de fan».
  ov_nivelfananim: 'ov_fanlevel',
  ov_rankrotatorio: 'ov_topvivo',
  ov_sorteospavos: 'ov_sorteos',
  // Parkour Paradise antes iba con «Servidor Minecraft»: hereda lo que ya estaba marcado.
  game_mcparadise: 'game_mcservidor',
  // Antes iban dentro de «Regalo enviado» / «Contador de victorias»: heredan lo que ya estaba marcado.
  ov_giftfeed: 'ov_giftsent',
  ov_contadorvidas: 'ov_winscounter',
  ov_contadorcorazones: 'ov_winscounter',
  ov_contadortotems: 'ov_winscounter',
  ov_contadoritems: 'ov_winscounter',
};
let config = loadConfig();

function plansSealPayload(cfg) {
  return JSON.stringify({
    free: cfg.free,
    premium: cfg.premium,
    meta: cfg.meta || {},
  });
}

function writePlansSeal(cfg) {
  if (!isDesktopCloudLock()) return;
  try {
    fs.writeFileSync(PLANS_SEAL_FILE, hmacHex(plansSealPayload(cfg)));
  } catch {}
}

function plansSealOk(cfg) {
  if (!isDesktopCloudLock()) return true;
  try {
    const seal = fs.readFileSync(PLANS_SEAL_FILE, 'utf8').trim();
    return sealsEqual(seal, hmacHex(plansSealPayload(cfg)));
  } catch {
    return false;
  }
}

export function isPlanConfigFallback() {
  return configIsFallback;
}

function loadConfig() {
  configIsFallback = false;
  let text = null;
  try { text = fs.readFileSync(PLANS_FILE, 'utf8'); } catch (err) {
    // Existe pero no se pudo leer (disco ocupado, permisos…): NO reescribirlo con la de fábrica.
    if (err && err.code !== 'ENOENT') {
      console.error('  [!] plans.json no se pudo leer:', err.message, '— se usa la config de fábrica sin guardar.');
      configIsFallback = true;
      const def = defaultConfig();
      def.meta = { freeGamesPack: FREE_GAMES_PACK };
      return def;
    }
  }
  if (text != null) {
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    if (!parsed || typeof parsed !== 'object') {
      // Dañado: se aparta una copia (nunca se pierde) y NO se pisa con la de fábrica.
      try { fs.copyFileSync(PLANS_FILE, `${PLANS_FILE}.danado-${Date.now()}`); } catch {}
      console.error('  [!] plans.json dañado; se guardó una copia aparte y se usa la config de fábrica sin guardar.');
      configIsFallback = true;
      const def = defaultConfig();
      def.meta = { freeGamesPack: FREE_GAMES_PACK };
      return def;
    }
  }
  try {
    const raw = JSON.parse(text);
    const cfg = normalizeConfig(raw);
    if (isDesktopCloudLock() && !plansSealOk(cfg)) {
      console.warn('  [!] plans.json alterado o sin sello — caps restrictivos hasta sync nube.');
      configIsFallback = true;
      return defaultConfig();
    }
    if ((Number(raw?.meta?.freeGamesPack) || 0) < FREE_GAMES_PACK) saveConfigToDisk(cfg);
    return cfg;
  } catch (err) {
    const def = defaultConfig();
    def.meta = { freeGamesPack: FREE_GAMES_PACK };
    if (text != null) {
      // Había un plans.json y algo falló al leerlo: se usa la de fábrica SIN guardarla encima.
      console.error('  [!] Error al cargar plans.json:', err && err.message, '— se usa la config de fábrica sin guardar.');
      configIsFallback = true;
      return def;
    }
    // Primera vez (no existía). En .exe+nube no persistimos defaults sin sello de sync.
    if (!isDesktopCloudLock()) saveConfigToDisk(def);
    return def;
  }
}


// Asegura que el config tenga todas las claves (por si se añaden capacidades nuevas).
function normalizeConfig(raw) {
  const def = defaultConfig();
  const out = { free: { limits: {}, features: {} }, premium: { limits: {}, features: {} } };
  for (const plan of ['free', 'premium']) {
    const src = (raw && raw[plan]) || {};
    for (const k of allLimitKeys()) {
      const v = Number(src.limits?.[k]);
      out[plan].limits[k] = Number.isFinite(v) && v >= 0 ? v : def[plan].limits[k];
    }
    for (const k of allFeatureKeys()) {
      const parent = FEATURE_INHERIT[k];
      out[plan].features[k] = src.features?.[k] !== undefined
        ? !!src.features[k]
        : (parent && src.features?.[parent] !== undefined ? !!src.features[parent] : def[plan].features[k]);
    }
  }
  const pack = Number(raw?.meta?.freeGamesPack) || 0;
  // plans.json viejo tenía casi todos los juegos en true para gratis (default leak).
  if (pack < FREE_GAMES_PACK) {
    for (const g of CAPABILITIES.games) {
      out.free.features[g.key] = FREE_GAMES.has(g.key);
    }
  }
  out.meta = { freeGamesPack: Math.max(pack, FREE_GAMES_PACK) };
  return out;
}

function saveConfigToDisk(cfg) {
  try {
    const tmp = PLANS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
    fs.renameSync(tmp, PLANS_FILE);
    writePlansSeal(cfg);
  } catch (e) {
    console.error('  [!] No se pudo guardar plans.json -', e.message);
  }
}

export function getPlanConfig() {
  return config;
}
/** opts.trusted = sync desde Render / admin nube. Sin eso, en .exe se ignora. */
export function savePlanConfig(raw, opts = {}) {
  if (isDesktopCloudLock() && !opts.trusted) {
    return config;
  }
  config = normalizeConfig(raw);
  configIsFallback = false;
  saveConfigToDisk(config);
  return config;
}

// Devuelve las capacidades efectivas de un plan ('free' | 'premium'). El admin
// (sin restricciones) se maneja aparte en server.js dándole 'premium'.
export function effectiveCaps(planName) {
  const plan = planName === 'premium' ? 'premium' : 'free';
  const c = config[plan] || defaultConfig()[plan];
  const features = { ...c.features };
  if (plan === 'free') {
    for (const g of CAPABILITIES.games) {
      features[g.key] = features[g.key] === true;
    }
  }
  return { plan, limits: { ...c.limits }, features };
}

// Capacidades "todo abierto" (para el admin).
export function adminCaps() {
  const features = {};
  for (const k of allFeatureKeys()) features[k] = true;
  const limits = {};
  for (const k of allLimitKeys()) limits[k] = BIG;
  return { plan: 'admin', limits, features };
}
