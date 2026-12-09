// Update job: pulls live data, prices every team, records history and news.
// Run by GitHub Actions on a schedule. Locally: `node scripts/snapshot.mjs` (FORCE=1 to skip the throttle).
import fs from 'node:fs/promises';
import cfg from '../config.js';
import * as M from '../model.js';
import { simulate } from './postseason.mjs';
import { loadValues } from './values.mjs';
const SCALE = cfg.SCALE ?? M.DEFAULTS.SCALE, BENCH = cfg.BENCH_WEIGHT ?? M.DEFAULTS.BENCH_WEIGHT;
const ADJUST = cfg.ADJUST ?? M.DEFAULTS.ADJUST, TARGET = cfg.TARGET ?? M.DEFAULTS.TARGET;

const S = 'https://api.sleeper.app';
const NOW = process.env.NOW ? +process.env.NOW : Date.now();
const DATA = new URL('../data/', import.meta.url);
const mock = process.env.MOCK ? (await import('../tests/mock.mjs')).default : null;

async function get(url) {
  if (mock) return mock(url, NOW);
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'league-stock-exchange' } });
      if (r.ok) return await r.json();
      if (r.status === 404) return null;
    } catch (e) { if (i === 2) throw e; }
    await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
  throw new Error('Failed: ' + url);
}
async function getText(url) {
  if (mock) return mock(url, NOW);
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (league-stock-exchange)' } });
  if (!r.ok) throw new Error(r.status + ' ' + url);
  return r.text();
}
const decode = x => x.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&').trim();
function parseRSS(xml) {
  return [...String(xml || '').matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => {
    const g = tag => { const r = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(m[1]); return r ? decode(r[1]) : ''; };
    const source = g('source'); let title = g('title');
    if (source && title.endsWith(' - ' + source)) title = title.slice(0, -(source.length + 3));
    return { title, url: g('link'), t: Date.parse(g('pubDate')) || 0, source, desc: g('description').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220) };
  }).filter(x => x.title && /^https?:/.test(x.url));
}
const tryGet = (url, label) => get(url).then(r => { feeds[label] = r != null; return r; }).catch(e => { console.warn(label, e.message); feeds[label] = false; return null; });
const readJSON = async (f, d) => { try { return JSON.parse(await fs.readFile(new URL(f, DATA), 'utf8')); } catch { return d; } };
const writeJSON = (f, v) => fs.writeFile(new URL(f, DATA), JSON.stringify(v));
const feeds = {};

if (!/^\d+$/.test(cfg.LEAGUE_ID)) { console.error('Set LEAGUE_ID in config.js first.'); process.exit(1); }
await fs.mkdir(DATA, { recursive: true });

const state = await get(S + '/v1/state/nfl');
const stage = M.stageOf(state);
const hist = await readJSON('history.json', { snaps: [], fullSince: null });

// Throttle: an update at least every hour, all year.
const lastFull = hist.snaps.filter(s => s.s === 'full').at(-1);
const gap = 25 * 60e3;   // two scheduled checks an hour; skip if the last update is under 25 min old
if (!process.env.FORCE && lastFull && NOW - lastFull.t < gap) { console.log('Up to date; skipping.'); process.exit(0); }

// ── follow the league across seasons ──
// Sleeper gives a dynasty league a new ID each season when it renews. Starting from the ID in config.js,
// find each renewal (a league in a later season whose previous_league_id points back) and use the newest.
const chainFile = await readJSON('league.json', { chain: [] });
if (!chainFile.chain.includes(cfg.LEAGUE_ID)) chainFile.chain = [cfg.LEAGUE_ID];
let L = chainFile.chain.at(-1);
{
  const newest = Math.max(+state.season || 0, +state.league_season || 0, +state.previous_season || 0);
  for (let hop = 0; hop < 3; hop++) {
    const cur = await get(`${S}/v1/league/${L}`).catch(() => null);
    if (!cur || +cur.season >= newest) break;
    const members = ((await get(`${S}/v1/league/${L}/users`).catch(() => [])) || []).map(u => u.user_id).slice(0, 4);
    let next = null;
    for (const uid of members) {
      const ls = (await get(`${S}/v1/user/${uid}/leagues/nfl/${+cur.season + 1}`).catch(() => [])) || [];
      next = ls.find(x => String(x.previous_league_id) === String(L)); if (next) break;
    }
    if (!next) break;
    console.log(`League renewed for ${next.season}: ${L} → ${next.league_id}`);
    L = String(next.league_id); chainFile.chain.push(L);
  }
}
const [league, users, rosters, traded] = await Promise.all([
  get(`${S}/v1/league/${L}`), get(`${S}/v1/league/${L}/users`), get(`${S}/v1/league/${L}/rosters`), get(`${S}/v1/league/${L}/traded_picks`).catch(() => []),
]);
if (!league) { console.error('League not found: ' + L); process.exit(1); }
feeds.sleeper = true;

const season = league.season;
const inThisSeason = String(state.season) === String(season) && stage === 'in';
const lastWeek = league.settings?.last_scored_leg || (inThisSeason ? Math.max(0, state.week - 1) : 17);
const slots = (league.roster_positions || []).filter(s => !['BN', 'IR', 'TAXI'].includes(s));
const sf = slots.includes('SUPER_FLEX') || slots.filter(s => s === 'QB').length > 1;
const rec = league.scoring_settings?.rec ?? 1;
const ptsKey = rec >= 1 ? 'pts_ppr' : rec >= 0.5 ? 'pts_half_ppr' : 'pts_std';
const week = Math.max(1, state.week || 1);

