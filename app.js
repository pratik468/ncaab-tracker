'use strict';
/* Live College Basketball Pace Tracker — standalone static app.
   Data: ESPN public scoreboard + summary feeds (no key required).
   CORS: ESPN sends Access-Control-Allow-Origin: * (verified 2026-12-31),
   so no proxy is needed. If that ever changes, set PROXY_PREFIX to a
   CORS proxy that takes the target URL appended (URL-encoded or raw,
   per your proxy) — see README for a free Cloudflare Worker snippet. */
const PROXY_PREFIX = ''; // e.g. 'https://your-worker.workers.dev/?url='
const API = 'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball';
const CORE_API = 'https://sports.core.api.espn.com/v2/sports/basketball/leagues/mens-college-basketball';
const REFRESH_MS = 5000;
const LEAGUE_PACE = 68;

function apiUrl(path) {
  const base = path.startsWith('http') ? path : API + path;
  const url = base + (base.includes('?') ? '&' : '?') + '_=' + Date.now(); // cache-bust: ESPN CDN caches odds up to 15 min
  return PROXY_PREFIX ? PROXY_PREFIX + encodeURIComponent(url) : url;
}
async function fetchJson(path) {
  const r = await fetch(apiUrl(path));
  if (!r.ok) throw new Error('ESPN ' + r.status);
  return r.json();
}

/* ---------- pure helpers (unit-tested in tests/) ---------- */
function possessions(fga, fta, orb, tov) { return fga + 0.44 * fta - orb + tov; }
function clockToSeconds(displayClock) {
  if (!displayClock) return 0;
  const p = String(displayClock).split(':').map(Number);
  return p.length === 2 ? p[0] * 60 + p[1] : (p[0] || 0);
}
/* minutes elapsed / remaining in a 40-min game (OT periods are 5 min) */
function gameMinutes(period, displayClock) {
  const clockMin = clockToSeconds(displayClock) / 60;
  let elapsed, remaining;
  if (period <= 1) { elapsed = 20 - clockMin; remaining = 20 + clockMin; }
  else if (period === 2) { elapsed = 40 - clockMin; remaining = clockMin; }
  else { elapsed = 40 + 5 * (period - 3) + (5 - clockMin); remaining = clockMin; }
  return { elapsed: Math.max(0, elapsed), remaining: Math.max(0, remaining) };
}
function playElapsed(period, displayClock) { return gameMinutes(period, displayClock).elapsed; }

/* Classify a play-by-play entry for recent-window pace. */
function classifyPlay(play) {
  const t = ((play.type && play.type.text) || '') + ' ' + (play.text || '');
  const s = t.toLowerCase();
  if (/free throw/.test(s)) return 'fta';
  if (/offensive rebound/.test(s)) return 'orb';
  if (/turnover|shot clock violation|traveling|offensive foul|charge/.test(s) && !/defensive/.test(s)) return 'tov';
  if (/rebound|foul|timeout|jump ball|substitution|end of|start of|block|steal|held ball|technical/.test(s)) return null;
  if (/shot|layup|dunk|jumper|three point|3-point|hook|tip shot|bank|floater|alley/.test(s)) return 'fga';
  if (play.scoringPlay) return 'fga';
  return null;
}

/* Recent-window stats from play-by-play.
   plays: ESPN summary plays (chronological). teamId: home/away ids. */
function recentWindow(plays, nowElapsed, windowMin, homeId, awayId, curHome, curAway) {
  const cutoff = nowElapsed - windowMin;
  const agg = {}; agg[homeId] = { fga: 0, fta: 0, orb: 0, tov: 0 }; agg[awayId] = { fga: 0, fta: 0, orb: 0, tov: 0 };
  let startHome = 0, startAway = 0, seen = false;
  for (const p of plays) {
    const e = playElapsed(p.period && p.period.number, p.clock && p.clock.displayValue);
    if (e <= cutoff) { if (typeof p.homeScore === 'number') { startHome = p.homeScore; startAway = p.awayScore; seen = true; } continue; }
    const kind = classifyPlay(p);
    const tid = p.team && String(p.team.id);
    if (kind && agg[tid]) agg[tid][kind]++;
  }
  if (!seen) { startHome = 0; startAway = 0; }
  const possH = possessions(agg[homeId].fga, agg[homeId].fta, agg[homeId].orb, agg[homeId].tov);
  const possA = possessions(agg[awayId].fga, agg[awayId].fta, agg[awayId].orb, agg[awayId].tov);
  const avgPoss = (possH + possA) / 2;
  const actualWindow = Math.min(windowMin, nowElapsed) || windowMin;
  return {
    pace: actualWindow > 0 ? avgPoss / actualWindow * 40 : 0,
    poss: avgPoss,
    pts: (curHome - startHome) + (curAway - startAway),
    marginDelta: (curHome - startHome) - (curAway - startAway),
    windowMin: actualWindow
  };
}

