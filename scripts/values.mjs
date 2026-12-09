// Dynasty trade values from several public sources, put on one scale and combined.
//   FantasyCalc     – public API (values from real trades)
//   DynastyProcess  – open data on GitHub (values from FantasyPros expert rankings), updated weekly
//   Dynasty Dealer  – free public API (values from real Sleeper trades); 1QB dynasty only, so skipped in superflex leagues
//   Roster Audit    – free public API (values from real trades)
// Each source's ranking is mapped onto the reference value curve (FantasyCalc), then the sources are
// combined per player: the median when 3+ sources have the player, otherwise the mean.

const ROUND = { '1st': 1, '2nd': 2, '3rd': 3, '4th': 4 };
export function pickKey(text) {
  const s = String(text || ''), y = /(20\d\d)/.exec(s)?.[1];
  if (!y) return null;
  const r = /(1st|2nd|3rd|4th)/i.exec(s)?.[1]?.toLowerCase() || /round\s*([1-4])/i.exec(s)?.[1] || /\b([1-4])\.\d{1,2}\b/.exec(s)?.[1];
  const rd = ROUND[r] || +r;
  return rd ? `${y}-${rd}` : null;
}
function csv(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(cur); cur = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; } else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const [head, ...body] = rows; return body.filter(r => r.length === head.length).map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
const num = x => { const n = +x; return Number.isFinite(n) && n > 0 ? n : null; };