const [P, matchups, VAL, proj, trendAdd, trendDrop, news, ...txWeeks] = await Promise.all([
  tryGet(S + '/v1/players/nfl', 'players').then(r => r || {}),
  Promise.all(Array.from({ length: lastWeek }, (_, i) => get(`${S}/v1/league/${L}/matchups/${i + 1}`).catch(() => []))),
  loadValues({ get, getText, sf, teams: league.total_rosters || 12, rec }),
  inThisSeason ? tryGet(`${S}/projections/nfl/${season}/${state.week}?season_type=regular&position[]=QB&position[]=RB&position[]=WR&position[]=TE&position[]=K&position[]=DEF`, 'projections') : null,
  tryGet(`${S}/v1/players/nfl/trending/add?lookback_hours=24&limit=300`, 'trending'),
  tryGet(`${S}/v1/players/nfl/trending/drop?lookback_hours=24&limit=300`, 'trending'),
  tryGet('https://site.api.espn.com/apis/site/v2/sports/football/nfl/news?limit=100', 'news'),
  ...[...new Set([week - 1, week, stage === 'off' ? 0 : week].filter(w => w >= 0))].map(w => get(`${S}/v1/league/${L}/transactions/${w}`).catch(() => [])),
]);

// ── values ──
// several public sources, rescaled to one scale and combined (see values.mjs)
const { val, pickVal, trend30, bySource } = VAL;
const fc = VAL.ok.length > 0;   // true when at least one value source loaded
for (const s of VAL.sources) feeds['values_' + s.key] = s.skipped ? null : !!s.ok;
feeds.fantasycalc = VAL.ok.length > 0;
console.log('Value sources: ' + VAL.sources.map(s => `${s.name} ${s.skipped ? 'skipped' : s.ok ? s.players + ' players' : 'FAILED'}`).join(' · '));
const pv = (y, rd) => { const a = pickVal[y + '-' + rd]; return a ? a.reduce((s, v) => s + v, 0) / a.length : (fc ? 0 : [0, 60, 25, 10, 4][rd] || 0); };
const pp = {}; for (const x of proj || []) pp[x.player_id] = x.stats?.[ptsKey] ?? x.stats?.pts_ppr ?? 0;
const seasonPts = {}; for (const wk of matchups) for (const m of wk) for (const [pid, pts] of Object.entries(m.players_points || {})) seasonPts[pid] = (seasonPts[pid] || 0) + pts;
const adds = Object.fromEntries((trendAdd || []).map(x => [x.player_id, x.count]));
const drops = Object.fromEntries((trendDrop || []).map(x => [x.player_id, x.count]));
const posOf = id => P[id]?.position;
const nameOf = id => { const p = P[id]; return p ? (p.full_name || `${p.first_name || ''} ${p.last_name || ''}`.trim() || id) : id; };
const v = id => fc ? (val[id] || 0) : (seasonPts[id] || 0) * (P[id]?.age ? Math.max(0.4, 1.3 - (P[id].age - 22) * 0.06) : 1);

// ── teams ──
const uById = Object.fromEntries((users || []).map(u => [u.user_id, u]));
const rounds = league.settings?.draft_rounds || 4;
const yr0 = Number(season) + (inThisSeason ? 1 : 0);
const prevLatest = await readJSON('latest.json', null);
const symOf = Object.fromEntries((prevLatest?.teams || []).map(t => [t.rid, t.sym]));
const taken = new Set(Object.values(symOf));
function symbol(name) {
  const w = name.toUpperCase().replace(/[^A-Z0-9 ]/g, '').split(/\s+/).filter(Boolean);
  let s = w.length > 1 ? w.map(x => x[0]).join('').slice(0, 4) : (w[0] || 'TEAM').slice(0, 4);
  if (s.length < 3) s = (w.join('') + 'XXX').slice(0, 3);
  let t = s, i = 2; while (taken.has(t)) t = s.slice(0, 3) + i++; taken.add(t); return t;
}

