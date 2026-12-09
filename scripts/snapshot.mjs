// Update job: pulls live data, prices every team, records history and news.
// Run by GitHub Actions on a schedule. Locally: `node scripts/snapshot.mjs` (FORCE=1 to skip the throttle).
import fs from 'node:fs/promises';
import cfg from '../config.js';
import * as M from '../model.js';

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
const tryGet = (url, label) => get(url).then(r => { feeds[label] = r != null; return r; }).catch(e => { console.warn(label, e.message); feeds[label] = false; return null; });
const readJSON = async (f, d) => { try { return JSON.parse(await fs.readFile(new URL(f, DATA), 'utf8')); } catch { return d; } };
const writeJSON = (f, v) => fs.writeFile(new URL(f, DATA), JSON.stringify(v));
const feeds = {};

if (!/^\d+$/.test(cfg.LEAGUE_ID)) { console.error('Set LEAGUE_ID in config.js first.'); process.exit(1); }
await fs.mkdir(DATA, { recursive: true });

const state = await get(S + '/v1/state/nfl');
const stage = M.stageOf(state);
const hist = await readJSON('history.json', { snaps: [], backfilled: false, fullSince: null });

// Throttle: one full update per hour, all year.
const lastFull = hist.snaps.filter(s => s.s === 'full').at(-1);
const gap = 50 * 60e3;
if (!process.env.FORCE && lastFull && NOW - lastFull.t < gap) { console.log('Up to date; skipping.'); process.exit(0); }

const L = cfg.LEAGUE_ID;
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

const [P, matchups, fc, proj, trendAdd, trendDrop, news, ...txWeeks] = await Promise.all([
  tryGet(S + '/v1/players/nfl', 'players').then(r => r || {}),
  Promise.all(Array.from({ length: lastWeek }, (_, i) => get(`${S}/v1/league/${L}/matchups/${i + 1}`).catch(() => []))),
  tryGet(`https://api.fantasycalc.com/values/current?isDynasty=true&numQbs=${sf ? 2 : 1}&numTeams=${league.total_rosters || 12}&ppr=${rec}`, 'fantasycalc'),
  inThisSeason ? tryGet(`${S}/projections/nfl/${season}/${state.week}?season_type=regular&position[]=QB&position[]=RB&position[]=WR&position[]=TE&position[]=K&position[]=DEF`, 'projections') : null,
  tryGet(`${S}/v1/players/nfl/trending/add?lookback_hours=24&limit=300`, 'trending'),
  tryGet(`${S}/v1/players/nfl/trending/drop?lookback_hours=24&limit=300`, 'trending'),
  tryGet('https://site.api.espn.com/apis/site/v2/sports/football/nfl/news?limit=100', 'news'),
  ...[...new Set([week - 1, week, stage === 'off' ? 0 : week].filter(w => w >= 0))].map(w => get(`${S}/v1/league/${L}/transactions/${w}`).catch(() => [])),
]);

