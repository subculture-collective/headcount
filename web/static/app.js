import {
  api, n, q, pct, time, dateTime, esc, dur, el, niceTicks, compact, nearest, tipRow, showTooltip, hideTooltip, svgX,
  reducedMotion, prepareMinutes, dec, navigate,
} from './kit.js';
import { renderEngagementMap, renderPeriodicity, renderSynchrony, renderAccountAges, renderChannelHistory, sparkline } from './viz.js';

const app = document.getElementById('app');

const COMPONENTS = {
  periodic_spikes: ['Periodic spikes', 'Viewer spikes that repeat at a fixed interval and return to the same baseline'],
  synchronized_spikes: ['Synchronized spikes', 'Viewer spikes that start in the same minutes as another channel’s, under a heuristic timing model'],
  spike_chat_lift: ['Chat during spikes', 'Whether chat grows when viewers spike, compared with the minutes just before each spike; passive viewers may also stay quiet'],
  chat_engagement: ['Chat engagement', 'Median chatters per minute per 1,000 viewers compared with streams of the same size, language and category'],
  follower_purge: ['Follower net losses', 'Large net follower losses; the cause and individual events are unknown'],
  chatter_accounts: ['Chatter accounts', 'Share of resolved creation dates under 30 days old; unavailable lookups are not suspicion evidence'],
  shared_accounts: ['Shared accounts', 'Chatters with accounts under 90 days old who also chatted in two or more other tracked channels that week'],
  follow_bursts: ['Follow bursts', 'Observed net-change intervals far above the stream’s usual follow rate'],
  unexplained_jumps: ['Unexplained jumps', 'Sharp viewer changes not explained by a raid or game change'],
  viewer_plateau: ['Viewer plateau', 'Viewer count held at one exact value, with almost no minutes above it, while chat stays nearly silent; a display cap can look the same'],
  spike_follow_lift: ['Follows during spikes', 'Whether follows speed up when viewers spike'],
  chat_repetition: ['Chat repetition', 'Share of messages matching the top repeated non-command, non-utility text'],
  start_ramp: ['Start ramp', 'How fast viewers arrive after going live'],
};

const WEIGHTS = {
  periodic_spikes: 0.6, viewer_plateau: 0.6, synchronized_spikes: 0.5, spike_chat_lift: 0.5, chat_engagement: 0.5, follower_purge: 0.4, chatter_accounts: 0.4, shared_accounts: 0.4,
  follow_bursts: 0.3, unexplained_jumps: 0.3, spike_follow_lift: 0.25, chat_repetition: 0.15, start_ramp: 0.1,
};

const hm = (m) => `${Math.floor(m / 60)}h${String(Math.round(m % 60)).padStart(2, '0')}m`;

// Below this share of evaluated detector weight a quotient is faded, and a channel's is marked.
const LIMITED = 0.4;

function meter(value, confidence, coverage = confidence) {
  if (value == null) return '<span class="muted">not scored</span>';
  if (confidence != null && confidence < 0.1) return '<span class="muted">too little data</span>';
  const low = coverage != null && coverage < LIMITED;
  return `<span class="meter${low ? ' low-conf' : ''}" title="observation coverage ${pct(coverage)}; not detection accuracy">
    <span class="track"><span class="fill" style="display:block;width:${Math.max(2, value)}%"></span></span>
    <span class="num">${q(value)}</span></span>`;
}

// A channel's confidence grows with its number of streams, so it only gates. Its coverage is the average
// share of detector weight evaluated in those streams; a low one means the quotient, often 0, was barely tested.
function channelMeter(value, confidence, coverage) {
  const cov = coverage ?? confidence;
  const limited = value != null && confidence >= 0.1 && cov < LIMITED;
  return meter(value, confidence, cov) + (limited ? ' <span class="muted small">limited evidence</span>' : '');
}

function setActiveNav() {
  document.querySelectorAll('.top nav a').forEach((a) => a.classList.toggle('active', a.getAttribute('href') === location.pathname));
}

// The server sends each page's title and description; views keep the title current as the reader moves around.
const SITE = 'Headcount';
function setTitle(page) {
  document.title = page ? `${page} · ${SITE}` : `${SITE}: Twitch viewbot signals for the top 200 channels`;
  document.querySelector('link[rel=canonical]')?.setAttribute('href', location.origin + location.pathname);
}

let navigation = 0;
async function route() {
  const id = ++navigation;
  const current = () => id === navigation;
  hideSuggest();
  setActiveNav();
  hideTooltip();
  const parts = location.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  app.innerHTML = '<div class="empty">Loading…</div>';
  try {
    if (!parts.length) await leaderboardView(current);
    else if (parts[0] === 'channel' && parts[1]) await channelView(parts[1], current);
    else if (parts[0] === 'stream' && parts[1]) await streamView(parts[1], current);
    else if (parts[0] === 'about') aboutView();
    else if (parts[0] === 'engagement') await engagementView(current);
    else if (parts[0] === 'search') await searchView(current);
    else if (parts[0] === 'category' && parts[1]) await categoryView(parts[1], current);
    else if (parts[0] === 'live') { navigate('/?live=1', { replace: true }); return; }
    else notFound();
  } catch (e) {
    if (!current()) return;
    if (e.status === 404) { notFound(); return; }
    setTitle('Error');
    app.innerHTML = `<div class="empty">Couldn’t load this page: ${esc(e.message)}</div>`;
  }
}

function notFound() {
  setTitle('Page not found');
  app.innerHTML = '<h1>Page not found</h1><div class="empty">There’s nothing at this address. <a href="/">Go to the leaderboard</a>.</div>';
}

// Pages used to live after a # (#/c/name, #/s/id, #/live). Keep those links working.
if (location.hash.startsWith('#/')) {
  const old = location.hash.slice(1).replace(/^\/c\//, '/channel/').replace(/^\/s\//, '/stream/').replace(/^\/live\b\??/, '/?live=1&');
  history.replaceState(null, '', old.replace(/[?&]$/, ''));
}

let lastPath = location.pathname;
addEventListener('popstate', () => { lastPath = location.pathname; route(); });
addEventListener('navigate', () => {
  // A new page starts at the top; sorting, filtering and paging stay where the reader is.
  if (location.pathname !== lastPath) scrollTo(0, 0);
  lastPath = location.pathname;
  route();
});

// Links to the app's own pages navigate in place.
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href]');
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (a.getAttribute('target') || a.hasAttribute('download')) return;
  const url = new URL(a.getAttribute('href'), location.href);
  if (url.origin !== location.origin || /^\/(api|brand)\//.test(url.pathname) || /\.\w+$/.test(url.pathname)) return;
  e.preventDefault();
  navigate(url.pathname + url.search);
});

// ---------- search ----------

const searchForm = document.getElementById('search');
const searchInput = document.getElementById('search-q');
const suggest = document.getElementById('search-suggest');
let suggestTimer, suggestSeq = 0;

function hideSuggest() {
  suggestSeq++;
  clearTimeout(suggestTimer);
  suggest.hidden = true;
  searchInput.setAttribute('aria-expanded', 'false');
}

function channelLink(c) {
  return `<a href="/channel/${encodeURIComponent(c.login)}">${c.live ? '<span class="live-dot" title="live"></span>' : ''}${esc(c.display_name)}
    <span class="muted small">${c.quotient != null && c.quotient_confidence >= 0.1 ? q(c.quotient) : ''}</span></a>`;
}