const teams = rosters.map(r => {
  const u = uById[r.owner_id] || {};
  const name = u.metadata?.team_name || u.display_name || 'Team ' + r.roster_id;
  const ids = (r.players || []).filter(Boolean);
  // VALUE uses the best possible lineup (by trade value): steady, ignores byes, benching and mistakes.
  const lu = M.bestLineup(ids, slots, v, posOf);
  // THIS WEEK uses the lineup the owner actually set in Sleeper (in season), so a bad lineup costs points this week only.
  const real = (r.starters || []).map((id, i) => [id, slots[i]]).filter(([id]) => id && id !== '0');
  const useReal = stage === 'in' && real.length >= Math.ceil(slots.length * 0.6);
  const setIds = new Set(useReal ? real.map(x => x[0]) : []);
  const slotName = Object.fromEntries(useReal ? real : []);
  const projBest = proj ? M.bestLineup(ids, slots, id => pp[id], posOf).total : null;
  const projSet = proj && useReal ? real.reduce((a, [id]) => a + (pp[id] || 0), 0) : null;
  const value = ids.reduce((a, id) => a + (lu.ids.has(id) ? 1 : BENCH) * v(id), 0);
  const tv = ids.reduce((a, id) => a + (P[id]?.age ? v(id) : 0), 0);
  const age = tv ? ids.reduce((a, id) => a + (P[id]?.age ? v(id) * P[id].age : 0), 0) / tv : null;
  const picks = [];
  for (let y = yr0; y < yr0 + 3; y++) for (let rd = 1; rd <= rounds; rd++) {
    const t = traded.find(t => +t.season === y && t.round === rd && t.roster_id === r.roster_id);
    if (!t || t.owner_id === r.roster_id) picks.push({ y, rd });
  }
  for (const t of traded) if (t.owner_id === r.roster_id && t.roster_id !== r.roster_id && +t.season >= yr0 && +t.season < yr0 + 3) picks.push({ y: +t.season, rd: t.round, from: t.roster_id });
  picks.sort((a, b) => a.y - b.y || a.rd - b.rd);
  const s = r.settings || {}, games = (s.wins || 0) + (s.losses || 0) + (s.ties || 0);
  const pf = (s.fpts || 0) + (s.fpts_decimal || 0) / 100;
  const slotOf = id => (r.taxi || []).includes(id) ? 'Taxi' : (r.reserve || []).includes(id) ? 'IR' : (useReal ? setIds.has(id) : lu.ids.has(id)) ? 'Starter' : 'Bench';
  const roster = ids.map(id => ({
    id, name: nameOf(id), pos: posOf(id) || '', nfl: P[id]?.team || 'FA', age: P[id]?.age || null, v: Math.round(v(id)),
    inj: P[id]?.injury_status || null, t30: trend30[id] || 0, vs: bySource[id] || null, w: lu.ids.has(id) ? 1 : BENCH, slot: slotOf(id), ls: slotName[id] || null, pj: pp[id] != null ? +(+pp[id]).toFixed(1) : null,
  })).sort((a, b) => b.v - a.v);
  const top = roster.slice(0, 8);
  return {
    rid: r.roster_id, owner_id: r.owner_id, name, owner: u.display_name || '', lineup: useReal ? 'sleeper' : 'best', projBest: projBest == null ? null : +projBest.toFixed(1), projSet: projSet == null ? null : +projSet.toFixed(1), core: [...lu.ids],
    avatar: (u.metadata?.avatar && /^https:/.test(u.metadata.avatar)) ? u.metadata.avatar : u.avatar ? `https://sleepercdn.com/avatars/thumbs/${u.avatar}` : null,
    pa: (s.fpts_against || 0) + (s.fpts_against_decimal || 0) / 100, streak: r.metadata?.streak || null, division: s.division ?? null, sym: symOf[r.roster_id] || symbol(name), ids,
    raw: { value, prod: games ? pf / games : null, allplay: null, proj: projSet ?? projBest, picks: picks.reduce((a, p) => a + pv(p.y, p.rd), 0), youth: age },
    wins: s.wins || 0, losses: s.losses || 0, ties: s.ties || 0, pf, games, picks, top, roster,
    crowd: { fc: ids.reduce((a, id) => a + (trend30[id] || 0), 0), wire: ids.reduce((a, id) => a + (adds[id] || 0) - (drops[id] || 0), 0) },
  };
});
const byR = Object.fromEntries(teams.map(t => [t.rid, t]));

// all-play + luck
function allPlay(weeksData, map) {
  const acc = {};
  weeksData.forEach(wk => {
    const sc = wk.map(m => [m.roster_id, m.points || 0]); if (!sc.some(x => x[1] > 0)) return;
    for (const [rid, p] of sc) { const a = acc[rid] ||= { w: 0, g: 0, n: 0, pts: 0 }; a.w += sc.filter(x => x[0] !== rid && x[1] < p).length + 0.5 * sc.filter(x => x[0] !== rid && x[1] === p).length; a.g += sc.length - 1; a.n++; a.pts += p; }
  });
  return acc;
}
const ap = allPlay(matchups);
for (const t of teams) { const a = ap[t.rid]; t.raw.allplay = a ? a.w / a.g : null; t.luck = a ? t.wins - (a.w / a.g) * a.n : null; }

// ── prices ──
const priced = M.priceTeams(teams, ADJUST[stage], SCALE);
const target = M.priceTeams(teams, TARGET, SCALE);
const crowdFC = M.zs(teams.map(t => t.crowd.fc)), crowdWire = M.zs(teams.map(t => t.crowd.wire));
teams.forEach((t, i) => { t.price = priced[t.rid].price; t.base = +priced[t.rid].base.toFixed(2); t.adj = +priced[t.rid].adj.toFixed(4); t.z = priced[t.rid].z; t.target = target[t.rid].price; t.crowdZ = { fc: crowdFC[i], wire: crowdWire[i] }; });

// ── rebuild daily history back to the startup draft (runs once; bump REBUILD_V to redo) ──
const REBUILD_V = 5, DAY = 86400e3;
const round = o => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, Math.round(x * 100) / 100]));
const laborDay = (() => { const d = new Date(Date.UTC(+season, 8, 1, 16)); while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1); return d.getTime(); })();
const weekDone = w => laborDay + (8 + 7 * (w - 1)) * DAY;          // Tuesday morning after week w's Monday game
const kickoff = laborDay + 3 * DAY, seasonEnd = weekDone(17) + DAY;
const stageAt = t => t >= kickoff - DAY && t < seasonEnd ? 'in' : 'off';