// ── values ──
const val = {}, trend30 = {}, pickVal = {};
for (const x of fc || []) {
  const id = x.player?.sleeperId;
  if (id) { val[id] = x.value; trend30[id] = x.trend30Day || 0; }
  const m = /(\d{4}).*?(1st|2nd|3rd|4th)/.exec(x.player?.name || '');
  if (x.player?.position === 'PICK' && m) { const k = m[1] + '-' + (['1st', '2nd', '3rd', '4th'].indexOf(m[2]) + 1); (pickVal[k] ||= []).push(x.value); }
}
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
  const lu = M.bestLineup(ids, slots, v, posOf);
  const value = ids.reduce((a, id) => a + (lu.ids.has(id) ? 1 : 0.5) * v(id), 0);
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
  const top = [...ids].sort((a, b) => v(b) - v(a)).slice(0, 8).map(id => ({
    id, name: nameOf(id), pos: posOf(id) || '', nfl: P[id]?.team || 'FA', age: P[id]?.age || null, v: Math.round(v(id)),
    inj: P[id]?.injury_status || null, t30: trend30[id] || 0,
  }));
  return {
    rid: r.roster_id, owner_id: r.owner_id, name, owner: u.display_name || '', sym: symOf[r.roster_id] || symbol(name), ids,
    raw: { value, prod: games ? pf / games : null, allplay: null, proj: proj ? M.bestLineup(ids, slots, id => pp[id], posOf).total : null, picks: picks.reduce((a, p) => a + pv(p.y, p.rd), 0), youth: age },
    wins: s.wins || 0, losses: s.losses || 0, ties: s.ties || 0, pf, games, picks, top,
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
const priced = M.priceTeams(teams, cfg.WEIGHTS[stage]);
const target = M.priceTeams(teams, cfg.TARGET_WEIGHTS);
const crowdFC = M.zs(teams.map(t => t.crowd.fc)), crowdWire = M.zs(teams.map(t => t.crowd.wire));
teams.forEach((t, i) => { t.price = priced[t.rid].price; t.z = priced[t.rid].z; t.target = target[t.rid].price; t.crowdZ = { fc: crowdFC[i], wire: crowdWire[i] }; });

// ── backfill scoring-only history (once) ──
const weekTime = (yr, w) => Date.UTC(+yr, 8, 9, 12) + (w - 1) * 7 * 86400e3; // ≈ Tuesday after week w
function fieldSnaps(yr, weeks, ridMap) {
  const out = [], run = {};
  weeks.forEach((wk, i) => {
    const sc = wk.filter(m => ridMap(m.roster_id) != null).map(m => [ridMap(m.roster_id), m.points || 0]);
    if (!sc.some(x => x[1] > 0)) return;
    for (const [rid, p] of sc) { const a = run[rid] ||= { w: 0, g: 0, n: 0, pts: 0 }; a.w += sc.filter(x => x[0] !== rid && x[1] < p).length; a.g += sc.length - 1; a.n++; a.pts += p; }
    const rows = Object.entries(run).map(([rid, a]) => ({ rid, ppg: a.pts / a.n, allplay: a.w / a.g }));
    out.push({ t: weekTime(yr, i + 1), p: round(M.fieldPrice(rows)), s: 'field' });
  });
  return out;
}
const round = o => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, Math.round(x * 100) / 100]));
if (!hist.backfilled) {
  const snaps = fieldSnaps(season, matchups, rid => byR[rid] ? rid : null);
  let prevId = league.previous_league_id, n = 0;
  while (prevId && prevId !== '0' && n < cfg.BACKFILL_SEASONS - 1) {
    const [pl, pr] = await Promise.all([get(`${S}/v1/league/${prevId}`), get(`${S}/v1/league/${prevId}/rosters`)]);
    if (!pl || !pr) break;
    const toNow = Object.fromEntries(pr.map(r => [r.roster_id, teams.find(t => t.owner_id && t.owner_id === r.owner_id)?.rid ?? (byR[r.roster_id] ? r.roster_id : null)]));
    const wks = await Promise.all(Array.from({ length: pl.settings?.last_scored_leg || 17 }, (_, i) => get(`${S}/v1/league/${prevId}/matchups/${i + 1}`).catch(() => [])));
    snaps.push(...fieldSnaps(pl.season, wks, rid => toNow[rid]));
    prevId = pl.previous_league_id; n++;
  }
  hist.snaps = [...snaps.filter(s => s.t < NOW), ...hist.snaps].sort((a, b) => a.t - b.t);
  hist.backfilled = true;
}
hist.fullSince ??= NOW;
hist.snaps.push({ t: NOW, p: round(Object.fromEntries(teams.map(t => [t.rid, t.price]))), s: 'full' });

// prune: every hourly snapshot for 10 days, daily to 120 days, weekly beyond
const bucket = (t) => { const age = NOW - t; return age < 10 * 86400e3 ? Math.floor(t / 3600e3) : age < 120 * 86400e3 ? 'd' + Math.floor(t / 86400e3) : 'w' + Math.floor(t / 604800e3); };
const keep = new Map(); for (const s of hist.snaps) keep.set(s.s + bucket(s.t), s);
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
const day = new Date(NOW).toISOString().slice(0, 10);
for (const id of Object.keys(ownerOf)) if ((adds[id] || 0) >= cfg.TREND_ALERT)
  add({ id: `trend-${id}-${day}`, t: NOW, kind: 'trend', title: `${nameOf(id)} added by ${adds[id].toLocaleString('en-US')} Sleeper users in 24h`, pids: [id] });

newsFile.items = [...events, ...newsFile.items].sort((a, b) => b.t - a.t).slice(0, 600);
for (const [k, t] of Object.entries(st.seen)) if (NOW - t > 60 * 86400e3) delete st.seen[k];

// ── write ──
await writeJSON('latest.json', {
  updated: NOW, stage, season, week: state.week, lastWeek,
  league: { name: league.name, id: L, sf, rec, size: teams.length }, feeds,
  weights: cfg.WEIGHTS[stage], targetWeights: cfg.TARGET_WEIGHTS,
  teams: teams.map(({ ids, owner_id, ...t }) => ({ ...t, raw: round(t.raw), price: +t.price.toFixed(2), target: +t.target.toFixed(2) })),
});
await writeJSON('history.json', hist);
await writeJSON('news.json', newsFile);
await writeJSON('state.json', st);
console.log(`Priced ${teams.length} teams · ${events.length} new events · ${hist.snaps.length} snapshots`);
