// Playoff odds, clinch status and projected bracket by Monte Carlo simulation.
// Each team's weekly score ~ Normal(mean, sd) built from its scores so far (shrunk toward the league average),
// with this week's mean nudged toward Sleeper's projection for the lineup it has set.

const N_SIMS = 10000;
const randn = () => { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
const phi = x => 0.5 * (1 + erf(x / Math.SQRT2));
function erf(x) { const s = Math.sign(x); x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x); return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)); }

// Standard bracket order for a power-of-two field, e.g. 8 -> [1,8,4,5,2,7,3,6]
function bracketOrder(P) { let o = [1]; while (o.length < P) { const n = o.length * 2; o = o.flatMap(s => [s, n + 1 - s]); } return o; }

/**
 * teams: [{rid, wins, losses, ties, pf, division, projNow}]
 * played: array of weeks, each [{roster_id, matchup_id, points}]
 * future: array of remaining regular-season weeks (same shape; points ignored)
 * opts: {playoffTeams, divisions, bracket (Sleeper winners_bracket or null), lastWeek, playoffStart}
 */
export function simulate(teams, played, future, opts) {
  const R = teams.map(t => t.rid), idx = Object.fromEntries(R.map((r, i) => [String(r), i])), n = R.length;
  const scores = R.map(() => []);
  for (const wk of played) for (const m of wk) if (idx[m.roster_id] != null && (m.points || 0) > 0) scores[idx[m.roster_id]].push(m.points);
  const all = scores.flat(), lgMean = all.length ? all.reduce((a, b) => a + b, 0) / all.length : 110;
  const lgSd = all.length > 1 ? Math.sqrt(all.reduce((a, b) => a + (b - lgMean) ** 2, 0) / all.length) : 22;
  const mu = scores.map(s => { const k = s.length, m = k ? s.reduce((a, b) => a + b, 0) / k : lgMean; const w = k / (k + 4); return w * m + (1 - w) * lgMean; });
  const sd = scores.map(s => { const k = s.length; if (k < 3) return lgSd; const m = s.reduce((a, b) => a + b, 0) / k; const v = Math.sqrt(s.reduce((a, b) => a + (b - m) ** 2, 0) / (k - 1)); return Math.max(10, 0.5 * v + 0.5 * lgSd); });
  const muWeek = (i, w) => w === 0 && teams[i].projNow ? 0.5 * mu[i] + 0.5 * teams[i].projNow : mu[i];
  const winP = (i, j) => phi((mu[i] - mu[j]) / Math.sqrt(sd[i] ** 2 + sd[j] ** 2));

  // remaining schedule as index pairs per week (falls back to "vs a random team" if Sleeper has no pairings yet)
  const sched = future.map(wk => { const by = {}; for (const m of wk) if (m.matchup_id != null && idx[m.roster_id] != null) (by[m.matchup_id] ||= []).push(idx[m.roster_id]); return Object.values(by).filter(p => p.length === 2); });
  const hasSched = sched.every(w => w.length >= Math.floor(n / 2) - 1) && sched.length === future.length;
  const remaining = future.length;
  const P = Math.max(2, Math.min(opts.playoffTeams || 6, n));
  const divs = opts.divisions > 1 ? opts.divisions : 0;

  const out = R.map(() => ({ po: 0, bye: 0, top: 0, champ: 0, final: 0, div: 0, wins: 0, seeds: new Array(P).fill(0), byW: new Array(remaining + 1).fill(0).map(() => [0, 0]), wk1: [[0, 0], [0, 0]] }));
  const seedCount = R.map(() => 0);
  const byes = (1 << Math.ceil(Math.log2(P))) - P;
  const live = opts.bracket && opts.bracket.some(m => m.t1 != null && m.t2 != null);

  for (let s = 0; s < N_SIMS; s++) {
    const W = teams.map(t => t.wins + 0.5 * (t.ties || 0)), PF = teams.map(t => t.pf), myW = new Array(n).fill(0), w1 = new Array(n).fill(-1);
    for (let w = 0; w < remaining; w++) {
      const pairs = hasSched ? sched[w] : shuffledPairs(n);
      for (const [a, b] of pairs) {
        const sa = muWeek(a, w) + sd[a] * randn(), sb = muWeek(b, w) + sd[b] * randn();
        PF[a] += sa; PF[b] += sb;
        if (sa > sb) { W[a]++; myW[a]++; if (w === 0) { w1[a] = 1; w1[b] = 0; } } else { W[b]++; myW[b]++; if (w === 0) { w1[a] = 0; w1[b] = 1; } }
      }
    }
    // seeding: division winners first (if divisions), then best records; ties broken by points for
    const order = [...R.keys()].sort((a, b) => W[b] - W[a] || PF[b] - PF[a]);
    let seeds;
    if (divs) { const winners = []; const seen = new Set(); for (const i of order) { const d = teams[i].division; if (d != null && !seen.has(d)) { seen.add(d); winners.push(i); } } winners.forEach(i => out[i].div++); seeds = [...winners, ...order.filter(i => !winners.includes(i))]; }
    else seeds = order;
    const field = seeds.slice(0, P);
    field.forEach((i, k) => { out[i].po++; out[i].seeds[k]++; if (k < byes) out[i].bye++; if (k === 0) out[i].top++; });
    for (let i = 0; i < n; i++) { out[i].wins += myW[i]; const inPO = field.includes(i) ? 1 : 0; out[i].byW[myW[i]][0]++; out[i].byW[myW[i]][1] += inPO; if (w1[i] >= 0) { out[i].wk1[w1[i]][0]++; out[i].wk1[w1[i]][1] += inPO; } }
    seeds.forEach((i, k) => seedCount[i] += k);
    // playoffs
    const champ = live ? simBracket(opts.bracket, idx, mu, sd) : simField(field, P, mu, sd);
    if (champ[0] != null) out[champ[0]].champ++;
    if (champ[1] != null) out[champ[1]].final++;
  }

  // deterministic clinch / elimination (conservative: ties count as "not decided")
  const maxW = teams.map(t => t.wins + 0.5 * (t.ties || 0) + remaining), curW = teams.map(t => t.wins + 0.5 * (t.ties || 0));
  const status = teams.map((t, i) => {
    if (live) return opts.bracket.some(m => m.t1 === t.rid || m.t2 === t.rid) ? 'clinched' : 'eliminated';
    if (divs) return null;   // with divisions, only the exact check below can call it
    const canPass = teams.filter((_, j) => j !== i && maxW[j] >= curW[i]).length;
    const surely = teams.filter((_, j) => j !== i && curW[j] > maxW[i]).length;
    if (canPass < P) return 'clinched';
    if (surely >= P) return 'eliminated';
    return null;
  });

  // exact paths (no divisions, at most 2 weeks left): every combination of remaining results, with points-for margins
  const exact = !live && hasSched && remaining >= 1 && remaining <= 2 ? exactPaths(teams, sched, P, winP, mu, sd) : null;
  if (exact) exact.forEach((e, i) => { if (e.status) status[i] = e.status; else if (status[i] && !e.status) status[i] = null; });
  const divRace = !live && divs && hasSched && remaining >= 1 && remaining <= 2 ? exactDivision(teams, sched, winP, mu, sd) : null;
  const pct = x => Math.round(x / N_SIMS * 1000) / 10;
  const res = teams.map((t, i) => ({
    rid: t.rid, mu: +mu[i].toFixed(1), sd: +sd[i].toFixed(1), division: t.division ?? null, divWin: divs ? pct(out[i].div) : null, playoffs: pct(out[i].po), bye: pct(out[i].bye), top: pct(out[i].top), final: pct(out[i].final), champ: pct(out[i].champ),
    projWins: +(curW[i] + out[i].wins / N_SIMS).toFixed(1), avgRank: seedCount[i] / N_SIMS, seeds: out[i].seeds.map(pct), status: status[i],
    byWins: out[i].byW.map(([c, p], k) => ({ wins: k, chance: c ? Math.round(p / c * 1000) / 10 : null, likely: pct(c) })),
    thisWeek: out[i].wk1[1][0] ? { win: Math.round(out[i].wk1[1][1] / out[i].wk1[1][0] * 1000) / 10, loss: out[i].wk1[0][0] ? Math.round(out[i].wk1[0][1] / out[i].wk1[0][0] * 1000) / 10 : null } : null,
    divStatus: divRace ? divRace[i].status : null, divPaths: divRace ? divRace[i].paths : null, divUnrealistic: divRace ? divRace[i].unrealistic || 0 : 0,
    paths: exact ? exact[i].paths : null, unrealistic: exact ? exact[i].unrealistic || 0 : 0,
    opp: hasSched && sched[0] ? (() => { const p = sched[0].find(x => x.includes(i)); return p ? R[p[0] === i ? p[1] : p[0]] : null; })() : null,
  }));

  // projected bracket from average finishing position
  const proj = [...res].sort((a, b) => a.avgRank - b.avgRank || b.playoffs - a.playoffs);
  const fieldR = live ? null : proj.slice(0, P).map((r, k) => ({ seed: k + 1, rid: r.rid }));
  const games = [];
  if (fieldR) {
    const Pp = 1 << Math.ceil(Math.log2(P)), order = bracketOrder(Pp);
    for (let k = 0; k < order.length; k += 2) {
      const a = fieldR[order[k] - 1], b = fieldR[order[k + 1] - 1];
      games.push({ round: 1, a: a || null, b: b || null, pA: a && b ? Math.round(winP(idx[a.rid], idx[b.rid]) * 1000) / 10 : null });
    }
  }
  return { sims: N_SIMS, exact: !!exact, divExact: !!divRace, remaining, playoffTeams: P, byes, divisions: divs, hasSchedule: hasSched, live, teams: res, seeds: fieldR, round1: games,
    bracket: live ? opts.bracket : null, winP: Object.fromEntries(R.map((a, i) => [a, Object.fromEntries(R.map((b, j) => [b, i === j ? null : Math.round(winP(i, j) * 1000) / 10]))])) };

  function shuffledPairs(k) { const a = [...Array(k).keys()]; for (let i = k - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } const p = []; for (let i = 0; i + 1 < k; i += 2) p.push([a[i], a[i + 1]]); return p; }
}