export async function loadValues({ get, getText, sf, teams, rec }) {
  const S = {
    fc: { name: 'FantasyCalc', url: 'https://fantasycalc.com' },
    dp: { name: 'DynastyProcess', url: 'https://dynastyprocess.com' },
    dd: { name: 'Dynasty Dealer', url: 'https://www.dynastydealer.com' },
    ra: { name: 'Roster Audit', url: 'https://rosteraudit.com' },
  };
  const players = {}, picks = {}, trend30 = {};
  const wrap = (k, p) => p.then(() => { S[k].ok = Object.keys(players[k] || {}).length > 0; }).catch(e => { S[k].ok = false; S[k].error = String(e.message || e).slice(0, 120); });

  await Promise.all([
    wrap('fc', (async () => {
      const r = await get(`https://api.fantasycalc.com/values/current?isDynasty=true&numQbs=${sf ? 2 : 1}&numTeams=${teams || 12}&ppr=${rec}`);
      const P = players.fc = {}, K = picks.fc = {};
      for (const x of r || []) {
        if (x.player?.position === 'PICK') { const k = pickKey(x.player?.name); if (k && num(x.value)) (K[k] ||= []).push(+x.value); continue; }
        const id = x.player?.sleeperId; if (id && num(x.value)) { P[id] = +x.value; trend30[id] = x.trend30Day || 0; }
      }
    })()),
    wrap('dp', (async () => {
      const [vals, ids] = await Promise.all([getText('https://raw.githubusercontent.com/dynastyprocess/data/master/files/values.csv'), getText('https://raw.githubusercontent.com/dynastyprocess/data/master/files/db_playerids.csv')]);
      const fp2sl = {}; for (const r of csv(ids)) if (r.fantasypros_id && r.sleeper_id && r.sleeper_id !== 'NA') fp2sl[r.fantasypros_id] = r.sleeper_id;
      const P = players.dp = {}, K = picks.dp = {}, col = sf ? 'value_2qb' : 'value_1qb';
      for (const r of csv(vals)) {
        const v = num(r[col]); if (!v) continue;
        if (r.pos === 'PICK') { const k = pickKey(r.player); if (k) (K[k] ||= []).push(v); continue; }
        const id = fp2sl[r.fp_id]; if (id) P[id] = v;
      }
    })()),
    sf ? Promise.resolve(S.dd.skipped = 'Superflex values not published') : wrap('dd', (async () => {
      const r = await get('https://www.dynastydealer.com/api/player-values');
      const P = players.dd = {}, K = picks.dd = {};
      for (const x of r?.players || []) {
        const v = num(x.current_value ?? x.base_value); if (!v) continue;
        if (x.sleeper_id) P[x.sleeper_id] = v;
        else { const k = pickKey(x.name ?? x.label); if (k) (K[k] ||= []).push(v); }
      }
    })()),
    wrap('ra', (async () => {
      const [vals, pk] = await Promise.all([get('https://rosteraudit.com/wp-json/ra/v1/rankings/values'), get('https://rosteraudit.com/wp-json/ra/v1/picks').catch(() => null)]);
      const P = players.ra = {}, K = picks.ra = {}, f = sf ? 'sf' : '1qb';
      const table = vals?.values || vals || {};
      for (const [id, o] of Object.entries(table)) { const v = num(o?.[f]); if (v && /^\d+$/.test(id)) P[id] = v; }
      const list = Array.isArray(pk) ? pk : pk?.picks || pk?.data || [];
      for (const x of list) { const v = num(sf ? x.val_sf : x.val_1qb); const k = pickKey(x.name ?? x.label ?? `${x.season ?? x.year ?? ''} ${x.round ? 'round ' + x.round : ''}`); if (v && k) (K[k] ||= []).push(v); }
    })()),
  ]);

  // Sources disagree a lot on how steep the curve is (how much a star is worth versus depth),
  // so each source only votes on WHERE a player ranks. The reference curve (FantasyCalc when
  // available) then says what that rank is worth. This keeps one consistent star-vs-depth curve.
  const ok = Object.keys(S).filter(k => S[k].ok);
  const mean = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  const ref = ok.includes('fc') ? 'fc' : ok[0];
  const curve = ref ? Object.values(players[ref]).sort((a, b) => b - a) : [];
  const atRank = r => { // value of the r-th best player (0-based, fractional) on the reference curve
    if (!curve.length) return 0; const n = curve.length;
    if (r <= 0) return curve[0];
    if (r < n - 1) { const i = Math.floor(r), f = r - i; return curve[i] * (1 - f) + curve[i + 1] * f; }
    return curve[n - 1] * Math.max(0.2, 1 - (r - (n - 1)) / n);   // deeper than the reference list: taper gently
  };
  const sortedBy = {}; for (const k of ok) sortedBy[k] = Object.entries(players[k]).sort((a, b) => b[1] - a[1]);
  const rankOfValue = (k, v) => { // fractional rank a value would have in source k's list
    const L = sortedBy[k]; if (!L.length) return 0; if (v >= L[0][1]) return 0;
    for (let i = 1; i < L.length; i++) if (v >= L[i][1]) { const hi = L[i - 1][1], lo = L[i][1]; return i - 1 + (hi - v) / ((hi - lo) || 1); }
    return L.length - 1 + (L.at(-1)[1] - v) / (L.at(-1)[1] || 1);
  };
  const norm = {}; for (const k of ok) { norm[k] = {}; sortedBy[k].forEach(([id], i) => { norm[k][id] = atRank(i); }); }

  const combine = arr => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); if (s.length >= 3) { const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; } return mean(s); };
  const ids = new Set(ok.flatMap(k => Object.keys(players[k])));
  const val = {}, bySource = {};
  for (const id of ids) {
    const each = {}; for (const k of ok) if (norm[k][id] != null) each[k] = Math.round(norm[k][id]);
    val[id] = combine(Object.values(each)); bySource[id] = each;
  }
  // picks: place each pick's value in that source's player ranking, then read the reference curve
  const pickVal = {};
  for (const k of ok) for (const [key, arr] of Object.entries(picks[k] || {})) (pickVal[key] ||= []).push(atRank(rankOfValue(k, mean(arr))));
  const scale = {}; for (const k of ok) scale[k] = 1;

  const sources = Object.entries(S).map(([key, s]) => ({ key, ...s, players: Object.keys(players[key] || {}).length, scale: scale[key] ? +scale[key].toFixed(3) : null }));
  return { val, pickVal, trend30, bySource, sources, ok };
}