async function rebuild() {
  const drafts = (await get(`${S}/v1/league/${L}/drafts`).catch(() => [])) || [];
  const startup = drafts.filter(d => d.status === 'complete').sort((a, b) => (a.start_time || 0) - (b.start_time || 0))[0];
  const dpicks = startup ? ((await get(`${S}/v1/draft/${startup.draft_id}/picks`).catch(() => [])) || []) : [];
  const start = startup ? (startup.last_picked || startup.start_time) : kickoff - 14 * DAY;
  // Value at the startup draft = today's value of whoever is ranked at that draft slot; drifts linearly to today's value.
  const ladder = Object.keys(fc ? val : seasonPts).map(v).sort((a, b) => b - a);
  const repl = ladder[Math.min(ladder.length - 1, dpicks.length || 250)] || 0;
  const draftVal = {}; for (const p of dpicks) if (p.player_id) draftVal[p.player_id] = ladder[p.pick_no - 1] ?? repl;
  const valAt = (id, t) => { const now = v(id), j = draftVal[id] ?? Math.min(now, repl), f = Math.min(1, Math.max(0, (t - start) / (NOW - start))); return j + (now - j) * f; };

  // Every transaction this season, newest first.
  const txs = new Map();
  const all = await Promise.all(Array.from({ length: 19 }, (_, w) => get(`${S}/v1/league/${L}/transactions/${w}`).catch(() => [])));
  for (const tx of all.flat()) if (tx?.status === 'complete') txs.set(tx.transaction_id, tx);
  const log = [...txs.values()].sort((a, b) => (b.status_updated || 0) - (a.status_updated || 0));

  // Historical weekly projections.
  const projWeeks = inThisSeason ? state.week : Math.min(lastWeek + 1, 18);
  const projBy = await Promise.all(Array.from({ length: projWeeks }, (_, i) => i + 1 >= +state.week && inThisSeason ? Promise.resolve(pp)
    : get(`${S}/projections/nfl/${season}/${i + 1}?season_type=regular&position[]=QB&position[]=RB&position[]=WR&position[]=TE&position[]=K&position[]=DEF`)
      .then(r => Object.fromEntries((r || []).map(x => [x.player_id, x.stats?.[ptsKey] ?? x.stats?.pts_ppr ?? 0]))).catch(() => null)));

  // Walk backwards from today's rosters, undoing transactions as we pass them.
  const rost = Object.fromEntries(teams.map(t => [t.rid, new Set(t.ids)]));
  const own = {}; for (let y = yr0; y < yr0 + 3; y++) for (let rd = 1; rd <= rounds; rd++) for (const t of teams) own[`${y}-${rd}-${t.rid}`] = t.rid;
  for (const t of traded) if (+t.season >= yr0 && +t.season < yr0 + 3) own[`${t.season}-${t.round}-${t.roster_id}`] = t.owner_id;
  const firstFull = hist.snaps.find(s => s.s === 'full')?.t ?? NOW;
  const times = []; for (let t = Math.ceil(start / DAY) * DAY + 16 * 3600e3; t < firstFull - 3600e3; t += DAY) times.push(t);
  for (let w = 1; w <= lastWeek; w++) if (weekDone(w) < firstFull) times.push(weekDone(w) - 1);   // a point right after each scored week
  times.sort((a, b) => b - a);
  const out = []; let k = 0;
  for (const t of times) {
    while (k < log.length && (log[k].status_updated || 0) > t) {
      const tx = log[k++];
      for (const [id, rid] of Object.entries(tx.adds || {})) rost[rid]?.delete(id);
      for (const [id, rid] of Object.entries(tx.drops || {})) rost[rid]?.add(id);
      for (const d of tx.draft_picks || []) { const key = `${d.season}-${d.round}-${d.roster_id}`; if (key in own) own[key] = d.previous_owner_id; }
    }
    const done = matchups.filter((_, i) => weekDone(i + 1) <= t), ap = allPlay(done), wk = done.length + 1;
    const pj = stageAt(t) === 'in' ? projBy[wk - 1] : null, yrs = (NOW - t) / (365.25 * DAY);
    const rows = teams.map(team => {
      const ids = [...rost[team.rid]], vv = id => valAt(id, t), lu = M.bestLineup(ids, slots, vv, posOf);
      const tv = ids.reduce((a, id) => a + (P[id]?.age ? vv(id) : 0), 0), a = ap[team.rid];
      return { rid: team.rid, raw: {
        value: ids.reduce((s, id) => s + (lu.ids.has(id) ? 1 : BENCH) * vv(id), 0),
        prod: a ? a.pts / a.n : null, allplay: a ? a.w / a.g : null,
        proj: pj ? M.bestLineup(ids, slots, id => pj[id], posOf).total : null,
        picks: Object.entries(own).filter(([, o]) => o === team.rid).reduce((s, [key]) => { const [y, rd] = key.split('-'); return s + pv(+y, +rd); }, 0),
        youth: tv ? ids.reduce((s, id) => s + (P[id]?.age ? vv(id) * (P[id].age - yrs) : 0), 0) / tv : null } };
    });
    const pr = M.priceTeams(rows, ADJUST[stageAt(t)], SCALE);
    out.push({ t, p: round(Object.fromEntries(rows.map(r => [r.rid, pr[r.rid].price]))), s: 'est' });
  }
  return { snaps: out, from: start, txCount: log.length, draft: !!startup };
}
if (hist.rebuilt !== REBUILD_V) {
  // New pricing formula: redo this season's prices so the chart uses one formula. Earlier seasons are kept as they are.
  const older = hist.snaps; hist.snaps = []; hist.fullSince = null;
  const r = await rebuild();
  hist.snaps = [...older.filter(s => s.t < r.from), ...r.snaps].sort((a, b) => a.t - b.t);
  hist.rebuilt = REBUILD_V; hist.rebuiltFrom = r.from;
  console.log(`Rebuilt ${r.snaps.length} daily prices from ${new Date(r.from).toISOString().slice(0, 10)} (${r.txCount} transactions replayed, startup draft ${r.draft ? 'found' : 'not found'})`);
}
hist.fullSince ??= NOW;
hist.snaps.push({ t: NOW, p: round(Object.fromEntries(teams.map(t => [t.rid, t.price]))), s: 'full' });

