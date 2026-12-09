// ─────────────────────────────────────────────────────────────
//  League Stock Exchange — settings. This is the only file you
//  normally edit. Change it on GitHub, click "Commit changes",
//  and the next scheduled update re-prices every team.
// ─────────────────────────────────────────────────────────────
export default {
  // The long number in your Sleeper URL: sleeper.com/leagues/<THIS>/...
  LEAGUE_ID: 'PASTE_YOUR_LEAGUE_ID',

  // Factor weights. Any numbers work; they are relative to each other.
  // The model switches sets automatically by the NFL calendar.
  WEIGHTS: {
    in:  { value: 35, prod: 20, allplay: 10, proj: 15, picks: 10, youth: 10 },   // regular season + playoffs
    off: { value: 55, prod: 10, allplay: 5,  proj: 0,  picks: 20, youth: 10 },   // offseason
  },

  // Weights for the "long-term price target" (pure dynasty view).
  TARGET_WEIGHTS: { value: 60, prod: 0, allplay: 0, proj: 0, picks: 25, youth: 15 },

  // Seasons of scoring history to rebuild. The league started with the June 2026
  // startup draft, so 1 = this season only. Raise it in future years if you ever reset.
  BACKFILL_SEASONS: 1,

  // A rostered player added by at least this many Sleeper users in 24h becomes a news item.
  TREND_ALERT: 5000,
};
