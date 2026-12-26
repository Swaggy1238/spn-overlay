// SPN ESPORT – overlays joueurs (Cloudflare Workers + KV + fichiers statiques, plan gratuit)
//
//  Fichiers statiques (dossier public/) :  /  (admin)   /overlay.html
//  API (ce fichier) :
//    GET  /players          public       -> données lues par overlay.html
//    GET  /admin/players    mot de passe -> liste complète + état du classement
//    PUT  /admin/players    mot de passe -> enregistre la liste des joueurs
//    POST /admin/refresh    mot de passe -> force la mise à jour des classements Cito
//
// Le rang est cherché avec le pseudo Epic du joueur dans toutes les cups en cours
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

const refreshMs = env => (Number(env.REFRESH_MINUTES) || 15) * 60000;
const staleMin = env => Number(env.STALE_MINUTES) || 45;
const isFresh = (b, env) => !!b.fetchedAt && Date.now() - b.fetchedAt < staleMin(env) * 60000;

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

// On ne garde que les lignes des joueurs enregistrés : le stockage reste minuscule.
async function buildCups(env, players) {
  const wanted = players.map(p => norm(p.epic || p.pseudo)).filter(Boolean);
  const now = Date.now();
  const size = Number(env.PAGE_SIZE) || 200, maxPages = Number(env.MAX_PAGES) || 3;
  const active = pickList(await cito(env, CITO.tournaments, { limit: 50 })).filter(t => isActive(t, now)).slice(0, 6);
  const cups = [];
  let firstError = null;
  for (const t of active) {
    const id = t.id ?? t.tournament_id ?? t.slug;
    if (id == null) continue;
    try {
      const entries = [];
      let pos = 0, total = 0;
      for (let page = 1, pages = 1; page <= Math.min(pages, maxPages); page++) {
        const j = await cito(env, CITO.leaderboard(id), { limit: size, page });
        pages = Number(j?.pagination?.total_pages) || 1;
        for (const e of pickList(j)) {
          pos++; total++;
          const n = namesOf(e);
          if (wanted.some(w => matches(n, w))) entries.push({ r: Number(e.rank ?? e.position ?? e.placement ?? e.place) || pos, n });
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
    const old = await getBoard(env);
    if (!citoKeys(env).length) return { ...old, error: 'Aucune clé Cito configurée' };
    let b;
    try {
      b = { cups: await buildCups(env, players), fetchedAt: Date.now(), attemptAt: Date.now(), error: null };
    } catch (e) {
      b = { ...old, attemptAt: Date.now(), error: String(e.message || e) };
    }
    await env.SPN.put('board', JSON.stringify(b));
    return b;
  })().finally(() => { inflight = null; });
  return inflight;
}

function find(board, name) {
  const w = norm(name);
  if (!w) return null;
  let best = null;
  for (const c of board.cups || []) {
    const hit = c.entries.find(e => matches(e.n, w));
    if (hit && (!best || c.start > best.start)) best = { rang: hit.r, cup: c.name, start: c.start };
  }
  return best;
}
const lookup = (board, p) => find(board, p.epic || p.pseudo);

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

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const { pathname } = new URL(req.url);

    if (req.method === 'GET' && pathname === '/players') {
      const [players, board] = await Promise.all([getPlayers(env), getBoard(env)]);
      // Zéro requête Cito automatique sans cup connue : seul le bouton
      // « Actualiser » de l'admin peut découvrir une nouvelle cup. Une fois
      // une cup détectée, l'auto-refresh reprend toutes les REFRESH_MINUTES.
      if (players.length && board.cups?.length && Date.now() - board.attemptAt > refreshMs(env)) ctx.waitUntil(refresh(env, players));
      const auto = isFresh(board, env);
      return json({
        players: players.map(p => ({
          pseudo: p.pseudo, pays: p.pays, pr: p.pr, division: p.division, statut: p.statut || '',
          rang: p.rangManuel ?? (auto ? (lookup(board, p)?.rang ?? null) : null),
        })),
        updated: board.fetchedAt,
      });
    }

    if (pathname.startsWith('/admin/')) {
      if (!(await isAdmin(req, env))) {
        await new Promise(r => setTimeout(r, 700)); // freine les essais de mots de passe
        return json({ error: 'Code incorrect' }, 401);
      }

      if (req.method === 'GET' && pathname === '/admin/players') {
        const [players, board] = await Promise.all([getPlayers(env), getBoard(env)]);
        const auto = isFresh(board, env);
        return json({
          players: players.map(p => { const h = auto ? lookup(board, p) : null; return { ...p, rangAuto: h?.rang ?? null, cupAuto: h?.cup ?? null }; }),
          fetchedAt: board.fetchedAt,
          error: board.error,
          live: auto && !board.error,
          staleMinutes: staleMin(env),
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
        if (citoKeys(env).length && list.length) {
          const b = await getBoard(env);
          if (b.cups?.length && Date.now() - b.attemptAt > 60000) ctx.waitUntil(refresh(env, list)); // seulement si une cup est déjà connue
        }
        return json({ ok: true, count: list.length });
      }

      if (req.method === 'POST' && pathname === '/admin/refresh') {
        const b = await refresh(env, await getPlayers(env));
        return json({ ok: !b.error, error: b.error, fetchedAt: b.fetchedAt, cups: (b.cups || []).length });
      }
    }

    return json({ error: 'Introuvable' }, 404);
  },
};
