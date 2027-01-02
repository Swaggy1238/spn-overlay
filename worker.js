// SPN ESPORT – overlays joueurs (Cloudflare Workers + KV + fichiers statiques, plan gratuit)
//
//  Fichiers statiques (dossier public/) :  /  (admin)   /overlay.html
//  API (ce fichier) :
//    GET  /players          public       -> données lues par overlay.html
//    GET  /admin/players    mot de passe -> liste complète + état du classement
//    PUT  /admin/players    mot de passe -> enregistre la liste des joueurs
//    POST /admin/refresh    mot de passe -> force la mise à jour des classements Cito
//    PUT  /admin/settings   mot de passe -> enregistre les paramètres (écrou dans l'admin)
//
// Le rang est cherché avec l'Epic ID du joueur (stable même si le pseudo
// change, pseudo mis à jour automatiquement) ou, à défaut, son pseudo Epic,
// dans toutes les cups en cours
// (si le joueur est dans plusieurs, la plus récente est retenue). Sans cup en cours,
// ou si Cito ne répond plus depuis trop longtemps, aucun rang automatique n'est envoyé.

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, PUT, POST, OPTIONS',
};
const json = (d, s = 200) => new Response(JSON.stringify(d), {
  status: s,
  headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const norm = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const ts = v => { const t = Date.parse(v); return isNaN(t) ? 0 : t; };

const getPlayers = async env => (await env.SPN.get('players', 'json')) || [];
const getBoard = async env => (await env.SPN.get('board', 'json')) || { cups: [], fetchedAt: 0, attemptAt: 0, error: null };

// Paramètres modifiables depuis l'admin (bouton écrou), stockés en KV.
const DEFAULT_SETTINGS = {
  citoEnabled: true,        // interrupteur ON/OFF des appels Cito
  refreshMinutes: 15,       // délai entre deux rafraîchissements pendant une cup
  staleMinutes: 45,         // durée pendant laquelle un rang reste affiché sans réponse Cito
  maxCups: 6,               // nombre max de cups suivies en même temps
  pageSize: 200,            // lignes de classement demandées par page Cito
  maxPages: 3,              // pages de classement lues par cup
  autoDiscover: false,      // chercher une nouvelle cup tout seul (consomme des requêtes même sans cup)
  overlayRefreshSec: 20,    // délai de rafraîchissement des overlays OBS
  boardWidth: 540,          // largeur du panneau classement cup
  boardMaxPlayers: 20,      // nombre max de joueurs affichés dans le classement cup
  maxGames: 10,             // nombre total de games de la cup (affichage games jouées/total)
  showPr: true, showDivision: true, showStatut: true, showFlag: true,
  showUnranked: false,      // afficher aussi les joueurs sans rang dans le classement cup
};
const clamp = (v, min, max, dflt) => Number.isFinite(+v) ? Math.min(max, Math.max(min, Math.round(+v))) : dflt;
function cleanSettings(x = {}) {
  const d = DEFAULT_SETTINGS, b = (v, dv) => typeof v === 'boolean' ? v : dv;
  return {
    citoEnabled: b(x.citoEnabled, d.citoEnabled),
    refreshMinutes: clamp(x.refreshMinutes, 1, 180, d.refreshMinutes),
    staleMinutes: clamp(x.staleMinutes, 5, 1440, d.staleMinutes),
    maxCups: clamp(x.maxCups, 1, 12, d.maxCups),
    pageSize: clamp(x.pageSize, 50, 1000, d.pageSize),
    maxPages: clamp(x.maxPages, 1, 10, d.maxPages),
    autoDiscover: b(x.autoDiscover, d.autoDiscover),
    overlayRefreshSec: clamp(x.overlayRefreshSec, 5, 300, d.overlayRefreshSec),
    boardWidth: clamp(x.boardWidth, 360, 900, d.boardWidth),
    boardMaxPlayers: clamp(x.boardMaxPlayers, 1, 50, d.boardMaxPlayers),
    maxGames: clamp(x.maxGames, 1, 20, d.maxGames),
    showPr: b(x.showPr, d.showPr), showDivision: b(x.showDivision, d.showDivision),
    showStatut: b(x.showStatut, d.showStatut), showFlag: b(x.showFlag, d.showFlag),
    showUnranked: b(x.showUnranked, d.showUnranked),
  };
}
const getSettings = async env => cleanSettings({
  refreshMinutes: Number(env.REFRESH_MINUTES) || undefined,
  staleMinutes: Number(env.STALE_MINUTES) || undefined,
  ...((await env.SPN.get('settings', 'json')) || {}),
});
const isFresh = (b, settings) => !!b.fetchedAt && Date.now() - b.fetchedAt < settings.staleMinutes * 60000;

// ---------- Cito : endpoints à adapter ici si besoin ----------

const CITO = {
  tournaments: '/fortnite/tournaments',
  leaderboard: id => `/fortnite/tournaments/${encodeURIComponent(id)}/leaderboard`,
};

// Plusieurs clés Cito possibles, toutes en secrets Cloudflare :
//   CITO_API_KEY, CITO_API_KEY_2, CITO_API_KEY_3, ... jusqu'à CITO_API_KEY_10
// ou un seul secret CITO_API_KEYS avec les clés séparées par des virgules.
// Les requêtes tournent entre les clés pour répartir le quota, et si une clé
// répond 401/403/429 (refusée ou limite atteinte), la suivante est essayée.
function citoKeys(env) {
  const keys = [];
  const add = v => { for (const k of String(v || '').split(/[,\s]+/)) if (k && !keys.includes(k)) keys.push(k); };
  add(env.CITO_API_KEYS);
  add(env.CITO_API_KEY);
  for (let i = 2; i <= 10; i++) add(env[`CITO_API_KEY_${i}`]);
  return keys;
}
let citoKeyCursor = 0;

async function cito(env, path, params = {}) {
  const keys = citoKeys(env);
  if (!keys.length) throw new Error('Aucune clé Cito configurée');
  const base = (env.CITO_BASE || 'https://api.citoapi.com/api/v1').replace(/\/$/, '');
  const qs = new URLSearchParams(params).toString();
  const url = base + path + (qs ? '?' + qs : '');
  const start = citoKeyCursor++ % keys.length; // répartition entre les clés
  let lastStatus = 0;
  for (let n = 0; n < keys.length; n++) {
    const key = keys[(start + n) % keys.length];
    const r = await fetch(url, { headers: { 'x-api-key': key, accept: 'application/json' } });
    if (r.ok) return r.json();
    lastStatus = r.status;
    if (![401, 403, 429].includes(r.status)) break; // autre erreur : changer de clé ne sert à rien
  }
  throw new Error(`Cito HTTP ${lastStatus} sur ${path} (${keys.length} clé(s) essayée(s))`);
}

function pickList(j) {
  if (Array.isArray(j)) return j;
  if (j && typeof j === 'object') {
    for (const k of ['data', 'entries', 'results', 'leaderboard', 'standings', 'items', 'tournaments']) {
      const l = pickList(j[k]);
      if (l.length) return l;
    }
  }
  return [];
}

function namesOf(e) {
  const out = new Set();
  const add = v => { if (typeof v === 'string' && v.trim()) out.add(norm(v)); };
  ['player', 'username', 'name', 'displayName', 'epicName', 'gamertag', 'team', 'teamName'].forEach(k => add(e[k]));
  for (const k of ['players', 'members', 'roster', 'team_members']) {
    if (Array.isArray(e[k])) e[k].forEach(m => typeof m === 'string' ? add(m) : ['username', 'name', 'displayName', 'epicName'].forEach(f => add(m?.[f])));
  }
  return [...out];
}

const startOf = t => ts(t.start_date ?? t.startDate ?? t.start ?? t.starts_at ?? t.start_time);
const endOf = t => ts(t.end_date ?? t.endDate ?? t.end ?? t.ends_at ?? t.end_time);

function isActive(t, now) {
  const st = norm(t.status ?? t.state ?? '');
  if (/(live|ongoing|progress|active|running)/.test(st)) return true;
  if (/(complete|finish|ended|past|cancel|upcoming|schedul)/.test(st)) return false;
  const a = startOf(t), b = endOf(t);
  return !!a && a <= now && (!b || now <= b + 3600e3);
}

const matches = (names, w) => names.some(x => x === w || (w.length >= 3 && x.includes(w)));

// Identité stable d'un joueur : l'Epic ID ne change jamais, même si le pseudo
// change. On récupère les paires (Epic ID, pseudo actuel) dans les lignes Cito.
const cleanId = v => { const s = String(v ?? '').trim().toLowerCase(); return /^[a-z0-9-]{8,64}$/.test(s) ? s : ''; };
function membersOf(e) {
  const out = [];
  const add = (id, name) => { id = cleanId(id); name = String(name ?? '').trim(); if (id || name) out.push({ id, name }); };
  for (const k of ['teamMembers', 'players', 'members', 'roster', 'team_members']) {
    if (Array.isArray(e[k])) e[k].forEach(m => { if (m && typeof m === 'object') add(m.accountId ?? m.epicAccountId ?? m.account_id ?? m.epic_account_id ?? m.id, m.displayName ?? m.name ?? m.username ?? m.epicName); });
  }
  add(e.accountId ?? e.epicAccountId ?? e.account_id ?? e.epic_account_id, e.displayName ?? e.name ?? e.player ?? e.username ?? e.epicName);
  const ids = e.teamAccountIds ?? e.team_account_ids;
  if (Array.isArray(ids)) {
    const parts = String(e.displayName ?? e.team ?? e.teamName ?? '').split('/').map(s => s.trim());
    ids.forEach((id, i) => add(id, parts[i] || ''));
  }
  return out;
}

// Points, éliminations et games jouées d'une ligne de classement Cito
// (noms de champs variables selon les endpoints : on couvre les alias connus).
function statsOf(e) {
  const src = [e, e.stats, e.score, e.totals, e.summary].filter(x => x && typeof x === 'object');
  const pick = keys => { for (const o of src) for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '' && Number.isFinite(+o[k])) return +o[k]; return null; };
  return {
    pts: pick(['points', 'pts', 'score', 'totalPoints', 'total_points', 'pointTotal']),
    elims: pick(['eliminations', 'elims', 'kills', 'totalEliminations', 'total_eliminations', 'eliminationCount']),
    games: pick(['matches', 'games', 'gamesPlayed', 'games_played', 'matchesPlayed', 'matches_played', 'matchCount', 'sessions', 'played']),
  };
}

// On ne garde que les lignes des joueurs enregistrés : le stockage reste minuscule.
async function buildCups(env, players, settings) {
  const actifs = players.filter(p => p.actif !== false); // les désactivés ne sont pas cherchés
  const wanted = actifs.map(p => norm(p.epic || p.pseudo)).filter(Boolean);
  const wantedIds = new Set(actifs.map(p => cleanId(p.epicId)).filter(Boolean));
  const disabled = players.filter(p => p.actif === false);
  const disabledIds = new Set(disabled.map(p => cleanId(p.epicId)).filter(Boolean));
  const disabledNames = new Set(disabled.map(p => norm(p.epic || p.pseudo)).filter(Boolean));
  const now = Date.now();
  // Si Cito a déjà refusé les pages de plus de 500 lignes, on le retient pour ne pas
  // gaspiller une requête refusée à chaque rafraîchissement.
  const cap = Number(await env.SPN.get('pageSizeCap')) || 0;
  let size = cap ? Math.min(settings.pageSize, cap) : settings.pageSize;
  const maxPages = settings.maxPages;
  const active = pickList(await cito(env, CITO.tournaments, { limit: 50 })).filter(t => isActive(t, now)).slice(0, settings.maxCups);
  const cups = [];
  let firstError = null;
  for (const t of active) {
    const id = t.id ?? t.tournament_id ?? t.slug;
    if (id == null) continue;
    try {
      const entries = [];
      let pos = 0, total = 0;
      for (let page = 1, pages = 1; page <= Math.min(pages, maxPages); page++) {
        let j;
        try { j = await cito(env, CITO.leaderboard(id), { limit: size, page }); }
        catch (e) {
          // Si Cito refuse une page de plus de 500 lignes, on retombe à 500 tout seul.
          if (size <= 500) throw e;
          size = 500; await env.SPN.put('pageSizeCap', '500');
          page = 0; pages = 1; entries.length = 0; pos = 0; total = 0; continue;
        }
        pages = Number(j?.pagination?.total_pages) || 1;
        for (const e of pickList(j)) {
          pos++; total++;
          const n = namesOf(e);
          const m = membersOf(e);
          const isDisabled = m.some(x => (x.id && disabledIds.has(x.id)) || disabledNames.has(norm(x.name)));
          if (!isDisabled && (m.some(x => x.id && wantedIds.has(x.id)) || wanted.some(w => matches(n, w))))
            entries.push({ r: Number(e.rank ?? e.position ?? e.placement ?? e.place) || pos, n, m, ...statsOf(e) });
        }
      }
      cups.push({ id: String(id), name: String(t.name ?? t.title ?? id), start: startOf(t), total, entries });
    } catch (e) { firstError ??= e; }
  }
  if (!cups.length && firstError) throw firstError;
  return cups; // peut être vide : aucune cup en cours
}

let inflight = null;
function refresh(env, players) {
  if (inflight) return inflight;
  inflight = (async () => {
    const settings = await getSettings(env);
    const old = await getBoard(env);
    if (!settings.citoEnabled) return { ...old, error: 'Appels Cito désactivés dans les paramètres' };
    if (!citoKeys(env).length) return { ...old, error: 'Aucune clé Cito configurée' };
    let b;
    try {
      const cups = await buildCups(env, players, settings);
      await applyIdentity(env, cups);
      b = { cups, fetchedAt: Date.now(), attemptAt: Date.now(), error: null };
    } catch (e) {
      b = { ...old, attemptAt: Date.now(), error: String(e.message || e) };
    }
    await env.SPN.put('board', JSON.stringify(b));
    return b;
  })().finally(() => { inflight = null; });
  return inflight;
}

function find(board, p) {
  const id = cleanId(p.epicId), w = norm(p.epic || p.pseudo);
  if (!id && !w) return null;
  let best = null;
  for (const c of board.cups || []) {
    for (const e of c.entries) {
      const byId = id && (e.m || []).find(x => x.id === id);
      const byName = !byId && w && matches(e.n, w) ? (e.m || []).find(x => norm(x.name) === w) || {} : null;
      const member = byId || byName;
      if (member && (!best || c.start > best.start))
        best = { rang: e.r, cup: c.name, start: c.start, name: member.name || '', id: member.id || '', pts: e.pts ?? null, elims: e.elims ?? null, games: e.games ?? null };
    }
  }
  return best;
}
const lookup = (board, p) => find(board, p);

// Si un joueur change de pseudo, on suit son Epic ID : le pseudo affiché et le
// pseudo Epic sont mis à jour tout seuls, l'ancien pseudo reste en alias pour
// que les anciens liens OBS (?p=AncienPseudo) continuent de marcher. Sans Epic
// ID connu, on l'apprend la première fois que le joueur est trouvé en cup.
async function applyIdentity(env, cups) {
  const players = await getPlayers(env);
  const board = { cups };
  let changed = false;
  for (const p of players) {
    if (p.actif === false) continue;
    const hit = find(board, p);
    if (!hit) continue;
    if (hit.id && cleanId(p.epicId) !== hit.id) { p.epicId = hit.id; changed = true; }
    if (hit.name && norm(hit.name) !== norm(p.epic || p.pseudo)) {
      p.aliases = [...new Set([p.pseudo, p.epic, ...(p.aliases || [])].filter(a => a && norm(a) !== norm(hit.name)))].slice(0, 5);
      p.pseudo = hit.name.slice(0, 32);
      p.epic = hit.name.slice(0, 32);
      changed = true;
    }
  }
  if (changed) await env.SPN.put('players', JSON.stringify(players.map(clean)));
  return changed;
}

// ---------- Saisie ----------

const numOrEmpty = v => (v === '' || v == null || isNaN(+v)) ? '' : +v;
const clean = p => ({
  pseudo: String(p.pseudo || '').trim().slice(0, 32),
  epic: String(p.epic || '').trim().slice(0, 32),
  pays: /^[a-z]{2}$/i.test(p.pays || '') ? p.pays.toLowerCase() : '',
  pr: numOrEmpty(p.pr),
  division: String(p.division ?? '').trim().slice(0, 16),
  statut: ['officiel', 'academique'].includes(p.statut) ? p.statut : '',
  rangManuel: (p.rangManuel === '' || p.rangManuel == null || isNaN(+p.rangManuel)) ? null : Math.max(1, Math.round(+p.rangManuel)),
  epicId: cleanId(p.epicId),
  aliases: (Array.isArray(p.aliases) ? p.aliases : []).map(a => String(a).trim().slice(0, 32)).filter(Boolean).slice(0, 5),
  actif: p.actif !== false, // false = joueur désactivé : pas compté dans la cup
});

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const A = new Uint8Array(x), B = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < A.length; i++) d |= A[i] ^ B[i];
  return d === 0;
}
async function isAdmin(req, env) {
  const h = req.headers.get('authorization') || '';
  return !!env.ADMIN_PASSWORD && h.startsWith('Bearer ') && await safeEqual(h.slice(7), env.ADMIN_PASSWORD);
}