function game(a, b, mu, sd) { return mu[a] + sd[a] * randn() > mu[b] + sd[b] * randn() ? a : b; }
function simField(field, P, mu, sd) {
  const Pp = 1 << Math.ceil(Math.log2(P)); let slots = bracketOrder(Pp).map(s => field[s - 1] ?? null), lastLoser = null;
  while (slots.length > 1) { const next = []; for (let k = 0; k < slots.length; k += 2) { const a = slots[k], b = slots[k + 1]; if (a == null || b == null) next.push(a ?? b); else { const w = game(a, b, mu, sd); next.push(w); if (slots.length === 2) lastLoser = w === a ? b : a; } } slots = next; }
  return [slots[0], lastLoser];
}
function simBracket(br, idx, mu, sd) {
  const res = {}; const ordered = [...br].sort((a, b) => a.r - b.r || a.m - b.m);
  const who = (t, from) => t != null ? idx[t] : from?.w != null ? res[from.w]?.w : from?.l != null ? res[from.l]?.l : null;
  for (const m of ordered) {
    const a = who(m.t1, m.t1_from), b = who(m.t2, m.t2_from);
    if (m.w != null) { res[m.m] = { w: idx[m.w], l: idx[m.l] }; continue; }
    if (a == null || b == null) { res[m.m] = { w: a ?? b, l: null }; continue; }
    const w = game(a, b, mu, sd); res[m.m] = { w, l: w === a ? b : a };
  }
  const fin = ordered.filter(m => m.p === 1).at(-1) || ordered.at(-1);
  return fin ? [res[fin.m]?.w ?? null, res[fin.m]?.l ?? null] : [null, null];
}

