// Fake API responses for testing the job without network access: MOCK=1 FORCE=1 node scripts/snapshot.mjs
let seed;
const rnd = s => { let x = Math.sin(s) * 10000; return x - Math.floor(x); };
const POS = ['QB', 'RB', 'RB', 'WR', 'WR', 'WR', 'TE', 'RB', 'WR', 'QB', 'TE', 'WR', 'RB', 'WR', 'K', 'DEF'];
const FIRST = ['Jalen', 'Bijan', 'Ja\'Marr', 'Amon', 'Puka', 'Brock', 'Malik', 'Drake', 'Tetairoa', 'Ashton', 'Omarion', 'Travis', 'Rome', 'Ladd', 'Kyren', 'Josh', 'Caleb', 'Jayden', 'Trey', 'Colston'];
const LAST = ['Carter', 'Hayes', 'Brooks', 'Nelson', 'Walker', 'Price', 'Rivers', 'Coleman', 'Bennett', 'Foster', 'Hughes', 'Long', 'Ward', 'Sanders', 'Bryant', 'Russell', 'Griffin', 'Diaz', 'Hayes II', 'Myers'];
const players = {};
for (let i = 1; i <= 260; i++) {
  const pos = POS[i % POS.length];
  players[String(1000 + i)] = { full_name: `${FIRST[i % 20]} ${LAST[(i * 7) % 20]}${i > 200 ? ' Jr.' : ''}`, position: pos, team: ['DET', 'CHI', 'KC', 'BUF', 'SF', 'PHI', 'CIN', 'MIA'][i % 8], age: 21 + (i * 13) % 13, espn_id: 5000 + i, injury_status: null };
}
const ids = Object.keys(players);
const teamsN = 12, names = ['MWT', 'Gibbs Gang', 'Lowcountry Ballers', 'Cocky Dynasty', 'Waiver Wire Warriors', 'Tank Commanders', 'Folly Beach Bums', 'Shem Creek Sharks', 'Battery Brigade', 'King Street Kings', 'Ravenel Bridge Club', 'The Taxi Squad'];
const rosterOf = r => ids.filter((_, i) => i % teamsN === r - 1).slice(0, 21);
const base = id => { const i = +id - 1000; return Math.round(9000 * Math.pow(0.985, i % 130) * (0.6 + rnd(i) * 0.8)); };