// prune live snapshots: every one for 2 days, hourly to 10 days, then one per day (rebuilt daily points are kept as-is)
const bucket = s => s.s !== 'full' ? 'e' + s.t : NOW - s.t < 2 * DAY ? 't' + s.t : NOW - s.t < 10 * DAY ? 'h' + Math.floor(s.t / 3600e3) : 'd' + Math.floor(s.t / DAY);
const keep = new Map(); for (const s of hist.snaps) keep.set(bucket(s), s);
hist.snaps = [...keep.values()].sort((a, b) => a.t - b.t);

// ── news & events ──
const st = await readJSON('state.json', { inj: {}, seen: {} });
const newsFile = await readJSON('news.json', { items: [] });
const ownerOf = {}; for (const t of teams) for (const id of t.ids) ownerOf[id] = t.rid;
const espnToSleeper = {}; for (const [id, p] of Object.entries(P)) if (p.espn_id && ownerOf[id]) espnToSleeper[p.espn_id] = id;
const nameIndex = Object.keys(ownerOf).map(id => [nameOf(id), id]).filter(([n]) => n && n.includes(' ') && n.length > 6);
const events = [];
const add = e => { if (st.seen[e.id]) return; st.seen[e.id] = NOW; e.rids = [...new Set([...(e.rids || []), ...e.pids.map(id => ownerOf[id]).filter(x => x != null)])]; if (e.rids.length) events.push(e); };
const firstRun = !Object.keys(st.inj).length;