// Enumerate every remaining result for the games that can matter to each team (divisions supported).
// Sleeper seeding: division winners make it and take the top seeds; the rest by record, then points for.
// Ties in wins against THIS team are turned into points-for requirements: (your remaining points) - (theirs) > margin.
// Ties between two other teams are assumed to go to whichever is projected to finish with more points.
function exactPaths(teams, sched, P, winP, mu, sd) {
  const n = teams.length, R = sched.length, W0 = teams.map(t => t.wins + 0.5 * (t.ties || 0)), PF0 = teams.map(t => t.pf);
  const expPF = teams.map((t, j) => PF0[j] + mu[j] * R), div = teams.map(t => t.division ?? null);
  const divList = [...new Set(div.filter(d => d != null))];
  const games = sched.flatMap((wk, w) => wk.map(([a, b]) => ({ w, a, b })));
  const pBeat = (i, j, margin) => phi(((mu[i] - mu[j]) * R - margin) / Math.sqrt(R * (sd[i] ** 2 + sd[j] ** 2)));

  function makesIt(i, W, beats) {
    const ahead = (a, b) => { // is a ranked ahead of b?
      if (W[a] !== W[b]) return W[a] > W[b];
      if (a === i) return beats.has(b); if (b === i) return !beats.has(a);
      return expPF[a] > expPF[b];
    };
    const sorted = [...Array(n).keys()].sort((a, b) => ahead(a, b) ? -1 : ahead(b, a) ? 1 : 0);
    const winners = new Set(); for (const d of divList) { const top = sorted.find(j => div[j] === d); if (top != null) winners.add(top); }
    if (winners.has(i)) return true;
    const wild = sorted.filter(j => !winners.has(j)).slice(0, Math.max(0, P - winners.size));
    return wild.includes(i);
  }

  return teams.map((_, i) => {
    const relevant = new Set([...Array(n).keys()].filter(j => j !== i && W0[j] + R >= W0[i] && W0[j] <= W0[i] + R));
    const G = games.filter(g => g.a === i || g.b === i || relevant.has(g.a) || relevant.has(g.b));
    const fixed = games.filter(g => !G.includes(g)).map(g => winP(g.a, g.b) >= 0.5 ? g.a : g.b);
    if (G.length > 16) return { status: null, paths: null };
    const outcomes = []; let allIn = true, allOut = true;
    for (let mask = 0; mask < (1 << G.length); mask++) {
      const W = [...W0], winner = G.map((g, k) => (mask >> k) & 1 ? g.a : g.b);
      winner.forEach(x => W[x]++); fixed.forEach(x => W[x]++);
      const tied = [...Array(n).keys()].filter(j => j !== i && W[j] === W[i]);
      // points-for contests against tied teams: forced by a head-to-head result, effectively settled, or genuinely open
      const reqs = [], forcedWin = new Set();
      for (const j of tied) {
        const margin = +(PF0[j] - PF0[i]).toFixed(2), direct = R === 1 ? G.findIndex(g => (g.a === i && g.b === j) || (g.a === j && g.b === i)) : -1;
        if (direct >= 0) { const iWon = winner[direct] === i; if (iWon && margin < 0) { forcedWin.add(j); continue; } if (!iWon && margin >= 0) continue; }
        const p = pBeat(i, j, margin);
        if (p >= 0.995) forcedWin.add(j); else if (p >= 0.005) reqs.push({ j, rid: teams[j].rid, margin, p: Math.round(p * 1000) / 10 });
      }
      // which combinations of beating the open contests get this team in?
      const winning = [];
      for (let m = 0; m < (1 << reqs.length); m++) { const beats = new Set(forcedWin); reqs.forEach((r, k) => { if ((m >> k) & 1) beats.add(r.j); }); if (makesIt(i, W, beats)) winning.push(m); }
      let cls;
      if (winning.length === (1 << reqs.length)) cls = { in: true };
      else if (!winning.length) cls = { out: true };
      else {
        // minimal sets of teams to finish ahead of
        const minimal = winning.filter(m => !winning.some(o => o !== m && (o & m) === o));
        const sets = minimal.map(m => reqs.filter((_, k) => (m >> k) & 1).map(r => r.rid));
        let pfP = 0; for (const m of winning) { let q = 1; reqs.forEach((r, k) => q *= (m >> k) & 1 ? r.p / 100 : 1 - r.p / 100); pfP += q; }
        cls = pfP < 0.0005 ? { out: true, unreal: true } : { sets, reqs: reqs.map(({ j, ...r }) => r), pfP };
      }
      if (!cls.in) allIn = false; if (!cls.out || cls.unreal) allOut = false;
      let p = 1; G.forEach((g, k) => { const wp = winP(g.a, g.b); p *= winner[k] === g.a ? wp : 1 - wp; });
      outcomes.push({ res: winner, cls, p });
    }
    if (allIn) return { status: 'clinched', paths: null };
    if (allOut) return { status: 'eliminated', paths: null };
    const key = c => c.in ? 'in' : c.out ? 'out' : JSON.stringify(c.sets) + JSON.stringify(c.reqs.map(r => [r.rid, r.margin]));
    let rows = outcomes.filter(o => !o.cls.out).map(o => ({ res: o.res.slice(), cls: o.cls, k: key(o.cls), p: o.p, pf: o.cls.pfP ?? 1 }));
    const unrealistic = outcomes.filter(o => o.cls.unreal).length;
    if (!rows.length) return { status: null, paths: [], unrealistic };
    rows = simplify(rows, G.length);
    const paths = rows.sort((a, b) => b.p * b.pf - a.p * a.pf).slice(0, 8).map(r => ({
      p: Math.round(r.p * 1000) / 10, pAll: Math.round(r.p * r.pf * 1000) / 10,
      games: G.map((g, k) => r.res[k] == null ? null : { w: g.w, winner: teams[r.res[k]].rid, loser: teams[r.res[k] === g.a ? g.b : g.a].rid, me: g.a === i || g.b === i }).filter(Boolean),
      pf: r.cls.sets ? { sets: r.cls.sets, of: r.cls.reqs } : null,
    }));
    return { status: null, paths, more: rows.length > 8, unrealistic };
  });
}

