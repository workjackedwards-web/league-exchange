# League Stock Exchange

A live "stock market" for a Sleeper dynasty league. Every roster is a ticker priced from dynasty trade value, scoring, all-play record, projections, draft picks and age. A GitHub job re-prices the league every hour and saves the history, news and trades, so everyone who opens the link sees the same numbers.

## Setup (about 15 minutes, free)

1. **Create the repo.** On github.com, click **New repository**, name it `league-exchange`, set it to **Public** (scheduled jobs are unlimited and free on public repos), and create it.
2. **Upload the files.** On the new repo page click **uploading an existing file**, drag in everything from this folder (including the `.github` folder; if your browser hides it, use GitHub Desktop or upload `.github/workflows/update.yml` by creating that path with **Add file → Create new file**). Commit.
3. **Set your league.** Open `config.js` on GitHub, click the pencil, replace `PASTE_YOUR_LEAGUE_ID` with your league ID, and commit. That commit starts the first update automatically.
4. **Allow the job to save data.** Settings → Actions → General → Workflow permissions → **Read and write permissions** → Save. If the first run failed before you did this, go to the **Actions** tab → **Update prices** → **Run workflow**.
5. **Turn on the website.** Settings → Pages → Source: **Deploy from a branch**, Branch: **main**, folder **/ (root)** → Save. A minute later the site is live at `https://<your-username>.github.io/league-exchange/`.

Share that link with the league. Only you (the repo owner) can change anything.

## Running it

- **Updates:** hourly, all year. GitHub sometimes starts scheduled jobs a few minutes late, and pauses schedules on repos with no activity for 60 days; the job's own hourly commits count as activity.
- **Tuning:** open the site with `?tune` at the end of the link. Drag the weights, then copy the settings line into `config.js` on GitHub and commit. Prices update for everyone within a couple of minutes. The sliders on their own change only your screen.
- **Manual update:** Actions tab → Update prices → Run workflow.
- **History:** on its first run the job rebuilds one price per day (plus one right after each scored week) back to your startup draft. It replays every trade and waiver move to recover each roster as it was on that day, and uses that week's real Sleeper projections, scores and all-play record. Player trade values from those days aren't published anywhere, so they're estimated: each player starts at the value of his startup draft slot and drifts to today's value. These points are dashed on the chart. Live hourly prices are solid. To redo the rebuild, raise `REBUILD_V` in `scripts/snapshot.mjs`.

## Files

- `config.js`: league ID and weights (the only file you normally edit)
- `model.js`: pricing and Buy/Hold/Sell logic, shared by the job and the site
- `scripts/snapshot.mjs`: the hourly job
- `data/`: written by the job; don't edit
- `tests/mock.mjs`: fake data for testing offline (`MOCK=1 FORCE=1 node scripts/snapshot.mjs`)

## Data sources

Sleeper API (league, rosters, scores, transactions, injuries, trending adds/drops, projections), FantasyCalc (dynasty trade values), ESPN's public NFL news feed (headlines). The projections and ESPN feeds are unofficial and may change; if one fails, that factor drops out and the status dots at the top turn red.
