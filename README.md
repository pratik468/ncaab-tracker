# Live College Basketball Pace Tracker (standalone)

A single-page static web app — plain HTML/CSS/JS, no build step, no API keys.
It pulls NCAA men's Division I games from ESPN's public scoreboard/summary feeds
in the browser and shows, per live game: score/clock, live pace, projected final
total and margin vs the pregame and live DraftKings lines (via ESPN), edges,
pts/min needed to clear the total, margin/min needed to cover, last-3/5-minute
pace and margin from play-by-play, and an expandable box score. Star games to pin
them on top until they finish; live games sort by least time left; auto-refresh
every 5 seconds with a pause toggle; day navigation, search, live-only and
big-edge (4+) filters. A staleness guard flags a live line frozen on the pregame
number and hides its vs-live comparison until it moves.

Files: `index.html`, `styles.css`, `app.js`, `tests/run-tests.js`, this README.
The pregame projections page is separate (not in this app v1).

## Deploy option 1 — Netlify Drop (fastest, no Git)

1. Unzip `ncaab-tracker-app.zip` (or use the folder as-is).
2. Go to https://app.netlify.com/drop
3. Drag the **folder** (containing `index.html`) onto the page.
4. Netlify gives you a live URL like `https://random-name-123.netlify.app`.
   - No sign-in: the site stays up but you can't claim/rename it later and it
     may be removed after a period. Sign up free (email/GitHub) to claim it,
     rename it under Site settings → Change site name, and keep it permanently.
5. Bookmark the URL on your phone/Windows browser. Add to home screen for an
   app-like icon.

To update: drag the updated folder onto the same Drop page (or, if claimed,
Deploys → drag folder onto the deploy drop zone). The URL stays the same if you
deploy to the same site.

## Deploy option 2 — GitHub Pages (free, permanent, versioned)

1. Create a free account at https://github.com if you don't have one.
2. New repository, e.g. `ncaab-tracker`, set it **Public**, create it.
3. Upload the files: on the repo page, **Add file → Upload files**, drag in
   `index.html`, `styles.css`, `app.js` (and optionally `README.md`, `tests/`),
   then **Commit changes**.
4. Repo **Settings → Pages** → Source: **Deploy from a branch** → Branch:
   `main`, folder `/ (root)` → **Save**.
5. After a minute your site is live at
   `https://<your-username>.github.io/ncaab-tracker/`.
6. Bookmark it / add to home screen.

To update: edit or re-upload the changed file in the repo (Add file → Upload
files overwrites), commit, and Pages redeploys automatically in ~1 minute.
Hard-refresh (Ctrl+Shift+R) if you see the old version.

## Other hosts (same folder, no changes)

- **Vercel**: https://vercel.com/new → drag/import the folder → Deploy.
- **Cloudflare Pages**: dashboard → Workers & Pages → Create → Pages →
  Upload assets → drag the folder → Deploy.
- **Just locally**: double-click `index.html`. It works from `file://` because
  ESPN allows cross-origin reads (see CORS below); starring uses localStorage,
  which some browsers restrict on `file://` — if stars don't stick, host it.

## CORS / proxy

Verified 2026-12-31: ESPN's `site.api.espn.com` scoreboard and summary
endpoints return `Access-Control-Allow-Origin: *`, so the browser can fetch
them directly from any origin — **no proxy needed**. Every request carries a
cache-busting parameter because ESPN's CDN otherwise caches odds for up to
15 minutes.

If ESPN ever tightens CORS, set `PROXY_PREFIX` at the top of `app.js` to a
proxy that accepts the target URL appended URL-encoded. Free option — a
Cloudflare Worker (free tier is plenty):

```js
export default {
  async fetch(request) {
    const url = new URL(request.url).searchParams.get('url');
    if (!url || !url.startsWith('https://site.api.espn.com/'))
      return new Response('bad url', { status: 400 });
    const res = await fetch(url);
    const headers = new Headers(res.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Cache-Control', 'no-store');
    return new Response(res.body, { status: res.status, headers });
  }
};
```

Deploy it at https://workers.cloudflare.com (Create Worker → paste → Deploy),
then set `const PROXY_PREFIX = 'https://<your-worker>.workers.dev/?url=';`
in `app.js` and redeploy the site.

## Method notes & limitations

- Possessions = FGA + 0.44×FTA − offensive rebounds + turnovers; pace per 40.
- Projected total blends the live scoring rate toward the pregame line early.
- Projected margin banks the current margin, prorates the pregame spread's
  implied margin over the minutes left, plus a heavily regressed share of the
  margin's deviation from expectation — it tracks live spreads rather than
  extrapolating runs.
- Recent pace/margin classify ESPN play-by-play (shot attempts, free throws,
  offensive rebounds, turnovers) over the last 3 and 5 game-minutes.
- Pregame line: ESPN pickcenter / first-seen scoreboard line (remembered in
  localStorage before tip). Live line: DraftKings live odds via ESPN.
- ESPN's feed is unofficial and can change or throttle without notice.
  Lines are for comparison only — verify at your own book. Bet responsibly.

## Tests

```
node --check app.js
node tests/run-tests.js [optional path to a saved ESPN scoreboard JSON]
```