// Division title paths: to win the division a team must finish ahead of every division rival
// (record first, then points for). Rivals tied on wins become points-for requirements.
function exactDivision(teams, sched, winP, mu, sd) {
  const n = teams.length, R = sched.length, W0 = teams.map(t => t.wins + 0.5 * (t.ties || 0)), PF0 = teams.map(t => t.pf);
  const games = sched.flatMap((wk, w) => wk.map(([a, b]) => ({ w, a, b })));
  const pBeat = (i, j, margin) => phi(((mu[i] - mu[j]) * R - margin) / Math.sqrt(R * (sd[i] ** 2 + sd[j] ** 2)));
  return teams.map((t, i) => {
    if (t.division == null) return { status: null, paths: null };
    const rivals = [...Array(n).keys()].filter(j => j !== i && teams[j].division === t.division);
    if (rivals.some(j => W0[j] > W0[i] + R)) return { status: 'eliminated', paths: null };
    const live = rivals.filter(j => W0[j] + R >= W0[i]);
    if (!live.length) return { status: 'clinched', paths: null };
    const G = games.filter(g => [i, ...live].includes(g.a) || [i, ...live].includes(g.b));
    if (G.length > 16) return { status: null, paths: null };
    const outcomes = []; let allIn = true, allOut = true;
    for (let mask = 0; mask < (1 << G.length); mask++) {
      const W = [...W0], winner = G.map((g, k) => (mask >> k) & 1 ? g.a : g.b); winner.forEach(x => W[x]++);
      let cls;
      if (live.some(j => W[j] > W[i])) cls = { out: true };
      else {
        const tied = live.filter(j => W[j] === W[i]), reqs = []; let dead = false;
        for (const j of tied) {
          const margin = +(PF0[j] - PF0[i]).toFixed(2), direct = R === 1 ? G.findIndex(g => (g.a === i && g.b === j) || (g.a === j && g.b === i)) : -1;
          if (direct >= 0) { const iWon = winner[direct] === i; if (iWon && margin < 0) continue; if (!iWon && margin >= 0) { dead = true; break; } }
          const p = pBeat(i, j, margin);
          if (p >= 0.995) continue; if (p < 0.005) { dead = true; break; }
          reqs.push({ rid: teams[j].rid, margin, p: Math.round(p * 1000) / 10 });
        }
        if (dead) cls = { out: true, unreal: tied.length > 0 };
        else if (!reqs.length) cls = { in: true };
        else { const pfP = reqs.reduce((a, r) => a * r.p / 100, 1); cls = pfP < 0.0005 ? { out: true, unreal: true } : { sets: [reqs.map(r => r.rid)], reqs, pfP }; }
      }
      if (!cls.in) allIn = false; if (!cls.out || cls.unreal) allOut = false;
      let p = 1; G.forEach((g, k) => { const wp = winP(g.a, g.b); p *= winner[k] === g.a ? wp : 1 - wp; });
      outcomes.push({ res: winner, cls, p });
    }
    if (allIn) return { status: 'clinched', paths: null };
    if (allOut) return { status: 'eliminated', paths: null };
    const key = c => c.in ? 'in' : JSON.stringify(c.reqs.map(r => [r.rid, r.margin]));
    let rows = outcomes.filter(o => !o.cls.out).map(o => ({ res: o.res.slice(), cls: o.cls, k: key(o.cls), p: o.p, pf: o.cls.pfP ?? 1 }));
    const unrealistic = outcomes.filter(o => o.cls.unreal).length;
    if (!rows.length) return { status: null, paths: [], unrealistic };
    rows = simplify(rows, G.length);
    const paths = rows.sort((a, b) => b.p * b.pf - a.p * a.pf).slice(0, 8).map(r => ({
      p: Math.round(r.p * 1000) / 10, pAll: Math.round(r.p * r.pf * 1000) / 10,
      games: G.map((g, k) => r.res[k] == null ? null : { w: g.w, winner: teams[r.res[k]].rid, loser: teams[r.res[k] === g.a ? g.b : g.a].rid, me: g.a === i || g.b === i }).filter(Boolean),
      pf: r.cls.sets ? { sets: r.cls.sets, of: r.cls.reqs } : null,
    }));
    return { status: null, paths, unrealistic };
  });
}