/* Projections. preTotal/preSpreadHome may be null. */
function projectTotal(curTotal, elapsed, remaining, pace, preTotal) {
  if (remaining <= 0) return curTotal;
  const liveRate = elapsed > 0 ? curTotal / elapsed : (preTotal ? preTotal / 40 : 3.6);
  const paceRate = pace > 0 && elapsed > 0 ? liveRate * (pace / Math.max(1, pace)) : liveRate; // pace already in liveRate
  const preRate = preTotal ? preTotal / 40 : liveRate;
  const w = Math.min(0.85, elapsed / 40 + 0.15); // trust live scoring more as game goes on
  const rate = w * paceRate + (1 - w) * preRate;
  return curTotal + rate * remaining;
}
function projectMargin(curMargin, elapsed, remaining, preSpreadHome) {
  if (remaining <= 0) return curMargin;
  const implied = preSpreadHome == null ? 0 : -preSpreadHome; // expected final home margin
  const expectedNow = implied * Math.min(1, elapsed / 40);
  const deviation = curMargin - expectedNow;
  return curMargin + implied * (remaining / 40) + 0.10 * deviation * (remaining / 40);
}
/* Staleness guard, same conditions as the hosted tracker. */
function isStale(liveVal, preVal, otherLive, otherPre, projection, elapsed) {
  if (liveVal == null || preVal == null || otherLive == null || otherPre == null) return false;
  return elapsed >= 10 && liveVal === preVal &&
    Math.abs(otherLive - otherPre) >= 4 && Math.abs(projection - liveVal) >= 7;
}

/* ---------- ESPN payload parsing ---------- */
function parseOddsEntry(o) {
  if (!o) return null;
  const spread = typeof o.spread === 'number' ? o.spread : null; // home spread
  const total = typeof o.overUnder === 'number' ? o.overUnder : null;
  if (spread == null && total == null) return null;
  const price = (side, key) => {
    const v = side && side[key];
    return v == null ? null : v;
  };
  return {
    provider: (o.provider && o.provider.name) || '',
    spread, total,
    homeSpreadPrice: price(o.homeTeamOdds, 'spreadOdds'),
    awaySpreadPrice: price(o.awayTeamOdds, 'spreadOdds'),
    overPrice: o.overOdds != null ? o.overOdds : null,
    underPrice: o.underOdds != null ? o.underOdds : null
  };
}
function parseScoreboard(data) {
  return (data.events || []).map(ev => {
    const comp = (ev.competitions || [])[0] || {};
    const home = (comp.competitors || []).find(c => c.homeAway === 'home') || {};
    const away = (comp.competitors || []).find(c => c.homeAway === 'away') || {};
    const st = ev.status || {};
    return {
      id: String(ev.id), date: ev.date, neutral: !!comp.neutralSite,
      venue: comp.venue && comp.venue.fullName,
      state: (st.type && st.type.state) || 'pre', // pre | in | post
      completed: !!(st.type && st.type.completed),
      period: st.period || 0, clock: st.displayClock || '',
      detail: (st.type && st.type.shortDetail) || '',
      home: teamOf(home), away: teamOf(away),
      odds: parseOddsEntry((comp.odds || [])[0])
    };
  });
}
function teamOf(c) {
  const t = c.team || {};
  return {
    id: String(t.id || ''), name: t.displayName || t.name || 'TBD',
    abbr: t.abbreviation || '', score: Number(c.score || 0),
    record: (c.records && c.records[0] && c.records[0].summary) || ''
  };
}
function parseBoxTeam(stats) {
  const get = names => {
    for (const s of stats || []) {
      if (names.includes(s.name)) return s.displayValue;
    }
    return null;
  };
  const madeAtt = v => { const m = /(\d+)\s*-\s*(\d+)/.exec(v || ''); return m ? { made: +m[1], att: +m[2] } : { made: 0, att: 0 }; };
  const fg = madeAtt(get(['fieldGoalsMade-fieldGoalsAttempted', 'fieldGoalsAttempted']));
  const ft = madeAtt(get(['freeThrowsMade-freeThrowsAttempted', 'freeThrowsAttempted']));
  const num = names => { const v = get(names); return v == null ? 0 : Number(v) || 0; };
  return {
    fgm: fg.made, fga: fg.att, ftm: ft.made, fta: ft.att,
    orb: num(['offensiveRebounds']), drb: num(['defensiveRebounds']),
    trb: num(['totalRebounds']), ast: num(['assists']),
    tov: num(['turnovers', 'totalTurnovers']), stl: num(['steals']), blk: num(['blocks'])
  };
}
function parseSummary(data, homeId, awayId) {
  const out = { box: {}, plays: data.plays || [], pre: null, live: null };
  const teams = (data.boxscore && data.boxscore.teams) || [];
  for (const t of teams) out.box[String(t.team && t.team.id)] = parseBoxTeam(t.statistics);
  for (const o of data.pickcenter || []) {
    const parsed = parseOddsEntry(o);
    if (!parsed) continue;
    if (/live/i.test(parsed.provider)) out.live = parsed;
    else if (!out.pre) out.pre = parsed;
  }
  return out;
}