// ---------- Planning Cast (cups + placements, stockés en KV) ----------
const cleanPlanning = (x = {}) => {
  const id = v => String(v || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  const date = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : '';
  const time = v => /^\d{2}:\d{2}$/.test(v || '') ? v : '';
  const photo = v => (typeof v === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= 400000) ? v : '';
  const cups = (Array.isArray(x.cups) ? x.cups : []).slice(0, 60).map(c => ({
    id: id(c.id), title: String(c.title || '').trim().slice(0, 60),
    photo: photo(c.photo), date: date(c.date), time: time(c.time),
  })).filter(c => c.id && c.title);
  const cupIds = new Set(cups.map(c => c.id));
  const placements = (Array.isArray(x.placements) ? x.placements : []).slice(0, 300).map(pl => ({
    id: id(pl.id), cupId: id(pl.cupId), date: date(pl.date), time: time(pl.time),
  })).filter(pl => pl.id && cupIds.has(pl.cupId) && pl.date);
  return { cups, placements };
};

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const { pathname } = new URL(req.url);

    if (req.method === 'GET' && pathname === '/players') {
      const [players, board, settings] = await Promise.all([getPlayers(env), getBoard(env), getSettings(env)]);
      // Zéro requête Cito automatique sans cup connue (sauf si autoDiscover est
      // activé dans les paramètres) : seul le bouton « Actualiser » de l'admin
      // peut découvrir une nouvelle cup. Une fois une cup détectée,
      // l'auto-refresh reprend toutes les refreshMinutes minutes.
      const due = Date.now() - board.attemptAt > settings.refreshMinutes * 60000;
      if (settings.citoEnabled && players.length && due && (board.cups?.length || settings.autoDiscover)) ctx.waitUntil(refresh(env, players));
      const auto = settings.citoEnabled && isFresh(board, settings);
      return json({
        players: players.map(p => {
          const hit = auto && p.actif !== false ? lookup(board, p) : null;
          return {
            pseudo: p.pseudo, epicId: p.epicId || '', aliases: p.aliases || [], actif: p.actif !== false, pays: p.pays, pr: p.pr, division: p.division, statut: p.statut || '',
            rang: p.rangManuel ?? (hit?.rang ?? null),
            rangCup: hit?.rang ?? null,
            cup: hit?.cup ?? null,
            points: hit?.pts ?? null, elims: hit?.elims ?? null, games: hit?.games ?? null,
          };
        }),
        cups: auto ? (board.cups || []).map(c => c.name) : [],
        settings,
        updated: board.fetchedAt,
      });
    }

    if (pathname.startsWith('/admin/')) {
      if (!(await isAdmin(req, env))) {
        await new Promise(r => setTimeout(r, 700)); // freine les essais de mots de passe
        return json({ error: 'Code incorrect' }, 401);
      }

      if (req.method === 'GET' && pathname === '/admin/players') {
        const [players, board, settings] = await Promise.all([getPlayers(env), getBoard(env), getSettings(env)]);
        const auto = settings.citoEnabled && isFresh(board, settings);
        return json({
          players: players.map(p => { const h = auto ? lookup(board, p) : null; return { ...p, rangAuto: h?.rang ?? null, cupAuto: h?.cup ?? null }; }),
          fetchedAt: board.fetchedAt,
          error: board.error,
          live: auto && !board.error,
          staleMinutes: settings.staleMinutes,
          settings,
          cups: (board.cups || []).map(c => ({ name: c.name, total: c.total })),
          citoConfigured: citoKeys(env).length > 0,
          citoKeys: citoKeys(env).length,
        });
      }

      if (req.method === 'PUT' && pathname === '/admin/players') {
        let body;
        try { body = await req.json(); } catch { return json({ error: 'JSON invalide' }, 400); }
        const list = (Array.isArray(body.players) ? body.players : []).map(clean).filter(p => p.pseudo).slice(0, 50);
        await env.SPN.put('players', JSON.stringify(list));
        const settings = await getSettings(env);
        if (settings.citoEnabled && citoKeys(env).length && list.length) {
          const b = await getBoard(env);
          if (b.cups?.length && Date.now() - b.attemptAt > 60000) ctx.waitUntil(refresh(env, list)); // seulement si une cup est déjà connue
        }
        return json({ ok: true, count: list.length });
      }

      if (req.method === 'PUT' && pathname === '/admin/settings') {
        let body;
        try { body = await req.json(); } catch { return json({ error: 'JSON invalide' }, 400); }
        const settings = cleanSettings({ ...(await getSettings(env)), ...(body.settings || body) });
        await env.SPN.put('settings', JSON.stringify(settings));
        return json({ ok: true, settings });
      }


      if (req.method === 'GET' && pathname === '/admin/planning') {
        return json(cleanPlanning((await env.SPN.get('planning', 'json')) || {}));
      }

      if (req.method === 'PUT' && pathname === '/admin/planning') {
        let body;
        try { body = await req.json(); } catch { return json({ error: 'JSON invalide' }, 400); }
        const planning = cleanPlanning(body);
        await env.SPN.put('planning', JSON.stringify(planning));
        return json({ ok: true, cups: planning.cups.length, placements: planning.placements.length });
      }

      if (req.method === 'POST' && pathname === '/admin/refresh') {
        const settings = await getSettings(env);
        if (!settings.citoEnabled) return json({ ok: false, error: 'Appels Cito désactivés : réactive le bouton ON/OFF pour actualiser.', cups: 0 });
        const b = await refresh(env, await getPlayers(env));
        return json({ ok: !b.error, error: b.error, fetchedAt: b.fetchedAt, cups: (b.cups || []).length });
      }
    }

    return json({ error: 'Introuvable' }, 404);
  },
};