for (const a of news?.articles || []) {
  const pids = new Set();
  for (const c of a.categories || []) { const id = espnToSleeper[c.athleteId ?? c.athlete?.id]; if (id) pids.add(id); }
  const text = `${a.headline} ${a.description || ''}`;
  for (const [n, id] of nameIndex) if (text.includes(n)) pids.add(id);
  if (pids.size) add({ id: 'espn-' + (a.id || a.headline), t: Date.parse(a.published) || NOW, kind: 'news', title: a.headline, desc: a.description || '', url: a.links?.web?.href || '', pids: [...pids] });
}
for (const id of Object.keys(ownerOf)) {
  const cur = P[id]?.injury_status || 'Healthy', prev = st.inj[id];
  if (!firstRun && prev && prev !== cur) add({ id: `inj-${id}-${NOW}`, t: NOW, kind: 'injury', title: `${nameOf(id)}: ${prev} → ${cur}`, pids: [id] });
  st.inj[id] = cur;
}
const sym = rid => byR[rid]?.sym || '#' + rid;
for (const tx of txWeeks.flat()) {
  if (!tx || tx.status !== 'complete' || !['trade', 'waiver', 'free_agent'].includes(tx.type)) continue;
  const gets = {}; for (const [id, rid] of Object.entries(tx.adds || {})) (gets[rid] ||= []).push(nameOf(id));
  for (const p of tx.draft_picks || []) (gets[p.owner_id] ||= []).push(`${p.season} round ${p.round} pick`);
  const dropped = Object.entries(tx.drops || {}).map(([id, rid]) => `${sym(rid)} drops ${nameOf(id)}`);
  const title = tx.type === 'trade' ? 'Trade: ' + Object.entries(gets).map(([rid, xs]) => `${sym(rid)} gets ${xs.join(', ')}`).join('; ')
    : [Object.entries(gets).map(([rid, xs]) => `${sym(rid)} adds ${xs.join(', ')}`).join('; '), ...dropped].filter(Boolean).join('; ');
  add({ id: 'tx-' + tx.transaction_id, t: tx.status_updated || tx.created || NOW, kind: tx.type === 'trade' ? 'trade' : 'waiver', title, pids: [...Object.keys(tx.adds || {}), ...Object.keys(tx.drops || {})], rids: tx.roster_ids || [] });
}
// structured roster moves for the "Roster moves" section
const movesFile = await readJSON('moves.json', { items: [] });
const pl = id => ({ id, name: nameOf(id), pos: posOf(id) || '', nfl: P[id]?.team || 'FA' });
const fresh = new Map(movesFile.items.map(m => [m.id, m]));
// First run after this update: pull the whole season's transaction log (weeks 0-18). After that, only recent weeks.
const txAll = movesFile.fullFor?.includes(L) ? [] : (await Promise.all(Array.from({ length: 19 }, (_, w) => get(`${S}/v1/league/${L}/transactions/${w}`).catch(() => [])))).flat();
for (const tx of [...txWeeks.flat(), ...txAll]) {
  if (!tx || tx.status !== 'complete' || !['trade', 'waiver', 'free_agent', 'commissioner'].includes(tx.type)) continue;
  fresh.set(String(tx.transaction_id), { id: String(tx.transaction_id), t: tx.status_updated || tx.created || NOW, type: tx.type, rids: tx.roster_ids || [],
    adds: Object.entries(tx.adds || {}).map(([id, rid]) => ({ ...pl(id), rid })), drops: Object.entries(tx.drops || {}).map(([id, rid]) => ({ ...pl(id), rid })),
    picks: (tx.draft_picks || []).map(p => ({ season: p.season, round: p.round, from: p.previous_owner_id, to: p.owner_id, orig: p.roster_id })),
    faab: tx.settings?.waiver_bid ?? null });
}
movesFile.items = [...fresh.values()].sort((a, b) => b.t - a.t).slice(0, 5000);
movesFile.fullFor = [...new Set([...(movesFile.fullFor || []), L])];
// draft history (startup draft and any later rookie drafts)
const draftsAll = ((await get(`${S}/v1/league/${L}/drafts`).catch(() => [])) || []).filter(d => d.status === 'complete');
const draftOut = [];
for (const d of draftsAll) {
  const picks = (await get(`${S}/v1/draft/${d.draft_id}/picks`).catch(() => [])) || [];
  draftOut.push({ id: d.draft_id, season: d.season, type: d.type, start: d.start_time || null, rounds: d.settings?.rounds || Math.max(0, ...picks.map(p => p.round)),
    picks: picks.map(p => ({ no: p.pick_no, rd: p.round, rid: teams.find(x => x.owner_id && x.owner_id === p.picked_by)?.rid ?? p.roster_id, id: p.player_id,
      name: P[p.player_id] ? nameOf(p.player_id) : `${p.metadata?.first_name || ''} ${p.metadata?.last_name || ''}`.trim() || p.player_id, pos: p.metadata?.position || posOf(p.player_id) || '', nfl: p.metadata?.team || P[p.player_id]?.team || '' })).sort((a, b) => a.no - b.no) });
}
// small player list so the page can name players added between price updates
const FPOS = new Set(['QB', 'RB', 'WR', 'TE', 'K', 'DEF']);
const lite = {}; for (const [id, p] of Object.entries(P)) if (FPOS.has(p.position) && (p.team || ownerOf[id] != null)) lite[id] = [nameOf(id), p.position, p.team || 'FA', p.injury_status || 0];
const day = new Date(NOW).toISOString().slice(0, 10);
const hot = new Set([...(trendAdd || [])].sort((a, b) => b.count - a.count).slice(0, 15).map(x => x.player_id));
for (const id of Object.keys(ownerOf)) if (hot.has(id) && (adds[id] || 0) >= cfg.TREND_ALERT)
  add({ id: `trend-${id}-${day}`, t: NOW, kind: 'trend', title: `${nameOf(id)} added by ${adds[id].toLocaleString('en-US')} Sleeper users in 24h`, pids: [id] });

newsFile.items = [...events, ...newsFile.items].sort((a, b) => b.t - a.t).slice(0, 600);
for (const [k, t] of Object.entries(st.seen)) if (NOW - t > 60 * 86400e3) delete st.seen[k];