function categoryLink(g) {
  return `<a href="/category/${encodeURIComponent(g.game_id)}">${esc(g.game_name)}
    <span class="muted small">${n(g.streams)} streams</span></a>`;
}

async function showSuggest() {
  const text = searchInput.value.trim();
  const seq = ++suggestSeq;
  if (text.length < 2) { hideSuggest(); return; }
  let res;
  try { res = await api(`/search?q=${encodeURIComponent(text)}`); } catch { return; }
  if (seq !== suggestSeq) return;
  const chans = res.channels.slice(0, 6), cats = res.categories.slice(0, 4);
  suggest.innerHTML = (chans.length ? `<div class="group">Channels</div>${chans.map(channelLink).join('')}` : '')
    + (cats.length ? `<div class="group">Categories</div>${cats.map(categoryLink).join('')}` : '')
    + `<a class="all" href="/search?q=${encodeURIComponent(text)}">${chans.length || cats.length ? 'All results' : 'No matches'} for “${esc(text)}”</a>`;
  suggest.hidden = false;
  searchInput.setAttribute('aria-expanded', 'true');
}

searchInput.addEventListener('input', () => { hideSuggest(); suggestTimer = setTimeout(showSuggest, 200); });
searchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = searchInput.value.trim();
  if (!text) return;
  hideSuggest();
  navigate(`/search?q=${encodeURIComponent(text)}`);
});
searchForm.addEventListener('keydown', (e) => {
  const links = [...suggest.querySelectorAll('a')];
  const i = links.indexOf(document.activeElement);
  if (e.key === 'Escape') { hideSuggest(); searchInput.focus(); }
  else if (e.key === 'ArrowDown' && !suggest.hidden && links.length) { e.preventDefault(); links[Math.min(i + 1, links.length - 1)].focus(); }
  else if (e.key === 'ArrowUp' && i >= 0) { e.preventDefault(); (i === 0 ? searchInput : links[i - 1]).focus(); }
});
suggest.addEventListener('click', (e) => { if (e.target.closest('a')) { hideSuggest(); searchInput.blur(); } });
document.addEventListener('click', (e) => { if (!searchForm.contains(e.target)) hideSuggest(); });
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !e.target.closest('input, select, textarea')) { e.preventDefault(); searchInput.focus(); searchInput.select(); }
});