// Quine–McCluskey style: combine results that lead to the same outcome into the fewest "X happens, the rest doesn't matter" lines.
function simplify(rows, nG) {
  const out = [];
  const groups = new Map(); for (const r of rows) (groups.get(r.k) || groups.set(r.k, []).get(r.k)).push(r);
  for (const [k, mins] of groups) {
    const cls = mins[0].cls, pf = mins[0].pf;
    let level = mins.map(m => ({ res: m.res.slice(), used: false })), primes = [], guard = 0;
    while (level.length && guard++ < nG + 1) {
      const next = new Map();
      if (level.length > 3000) { primes.push(...level); break; }
      for (let x = 0; x < level.length; x++) for (let y = x + 1; y < level.length; y++) {
        const A = level[x].res, B = level[y].res; let diff = -1, ok = true;
        for (let g = 0; g < nG; g++) { if (A[g] === B[g]) continue; if (A[g] == null || B[g] == null || diff >= 0) { ok = false; break; } diff = g; }
        if (!ok || diff < 0) continue;
        const m = A.slice(); m[diff] = null; next.set(m.join('|'), { res: m, used: false }); level[x].used = level[y].used = true;
      }
      primes.push(...level.filter(r => !r.used)); level = [...next.values()];
    }
    // pick a small set of lines that covers every winning combination, most likely first
    const covers = (pr, m) => pr.res.every((v, g) => v == null || v === m.res[g]);
    const left = new Set(mins.map((_, i) => i));
    while (left.size) {
      let best = null, bestP = -1;
      for (const pr of primes) { let p = 0; for (const i of left) if (covers(pr, mins[i])) p += mins[i].p; if (p > bestP) { bestP = p; best = pr; } }
      if (!best || bestP <= 0) break;
      let pAll = 0; for (const m of mins) if (covers(best, m)) pAll += m.p;
      for (const i of [...left]) if (covers(best, mins[i])) left.delete(i);
      out.push({ res: best.res, cls, k, p: pAll, pf });
    }
  }
  return out;
}
