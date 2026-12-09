// ─────────────────────────────────────────────────────────────
//  League Stock Exchange — settings. This is the only file you
//  normally edit. Change it on GitHub, click "Commit changes",
//  and the job re-prices every team right away.
// ─────────────────────────────────────────────────────────────
//
//  Price = SCALE × (team value ÷ league-average value) × (1 + adjustment)
//    • team value = dynasty trade value of the roster (best lineup full, bench at BENCH_WEIGHT)
//    • adjustment = blend of the other factors, limited to ±cap %
//
export default {
  // The long number in your Sleeper URL: sleeper.com/leagues/<THIS>/...
  LEAGUE_ID: '1372064672332677120',

  // What a league-average team is priced at. Cosmetic: changes no ranking or % move.
  SCALE: 100,

  // How much bench players count toward team value (1 = same as starters).
  BENCH_WEIGHT: 0.5,

  // The adjustment. cap = most it can move a price (percent). The other numbers
  // are the mix, relative to each other. Switches automatically by NFL calendar.
  ADJUST: {
    in:  { cap: 20, prod: 30, allplay: 20, proj: 25, picks: 15, youth: 10 },   // regular season + playoffs
    off: { cap: 10, prod: 10, allplay: 5,  proj: 0,  picks: 55, youth: 30 },   // offseason
  },

  // "Long-term price target": same roster value, adjusted only for picks and age.
  TARGET: { cap: 15, prod: 0, allplay: 0, proj: 0, picks: 60, youth: 40 },

  // A rostered player in Sleeper's top trending adds with at least this many adds becomes a news item.
  TREND_ALERT: 5000,
};