/* Core odds feed: items include 'DraftKings' (pregame/close) and
   'DraftKings - Live Odds' (in-play). The summary pickcenter only carries
   the pregame entry, so live lines must come from here. */
function parseCoreOdds(data) {
  const out = { pre: null, live: null };
  for (const o of (data && data.items) || []) {
    const parsed = parseOddsEntry(o);
    if (!parsed) continue;
    if (/live/i.test(parsed.provider)) out.live = parsed;
    else if (!out.pre) out.pre = parsed;
  }
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { possessions, gameMinutes, classifyPlay, recentWindow, projectTotal, projectMargin, isStale, parseScoreboard, parseSummary, parseBoxTeam, parseCoreOdds };
}

/* ---------- browser app ---------- */
if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  };
  let selected = new Date(); selected.setHours(12, 0, 0, 0);
  let games = [], summaries = {}, paused = false, timer = null, loading = false;
  let stars = new Set(store.get('trackerStars', []));
  let preLines = store.get('trackerPreLines', {}); // eventId -> {spread,total} first seen pregame
  let expanded = new Set();
  const liveChangedAt = {}; // eventId -> {spread:{v,t}, total:{v,t}}

  const fmt = (v, d = 1) => v == null || isNaN(v) ? '—' : Number(v).toFixed(d);
  const sgn = v => v == null || isNaN(v) ? '—' : (v > 0 ? '+' : '') + fmt(v);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const dateParam = d => d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const isToday = () => dateParam(selected) === dateParam(new Date());

  function trackLiveChange(id, live) {
    if (!live) return;
    const rec = liveChangedAt[id] || (liveChangedAt[id] = {});
    for (const k of ['spread', 'total']) {
      if (live[k] == null) continue;
      if (!rec[k] || rec[k].v !== live[k]) rec[k] = { v: live[k], t: Date.now() };
    }
  }
  function ago(t) {
    const s = Math.round((Date.now() - t) / 1000);
    return s < 60 ? s + 's ago' : Math.round(s / 60) + 'm ago';
  }

  async function load() {
    if (loading) return; loading = true;
    try {
      const data = await fetchJson('/scoreboard?dates=' + dateParam(selected) + '&groups=50&limit=500');
      games = parseScoreboard(data);
      // remember pregame lines before tip so live comparison survives ESPN dropping them
      let dirty = false;
      for (const g of games) {
        if (g.state === 'pre' && g.odds && !preLines[g.id]) { preLines[g.id] = { spread: g.odds.spread, total: g.odds.total }; dirty = true; }
      }
      if (dirty) store.set('trackerPreLines', preLines);
      // summaries for live games (box score, plays, pickcenter) and finals not yet loaded
      const need = games.filter(g => g.state === 'in' || (g.completed && !summaries[g.id]));
      await Promise.all(need.map(async g => {
        try { summaries[g.id] = parseSummary(await fetchJson('/summary?event=' + g.id), g.home.id, g.away.id); }
        catch (e) { /* keep previous summary */ }
        if (g.state === 'in') {
          try {
            const core = parseCoreOdds(await fetchJson(CORE_API + '/events/' + g.id + '/competitions/' + g.id + '/odds'));
            summaries[g.id] = summaries[g.id] || { box: {}, plays: [], pre: null, live: null };
            if (core.live) summaries[g.id].live = core.live;
            if (core.pre && !summaries[g.id].pre) summaries[g.id].pre = core.pre;
          } catch (e) { /* live line unavailable this refresh */ }
        }
      }));
      // auto-unstar finished games
      let starDirty = false;
      for (const g of games) if (g.completed && stars.has(g.id)) { stars.delete(g.id); starDirty = true; }
      if (starDirty) store.set('trackerStars', [...stars]);
      $('status').textContent = games.length + ' games · live lines ' + games.filter(g=>g.state==='in'&&summaries[g.id]&&summaries[g.id].live).length + '/' + games.filter(g=>g.state==='in').length + ' · v12 · updated ' + new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) +
        (isToday() && !paused ? ' · auto-refresh 5s' : '');
      render();
    } catch (e) {
      $('status').textContent = 'Could not load ESPN feed (' + e.message + '). Retrying… If this persists, see README (proxy).';
    } finally { loading = false; }
  }

  function linesFor(g) {
    const sum = summaries[g.id] || {};
    let pre = sum.pre || (preLines[g.id] ? { spread: preLines[g.id].spread, total: preLines[g.id].total } : null);
    if (!pre && g.state === 'pre') pre = g.odds;
    let live = sum.live || null;
    if (!live && g.state === 'in' && g.odds) live = g.odds; // scoreboard odds in-play = live line
    if (live) trackLiveChange(g.id, live);
    return { pre, live };
  }

  function analyse(g) {
    const { pre, live } = linesFor(g);
    const sum = summaries[g.id];
    const mins = gameMinutes(g.period, g.clock);
    const curTotal = g.home.score + g.away.score;
    const curMargin = g.home.score - g.away.score;
    let pace = null, boxH = null, boxA = null, recent3 = null, recent5 = null;
    if (sum && sum.box[g.home.id] && sum.box[g.away.id] && mins.elapsed > 0) {
      boxH = sum.box[g.home.id]; boxA = sum.box[g.away.id];
      const poss = (possessions(boxH.fga, boxH.fta, boxH.orb, boxH.tov) + possessions(boxA.fga, boxA.fta, boxA.orb, boxA.tov)) / 2;
      pace = poss / mins.elapsed * 40;
      if (sum.plays.length) {
        recent3 = recentWindow(sum.plays, mins.elapsed, 3, g.home.id, g.away.id, g.home.score, g.away.score);
        recent5 = recentWindow(sum.plays, mins.elapsed, 5, g.home.id, g.away.id, g.home.score, g.away.score);
      }
    }
    const projTotal = g.completed ? curTotal : projectTotal(curTotal, mins.elapsed, mins.remaining, pace || LEAGUE_PACE, pre && pre.total);
    const projMargin = g.completed ? curMargin : projectMargin(curMargin, mins.elapsed, mins.remaining, pre && pre.spread);
    const staleTotal = live && pre && isStale(live.total, pre.total, live.spread, pre.spread, projTotal, mins.elapsed);
    const staleSpread = live && pre && isStale(live.spread, pre.spread, live.total, pre.total, -projMargin, mins.elapsed);
    const edge = (proj, line) => line == null ? null : proj - line;
    return {
      pre, live, mins, curTotal, curMargin, pace, boxH, boxA, recent3, recent5,
      projTotal, projMargin, staleTotal, staleSpread,
      edgeTotalPre: edge(projTotal, pre && pre.total),
      edgeTotalLive: staleTotal ? null : edge(projTotal, live && live.total),
      edgeSpreadPre: pre && pre.spread != null ? projMargin + pre.spread : null,
      edgeSpreadLive: staleSpread || !live || live.spread == null ? null : projMargin + live.spread
    };
  }
  const maxEdge = a => Math.max(...[a.edgeTotalPre, a.edgeTotalLive, a.edgeSpreadPre, a.edgeSpreadLive].filter(v => v != null).map(Math.abs), 0);

  function tile(label, value, edge, extra, sub) {
    const cls = edge == null ? '' : edge >= 0 ? ' pos' : ' neg';
    return '<div class="tile' + (extra ? ' ' + extra : '') + '"><div class="tile-lbl">' + label + '</div><div class="tile-val' + cls + '">' + value + '</div>' +
      (sub ? '<div class="tile-sub">' + sub + '</div>' : '') + '</div>';
  }
  function trendLabel(edge) { return edge == null || edge === 0 ? '' : edge < 0 ? 'trending under' : 'trending over'; }
  // trending: projection vs live total (fallback pregame). Under = neon, over = pink.
  function trendClass(edge) { if (edge == null || edge === 0) return ''; if (edge < -9) return 'flash-under-strong'; if (edge > 9) return 'flash-over-strong'; return edge < 0 ? 'flash-under' : 'flash-over'; }
  function edgeCell(v) {
    if (v == null) return '<td>—</td>';
    return '<td class="' + (v >= 0 ? 'pos' : 'neg') + '">' + sgn(v) + '</td>';
  }
  function recentRows(g, a) {
    if (!a.recent3) return '';
    const calc = r => {
      const projT = a.curTotal + (r.windowMin > 0 ? r.pts / r.windowMin : 0) * a.mins.remaining * 0.6 +
        (a.pre && a.pre.total ? a.pre.total / 40 : 3.6) * a.mins.remaining * 0.4;
      const projM = a.curMargin + (r.windowMin > 0 ? r.marginDelta / r.windowMin : 0) * a.mins.remaining * 0.25 +
        (a.pre && a.pre.spread != null ? -a.pre.spread : 0) * (a.mins.remaining / 40) * 0.75;
      return { projT, projM,
        eTpre: a.pre && a.pre.total != null ? projT - a.pre.total : null,
        eTlive: a.live && !a.staleTotal && a.live.total != null ? projT - a.live.total : null,
        eSpre: a.pre && a.pre.spread != null ? projM + a.pre.spread : null,
        eSlive: a.live && !a.staleSpread && a.live.spread != null ? projM + a.live.spread : null };
    };
    const block = (label, r) => {
      if (!r) return '';
      const c = calc(r);
      return '<div class="lbl" style="margin-top:10px">' + label + ' · pace ' + fmt(r.pace) + ' · ' + r.pts + ' pts · margin Δ ' + sgn(r.marginDelta) + '</div>' +
        '<div class="tiles">' +
        tile('Proj total', fmt(c.projT), null, trendClass(c.eTlive != null ? c.eTlive : c.eTpre), trendLabel(c.eTlive != null ? c.eTlive : c.eTpre)) + tile('Vs pregame', sgn(c.eTpre), c.eTpre) + tile('Vs live line', sgn(c.eTlive), c.eTlive) +
        tile('Proj margin', sgn(c.projM)) + tile('Spread vs pre', sgn(c.eSpre), c.eSpre) + tile('Spread vs live', sgn(c.eSlive), c.eSlive) +
        '</div>';
    };
    return block('Last 3 min', a.recent3) + block('Last 5 min', a.recent5) +
      '<div class="meta">3 minutes is only ~5 possessions — it swings; the 5-minute window is steadier.</div>';
  }
  function boxHtml(g, a) {
    if (!a.boxH) return '';
    const row = (label, h, aw) => '<tr><td>' + label + '</td><td>' + aw + '</td><td>' + h + '</td></tr>';
    const poss = b => fmt(possessions(b.fga, b.fta, b.orb, b.tov));
    return '<details ' + (expanded.has(g.id) ? 'open' : '') + ' data-box="' + g.id + '"><summary>Box score</summary>' +
      '<table><tr><th></th><th>' + esc(g.away.abbr) + '</th><th>' + esc(g.home.abbr) + '</th></tr>' +
      row('FG', a.boxA.fgm + '-' + a.boxA.fga, a.boxH.fgm + '-' + a.boxH.fga) +
      row('FT', a.boxA.ftm + '-' + a.boxA.fta, a.boxH.ftm + '-' + a.boxH.fta) +
      row('Off reb', a.boxA.orb, a.boxH.orb) + row('Turnovers', a.boxA.tov, a.boxH.tov) +
      row('Possessions', poss(a.boxA), poss(a.boxH)) +
      row('Reb / Ast', a.boxA.trb + ' / ' + a.boxA.ast, a.boxH.trb + ' / ' + a.boxH.ast) +
      '</table></details>';
  }

  function card(g) {
    const a = analyse(g);
    const on = stars.has(g.id);
    const tip = new Date(g.date).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const head = g.state === 'pre' ? tip + (g.neutral ? ' · neutral site' : '') + (g.venue ? ' · ' + esc(g.venue) : '')
      : g.completed ? 'Final' : esc(g.detail || ('Q' + g.period + ' ' + g.clock));
    const price = v => v == null ? '' : ' (' + (v > 0 ? '+' : '') + v + ')';
    const lineStr = (label, l, stale) => l ? '<div class="lines"><span class="muted">' + label + ':</span> ' +
      esc(g.home.abbr) + ' ' + sgn(l.spread) + price(l.homeSpreadPrice) + ' · O/U ' + fmt(l.total) +
      (stale ? ' <span class="stale">stale?</span>' : '') + '</div>' : '';
    let body = '';
    if (g.state === 'pre') {
      body = lineStr('Pregame (DraftKings)', a.pre, false) +
        '<div class="meta">Records: ' + esc(g.away.abbr) + ' ' + esc(g.away.record) + ' · ' + esc(g.home.abbr) + ' ' + esc(g.home.record) + '</div>';
    } else {
      const targetTotal = (a.live && !a.staleTotal && a.live.total != null) ? a.live.total : (a.pre && a.pre.total);
      const targetSpread = (a.live && !a.staleSpread && a.live.spread != null) ? a.live.spread : (a.pre && a.pre.spread);
      const ptsPerMin = !g.completed && a.mins.remaining > 0 && targetTotal != null ? (targetTotal - a.curTotal) / a.mins.remaining : null;
      const marginPerMin = !g.completed && a.mins.remaining > 0 && targetSpread != null ? (-targetSpread - a.curMargin) / a.mins.remaining : null;
      const changed = liveChangedAt[g.id];
      body =
        '<div class="score">' + esc(g.away.abbr) + ' ' + g.away.score + ' – ' + g.home.score + ' ' + esc(g.home.abbr) + '</div>' +
        lineStr('Pregame', a.pre, false) +
        (a.live ? lineStr('Live (DraftKings)', a.live, a.staleTotal || a.staleSpread) +
          (changed && changed.total ? '<div class="meta">Live total last moved ' + ago(changed.total.t) + '.</div>' : '')
          : '<div class="lines muted">No live line posted.</div>') +
        (a.staleTotal || a.staleSpread ? '<div class="meta stale">Live ' + (a.staleTotal ? 'total' : 'spread') +
          ' looks frozen on the pregame number — vs-live comparison hidden until it moves.</div>' : '') +
        '<div class="tiles">' +
        tile('Live pace', fmt(a.pace)) + tile('League avg pace', String(LEAGUE_PACE)) + tile('Pace vs league', sgn(a.pace == null ? null : a.pace - LEAGUE_PACE), a.pace == null ? null : a.pace - LEAGUE_PACE) +
        tile(g.completed ? 'Final total' : 'Projected total', fmt(a.projTotal), null, g.completed ? '' : trendClass(a.edgeTotalLive != null ? a.edgeTotalLive : a.edgeTotalPre), g.completed ? '' : trendLabel(a.edgeTotalLive != null ? a.edgeTotalLive : a.edgeTotalPre)) + tile('Vs pregame', sgn(a.edgeTotalPre), a.edgeTotalPre) + tile('Vs live line', sgn(a.edgeTotalLive), a.edgeTotalLive) +
        tile('Projected margin', sgn(a.projMargin)) + tile('Spread vs pre', sgn(a.edgeSpreadPre), a.edgeSpreadPre) + tile('Spread vs live', sgn(a.edgeSpreadLive), a.edgeSpreadLive) +
        '</div>' +
        '<div class="meta">Live pace <b>' + fmt(a.pace) + '</b> (league ~' + LEAGUE_PACE + ') · ' +
        fmt(a.mins.elapsed) + ' min played, ' + fmt(a.mins.remaining) + ' left' +
        (ptsPerMin != null ? '<br>Scoring ' + fmt(a.mins.elapsed > 0 ? a.curTotal / a.mins.elapsed : 0, 2) + ' pts/min; needs ' + fmt(ptsPerMin, 2) + ' pts/min to clear ' + fmt(targetTotal) : '') +
        (marginPerMin != null ? '<br>Margin rate ' + sgn(a.mins.elapsed > 0 ? a.curMargin / a.mins.elapsed : 0) + '/min; needs ' + sgn(marginPerMin) + ' margin/min to cover ' + sgn(targetSpread) : '') +
        '</div>' + (g.completed ? '' : recentRows(g, a)) + boxHtml(g, a);
    }
    return '<div class="card' + (on ? ' starred' : '') + (g.state === 'in' ? ' live' : '') + '" data-id="' + g.id + '">' +
      '<div class="top"><div><div class="match">' + esc(g.away.name) + ' at ' + esc(g.home.name) + '</div>' +
      '<div class="tip">' + head + '</div></div>' +
      (g.completed ? '' : '<button class="star" data-star="' + g.id + '" aria-label="Star game">' + (on ? '★' : '☆') + '</button>') +
      '</div>' + body + '</div>';
  }

  function render() {
    $('dateLabel').textContent = selected.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    const q = $('search').value.toLowerCase();
    const liveOnly = $('liveOnly').checked, big = $('bigEdges').checked;
    let list = games.filter(g =>
      (g.away.name + ' ' + g.home.name).toLowerCase().includes(q) &&
      (!liveOnly || g.state === 'in' || stars.has(g.id)) &&
      (!big || stars.has(g.id) || (g.state === 'in' && maxEdge(analyse(g)) >= 4)));
    const rank = g => stars.has(g.id) ? 0 : g.state === 'in' ? 1 : g.state === 'pre' ? 2 : 3;
    list.sort((x, y) => {
      if (rank(x) !== rank(y)) return rank(x) - rank(y);
      if (x.state === 'in' && y.state === 'in')
        return gameMinutes(x.period, x.clock).remaining - gameMinutes(y.period, y.clock).remaining;
      return new Date(x.date) - new Date(y.date);
    });
    let html = '', lastSection = '';
    for (const g of list) {
      const section = stars.has(g.id) ? '★ Starred' : g.state === 'in' ? 'Live now' : g.state === 'pre' ? 'Upcoming' : 'Final';
      if (section !== lastSection) { html += '<div class="section">' + section + '</div>'; lastSection = section; }
      html += card(g);
    }
    $('grid').innerHTML = html || '<p>No games match.</p>';
  }

  $('grid').addEventListener('click', e => {
    const btn = e.target.closest('[data-star]');
    if (!btn) return;
    const id = btn.dataset.star;
    stars.has(id) ? stars.delete(id) : stars.add(id);
    store.set('trackerStars', [...stars]);
    render();
  });
  $('grid').addEventListener('toggle', e => {
    const d = e.target.closest && e.target.closest('[data-box]');
    if (d) d.open ? expanded.add(d.dataset.box) : expanded.delete(d.dataset.box);
  }, true);
  const shiftDay = n => { selected.setDate(selected.getDate() + n); summaries = {}; load(); restartTimer(); };
  $('prevDay').onclick = () => shiftDay(-1);
  $('nextDay').onclick = () => shiftDay(1);
  $('todayBtn').onclick = () => { selected = new Date(); selected.setHours(12, 0, 0, 0); summaries = {}; load(); restartTimer(); };
  $('search').oninput = render;
  $('liveOnly').onchange = render;
  $('bigEdges').onchange = render;
  $('pauseBtn').onclick = () => {
    paused = !paused;
    $('pauseBtn').textContent = paused ? '▶ Resume refresh' : '⏸ Pause refresh';
    restartTimer();
  };
  function restartTimer() {
    clearInterval(timer);
    if (!paused && isToday()) timer = setInterval(load, REFRESH_MS);
  }
  load(); restartTimer();
}
