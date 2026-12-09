// Pricing model shared by the update job (Node) and the website (browser).

export const FACTORS = [
  { k: 'value',   name: 'Dynasty market value', tip: 'FantasyCalc trade value of the roster; best lineup counts fully, bench at half.' },
  { k: 'prod',    name: 'Points per game',      tip: 'Points actually scored this season, per game.' },
  { k: 'allplay', name: 'All-play win %',       tip: 'Record if you played every team every week; removes schedule luck.' },
  { k: 'proj',    name: 'This week projection', tip: 'Sleeper projection for the best possible lineup this week.' },
  { k: 'picks',   name: 'Draft capital',        tip: 'Value of picks owned over the next three drafts.' },
  { k: 'youth',   name: 'Roster youth',         tip: 'Value-weighted age; younger scores higher.' },
];

export const RANGES = [
  ['1H', 3600e3], ['1D', 86400e3], ['1W', 7 * 86400e3], ['1M', 30 * 86400e3],
  ['3M', 91 * 86400e3], ['6M', 182 * 86400e3], ['1Y', 365 * 86400e3], ['5Y', 5 * 365 * 86400e3],
];

export function stageOf(state) {
  return state && (state.season_type === 'regular' || state.season_type === 'post') ? 'in' : 'off';
}

// Thursday/Sunday/Monday game windows, Eastern time.
export function isGameWindow(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hour12: false })
    .formatToParts(date).map(x => [x.type, x.value]));
  const h = +p.hour % 24;
  return (p.weekday === 'Sun' && h >= 13) || ((p.weekday === 'Thu' || p.weekday === 'Mon') && h >= 20);
}