async function searchView(current) {
  const text = (new URLSearchParams(location.search).get('q') || '').trim();
  searchInput.value = text;
  setTitle(text ? `Search: ${text}` : 'Search');
  if (!text) { app.innerHTML = '<h1>Search</h1><div class="empty">Type a channel or category name in the search box.</div>'; return; }
  const res = await api(`/search?q=${encodeURIComponent(text)}`);
  if (!current()) return;
  app.innerHTML = `
    <h1>Search: “${esc(text)}”</h1>
    <p class="sub">Tracked channels whose name contains the search, and categories tracked channels streamed in the last 90 days.</p>
    <h2>Channels</h2>
    ${res.channels.length ? `<table><thead><tr><th>Channel</th><th class="r">Best rank</th><th>Last live</th><th>Quotient</th></tr></thead><tbody>
      ${res.channels.map((c) => `<tr data-href="/channel/${encodeURIComponent(c.login)}">
        <td>${c.live ? '<span class="live-dot" title="live"></span>' : ''}<a href="/channel/${encodeURIComponent(c.login)}">${esc(c.display_name)}</a>
          <span class="tier">${esc(c.tier)}</span></td>
        <td class="r num">${c.best_rank != null ? `#${c.best_rank}` : '–'}</td>
        <td>${c.live ? 'live now' : c.last_live_at ? dateTime(c.last_live_at) : '<span class="muted">never seen live</span>'}</td>
        <td>${channelMeter(c.quotient, c.quotient_confidence, c.quotient_coverage)}</td>
      </tr>`).join('')}</tbody></table>` : '<div class="empty">No tracked channel matches. Only channels that have reached the Twitch top 200 are tracked.</div>'}
    <h2>Categories</h2>
    ${res.categories.length ? `<table><thead><tr><th>Category</th><th class="r">Streams</th><th class="r">Channels</th></tr></thead><tbody>
      ${res.categories.map((g) => `<tr data-href="/category/${encodeURIComponent(g.game_id)}">
        <td><a href="/category/${encodeURIComponent(g.game_id)}">${esc(g.game_name)}</a></td>
        <td class="r num">${n(g.streams)}</td><td class="r num">${n(g.channels)}</td>
      </tr>`).join('')}</tbody></table>` : '<div class="empty">No category matches.</div>'}`;
  app.querySelectorAll('tbody tr').forEach((tr) => tr.addEventListener('click', (e) => {
    if (!e.target.closest('a')) navigate(tr.dataset.href);
  }));
}

// ---------- category ----------

const FAMILY_NAMES = { social: 'social', creative: 'creative', gambling: 'gambling', sports: 'sports', games: 'game' };

async function categoryView(id, current) {
  const d = await api(`/categories/${encodeURIComponent(id)}`);
  if (!current()) return;
  setTitle(`${d.game_name}: tracked Twitch channels`);
  app.innerHTML = `
    <h1>${esc(d.game_name)}</h1>
    <p class="sub">Tracked channels that streamed this category in the last ${d.days} days, ordered by their highest stream score
      here. The scorer compares a stream’s chat with others in its category and with similar ${FAMILY_NAMES[d.family] ?? d.family}
      categories.</p>
    <div class="tiles">
      <div class="tile"><div class="v num">${n(d.channels.length)}</div><div class="l">channels</div></div>
      <div class="tile"><div class="v num">${n(d.streams)}</div><div class="l">streams</div></div>
      <div class="tile"><div class="v num">${n(d.scored)}</div><div class="l">streams scored</div></div>
      <div class="tile"><div class="v num">${d.median_quotient != null ? q(d.median_quotient) : '–'}</div><div class="l">median stream score</div></div>
    </div>
    ${d.related.length ? `<p class="muted">Similar categories: ${d.related.map((g) =>
      `<a href="/category/${encodeURIComponent(g.game_id)}">${esc(g.game_name)}</a>`).join(', ')}</p>` : ''}
    <div class="table-wrap"><table><thead><tr><th>Channel</th><th class="r">Streams here</th><th class="r">Peak viewers</th>
      <th>Highest stream score</th><th>Average here</th><th>Channel quotient</th></tr></thead><tbody>
      ${d.channels.map((c) => `<tr data-href="${c.top_stream_id ? `/stream/${c.top_stream_id}` : `/channel/${encodeURIComponent(c.login)}`}">
        <td>${c.live ? '<span class="live-dot" title="live"></span>' : ''}<a href="/channel/${encodeURIComponent(c.login)}">${esc(c.display_name)}</a>
          <span class="tier">${esc(c.tier)}</span></td>
        <td class="r num">${n(c.streams)}</td>
        <td class="r num">${n(c.peak)}</td>
        <td>${c.max_quotient != null ? meter(c.max_quotient) : '<span class="muted">not scored</span>'}</td>
        <td class="num">${c.avg_quotient != null ? q(c.avg_quotient) : '–'}</td>
        <td>${channelMeter(c.channel_quotient, c.channel_confidence, c.channel_coverage)}</td>
      </tr>`).join('')}</tbody></table></div>
    <p class="caption">Clicking a row opens that channel’s highest-scoring stream in this category. Streams with too little data
      are left out of the scores.</p>
    <p><a href="/engagement?days=14&cat=${encodeURIComponent(d.game_name)}">Plot this category on the engagement map</a></p>`;
  app.querySelectorAll('tbody tr').forEach((tr) => tr.addEventListener('click', (e) => {
    if (!e.target.closest('a')) navigate(tr.dataset.href);
  }));
}

// ---------- leaderboard ----------

const PAGE_SIZE = 50;

// Every row is ranked on its channel quotient, live or not. The API computes board_quotient: null means
// too little data or no stream for 14 days, and sorts with the unscored channels.
const SORTS = {
  quotient: ['Quotient', (c) => c.board_quotient],
  viewers: ['Viewers', (c) => c.viewers],
  streams: ['Streams', (c) => c.scored_streams],
};

function boardParams() {
  const p = new URLSearchParams(location.search);
  const sort = SORTS[p.get('sort')] ? p.get('sort') : 'quotient';
  return { live: p.get('live') === '1', sort, dir: p.get('dir') === 'asc' ? 'asc' : 'desc', page: Math.max(1, parseInt(p.get('page'), 10) || 1) };
}

function boardHash({ live, sort, dir, page }) {
  const p = new URLSearchParams();
  if (live) p.set('live', '1');
  if (sort !== 'quotient') p.set('sort', sort);
  if (dir === 'asc') p.set('dir', 'asc');
  if (page > 1) p.set('page', String(page));
  const qs = p.toString();
  return `/${qs ? `?${qs}` : ''}`;
}

// Sorting, filtering and paging reuse one fetch for a minute instead of refetching every channel.
const boards = new Map();
let scrollToBoard = false;

async function boardData(live) {
  const board = boards.get(live);
  if (board && Date.now() - board.at < 60_000) return board;
  const [ov, rows, sparks] = await Promise.all([api('/overview'), api(`/channels?limit=2000${live ? '&live=1' : ''}`), api('/sparklines').catch(() => null)]);
  const result = { at: Date.now(), ov, rows, sparks };
  boards.set(live, result);
  return result;
}

function pageList(page, pages) {
  const keep = new Set([1, pages, page - 1, page, page + 1].filter((x) => x >= 1 && x <= pages));
  const out = [];
  [...keep].sort((a, b) => a - b).forEach((x, i, all) => {
    if (i && x - all[i - 1] > 1) out.push(null);
    out.push(x);
  });
  return out;
}

// The pack's chart motif (studio/brands/headcount/build.py): fixed sample values, no real channel.
const SAMPLE_VIEWERS = [0.30, 0.32, 0.31, 0.34, 0.36, 0.35, 0.52, 0.71, 0.86, 0.92, 0.95, 0.93, 0.96, 0.94, 0.97];
const SAMPLE_CHATTERS = [0.20, 0.22, 0.21, 0.23, 0.24, 0.23, 0.25, 0.24, 0.26, 0.25, 0.24, 0.26, 0.25, 0.24, 0.25];
const SAMPLE_QUOTIENT = [0, 0, 0, 1, 0, 1, 2, 3, 3, 3, 3, 2, 3, 3, 3];

function sampleChart() {
  const w = 320, h = 72, top = 4, pad = 12, step = (w - pad * 2) / (SAMPLE_VIEWERS.length - 1), bar = step * 0.7;
  const points = (series) => series.map((v, i) => `${(pad + i * step).toFixed(1)},${(top + h - v * h).toFixed(1)}`).join(' ');
  return `<svg viewBox="0 0 ${w} ${top + h + 22}" aria-hidden="true" focusable="false">
    ${[0, 1, 2, 3, 4].map((i) => `<path class="gridline" d="M0 ${(top + h * i / 4).toFixed(1)}H${w}"/>`).join('')}
    <polyline class="line" points="${points(SAMPLE_VIEWERS)}" stroke="var(--series-1)"/>
    <polyline class="line" points="${points(SAMPLE_CHATTERS)}" stroke="var(--series-2)"/>
    ${SAMPLE_QUOTIENT.map((step4, i) => `<rect x="${(pad + i * step - bar / 2).toFixed(1)}" y="${top + h + 9}" width="${bar.toFixed(1)}" height="8" rx="2" fill="var(--q${step4 + 1})"/>`).join('')}
  </svg>`;
}

// What the site is, for a reader who has never seen it. Shown on the first page of the board only.
function introPanel() {
  return `<section class="intro" aria-label="About Headcount">
      <div class="intro-copy">
        <p class="eyebrow">Twitch top 200 / by SUBCULT</p>
        <p class="tagline">Counting who is actually in the room.</p>
        <p class="lede">Headcount tracks every Twitch channel once it reaches the top 200 and scores each stream for patterns
          that view-bots, follow-bots and chat-bots produce. The score is the <b>sus quotient</b>, from 0 to 100. A high
          quotient is a reason to look, not a verdict. <a href="/about">How scoring works</a></p>
      </div>
      <figure class="intro-chart">
        ${sampleChart()}
        <figcaption>
          <span class="legend compact"><span><i style="background:var(--series-1)"></i>Viewers</span><span><i style="background:var(--series-2)"></i>Chatters</span><span><i class="ramp"></i>Quotient</span></span>
          <span class="muted small">Sample values, not a real channel: viewers jump, chat stays flat and the quotient climbs.</span>
        </figcaption>
      </figure>
    </section>`;
}

async function leaderboardView(current) {
  setTitle('');
  const params = boardParams();
  const { ov, rows: all, sparks } = await boardData(params.live);
  if (!current()) return;
  const sparkEnd = sparks ? sparks.now : 0, sparkStart = sparkEnd - (sparks?.window_minutes ?? 180) * 60;
  const hours = ov.first_sample ? (new Date(ov.last_sample) - new Date(ov.first_sample)) / 3.6e6 : 0;

  const liveCount = ov.live;
  const key = SORTS[params.sort][1];
  const sign = params.dir === 'asc' ? 1 : -1;
  // Array.sort is stable, so ties keep the API's order (quotient, then viewers). Missing values go last either way.
  const rows = all.filter((c) => !params.live || c.live_stream_id).sort((a, b) => {
    const ka = key(a), kb = key(b);
    if (ka == null || kb == null) return (ka == null) - (kb == null);
    return (ka - kb) * sign;
  });
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const page = Math.min(params.page, pages);
  const first = (page - 1) * PAGE_SIZE;
  const shown = rows.slice(first, first + PAGE_SIZE);
  const go = (change) => boardHash({ ...params, page, ...change });

  const sortTh = (k, cls = '') => {
    const active = params.sort === k;
    const next = active && params.dir === 'desc' ? 'asc' : 'desc';
    return `<th class="${cls}" aria-sort="${active ? (params.dir === 'asc' ? 'ascending' : 'descending') : 'none'}">
      <a class="sort${active ? ' active' : ''}" href="${go({ sort: k, dir: next, page: 1 })}">${SORTS[k][0]}<span class="arrow" aria-hidden="true">${active ? (params.dir === 'asc' ? '↑' : '↓') : '↕'}</span></a></th>`;
  };
  const pager = pages > 1 ? `<nav class="pager" aria-label="Leaderboard pages">
      ${page > 1 ? `<a href="${go({ page: page - 1 })}" rel="prev">← Previous</a>` : '<span class="off" aria-hidden="true">← Previous</span>'}
      ${pageList(page, pages).map((x) => (x == null ? '<span class="gap" aria-hidden="true">…</span>'
        : x === page ? `<a href="${go({ page: x })}" aria-current="page">${x}</a>` : `<a href="${go({ page: x })}" aria-label="Page ${x}">${x}</a>`)).join('')}
      ${page < pages ? `<a href="${go({ page: page + 1 })}" rel="next">Next →</a>` : '<span class="off" aria-hidden="true">Next →</span>'}
    </nav>` : '';

  app.innerHTML = `
    ${page === 1 ? introPanel() : ''}
    <h1>Leaderboard</h1>
    <p class="sub">Channels that have reached the Twitch top 200, ordered by channel quotient: an average over each
      channel’s recent streams, not the current stream alone. A high quotient means the data has patterns that bots
      produce; it is not proof of botting.</p>
    <div class="tiles">
      <div class="tile"><div class="v num">${n(ov.channels)}</div><div class="l">channels tracked</div></div>
      <div class="tile"><div class="v num">${n(ov.live)}</div><div class="l">live now</div></div>
      <div class="tile"><div class="v num">${n(ov.scored_streams)}</div><div class="l">streams scored</div></div>
      <div class="tile"><div class="v num">${n(ov.chat_messages_24h)}</div><div class="l">chat messages, last 24h</div></div>
      <div class="tile"><div class="v num">${hours < 48 ? `${hours.toFixed(1)}h` : `${(hours / 24).toFixed(1)}d`}</div><div class="l">of data collected</div></div>
    </div>
    ${hours < 24 ? '<p class="note">Collection started recently. Scores need several full streams and a chat baseline built from many channels, so early values are provisional and change often.</p>' : ''}
    <div class="board-bar" id="board">
      <button type="button" class="toggle" id="live-only" aria-pressed="${params.live}">
        <span class="live-dot" aria-hidden="true"></span>Live only <span class="count num">${n(liveCount)}</span></button>
      <span class="muted small num" aria-live="polite">${rows.length ? `${n(first + 1)}–${n(first + shown.length)} of ${n(rows.length)}` : 'none'}
        ${params.live ? 'live channels' : 'channels'}</span>
    </div>
    ${all.length === 2000 ? '<p class="muted small">Loaded up to 2,000 channels ordered by score. Sorting and paging apply to this selection; Live only loads live channels separately.</p>' : ''}
    ${sparks ? '<p class="muted small table-note">“Last 3h” shows each channel’s viewers over the past three hours, scaled to its own range; a line that stops early means the channel went offline.</p>' : ''}
    ${shown.length ? `<div class="table-wrap"><table>
      <thead><tr>
        <th>#</th><th>Channel</th>${sortTh('viewers', 'r')}${sparks ? '<th title="Viewers over the last 3 hours, 10-minute averages">Last 3h</th>' : ''}<th>Category</th><th>Title</th>
        ${sortTh('quotient')}${sortTh('streams', 'r')}
      </tr></thead>
      <tbody>${shown.map((c, i) => `<tr data-href="/channel/${encodeURIComponent(c.login)}">
          <td class="num muted">${first + i + 1}</td>
          <td>${c.live_stream_id ? '<span class="live-dot" title="live"></span>' : ''}<a href="/channel/${encodeURIComponent(c.login)}">${esc(c.display_name)}</a>
            <span class="tier">${esc(c.tier)}</span></td>
          <td class="r num">${c.viewers != null ? n(c.viewers) : '<span class="muted">offline</span>'}</td>
          ${sparks ? `<td class="spark-cell">${sparkline(sparks.channels[c.id], sparkStart, sparkEnd)}</td>` : ''}
          <td class="cat" title="${esc(c.game_name ?? '')}">${esc(c.game_name ?? '')}</td>
          <td class="title" title="${esc(c.title ?? '')}">${esc(c.title ?? '')}</td>
          <td>${channelMeter(c.quotient, c.quotient_confidence, c.quotient_coverage)}${c.inactive ? ' <span class="muted small" title="No stream for 14 days; not ranked">inactive</span>' : ''}</td>
          <td class="r num">${n(c.scored_streams)}</td>
        </tr>`).join('')}</tbody>
    </table></div>` : '<div class="empty">No channel is live right now.</div>'}
    ${pager}`;
  document.getElementById('live-only').addEventListener('click', () => { navigate(go({ live: !params.live, page: 1 })); });
  app.querySelector('.pager')?.addEventListener('click', (e) => { if (e.target.closest('a')) scrollToBoard = true; });
  if (scrollToBoard) { scrollToBoard = false; document.getElementById('board').scrollIntoView({ block: 'start' }); }
  app.querySelectorAll('tbody tr').forEach((tr) => tr.addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    navigate(tr.dataset.href);
  }));
}

// ---------- channel ----------

async function channelView(login, current) {
  const { channel: c, streams } = await api(`/channels/${encodeURIComponent(login)}`);
  if (!current()) return;
  setTitle(`${c.display_name}: Twitch viewers, chat and sus quotient`);
  // The channel quotient averages its last ten streams with enough data, a live one included.
  const scored = streams.filter((s) => s.quotient != null && s.confidence >= 0.1).slice(0, 10);
  const coverage = c.quotient_coverage ?? c.quotient_confidence;
  const limited = c.quotient != null && c.quotient_confidence >= 0.1 && coverage < LIMITED;
  const observed = scored.reduce((a, s) => a + (s.minutes || 0), 0);
  const live = scored.some((s) => s.final === false);
  const basis = scored.length
    ? `The channel quotient is based on ${scored.length === 1 ? 'one scored stream' : `its last ${scored.length} scored streams`}${live ? ', one still live,' : ''}
      with ${hm(observed)} observed in total.${scored.length < 3 ? ' It is pulled towards zero until there are several streams, so it can still move a lot.' : ''}${
      limited ? ` Limited evidence: on average only ${pct(coverage)} of the detector weight could be evaluated in these streams, for example because chat was restricted. A low quotient here means little was tested, not that the channel was cleared.` : ''}${
      c.inactive && c.last_live_at ? ` The last stream was on ${dateTime(c.last_live_at)}. The leaderboard does not rank a channel that has not streamed for 14 days.` : ''}`
    : streams.some((s) => s.quotient != null) ? 'No stream has had enough data to score yet.'
    : 'No stream has been scored yet. Streams are scored when they end, or after an hour while live.';
  app.innerHTML = `
    <h1>${esc(c.display_name)}</h1>
    <p class="sub">Tracked since ${dateTime(c.first_seen_at)} · best rank #${c.best_rank ?? '–'} · tier ${esc(c.tier)}
      · <a href="https://twitch.tv/${encodeURIComponent(c.login)}" target="_blank" rel="noopener">twitch.tv/${esc(c.login)}</a></p>
    <div class="tiles">
      <div class="tile"><div class="v num">${q(c.quotient)}</div><div class="l">channel quotient${limited ? ' · limited evidence' : ''}${c.inactive ? ' · inactive' : ''}</div></div>
      <div class="tile"><div class="v num">${pct(coverage)}</div><div class="l">observation coverage</div></div>
      <div class="tile"><div class="v num">${streams.length}</div><div class="l">streams recorded</div></div>
    </div>
    <p class="basis">${basis}</p>
    ${streams.length ? '<h2>Stream history</h2><div class="card" id="history"></div>' : ''}
    <h2>Streams</h2>
    ${streams.length ? `<table><thead><tr><th>Started</th><th>Length</th><th>Category</th><th class="r">Avg viewers</th>
      <th class="r">Peak</th><th>Quotient</th></tr></thead><tbody>
      ${streams.map((s) => `<tr data-href="/stream/${s.id}">
        <td>${s.ended_at ? '' : '<span class="live-dot" title="live"></span>'}${dateTime(s.started_at)}</td>
        <td class="num">${dur(s.started_at, s.ended_at || Date.now())}</td>
        <td>${esc(s.game_name ?? '')}</td>
        <td class="r num">${n(s.avg_viewers)}</td>
        <td class="r num">${n(s.peak_viewers)}</td>
        <td>${meter(s.quotient, s.confidence)}${s.final === false ? ' <span class="muted">provisional</span>' : ''}</td>
      </tr>`).join('')}</tbody></table>` : '<div class="empty">No streams recorded yet.</div>'}`;
  app.querySelectorAll('tbody tr').forEach((tr) => tr.addEventListener('click', () => { navigate(tr.dataset.href); }));
  if (streams.length) renderChannelHistory(document.getElementById('history'), streams);
}

// ---------- engagement map ----------

async function engagementView(current) {
  const params = new URLSearchParams(location.search);
  const days = ['1', '7', '14'].includes(params.get('days')) ? params.get('days') : '7';
  setTitle('Twitch chat engagement map');
  const data = await api(`/engagement?days=${days}`);
  if (!current()) return;
  const langs = [...new Set(data.points.map((p) => p.language).filter(Boolean))]
    .map((l) => [l, data.points.filter((p) => p.language === l).length]).sort((a, b) => b[1] - a[1]);
  const cats = [...new Set(data.points.map((p) => p.game_name).filter(Boolean))]
    .map((c) => [c, data.points.filter((p) => p.game_name === c).length]).sort((a, b) => b[1] - a[1]).slice(0, 40);
  const wantCat = params.get('cat') || '';
  if (wantCat && !cats.some(([c]) => c === wantCat)) {
    const k = data.points.filter((p) => p.game_name === wantCat).length;
    if (k) cats.push([wantCat, k]);
  }
  const names = new Intl.DisplayNames([], { type: 'language' });
  const langName = (l) => { try { return names.of(l); } catch { return l; } };
  app.innerHTML = `
    <h1>Engagement map</h1>
    <p class="sub">Recently scored streams with usable chat measurements. Median activity describes a typical eligible minute;
      aggregate activity also retains conversation during intermittent bursts. Neither measures the share of unique viewers who chat.</p>
    <p class="muted small">Colours show an uncalibrated anomaly index, not a bot probability or fake-audience percentage.
      Quiet chat alone can contribute at most 30 points; a zero median does not mean the whole stream was silent.</p>
    <div class="filters" role="group" aria-label="Filters">
      <label>Scores updated within <select id="em-days">
        ${[['1', 'Last 24 hours'], ['7', 'Last 7 days'], ['14', 'Last 14 days']].map(([v, t]) => `<option value="${v}"${v === days ? ' selected' : ''}>${t}</option>`).join('')}
      </select></label>
      <label>Language <select id="em-lang"><option value="">All languages (${data.points.length})</option>
        ${langs.map(([l, c]) => `<option value="${esc(l)}">${esc(langName(l))} (${c})</option>`).join('')}
      </select></label>
      <label>Category <select id="em-cat"><option value="">All categories</option>
        ${cats.map(([c, k]) => `<option value="${esc(c)}">${esc(c)} (${k})</option>`).join('')}
      </select></label>
      <label>Activity <select id="em-metric">
        <option value="median">Median chatters/min per 1k viewers</option>
        <option value="aggregate">Chat-author min per 1k viewer-min</option>
      </select></label>
    </div>
    <p class="muted small" id="em-sample">${n(data.points.length)} displayed streams${data.sample ? ` from ${n(data.sample.channels)} channels` : ''}.
      ${data.sample?.oldest_scored_at ? `Scores updated ${dateTime(data.sample.oldest_scored_at)} to ${dateTime(data.sample.newest_scored_at)}; streams may have started earlier.` : ''}
      ${data.truncated ? `The ${n(data.limit)}-stream cap was reached; this is a selected recent sample, not all streams in the window.` : ''}</p>
    <div class="card" id="em"></div>
    <p class="caption">The reference line describes this selection, using the latest measured stream per channel and a robust fit.
      Bands show residual spread, not detection confidence intervals. It is separate from the scorer’s comparison with independent past streams.
      Hover a point for eligible minutes, silent minutes and messages when available. Aggregate activity is a diagnostic and does not change the score.
      Older scores retain their median measurements while the newer summaries accumulate.</p>`;
  const box = document.getElementById('em');
  const langSel = document.getElementById('em-lang');
  const catSel = document.getElementById('em-cat');
  const metricSel = document.getElementById('em-metric');
  if (cats.some(([c]) => c === wantCat)) catSel.value = wantCat;
  if (langs.some(([l]) => l === params.get('lang'))) langSel.value = params.get('lang');
  if (params.get('metric') === 'aggregate') metricSel.value = 'aggregate';
  const selectedURL = (days) => {
    const next = new URLSearchParams({ days });
    if (catSel.value) next.set('cat', catSel.value);
    if (langSel.value) next.set('lang', langSel.value);
    if (metricSel.value === 'aggregate') next.set('metric', 'aggregate');
    return `/engagement?${next}`;
  };
  const draw = () => {
    renderEngagementMap(box, data, langSel.value, catSel.value, metricSel.value);
    history.replaceState(null, '', selectedURL(days));
  };
  draw();
  langSel.addEventListener('change', draw);
  catSel.addEventListener('change', draw);
  metricSel.addEventListener('change', draw);
  document.getElementById('em-days').addEventListener('change', (e) => navigate(selectedURL(e.target.value)));

}

// ---------- stream ----------

// Display the observed count and its minute-based rolling median.
function baselineOf(points) {
  const p = prepareMinutes(points);
  if (!p) return { smooth: [], baseline: [] };
  const tuples = (xs) => xs.map((v, i) => [p.start + 60 * i, Number.isFinite(v) ? v : null]);
  return { smooth: tuples(p.viewers), baseline: tuples(p.baseline) };
}

function followDeltas(totals) {
  const out = [];
  for (let i = 1; i < totals.length; i++) {
    const dt = (totals[i][0] - totals[i - 1][0]) / 60;
    if (dt <= 0) continue;
    out.push([totals[i][0], (totals[i][1] - totals[i - 1][1]) / dt]);
  }
  return out;
}

async function streamView(id, current) {
  const [d, onsets, ages] = await Promise.all([
    api(`/streams/${id}`),
    api(`/streams/${id}/onsets`).catch(() => null),
    api(`/streams/${id}/account-ages`).catch(() => null),
  ]);
  if (!current()) return;
  const s = d.stream;
  const score = d.score;
  setTitle(`${s.display_name} stream, ${new Date(s.started_at).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`);
  const { smooth, baseline } = baselineOf(d.viewers);
  const avg = d.viewers.length ? d.viewers.reduce((a, p) => a + p[1], 0) / d.viewers.length : null;
  const follows = followDeltas(d.followers);
  const gained = d.followers.length > 1 ? d.followers[d.followers.length - 1][1] - d.followers[0][1] : null;
  const chatters = d.chat.map((c) => [c[0], c[2]]);
  const acc = d.accounts || {};

  app.innerHTML = `
    <p class="sub" style="margin-bottom:6px"><a href="/channel/${encodeURIComponent(s.login)}">← ${esc(s.display_name)}</a></p>
    <h1>${esc(s.title || 'Untitled stream')}</h1>
    <p class="sub">${esc(s.game_name ?? '')} · ${dateTime(s.started_at)} – ${s.ended_at ? time(s.ended_at) : 'live'}
      ${s.first_seen_at && new Date(s.first_seen_at) - new Date(s.started_at) > 300000 ? `· recording began ${time(s.first_seen_at)}` : ''}</p>
    <div class="tiles">
      <div class="tile"><div class="v num">${score && score.evidence?.status !== 'insufficient_evidence' ? q(score.quotient) : '–'}</div><div class="l">sus quotient${score && !score.final ? ' (provisional)' : ''}</div></div>
      <div class="tile"><div class="v num">${score ? pct(score.confidence) : '–'}</div><div class="l">observation coverage</div></div>
      <div class="tile"><div class="v num">${n(avg)}</div><div class="l">avg viewers</div></div>
      <div class="tile"><div class="v num">${n(s.peak_viewers)}</div><div class="l">peak viewers</div></div>
      <div class="tile"><div class="v num">${gained != null ? n(gained) : '–'}</div><div class="l">followers gained</div></div>
      <div class="tile"><div class="v num">${n(acc.chatters)}</div><div class="l">unique chatters</div></div>
    </div>
    <div class="card" id="charts"></div>
    <h2>Repeating spikes</h2>
    <div class="card" id="periodicity"></div>
    <h2>Spikes at the same time as other channels</h2>
    <div class="card" id="synchrony"></div>
    <h2>Score breakdown</h2>
    <div class="card" id="components"></div>
    <h2>Chatter accounts</h2>
    <div class="card">${acc.coverage_known === false ? `<p class="muted">Legacy summary: the original author denominator is unknown.</p>` : acc.chatters ? `<p class="stats-line">${n(acc.known)} of ${n(acc.chatters)} authors with known creation dates ·
      <b class="num">${pct(acc.known ? acc.new_30d / acc.known : null)}</b> created within the stream’s 30-day lookback ·
      <b class="num">${pct(acc.chatters ? acc.missing / acc.chatters : null)}</b> unavailable at last lookup (reason unknown)</p>` : ''}<div id="ages"></div></div>`;

  renderCharts(document.getElementById('charts'), {
    viewers: d.viewers, smooth, baseline, chatters, follows,
    events: d.events.filter((e) => e.kind === 'raid_in' || e.kind === 'game_change'),
    onsets: onsets ? onsets.own : [],
  });
  renderPeriodicity(document.getElementById('periodicity'), prepareMinutes(d.viewers), score?.components?.periodic_spikes);
  renderSynchrony(document.getElementById('synchrony'), onsets, s.display_name, !!score);
  renderComponents(document.getElementById('components'), score);
  renderAccountAges(document.getElementById('ages'), ages, !acc.known);
}

function renderComponents(el, score) {
  if (!score) {
    el.innerHTML = '<span class="muted">This stream hasn’t been scored yet. Live streams are scored after an hour, then every 15 minutes.</span>';
    return;
  }
  const comps = score.components || {};
  const keys = Object.keys(WEIGHTS).sort((a, b) => {
    const ca = comps[a] || {}, cb = comps[b] || {};
    return (cb.available ? cb.strength * WEIGHTS[b] : -1) - (ca.available ? ca.strength * WEIGHTS[a] : -1);
  });
  const evidence = score.evidence || {};
  const labels = { audience: 'Audience anomalies', chat: 'Chat patterns', follows: 'Follow patterns' };
  const mechanisms = evidence.mechanisms || {};
  let capNote = '';
  if (score.version >= 9) {
    capNote = `<p><b>${evidence.status === 'insufficient_evidence' ? 'Insufficient evidence' : 'Uncalibrated anomaly index'}</b> ·
      This score is not a probability, fake-viewer percentage, or attribution.</p>
      <p class="stats-line">${Object.entries(mechanisms).map(([k, m]) => `${esc(labels[k] || k)}: ${m.available ? q(m.evidence * 100) + '/100 evidence index' : 'insufficient data'}`).join(' · ')}</p>
      <p class="muted">Viewer shape, low engagement and spike response share one cause group. Each group contributes its strongest weighted detector;
      one group alone is capped at 30 points. Separate groups may still share a cause.</p>`;
    const quality = evidence.quality || {};
    capNote += `<p class="stats-line">${n(quality.observed_viewer_minutes)} observed viewer minutes · ${n(quality.distinct_viewer_readings)} changed readings ·
      ${n(quality.healthy_chat_minutes)} healthy chat minutes · ${pct(quality.account_coverage)} account-date coverage ·
      ${n(quality.context_minutes)} minutes with distribution/collaboration context</p>`;
  } else {
    capNote = '<p class="muted">Legacy scoring version. Its confidence field measures availability and duration; it is not detection accuracy.</p>';
  }
  el.innerHTML = capNote + keys.map((k) => {
    const c = comps[k] || {};
    const [name, desc] = COMPONENTS[k];
    const details = c.values ? Object.entries(c.values).map(([key, v]) => `${key.replaceAll('_', ' ')} ${Math.abs(v) < 10 ? v.toFixed(2) : n(v)}`).join(' · ') : '';
    return `<div class="comp ${c.available ? '' : 'na'}">
      <div class="name">${name}<small>${desc}</small></div>
      ${c.available ? `<div class="bar" role="img" aria-label="strength ${pct(c.strength)}"><div style="width:${Math.max(1, c.strength * 100)}%"></div></div>`
        : `<div class="muted">not available${c.reason ? ` – ${esc(c.reason)}` : ''}</div>`}
      <div class="num r" style="text-align:right">${c.available ? pct(c.strength) : ''}<div class="muted" style="font-size:11px">weight ${WEIGHTS[k]}</div></div>
      ${c.available && c.reason ? `<div class="detail">${esc(c.reason)}</div>` : ''}
      ${details ? `<div class="detail">${esc(details)}</div>` : ''}
    </div>`;
  }).join('');
}

// ---------- charts ----------

const REPLAY_SPEEDS = [[10, '10 min/s'], [30, '30 min/s'], [60, '1 h/s'], [120, '2 h/s']];

// Three stacked panels on one time axis. Each has its own y-scale, so there
// is never a second axis on one chart. A replay control sweeps the shared
// crosshair across the stream with live counters.
function renderCharts(container, data) {
  const all = [...data.viewers, ...data.chatters, ...data.follows].map((p) => p[0]);
  if (!all.length) {
    container.innerHTML = '<div class="empty">No samples recorded for this stream.</div>';
    return;
  }
  const t0 = Math.min(...all);
  const t1 = Math.max(...all);
  const panels = [
    { key: 'viewers', label: 'Concurrent viewers', note: 'Helix count; dashed line is the 31-minute rolling median', height: 220,
      series: [
        { name: 'Viewers', color: 'var(--series-1)', points: data.smooth, raw: data.viewers },
        { name: 'Baseline', color: 'var(--baseline)', points: data.baseline, dashed: true },
      ] },
    { key: 'chat', label: 'Unique chatters per minute', height: 120,
      series: [{ name: 'Chatters', color: 'var(--series-2)', points: data.chatters }] },
    { key: 'follows', label: 'Follows per minute', note: 'from follower-total changes', height: 120, bars: true,
      series: [{ name: 'Follows', color: 'var(--series-3)', points: data.follows }] },
  ];
  const onsets = data.onsets || [];
  const speedOpts = REPLAY_SPEEDS.map(([v, t]) => `<option value="${v}"${v === 30 ? ' selected' : ''}>${t}</option>`).join('');
  container.innerHTML = `
    <div class="replay" role="group" aria-label="Replay the stream">
      <button type="button" class="play" aria-label="Play replay">▶ Replay</button>
      <label class="speed">Speed <select aria-label="Replay speed">${speedOpts}</select></label>
      <input type="range" class="scrub" min="${t0}" max="${t1}" step="60" value="${t0}" aria-label="Replay position">
      <div class="counters" aria-live="off">
        <div><span class="cv num" data-k="time">–</span><span class="cl">time</span></div>
        <div><span class="cv num" data-k="viewers">–</span><span class="cl"><i style="background:var(--series-1)"></i>viewers</span></div>
        <div><span class="cv num" data-k="chatters">–</span><span class="cl"><i style="background:var(--series-2)"></i>chatters / min</span></div>
        <div><span class="cv num" data-k="perk">–</span><span class="cl">chatters per 1k viewers</span></div>
      </div>
    </div>
    <p class="caption">Replay sweeps the stream at the chosen pace. Watch chatters per 1,000 viewers: when viewers jump and that number
      drops, the new viewers are not chatting. Bot viewers produce that pattern, but so do embeds and front-page placement, so it is a
      signal, not proof.</p>
    <div class="legend">
      <span><i style="background:var(--series-1)"></i>Viewers</span>
      <span><i class="dash"></i>Viewer baseline</span>
      ${onsets.length ? '<span><svg class="key" width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="3.5" class="onset-dot"/></svg>Spike onset (detected)</span>' : ''}
      <span><i style="background:var(--series-2)"></i>Unique chatters / min</span>
      <span><i style="background:var(--series-3)"></i>Follows / min</span>
      <span><i style="background:var(--text-muted)"></i>Raid or category change</span>
    </div>`;

  const margin = { l: 48, r: 12, t: 6, b: 22 };
  const crosshairs = [];
  const width = container.clientWidth - 32 || 900;
  const x = (t) => margin.l + ((t - t0) / Math.max(1, t1 - t0)) * (width - margin.l - margin.r);

  for (const p of panels) {
    const wrap = document.createElement('div');
    wrap.className = 'chart';
    wrap.innerHTML = `<div class="label">${p.label}${p.note ? `<small>${p.note}</small>` : ''}</div>`;
    container.appendChild(wrap);
    const h = p.height;
    const svg = el('svg', { viewBox: `0 0 ${width} ${h}`, height: h, role: 'img',
      'aria-label': p.key === 'viewers' && onsets.length ? `${p.label}, with ${onsets.length} detected spike onsets` : p.label });
    wrap.appendChild(svg);
    const vals = p.series.flatMap((s) => s.points.map((pt) => pt[1])).filter((v) => v != null);
    const minV = Math.min(0, ...vals);
    const ticks = niceTicks(Math.max(1, ...vals));
    const maxV = ticks[ticks.length - 1];
    const y = (v) => h - margin.b - ((v - minV) / (maxV - minV || 1)) * (h - margin.t - margin.b);
    const axis = el('g', { class: 'axis' }, svg);
    for (const tv of ticks) {
      el('line', { class: 'gridline', x1: margin.l, x2: width - margin.r, y1: y(tv), y2: y(tv) }, axis);
      el('text', { x: margin.l - 6, y: y(tv) + 4, 'text-anchor': 'end' }, axis).textContent = compact(tv);
    }
    // hourly ticks
    const hour = 3600;
    for (let tt = Math.ceil(t0 / hour) * hour; tt <= t1; tt += hour * Math.max(1, Math.round((t1 - t0) / hour / (width < 600 ? 5 : 10)))) {
      el('text', { x: x(tt), y: h - 4, 'text-anchor': 'middle' }, axis).textContent = time(tt * 1000);
    }
    let labelEnd = -Infinity;
    for (const e of data.events) {
      const ex = x(new Date(e.ts).getTime() / 1000);
      el('line', { class: 'event-line', x1: ex, x2: ex, y1: margin.t, y2: h - margin.b }, svg);
      if (p.key === 'viewers' && ex > labelEnd) {
        const label = e.kind === 'raid_in' ? `raid ${e.detail.from ?? ''} (${n(e.detail.viewers)})` : `→ ${e.detail.to ?? ''}`;
        const t = el('text', { class: 'event-label', x: ex + 4, y: margin.t + 10 }, svg);
        t.textContent = label;
        labelEnd = ex + 4 + t.getComputedTextLength() + 8;
      }
    }
    for (const s of p.series) {
      const pts = s.points.filter((pt) => pt[1] != null);
      if (!pts.length) continue;
      if (p.bars) {
        const bw = Math.max(1, (width - margin.l - margin.r) / Math.max(60, (t1 - t0) / 60) - 1);
        for (const pt of pts) {
          const top = y(Math.max(0, pt[1])), base = y(Math.min(0, pt[1]));
          el('rect', { x: x(pt[0]) - bw / 2, y: top, width: bw, height: Math.max(0.5, base - top), rx: Math.min(2, bw / 2), fill: s.color }, svg);
        }
      } else {
        const d = pts.map((pt, i) => `${i ? 'L' : 'M'}${x(pt[0]).toFixed(1)},${y(pt[1]).toFixed(1)}`).join('');
        const path = el('path', { d, class: `line${s.dashed ? '' : ' draw'}`, stroke: s.color }, svg);
        if (s.dashed) path.setAttribute('stroke-dasharray', '4 3');
        else requestAnimationFrame(() => path.style.setProperty('--len', path.getTotalLength()));
      }
    }
    if (p.key === 'viewers') {
      // Detected onsets, placed on the smoothed viewer line.
      for (const o of onsets) {
        const v = nearest(data.smooth, o.ts, 120);
        if (!v) continue;
        el('circle', { cx: x(o.ts), cy: y(v[1]), r: 3.5, class: 'onset-dot' }, svg);
      }
    }
    const cross = el('line', { class: 'crosshair', y1: margin.t, y2: h - margin.b, visibility: 'hidden' }, svg);
    crosshairs.push(cross);
    const hit = el('rect', { x: margin.l, y: 0, width: width - margin.l - margin.r, height: h, fill: 'transparent' }, svg);
    hit.addEventListener('mousemove', (ev) => {
      if (replay.playing) return;
      const t = t0 + ((svgX(svg, width, ev) - margin.l) / (width - margin.l - margin.r)) * (t1 - t0);
      setCursor(t);
      const v = nearest(data.viewers, t), b = nearest(data.baseline, t), c = nearest(data.chatters, t), f = nearest(data.follows, t);
      const onset = onsets.find((o) => Math.abs(o.ts - t) <= 90);
      showTooltip(ev, `<div class="t">${time(t * 1000)}${onset ? ` · spike onset (+${Math.round(onset.rel * 100)}%)` : ''}</div>
        ${tipRow('var(--series-1)', 'Viewers', v ? n(v[1]) : '–')}
        ${tipRow('var(--baseline)', 'Baseline', b ? n(b[1]) : '–')}
        ${tipRow('var(--series-2)', 'Chatters / min', c ? n(c[1]) : '–')}
        ${tipRow('var(--series-3)', 'Follows / min', f ? f[1].toFixed(1) : '–')}`);
    });
    hit.addEventListener('mouseleave', () => {
      if (replay.playing) return;
      for (const c of crosshairs) c.setAttribute('visibility', 'hidden');
      hideTooltip();
    });
  }

  // ----- replay -----
  const btn = container.querySelector('.play');
  const speedSel = container.querySelector('.speed select');
  const scrub = container.querySelector('.scrub');
  const counter = Object.fromEntries([...container.querySelectorAll('.cv')].map((e) => [e.dataset.k, e]));
  const replay = { playing: false, t: t0, last: 0, raf: 0 };

  function setCursor(t) {
    for (const c of crosshairs) { c.setAttribute('x1', x(t)); c.setAttribute('x2', x(t)); c.setAttribute('visibility', 'visible'); }
    const v = nearest(data.smooth, t, 120), c = nearest(data.chatters, t);
    counter.time.textContent = time(t * 1000);
    counter.viewers.textContent = v ? n(v[1]) : '–';
    counter.chatters.textContent = c ? n(c[1]) : '–';
    counter.perk.textContent = v && c && v[1] > 0 ? dec((c[1] / v[1]) * 1000) : '–';
  }
  function stop() {
    replay.playing = false;
    cancelAnimationFrame(replay.raf);
    btn.textContent = '▶ Replay';
    btn.setAttribute('aria-label', 'Play replay');
  }
  function frame(now) {
    if (!replay.playing) return;
    const dt = replay.last ? (now - replay.last) / 1000 : 0;
    replay.last = now;
    replay.t = Math.min(t1, replay.t + dt * Number(speedSel.value) * 60);
    scrub.value = replay.t;
    setCursor(replay.t);
    if (replay.t >= t1 || !container.isConnected) { stop(); return; }
    replay.raf = requestAnimationFrame(frame);
  }
  btn.addEventListener('click', () => {
    if (replay.playing) { stop(); return; }
    hideTooltip();
    if (replay.t >= t1) replay.t = t0;
    replay.playing = true;
    replay.last = 0;
    btn.textContent = '❚❚ Pause';
    btn.setAttribute('aria-label', 'Pause replay');
    replay.raf = requestAnimationFrame(frame);
  });
  scrub.addEventListener('input', () => {
    stop();
    replay.t = Number(scrub.value);
    setCursor(replay.t);
  });
  setCursor(t0);
  for (const c of crosshairs) c.setAttribute('visibility', 'hidden');
  if (reducedMotion()) speedSel.value = '10';
}

// ---------- about ----------

function aboutView() {
  setTitle('How the sus quotient works');
  app.innerHTML = `<div class="prose">
    <h1>How scoring works</h1>
    <p class="note">The sus quotient is an uncalibrated anomaly index. It is not a bot probability, an estimate of fake audience share,
      or evidence of who caused the activity. Observation coverage measures available data, not detection accuracy.</p>
    <p class="sub">Every channel that reaches the Twitch top 200 is tracked from then on. Each minute the collector records its
      viewer count (Twitch Helix API), its chat activity (anonymous IRC), and its follower total.</p>
    <p>When a stream ends, ${Object.keys(COMPONENTS).length} detectors each rate one kind of evidence from 0 to 1. They are combined with fixed weights
      (a conservative maximum within groups, then capped noisy-OR across groups) into a quotient from 0 to 100. One kind of evidence on its own can add at most 30 points; going
      higher needs a different kind to agree, because any single line of evidence can misfire on an unusual but innocent stream.
      Viewer shape, quiet chat and the chat/follow checks during spikes share one audience-source group. Each group uses its strongest weighted detector. Spike detectors stand
      down for channels whose Twitch count jumps erratically between updates.
      Live streams get a provisional score after an hour.</p>
    <p>Chat engagement is compared with streams of a similar size in the same language, then adjusted for the stream’s main
      category and for similar categories (social, creative, gambling, sports or games). Engagement is the median of
      per-minute unique chat authors divided by viewers, times 1,000, over healthy paired minutes with at least 100 viewers,
      excluding recorded restrictions and distribution context. At least 30 eligible minutes covering half the observed span are required.
      A zero median can coexist with many messages in the other minutes. The engagement map also shows aggregate chat-author minutes
      per 1,000 viewer-minutes and the silent-minute share; these diagnostics do not change the score. The baseline starts from
      median slopes across audience-size bins and filters residuals using median absolute deviation before fitting the retained peers. A category with few recent streams
      leans on its group, and no category can shift the baseline by more than 1.5 standard deviations, to limit contamination. Peers are past completed streams from other channels, with one stream per channel. Systematic contamination can still affect the baseline.</p>
    <ul>${Object.entries(COMPONENTS).map(([k, [name, desc]]) => `<li><b>${name}</b> (weight ${WEIGHTS[k]}): ${desc}.</li>`).join('')}</ul>
    <p><b>Observation coverage</b> reflects sampled viewer minutes, healthy chat minutes, account-date completion and detector availability. It does not measure detection accuracy. A channel’s
      quotient is a coverage- and recency-weighted average of its last ten streams that had enough data to score, pulled
      towards zero when there are only a few, so one stream cannot put a channel at the top. The leaderboard ranks every
      channel on this quotient, whether it is live or not; a live stream’s own provisional score is on the channel and stream pages.
      A channel’s coverage is the average coverage of those streams. Below 40% the quotient is marked <b>limited
      evidence</b>: detectors that could not run, for example in followers-only or slow-mode chat, count as nothing found,
      so a low quotient there says little. A channel with no stream for 14 days keeps its quotient, marked <b>inactive</b>, and is not ranked.</p>
    <h2>Limits</h2>
    <ul>
      <li>The weights and thresholds are hand-set. Detection accuracy has not been established on independently reviewed future episodes; scores from different scoring versions are not directly comparable.</li>
      <li>Twitch counts can be delayed. The exact refresh schedule is unknown; repeated counts remain observations and missing polls remain gaps.</li>
      <li>Ad breaks, front-page placement, embeds, raids and chat restrictions all change these numbers for innocent reasons.
        Known raids, category changes, chat restrictions and observed Shared Chat are considered. Unknown referrals, Drops, ads and promotions can still confound the score.</li>
      <li>Someone else can view-bot a channel to get it penalized. A high quotient says the data looks botted, not who did it.</li>
    </ul>
  </div>`;
}

route();