// ── articles for the sidebar, headlines and trending for the ticker ──
const gq = q => `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
const wkN = state.week || 1, inS = stage === 'in';
const SECTIONS = [
  ['startsit', inS ? 'Start / Sit' : 'Dynasty', inS ? `fantasy football start sit week ${wkN} when:7d` : 'dynasty fantasy football when:7d'],
  ['matchups', inS ? 'Matchups' : 'Offseason', inS ? `NFL week ${wkN} matchup preview when:7d` : 'NFL free agency OR draft when:7d'],
  ['trades', 'NFL trades', 'NFL trade acquires when:7d'],
  ['roster', 'Roster moves', 'NFL signs OR released OR waived OR "injured reserve" when:4d'],
];
const articles = [];
for (const [key, label, q] of SECTIONS) {
  const items = await getText(gq(q)).then(parseRSS).catch(e => { console.warn('articles', key, e.message); return null; });
  if (items) feeds.articles = true; else feeds.articles ??= false;
  const seen = new Set();
  articles.push({ key, label, items: (items || []).filter(a => NOW - a.t < 8 * 86400e3 && !seen.has(a.title) && seen.add(a.title)).sort((a, b) => b.t - a.t).slice(0, 8) });
}
const cbs = await getText('https://www.cbssports.com/rss/headlines/nfl/').then(parseRSS).catch(() => []);
const headlines = [...(news?.articles || []).map(a => ({ title: a.headline, url: a.links?.web?.href || '', t: Date.parse(a.published) || 0, source: 'ESPN' })), ...cbs.map(a => ({ ...a, source: a.source || 'CBS Sports' }))]
  .filter(a => a.title).sort((a, b) => b.t - a.t).filter((a, i, arr) => arr.findIndex(x => x.title === a.title) === i).slice(0, 8);
const trendingTop = [...(trendAdd || [])].sort((a, b) => b.count - a.count).slice(0, 5).map(x => ({ id: x.player_id, name: nameOf(x.player_id), pos: posOf(x.player_id) || '', nfl: P[x.player_id]?.team || 'FA', count: x.count, rid: ownerOf[x.player_id] ?? null }));

// ── postseason: playoff odds, clinch status, projected bracket (in season only) ──
let post = null;
if (stage === 'in' && lastWeek >= 1) {
  const playoffStart = league.settings?.playoff_week_start || 15, regEnd = playoffStart - 1;
  const futureWeeks = []; for (let w = lastWeek + 1; w <= regEnd; w++) futureWeeks.push(w);
  const future = await Promise.all(futureWeeks.map(w => get(`${S}/v1/league/${L}/matchups/${w}`).catch(() => []).then(r => r || [])));
  const bracket = lastWeek >= regEnd ? await get(`${S}/v1/league/${L}/winners_bracket`).catch(() => null) : null;
  const losers = lastWeek >= regEnd ? await get(`${S}/v1/league/${L}/losers_bracket`).catch(() => null) : null;
  try {
    post = simulate(teams.map(t => ({ rid: t.rid, wins: t.wins, losses: t.losses, ties: t.ties, pf: t.pf, division: t.division, projNow: t.projSet ?? t.projBest })),
      matchups, future, { playoffTeams: league.settings?.playoff_teams || 6, divisions: league.settings?.divisions || 0, bracket: Array.isArray(bracket) && bracket.length ? bracket : null });
    const divNames = {}; for (let d = 1; d <= (league.settings?.divisions || 0); d++) divNames[d] = league.metadata?.[`division_${d}`] || `Division ${d}`;
    post = { updated: NOW, lastWeek, playoffStart, regEnd, divNames, losersBracket: Array.isArray(losers) && losers.length ? losers : null, ...post };
    feeds.postseason = true;
  } catch (e) { console.warn('postseason', e.message); feeds.postseason = false; }
}

// ── why prices moved: compare with saved baselines from 1 day / 1 week / 1 month ago ──
const BL = await readJSON('baselines.json', { snaps: [] });
const avgV = (() => { const v = teams.map(x => x.raw.value).filter(x => x > 0); return v.reduce((a, b) => a + b, 0) / (v.length || 1); })();
const blNow = { t: NOW, avg: avgV, teams: Object.fromEntries(teams.map(x => [x.rid, { adj: x.adj, V: x.raw.value, price: +x.price.toFixed(2), pl: Object.fromEntries(x.roster.map(p => [p.id, [p.v, p.w]])) }])) };
const nameOfAny = id => nameOf(id);
const attrib = {};
for (const [label, span] of [['1D', DAY], ['1W', 7 * DAY], ['1M', 30 * DAY]]) {
  const cands = BL.snaps.filter(s => s.t <= NOW - span * 0.75);
  const S0 = cands.at(-1); if (!S0) continue;
  for (const x of teams) {
    const o = S0.teams[x.rid]; if (!o) continue;
    const n = blNow.teams[x.rid], k = SCALE / avgV * (1 + o.adj);
    const b0 = SCALE * o.V / S0.avg, b1 = SCALE * n.V / avgV;
    const adjust = b1 * (n.adj - o.adj), market = SCALE * o.V * (1 / avgV - 1 / S0.avg) * (1 + o.adj);
    const values = [], added = [], dropped = []; let lineup = 0;
    for (const [id, [v1, w1]] of Object.entries(n.pl)) {
      const old = o.pl[id];
      if (!old) { added.push({ name: nameOfAny(id), pts: v1 * w1 * k }); continue; }
      const dv = (v1 - old[0]) * old[1] * k; if (Math.abs(dv) > 0.005) values.push({ name: nameOfAny(id), pts: dv });
      lineup += v1 * (w1 - old[1]) * k;
    }
    for (const [id, [v0, w0]] of Object.entries(o.pl)) if (!n.pl[id]) dropped.push({ name: nameOfAny(id), pts: -v0 * w0 * k });
    const r2 = a => a.sort((p, q) => Math.abs(q.pts) - Math.abs(p.pts)).map(p => ({ name: p.name, pts: +p.pts.toFixed(2) }));
    const total = x.price - (o.price ?? b0 * (1 + o.adj));
    const sum = adjust + market + values.reduce((a, p) => a + p.pts, 0) + added.reduce((a, p) => a + p.pts, 0) + dropped.reduce((a, p) => a + p.pts, 0) + lineup;
    (attrib[x.rid] ||= {})[label] = { since: S0.t, total: +total.toFixed(2), adjust: +adjust.toFixed(2), market: +market.toFixed(2), lineup: +lineup.toFixed(2), other: +(total - sum).toFixed(2),
      values: r2(values).slice(0, 5), valuesTotal: +values.reduce((a, p) => a + p.pts, 0).toFixed(2), added: r2(added), dropped: r2(dropped) };
  }
}
// keep one baseline every 6 hours for 2 days, then one a day for 35 days
BL.snaps.push(blNow);
{ const keep = new Map(); for (const s of BL.snaps) { const age = NOW - s.t; if (age > 35 * DAY) continue; const key = age < 2 * DAY ? 'q' + Math.floor(s.t / (6 * 3600e3)) : 'd' + Math.floor(s.t / DAY); if (!keep.has(key)) keep.set(key, s); } BL.snaps = [...keep.values()].sort((a, b) => a.t - b.t); }
if (!BL.snaps.includes(blNow)) BL.snaps.push(blNow);

// ── model report card: did higher-priced teams win their games? ──
const report = (() => {
  const rows = [];
  const priceAt = t => { let s = null; for (const x of hist.snaps) { if (x.t <= t) s = x; else break; } return s; };
  for (let w = 1; w <= lastWeek; w++) {
    const wk = matchups[w - 1] || [], snap = priceAt(weekDone(w) - 5 * DAY); if (!snap) continue;
    const prior = matchups.slice(0, w - 1), wins = {}, pts = {}, gp = {};
    for (const pw of prior) { const by = {}; for (const m of pw) if (m.matchup_id != null) (by[m.matchup_id] ||= []).push(m); for (const pr of Object.values(by)) if (pr.length === 2) { const [a, b] = pr; if (a.points > b.points) wins[a.roster_id] = (wins[a.roster_id] || 0) + 1; else if (b.points > a.points) wins[b.roster_id] = (wins[b.roster_id] || 0) + 1; } for (const m of pw) { pts[m.roster_id] = (pts[m.roster_id] || 0) + (m.points || 0); gp[m.roster_id] = (gp[m.roster_id] || 0) + 1; } }
    const by = {}; for (const m of wk) if (m.matchup_id != null && (m.points || 0) > 0) (by[m.matchup_id] ||= []).push(m);
    let games = 0, price = 0, record = 0, ppg = 0;
    const call = (x, y, aWon) => x === y ? 0.5 : (x > y) === aWon ? 1 : 0;
    for (const pr of Object.values(by)) {
      if (pr.length !== 2) continue; const [a, b] = pr; if (a.points === b.points) continue;
      const aWon = a.points > b.points, pa = snap.p[a.roster_id], pb = snap.p[b.roster_id]; if (pa == null || pb == null) continue;
      games++; price += call(pa, pb, aWon); record += call(wins[a.roster_id] || 0, wins[b.roster_id] || 0, aWon);
      ppg += w > 1 ? call(pts[a.roster_id] / gp[a.roster_id], pts[b.roster_id] / gp[b.roster_id], aWon) : 0.5;
    }
    // rank correlation between price and that week's points
    const rs = wk.filter(m => snap.p[m.roster_id] != null && (m.points || 0) > 0), rank = arr => { const o = arr.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]), r = []; o.forEach(([, i], k) => r[i] = k); return r; };
    let rho = null; if (rs.length > 3) { const a = rank(rs.map(m => snap.p[m.roster_id])), b = rank(rs.map(m => m.points)), n = rs.length; rho = 1 - 6 * a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0) / (n * (n * n - 1)); }
    if (games) rows.push({ week: w, live: snap.s === 'full', games, price, record, ppg, rho: rho == null ? null : +rho.toFixed(2) });
  }
  const tot = f => { const r = rows.filter(f), g = r.reduce((a, x) => a + x.games, 0); return g ? { games: g, price: +(r.reduce((a, x) => a + x.price, 0) / g * 100).toFixed(1), record: +(r.reduce((a, x) => a + x.record, 0) / g * 100).toFixed(1), ppg: +(r.reduce((a, x) => a + x.ppg, 0) / g * 100).toFixed(1), rho: +(r.filter(x => x.rho != null).reduce((a, x) => a + x.rho, 0) / (r.filter(x => x.rho != null).length || 1)).toFixed(2) } : null; };
  return { rows, live: tot(x => x.live), rebuilt: tot(x => !x.live), all: tot(() => true) };
})();

// ── write ──
await writeJSON('latest.json', {
  articles, headlines, trendingTop, reportCard: report, avgValue: Math.round(avgV),
  valueSources: VAL.sources.map(({ key, name, url, ok, players, skipped }) => ({ key, name, url, ok: !!ok, players, skipped: skipped || null })),
  updated: NOW, stage, season, week: state.week, lastWeek,
  league: { name: league.name, id: L, sf, rec, size: teams.length, slots }, feeds,
  weights: ADJUST[stage], targetWeights: TARGET, scale: SCALE, bench: BENCH,
  teams: teams.map(({ ids, owner_id, ...t }) => ({ ...t, attrib: attrib[t.rid] || null, raw: round(t.raw), price: +t.price.toFixed(2), target: +t.target.toFixed(2) })),
});
await writeJSON('history.json', hist);
await writeJSON('news.json', newsFile);
await writeJSON('moves.json', movesFile);
await writeJSON('baselines.json', BL);
if (post) await writeJSON('postseason.json', post);
{ // keep drafts from earlier seasons of the league too
  const prev = await readJSON('draft.json', { drafts: [] }), byId = new Map(prev.drafts.map(d => [d.id, d]));
  for (const d of draftOut) byId.set(d.id, d);
  if (byId.size) await writeJSON('draft.json', { drafts: [...byId.values()].sort((a, b) => (a.start || 0) - (b.start || 0)) });
}
await writeJSON('league.json', chainFile);
if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT, 'changed=true\n');
if (Object.keys(lite).length) await writeJSON('players.json', lite);
await writeJSON('state.json', st);
console.log(`Priced ${teams.length} teams · ${events.length} new events · ${hist.snaps.length} snapshots`);