export default function mock(url, now) {
  seed = Math.floor(now / 3600e3);
  const u = new URL(url), p = u.pathname;
  const leagueId = p.match(/league\/(\d+)/)?.[1];
  const prev = leagueId === '900';
  if (u.hostname === 'raw.githubusercontent.com' && p.endsWith('db_playerids.csv')) return 'fantasypros_id,sleeper_id,name\n' + ids.map(id => `fp${id},${id},"${players[id].full_name}"`).join('\n');
  if (u.hostname === 'raw.githubusercontent.com' && p.endsWith('values.csv')) return '"player","pos","team","age","draft_year","ecr_1qb","ecr_2qb","ecr_pos","value_1qb","value_2qb","scrape_date","fp_id"\n' + ids.map(id => `"${players[id].full_name}","${players[id].position}","X",25,2020,1,1,1,${Math.round(base(id) * 1.15 * (0.85 + rnd(+id * 5) * 0.3))},${Math.round(base(id) * 1.1)},"2026-12-04","fp${id}"`).join('\n') + '\n"2027 Early 1st","PICK",NA,NA,NA,1,1,NA,7000,7600,"2026-12-04",NA\n"2027 Mid 2nd","PICK",NA,NA,NA,1,1,NA,2900,3100,"2026-12-04",NA';
  if (u.hostname === 'www.dynastydealer.com') return { source: 'mock', players: [...ids.map(id => ({ sleeper_id: id, name: players[id].full_name, current_value: Math.round(base(id) * 0.6 * (0.85 + rnd(+id * 7) * 0.3)) })), { sleeper_id: null, name: '2027 1st', current_value: 3900 }] };
  if (u.hostname === 'rosteraudit.com' && p.endsWith('/picks')) return [{ season: 2027, round: 1, val_sf: 6000, val_1qb: 5400 }, { season: 2027, round: 2, val_sf: 2500, val_1qb: 2300 }];
  if (u.hostname === 'rosteraudit.com') return Object.fromEntries(ids.map(id => [id, { sf: Math.round(base(id) * 0.95), '1qb': Math.round(base(id) * 0.9 * (0.85 + rnd(+id * 11) * 0.3)) }]));
  if (u.hostname === 'news.google.com' || u.hostname === 'www.cbssports.com') {
    const q = u.searchParams.get('q') || 'nfl', topics = { start: ['Start/Sit Week 15: Trust the rookie RBs', 'Week 15 sleepers and busts', 'Lineup landmines for the fantasy playoffs'], matchup: ['Week 15 matchup preview: Lions at Bears', 'Every Week 15 game, predicted', 'Bills vs. Chiefs: keys to the game'], trade: ['Commanders acquire veteran pass rusher in late deal', 'Grading the latest NFL trade'], signs: ['Ravens sign RB off practice squad', 'Jets place starting LT on injured reserve', 'Dolphins release veteran WR'] };
    const k = Object.keys(topics).find(x => q.includes(x)) || 'signs', list = u.hostname === 'www.cbssports.com' ? ['CBS: Week 15 injury report roundup', 'CBS: Playoff picture after Week 14', 'CBS: Coach on the hot seat'] : topics[k];
    return `<rss><channel>${list.map((t, i) => `<item><title><![CDATA[${t} - Sample Source]]></title><link>https://example.com/${k}/${i}</link><pubDate>${new Date(now - (i + 1) * 7 * 3600e3).toUTCString()}</pubDate><source url="https://example.com">Sample Source</source><description>Sample summary for testing.</description></item>`).join('')}</channel></rss>`;
  }
  if (p === '/v1/players/nfl') return Object.fromEntries(ids.map(id => [id, { ...players[id], injury_status: rnd(+id + Math.floor(seed / 30)) > 0.93 ? ['Questionable', 'Out', 'IR'][+id % 3] : null }]));
  if (p === '/v1/state/nfl') return process.env.MOCK_RENEW ? { season: '2027', league_season: '2027', week: 0, season_type: 'off', leg: 0 } : { season: '2026', week: 14, season_type: 'regular', leg: 14 };
  if (/^\/v1\/user\/[^/]+\/leagues\/nfl\/2027$/.test(p)) return process.env.MOCK_RENEW ? [{ league_id: '2222', previous_league_id: '1234567890', season: '2027' }] : [];
  if (p.match(/^\/v1\/league\/\d+$/)) return { name: 'Chucktown Dynasty League', season: prev ? '2025' : leagueId === '2222' ? '2027' : '2026', total_rosters: 12, previous_league_id: prev ? null : '900',
    settings: { last_scored_leg: prev ? 17 : 13, draft_rounds: 4, divisions: 2, playoff_teams: 6, playoff_week_start: 15 }, scoring_settings: { rec: 1 }, roster_positions: ['QB', 'RB', 'RB', 'WR', 'WR', 'WR', 'TE', 'FLEX', 'SUPER_FLEX', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN'] };
  if (p.endsWith('/users')) return names.map((n, i) => ({ user_id: 'u' + (i + 1), display_name: i ? 'owner' + (i + 1) : 'jack', metadata: { team_name: n } }));
  if (p.endsWith('/rosters')) return names.map((_, i) => { const r = i + 1, w = Math.round(rnd(r * 3) * 12); return { roster_id: r, owner_id: 'u' + r, players: rosterOf(r), starters: rosterOf(r).slice(0, 9), taxi: rosterOf(r).slice(19, 20), reserve: rosterOf(r).slice(20, 21), settings: { division: (r % 2) + 1, wins: w, losses: 13 - w, fpts: 1450 + Math.round(rnd(r) * 400), fpts_decimal: 40 } }; });
  if (p.endsWith('/traded_picks')) return [{ season: '2027', round: 1, roster_id: 5, owner_id: 1, previous_owner_id: 5 }, { season: '2027', round: 2, roster_id: 1, owner_id: 7, previous_owner_id: 1 }];
  if (p.match(/matchups\/(\d+)/)) { const w = +p.match(/matchups\/(\d+)/)[1]; return names.map((_, i) => { const r = i + 1, pp = {}; rosterOf(r).slice(0, 10).forEach((id, k) => pp[id] = +(rnd(w * 31 + r * 7 + k + (prev ? 500 : 0)) * 25).toFixed(2)); return { roster_id: r, matchup_id: Math.ceil(r / 2), points: +(95 + rnd(w * 13 + r * (prev ? 5 : 3)) * 70 + (r % 4) * 6).toFixed(2), players_points: pp }; }); }
  if (u.hostname === 'api.fantasycalc.com') return [
    ...ids.map(id => ({ player: { name: players[id].full_name, sleeperId: id, position: players[id].position }, value: Math.round(base(id) * (1 + 0.06 * Math.sin(seed / 40 + +id))), trend30Day: Math.round((rnd(+id + seed / 200) - 0.5) * 900) })),
    ...['2027', '2028', '2029'].flatMap(y => [['1st', 6200], ['2nd', 2600], ['3rd', 1100], ['4th', 400]].map(([r, v]) => ({ player: { name: `${y} ${r}`, position: 'PICK' }, value: v })))];
  if (p.startsWith('/projections')) return ids.map(id => ({ player_id: id, stats: { pts_ppr: +(base(id) / 600 + rnd(+id * 3) * 6).toFixed(2) } }));
  if (p.includes('/trending/add')) return ids.slice(0, 60).map((id, i) => ({ player_id: id, count: Math.round(rnd(i + seed) * 9000) }));
  if (p.includes('/trending/drop')) return ids.slice(60, 120).map((id, i) => ({ player_id: id, count: Math.round(rnd(i * 2 + seed) * 6000) }));
  if (u.hostname === 'site.api.espn.com') return { articles: [3, 17, 44, 90, 121].map((k, i) => { const id = String(1000 + k); return { id: 'a' + i + '-' + Math.floor(seed / 24), headline: `${players[id].full_name} ${['practices in full, on track for Sunday', 'leaves practice with ankle injury', 'expected to see expanded role after trade', 'named starter going forward', 'listed as questionable'][i]}`, description: 'Sample headline for testing.', published: new Date(now - i * 5 * 3600e3).toISOString(), links: { web: { href: 'https://example.com/news/' + i } }, categories: [{ type: 'athlete', athleteId: players[id].espn_id }] }; }) };
  if (p.includes('/transactions/')) { const w = +p.split('/').pop(), a = 1 + (w * 5) % 12, b = 1 + (w * 7 + 3) % 12; if (a === b) return [];
    const t = w === 0 ? Date.UTC(2026, 6, 15) : Date.UTC(2026, 8, 12) + (w - 1) * 7 * 86400e3; const x = rosterOf(a)[w % 10], y = rosterOf(b)[(w + 4) % 10];
    return [{ transaction_id: 'tx' + w, type: 'trade', status: 'complete', status_updated: t, roster_ids: [a, b], adds: { [x]: a, [y]: b }, drops: { [x]: b, [y]: a },
      draft_picks: w % 3 ? [] : [{ season: '2027', round: 2, roster_id: b, owner_id: a, previous_owner_id: b }] },
      { transaction_id: 'wv' + w, type: w % 2 ? 'waiver' : 'free_agent', status: 'complete', status_updated: t + 3 * 3600e3, roster_ids: [b], adds: { [rosterOf(b)[18]]: b }, drops: null, settings: w % 2 ? { waiver_bid: w * 3 } : null, draft_picks: [] }]; }
  if (p.endsWith('/drafts')) return [{ draft_id: 'd1', status: 'complete', start_time: Date.UTC(2026, 5, 14), last_picked: Date.UTC(2026, 5, 20) }];
  if (p.match(/draft\/d1\/picks/)) return names.flatMap((_, i) => rosterOf(i + 1).map((id, k) => ({ player_id: id, roster_id: i + 1, pick_no: 1 + k * 12 + ((k % 2) ? 11 - i : i) })));
  return null;
}