const FLEX = { FLEX: ['RB', 'WR', 'TE'], WRRB_FLEX: ['RB', 'WR'], REC_FLEX: ['WR', 'TE'], SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'] };
const fits = (slot, pos) => FLEX[slot] ? FLEX[slot].includes(pos) : slot === pos;

export function bestLineup(ids, slots, val, posOf) {
  const pool = ids.filter(id => posOf(id)).map(id => ({ id, pos: posOf(id), v: val(id) || 0 })).sort((a, b) => b.v - a.v);
  const used = new Set(); let total = 0;
  const order = [...slots.filter(s => !FLEX[s]), ...slots.filter(s => FLEX[s] && s !== 'SUPER_FLEX'), ...slots.filter(s => s === 'SUPER_FLEX')];
  for (const s of order) { const p = pool.find(x => !used.has(x.id) && fits(s, x.pos)); if (p) { used.add(p.id); total += p.v; } }
  return { ids: used, total };
}

// floor = smallest spread treated as meaningful, so near-identical teams don't get blown apart.
export function zs(arr, floor = 0) {
  const n = arr.filter(v => v != null && !Number.isNaN(v));
  if (n.length < 2) return arr.map(() => null);
  const m = n.reduce((a, b) => a + b, 0) / n.length;
  const f = typeof floor === 'function' ? floor(m) : floor;
  const sd = Math.max(f, Math.sqrt(n.reduce((a, b) => a + (b - m) ** 2, 0) / n.length));
  return arr.map(v => (v == null || !sd) ? null : (v - m) / sd);
}

const FLOOR = { value: m => Math.abs(m) * 0.05, picks: m => Math.abs(m) * 0.05, prod: 3, proj: 3, allplay: 0.03, youth: 0.75 };
export const ADJ = ['prod', 'allplay', 'proj', 'picks', 'youth'];
export const DEFAULTS = {
  SCALE: 100, BENCH_WEIGHT: 0.5,
  ADJUST: {
    in:  { cap: 20, prod: 30, allplay: 20, proj: 25, picks: 15, youth: 10 },
    off: { cap: 10, prod: 10, allplay: 5,  proj: 0,  picks: 55, youth: 30 },
  },
  TARGET: { cap: 15, prod: 0, allplay: 0, proj: 0, picks: 60, youth: 40 },
};

// Hybrid price:  scale × (team value ÷ league-average value) × (1 + adjustment)
// The adjustment blends the other factors (as z-scores) and is squeezed into ±cap% with tanh.
// teams: [{rid, raw:{value,prod,allplay,proj,picks,youth}}]   (youth = average age; lower is better)
export function priceTeams(teams, w, scale = 100) {
  const Z = {};
  for (const f of FACTORS) Z[f.k] = zs(teams.map(t => {
    const v = t.raw?.[f.k]; return v == null ? null : f.k === 'youth' ? -v : v;
  }), FLOOR[f.k]);
  const vals = teams.map(t => t.raw?.value).filter(v => v > 0);
  const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
  const out = {};
  teams.forEach((t, i) => {
    let s = 0, n = 0; const z = {};
    for (const f of FACTORS) z[f.k] = Z[f.k][i];
    for (const k of ADJ) if (z[k] != null && (w[k] || 0) > 0) { s += w[k] * z[k]; n += w[k]; }
    const base = avg && t.raw?.value > 0 ? scale * t.raw.value / avg : scale;
    const adj = ((w.cap ?? 15) / 100) * Math.tanh((n ? s / n : 0) / 1.5);
    out[t.rid] = { price: Math.max(1, base * (1 + adj)), base, adj, z };
  });
  return out;
}

export function fieldPrice(rows) { // rows: [{rid, ppg, allplay}] → {rid: price} using scoring-only factors
  const zp = zs(rows.map(r => r.ppg)), za = zs(rows.map(r => r.allplay)), out = {};
  rows.forEach((r, i) => {
    const parts = [[2, zp[i]], [1, za[i]]].filter(x => x[1] != null);
    const w = parts.reduce((a, x) => a + x[0], 0);
    out[r.rid] = Math.max(5, 100 * (1 + 0.25 * (w ? parts.reduce((a, x) => a + x[0] * x[1], 0) / w : 0)));
  });
  return out;
}

// "Analyst" votes, Robinhood-style. ctx: {price, target, mom, crowdFC, crowdWire, luck, youthZ}
export function analysts(c) {
  const v = (name, vote, why) => ({ name, vote, why });
  const pct = x => (x >= 0 ? '+' : '') + x.toFixed(1) + '%';
  const out = [];
  if (c.target != null && c.price) {
    const gap = (c.target - c.price) / c.price * 100;
    out.push(v('Long-term value', gap > 8 ? 'Buy' : gap < -8 ? 'Sell' : 'Hold', `Dynasty-only price target ${c.target.toFixed(2)} (${pct(gap)} vs today).`));
  }
  if (c.mom != null) out.push(v('Momentum', c.mom > 3 ? 'Buy' : c.mom < -3 ? 'Sell' : 'Hold', `Price ${pct(c.mom)} over the past week.`));
  if (c.crowdFC != null) out.push(v('Trade market', c.crowdFC > 0.5 ? 'Buy' : c.crowdFC < -0.5 ? 'Sell' : 'Hold',
    c.crowdFC > 0.5 ? 'Traders across FantasyCalc are paying more for this roster than a month ago.' : c.crowdFC < -0.5 ? 'This roster’s players are losing trade value across the market this month.' : 'Trade values on this roster are flat versus the league this month.'));
  if (c.crowdWire != null) out.push(v('Waiver crowd', c.crowdWire > 0.5 ? 'Buy' : c.crowdWire < -0.5 ? 'Sell' : 'Hold',
    c.crowdWire > 0.5 ? 'Sleeper users are adding this team’s players more than they are dropping them.' : c.crowdWire < -0.5 ? 'Sleeper users are dropping this team’s players.' : 'No unusual add or drop activity on this roster.'));
  if (c.luck != null) out.push(v('Schedule luck', c.luck <= -1.5 ? 'Buy' : c.luck >= 1.5 ? 'Sell' : 'Hold',
    c.luck <= -1.5 ? `${Math.abs(c.luck).toFixed(1)} fewer wins than its scoring deserves; expect a bounce.` : c.luck >= 1.5 ? `${c.luck.toFixed(1)} more wins than its scoring deserves; expect a pullback.` : 'Record roughly matches its scoring.'));
  if (c.youthZ != null) out.push(v('Age window', c.youthZ > 0.6 ? 'Buy' : c.youthZ < -0.6 ? 'Sell' : 'Hold',
    c.youthZ > 0.6 ? 'One of the younger cores; value should hold up for years.' : c.youthZ < -0.6 ? 'One of the older cores; value tends to fade quickly.' : 'Roster age is near the league average.'));
  const n = { Buy: 0, Hold: 0, Sell: 0 }; out.forEach(a => n[a.vote]++);
  const top = n.Buy > n.Hold && n.Buy > n.Sell ? 'Buy' : n.Sell > n.Hold && n.Sell > n.Buy ? 'Sell' : 'Hold';
  return { votes: out, count: n, rating: top, total: out.length };
}
