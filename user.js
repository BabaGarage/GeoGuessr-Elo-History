// ==UserScript==
// @name         GeoGuessr Elo History
// @namespace    http://tampermonkey.net/
// @version      1.0.0
// @description  View your GeoGuessr Elo rating history in an interactive chart.
// @author       BabaGarage
// @match        https://www.geoguessr.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=geoguessr.com
// @license      MIT
// @require      https://update.greasyfork.org/scripts/607356/2010847/New%20Geoguessr%20Styles%20Scan.js
// @require      https://cdn.jsdelivr.net/npm/lightweight-charts@4.2.0/dist/lightweight-charts.standalone.production.js
// @grant        none
// ==/UserScript==

(function () {
'use strict';

/*
 * Database integration is based on the data structures used by
 * “GeoGuessr head-to-head duel statistics” by irrational (MIT):
 * https://greasyfork.org/en/scripts/550251-geoguessr-head-to-head-duel-statistics
 */

const DATABASE_MIN_VERSION = 5;
const DATABASE_MIN_TEAM_DUELS_VERSION = 6;
const DUELS_STATISTICS_URL = 'https://greasyfork.org/en/scripts/550251-geoguessr-head-to-head-duel-statistics';
const MODAL_HOST_ID = '__userscript_rating_modal';

const MODES = ['overall', 'StandardDuels', 'NoMoveDuels', 'NmpzDuels'];
const RANGES = [
    { label: '1M', days: 30 },
    { label: '3M', days: 90 },
    { label: '6M', days: 180 },
    { label: '1Y', days: 365 },
    { label: 'All', days: null },
];

const FONT = '"Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const ACCENT = '#f6c945';

const openDB = async () => {
    const request = indexedDB.open('userscript_duels');
    return new Promise((resolve, reject) => {
        request.onsuccess = (event) => {
            const db = event.target.result;
            db.version >= DATABASE_MIN_VERSION ? resolve(db) : reject();
        };
        request.onerror = () => reject();
    });
};

const fetchUserId = () => {
    return fetch('https://www.geoguessr.com/api/v3/profiles')
           .then(response => response.json())
           .then(json => json.user.id);
};

const getGames = (db, userId, timeFrom, timeTo, gameMode = null, partner = null,
                  reverse = false, maxGames = null) =>
{
    return new Promise(resolve => {
        const tx = db.transaction(`${partner ? 'team' : ''}duels_${userId}`, 'readonly');
        const duelsStore = tx.objectStore(`${partner ? 'team' : ''}duels_${userId}`);

        let index, keyRange;
        if (! partner) {
            if (gameMode) {
                index = duelsStore.index('timeGameModeIndex');
                keyRange = IDBKeyRange.bound([gameMode, timeFrom], [gameMode, timeTo]);
            } else {
                index = duelsStore.index('timeIndex');
                keyRange = IDBKeyRange.bound(timeFrom, timeTo);
            }
        } else {
            index = duelsStore.index('timePartnerIndex');
            keyRange = IDBKeyRange.bound([partner, timeFrom], [partner, timeTo]);
        }
        const games = [];
        const cursorRequest = index.openCursor(keyRange, reverse ? 'prev' : 'next');
        let lastGameId = null;
        cursorRequest.onsuccess = (event) => {
            const cursor = event.target.result;
            if (cursor) {
                if (! (partner && cursor.value.gameId == lastGameId)) games.push(cursor.value);
                lastGameId = cursor.value.gameId;
                if (! maxGames || games.length < maxGames) {
                    cursor.continue();
                } else {
                    resolve(games);
                }
            } else {
                resolve(games);
            }
        };
    });
};

const collectAllGames = async (db, userId, partner = null) => {
    // https://262.ecma-international.org/15.0/#sec-time-values-and-time-range
    const fromDate = new Date(-8640000000000000);
    const toDate = new Date();
    const games = { overall: await getGames(db, userId, fromDate, toDate, null, partner) };
    for (const mode of ['StandardDuels', 'NoMoveDuels', 'NmpzDuels']) {
        games[mode] = partner ? [] : await getGames(db, userId, fromDate, toDate, mode);
    }
    return games;
};

const extremalGameDate = async (db, userId, getLatest = false, partner = null) => {
    const extremalGame = await getGames(db, userId, new Date(-8640000000000000), new Date(),
                                        null, partner, getLatest, 1);
    return extremalGame.length > 0 ? extremalGame[0].time : null;
};

const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDayKey = key => {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d);
};
const normalizeTime = t =>
    typeof t === 'string' ? t
    : (t && typeof t === 'object') ? `${t.year}-${pad(t.month)}-${pad(t.day)}`
    : null;

const fmt = n => Math.round(n).toLocaleString();
const signed = n => n > 0 ? `+${fmt(n)}` : n < 0 ? `\u2212${fmt(Math.abs(n))}` : '0';
const deltaClass = n => n > 0 ? 'up' : n < 0 ? 'down' : 'flat';

const modeToLabel = mode => {
    switch (mode) {
        case 'overall': return 'Overall';
        case 'StandardDuels': return 'Moving';
        case 'NoMoveDuels': return 'No move';
        case 'NmpzDuels': return 'NMPZ';
    }
};

const buildDaily = (games, mode) => {
    const before = g => mode == 'overall' ? g.ourEloBefore : g.ourModeEloBefore;
    const after = g => mode == 'overall' ? g.ourEloAfter : g.ourModeEloAfter;

    const byDay = new Map();
    for (const game of games) {
        const value = after(game);
        if (value == null) continue;
        const key = dayKey(game.time);
        const entry = byDay.get(key);
        if (entry) {
            entry.close = value;   // games arrive in chronological order, so the last one wins
            entry.games++;
        } else {
            byDay.set(key, { open: before(game) ?? value, close: value, games: 1 });
        }
    }
    if (byDay.size == 0) return null;

    // Fill days without games with the previous rating so the time axis stays continuous.
    const keys = [...byDay.keys()];
    const lastKey = parseDayKey(keys[keys.length - 1]);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const stop = today > lastKey ? today : lastKey;

    const points = [];
    const meta = new Map();
    let prev = null;
    for (const cursor = parseDayKey(keys[0]); cursor <= stop; cursor.setDate(cursor.getDate() + 1)) {
        const key = dayKey(cursor);
        const entry = byDay.get(key);
        const close = entry ? entry.close : prev;
        const change = entry ? close - (prev ?? entry.open) : 0;
        points.push({ time: key, value: close });
        meta.set(key, { games: entry ? entry.games : 0, change: change });
        prev = close;
    }
    return { points, meta };
};

const MODAL_CSS = `
:host { all: initial; }
*, *::before, *::after { box-sizing: border-box; margin: 0; }
[hidden] { display: none !important; }

.overlay {
    position: fixed; inset: 0; z-index: 2147483647;
    display: flex; align-items: center; justify-content: center;
    padding: 24px;
    background: rgba(8, 8, 22, 0.6);
    backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
    font-family: ${FONT}; font-style: normal; color: #fff;
    opacity: 0; transition: opacity .2s ease;
    overscroll-behavior: contain;
}
.overlay.open { opacity: 1; }

.panel {
    width: min(980px, 100%); height: min(640px, 100%);
    display: flex; flex-direction: column;
    padding: 28px 32px 16px;
    background: linear-gradient(180deg, #19193a 0%, #111128 100%);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 22px;
    box-shadow: 0 32px 80px rgba(0, 0, 0, 0.5);
    transform: translateY(10px) scale(.985);
    transition: transform .28s cubic-bezier(.2, .8, .2, 1);
}
.overlay.open .panel { transform: none; }

header { display: flex; align-items: flex-start; gap: 28px; }
.hero { flex: 1; min-width: 0; }
.title { font-size: 13px; font-weight: 500; color: rgba(255, 255, 255, 0.5); }
.value-row { display: flex; align-items: baseline; gap: 12px; margin-top: 8px; }
.value { font-size: 46px; font-weight: 600; line-height: 1; letter-spacing: -0.025em; font-variant-numeric: tabular-nums; }
.delta { font-size: 15px; font-weight: 500; font-variant-numeric: tabular-nums; }
.up { color: #6ee7b0; } .down { color: #ff8b9b; } .flat { color: rgba(255, 255, 255, 0.4); }

.stats { display: flex; gap: 28px; padding-top: 2px; }
.stat span { display: block; margin-bottom: 5px; font-size: 12px; color: rgba(255, 255, 255, 0.38); }
.stat b { font-size: 17px; font-weight: 500; font-variant-numeric: tabular-nums; color: rgba(255, 255, 255, 0.92); }

.actions { display: flex; gap: 2px; margin: -6px -10px 0 0; }
.icon-btn {
    width: 34px; height: 34px; display: grid; place-items: center;
    border: 0; border-radius: 50%; background: transparent; cursor: pointer;
    color: rgba(255, 255, 255, 0.4);
    transition: background .15s, color .15s;
}
.icon-btn:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
.icon-btn:focus-visible, .seg button:focus-visible { outline: 2px solid rgba(255, 255, 255, 0.5); outline-offset: 2px; }
.icon-btn.spin svg { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 24px 0 8px; }
.seg { display: inline-flex; gap: 2px; padding: 3px; border-radius: 999px; background: rgba(255, 255, 255, 0.05); }
.seg button {
    border: 0; border-radius: 999px; background: transparent; cursor: pointer;
    padding: 6px 14px; font: inherit; font-size: 13px; font-weight: 500;
    color: rgba(255, 255, 255, 0.5);
    transition: background .15s, color .15s;
}
.seg button:hover { color: #fff; }
.seg button.active { background: rgba(255, 255, 255, 0.12); color: #fff; }

.chart-wrap { position: relative; flex: 1; min-height: 0; }
.chart { position: absolute; inset: 0; }

.tip {
    position: absolute; top: 0; left: 0; z-index: 3; min-width: 128px;
    padding: 10px 14px; border-radius: 12px; pointer-events: none;
    background: rgba(30, 30, 62, 0.88);
    backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
    border: 1px solid rgba(255, 255, 255, 0.08);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
    opacity: 0; transition: opacity .12s;
}
.tip.on { opacity: 1; }
.tip .d { font-size: 12px; color: rgba(255, 255, 255, 0.5); }
.tip .v { margin-top: 3px; font-size: 22px; font-weight: 600; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; }
.tip .c { margin-top: 3px; font-size: 12px; color: rgba(255, 255, 255, 0.5); font-variant-numeric: tabular-nums; }

.state {
    position: absolute; inset: 0; z-index: 2; display: flex; align-items: center; justify-content: center;
    text-align: center; line-height: 1.6; font-size: 14px; color: rgba(255, 255, 255, 0.5);
}
.state a { color: ${ACCENT}; text-decoration: none; }
.state a:hover { text-decoration: underline; }

footer { display: flex; justify-content: flex-end; padding-top: 8px; font-size: 11px; color: rgba(255, 255, 255, 0.2); }
footer a { color: inherit; text-decoration: none; }
footer a:hover { color: rgba(255, 255, 255, 0.5); }

@media (max-width: 700px) {
    .overlay { padding: 12px; }
    .panel { padding: 20px 18px 12px; border-radius: 18px; }
    .value { font-size: 36px; }
    .stats { display: none; }
}
@media (prefers-reduced-motion: reduce) {
    .overlay, .panel, .tip { transition: none; }
}
`;

const MODAL_HTML = `
<div class="overlay">
  <div class="panel" role="dialog" aria-modal="true" aria-label="Rating graph">
    <header>
      <div class="hero">
        <div class="title" data-el="title">Rating</div>
        <div class="value-row">
          <span class="value" data-el="value">\u2013</span>
          <span class="delta flat" data-el="delta"></span>
        </div>
      </div>
      <div class="stats">
        <div class="stat"><span>Peak</span><b data-el="peak">\u2013</b></div>
        <div class="stat"><span>Low</span><b data-el="low">\u2013</b></div>
        <div class="stat"><span>Games</span><b data-el="games">\u2013</b></div>
      </div>
      <div class="actions">
        <button class="icon-btn" data-el="refresh" type="button" title="Refresh data" aria-label="Refresh data">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
        </button>
        <button class="icon-btn" data-el="close" type="button" title="Close" aria-label="Close">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </div>
    </header>
    <div class="toolbar">
      <div class="seg" data-el="modes" hidden></div>
      <div class="seg" data-el="ranges" hidden></div>
    </div>
    <div class="chart-wrap" data-el="wrap">
      <div class="chart" data-el="chart"></div>
      <div class="tip" data-el="tip"></div>
      <div class="state" data-el="state">Loading\u2026</div>
    </div>
    <footer><a href="https://www.tradingview.com/" target="_blank" rel="noopener noreferrer">Charts by TradingView</a></footer>
  </div>
</div>
`;

const updateMessages = new BroadcastChannel('userscript_duels_history_messages');
let activeModal = null;

const closeModal = (reason) => activeModal?.close(reason);
// Only close the modal when the user has actually navigated to another page
const closeModalIfNavigated = () => {
    if (activeModal && activeModal.path !== location.pathname) activeModal.close('navigated');
};

const openModal = (partner = null) => {
    closeModal('reopened');

    const host = document.createElement('div');
    host.id = MODAL_HOST_ID;
    const root = host.attachShadow({ mode: 'open' });

    // Constructable stylesheets are not affected by the page's CSP; fall back to <style> otherwise.
    try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(MODAL_CSS);
        root.adoptedStyleSheets = [sheet];
    } catch (e) {
        const style = document.createElement('style');
        style.textContent = MODAL_CSS;
        root.append(style);
    }
    const template = document.createElement('template');
    template.innerHTML = MODAL_HTML;
    root.append(template.content);
    document.body.append(host);

    const el = {};
    root.querySelectorAll('[data-el]').forEach(node => { el[node.dataset.el] = node; });
    const overlay = root.querySelector('.overlay');

    const view = {
        chart: null,
        series: null,
        data: {},          // mode -> { points, meta }
        mode: 'overall',
        range: 'All',
        refreshTimer: null,
    };
    const setState = (html) => {
        el.state.hidden = html == null;
        if (html != null) el.state.innerHTML = html;
    };

    const titleFor = (mode) => {
        if (partner) return 'Team rating';
        return mode == 'overall' ? 'Rating' : `${modeToLabel(mode)} rating`;
    };

    const updateStats = () => {
        const d = view.data[view.mode];
        if (! d || ! view.chart) return;
        const n = d.points.length;
        let i0 = 0, i1 = n - 1;
        const range = view.chart.timeScale().getVisibleLogicalRange();
        if (range) {
            i0 = Math.max(0, Math.ceil(range.from));
            i1 = Math.min(n - 1, Math.floor(range.to));
        }
        if (i1 < i0) i0 = i1;

        let peak = -Infinity, low = Infinity, games = 0;
        for (let i = i0; i <= i1; i++) {
            const v = d.points[i].value;
            if (v > peak) peak = v;
            if (v < low) low = v;
            games += d.meta.get(d.points[i].time).games;
        }
        const base = i0 > 0 ? d.points[i0 - 1].value
                            : d.points[0].value - d.meta.get(d.points[0].time).change;
        const change = d.points[i1].value - base;

        el.value.textContent = fmt(d.points[i1].value);
        el.delta.textContent = signed(change);
        el.delta.className = `delta ${deltaClass(change)}`;
        el.peak.textContent = fmt(peak);
        el.low.textContent = fmt(low);
        el.games.textContent = games.toLocaleString();
    };

    const markActiveRange = () => {
        el.ranges.querySelectorAll('button').forEach(b => {
            b.classList.toggle('active', b.dataset.range == view.range);
        });
    };

    const applyRange = (label) => {
        const d = view.data[view.mode];
        if (! d || ! view.chart) return;
        view.range = label;
        const n = d.points.length;
        const spec = RANGES.find(r => r.label == label);
        const timeScale = view.chart.timeScale();
        if (! spec || ! spec.days) {
            timeScale.fitContent();
        } else {
            timeScale.setVisibleLogicalRange({ from: Math.max(-0.5, n - 1 - spec.days - 0.5), to: n - 0.5 });
        }
        markActiveRange();
        updateStats();
    };

    const clearActiveRange = () => {
        view.range = null;
        markActiveRange();
    };

    const renderModes = () => {
        const available = MODES.filter(m => view.data[m]);
        el.modes.hidden = available.length < 2;
        el.modes.innerHTML = available.map(m =>
            `<button type="button" data-mode="${m}" class="${m == view.mode ? 'active' : ''}">${modeToLabel(m)}</button>`
        ).join('');
    };

    const renderRanges = () => {
        const n = view.data[view.mode].points.length;
        const items = RANGES.filter(r => ! r.days || r.days < n - 1);
        if (view.range && ! items.some(r => r.label == view.range)) view.range = 'All';
        el.ranges.hidden = items.length < 2;
        el.ranges.innerHTML = items.map(r =>
            `<button type="button" data-range="${r.label}">${r.label}</button>`
        ).join('');
    };

    const setMode = (mode) => {
        view.mode = mode;
        const d = view.data[mode];
        el.title.textContent = titleFor(mode);
        renderModes();
        renderRanges();
        view.series.setData(d.points);
        requestAnimationFrame(() => applyRange(view.range || 'All'));
    };
    const createChart = () => {
        const LW = LightweightCharts;
        const muted = 'rgba(255, 255, 255, 0.38)';

        view.chart = LW.createChart(el.chart, {
            autoSize: true,
            layout: {
                background: { type: 'solid', color: 'transparent' },
                textColor: muted,
                fontFamily: FONT,
                fontSize: 12,
            },
            grid: {
                vertLines: { visible: false },
                horzLines: { color: 'rgba(255, 255, 255, 0.05)' },
            },
            rightPriceScale: {
                borderVisible: false,
                scaleMargins: { top: 0.14, bottom: 0.08 },
            },
            timeScale: {
                borderVisible: false,
                timeVisible: false,
                fixLeftEdge: true,
                fixRightEdge: true,
                minBarSpacing: 0.05,
            },
            crosshair: {
                mode: LW.CrosshairMode.Magnet,
                vertLine: { color: 'rgba(255, 255, 255, 0.2)', width: 1, style: LW.LineStyle.Dashed, labelVisible: false },
                horzLine: { visible: false, labelVisible: false },
            },
            localization: { priceFormatter: v => Math.round(v).toLocaleString() },
        });

        view.series = view.chart.addAreaSeries({
            lineColor: ACCENT,
            lineWidth: 2,
            topColor: 'rgba(246, 201, 69, 0.22)',
            bottomColor: 'rgba(246, 201, 69, 0)',
            priceLineVisible: false,
            lastValueVisible: false,
            crosshairMarkerRadius: 5,
            crosshairMarkerBackgroundColor: ACCENT,
            crosshairMarkerBorderColor: '#19193a',
            crosshairMarkerBorderWidth: 2,
            priceFormat: { type: 'price', precision: 0, minMove: 1 },
        });

        view.chart.timeScale().subscribeVisibleLogicalRangeChange(updateStats);

        view.chart.subscribeCrosshairMove(param => {
            const tip = el.tip;
            const key = param.point && param.time ? normalizeTime(param.time) : null;
            const d = view.data[view.mode];
            const meta = key && d ? d.meta.get(key) : null;
            const point = meta ? param.seriesData.get(view.series) : null;
            if (! point) {
                tip.classList.remove('on');
                return;
            }

            const dateText = parseDayKey(key).toLocaleDateString(undefined,
                { day: 'numeric', month: 'short', year: 'numeric' });
            const detail = meta.games
                ? `<span class="${deltaClass(meta.change)}">${signed(meta.change)}</span> \u00b7 ${meta.games} ${meta.games == 1 ? 'game' : 'games'}`
                : 'No games';
            tip.innerHTML = `<div class="d">${dateText}</div><div class="v">${fmt(point.value)}</div><div class="c">${detail}</div>`;

            const wrapW = el.wrap.clientWidth, wrapH = el.wrap.clientHeight;
            const w = tip.offsetWidth, h = tip.offsetHeight;
            const x = param.point.x;
            const y = view.series.priceToCoordinate(point.value) ?? param.point.y;
            const left = x + 18 + w > wrapW ? x - w - 18 : x + 18;
            const top = Math.min(Math.max(8, y - h / 2), wrapH - h - 8);
            tip.style.left = `${Math.max(0, left)}px`;
            tip.style.top = `${top}px`;
            tip.classList.add('on');
        });

        el.chart.addEventListener('wheel', clearActiveRange, { passive: true });
        el.chart.addEventListener('pointermove', e => { if (e.buttons) clearActiveRange(); });
        el.chart.addEventListener('dblclick', () => applyRange(view.range || 'All'));
        el.chart.addEventListener('pointerleave', () => el.tip.classList.remove('on'));
    };
    const load = async () => {
        let db;
        try {
            db = await openDB();
        } catch (e) {
            setState(`Can\u2019t show the graph: the duels database is missing or outdated.<br>` +
                     `Install <a href="${DUELS_STATISTICS_URL}" target="_blank" rel="noopener noreferrer">Head-to-head duels statistics</a> ` +
                     `(version ${DATABASE_MIN_VERSION - 1}.0 or newer) and let it collect your games.`);
            return;
        }

        let games;
        try {
            const userId = await fetchUserId();
            games = await collectAllGames(db, userId, partner);
        } catch (e) {
            console.error('Rating graph: failed to load games', e);
            setState('Couldn\u2019t load your games. Try refreshing the page.');
            return;
        }

        view.data = {};
        for (const mode of (partner ? ['overall'] : MODES)) {
            const daily = buildDaily(games[mode], mode);
            if (daily) view.data[mode] = daily;
        }
        if (! view.data.overall) {
            setState('No rated games to show yet.');
            return;
        }

        setState(null);
        if (! view.chart) createChart();
        if (! view.data[view.mode]) view.mode = 'overall';
        setMode(view.mode);
    };

    const stopSpinner = () => {
        clearTimeout(view.refreshTimer);
        el.refresh.classList.remove('spin');
    };

    const reload = async () => {
        await load();
        stopSpinner();
    };
    el.modes.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-mode]');
        if (button && button.dataset.mode != view.mode) setMode(button.dataset.mode);
    });
    el.ranges.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-range]');
        if (button) applyRange(button.dataset.range);
    });
    el.refresh.addEventListener('click', () => {
        el.refresh.classList.add('spin');
        updateMessages.postMessage('refresh');
        clearTimeout(view.refreshTimer);
        view.refreshTimer = setTimeout(stopSpinner, 20000);
    });
    el.close.addEventListener('click', () => close('close button'));

    let pressedOnOverlay = false;
    overlay.addEventListener('mousedown', (e) => { pressedOnOverlay = e.target === overlay; });
    overlay.addEventListener('click', (e) => { if (e.target === overlay && pressedOnOverlay) close('backdrop click'); });
    overlay.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });

    const onKeyDown = (e) => {
        if (e.key == 'Escape') {
            e.stopPropagation();
            close('Escape');
        }
    };
    document.addEventListener('keydown', onKeyDown, true);

    function close(reason = 'unknown') {
        document.removeEventListener('keydown', onKeyDown, true);
        stopSpinner();
        if (view.chart) {
            view.chart.remove();
            view.chart = null;
        }
        host.remove();
        if (activeModal === api) activeModal = null;
    }

    const api = { close, reload, path: location.pathname };
    activeModal = api;

    requestAnimationFrame(() => overlay.classList.add('open'));
    el.close.focus();
    load();
};

updateMessages.onmessage = (event) => {
    if (event.data == 'stop' && activeModal) activeModal.reload();
};

const BUTTON_GRADIENT = (alpha) =>
    `linear-gradient(oklch(0.806396 0.103763 288.819 / ${alpha}) 0%, oklch(0.66903 0.139642 286.276 / ${alpha}) 100%)`;
const BUTTON_SHADOW =
    'rgba(0, 0, 0, 0.25) 0px 3.3px 13.5px 0px, ' +
    'oklch(0.999994 0.0000497986 none / 0.2) 0px 0.75px 0px 0px inset, ' +
    'rgba(0, 0, 0, 0.3) 0px -1.5px 0px 0px inset';
const BUTTON_SHADOW_PRESSED =
    'rgba(0, 0, 0, 0.2) 0px 1.5px 6px 0px, ' +
    'oklch(0.999994 0.0000497986 none / 0.15) 0px 0.75px 0px 0px inset, ' +
    'rgba(0, 0, 0, 0.3) 0px -0.75px 0px 0px inset';

// Styled to match GeoGuessr's own secondary buttons
const makeButton = (isTeam) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.ratingModalButton = '';
    Object.assign(button.style, {
        position: 'relative',
        display: 'flex',
        flexShrink: '0',
        alignItems: 'center',
        justifyContent: 'center',
        columnGap: '6px',
        rowGap: '6px',
        boxSizing: 'border-box',
        height: '31px',
        minHeight: '28.002px',
        minWidth: '28.002px',
        margin: '0',
        padding: '3px 12px 4.5px',
        border: 'none',
        borderRadius: '28.002px',
        backgroundColor: 'rgba(0, 0, 0, 0)',
        backgroundImage: BUTTON_GRADIENT(0.2),
        backdropFilter: 'blur(4.5px)',
        boxShadow: BUTTON_SHADOW,
        color: 'oklch(0.999994 0.0000497986 none)',
        fontFamily: 'GeoGuessr, sans-serif',
        fontSize: '12px',
        fontStyle: 'italic',
        fontWeight: '700',
        lineHeight: '18px',
        textAlign: 'center',
        textTransform: 'uppercase',
        whiteSpace: 'nowrap',
        userSelect: 'none',
        cursor: 'pointer',
        outline: '1.5px solid rgba(0, 0, 0, 0)',
        outlineOffset: '1.5px',
        transitionProperty: 'translate, box-shadow, background-image',
        transitionDuration: '0.3s',
        transitionTimingFunction: 'cubic-bezier(0.215, 0.61, 0.355, 1)',
    });
    button.style.setProperty('-webkit-font-smoothing', 'antialiased');

    button.addEventListener('mouseenter', () => { button.style.backgroundImage = BUTTON_GRADIENT(0.3); });
    button.addEventListener('mouseleave', () => {
        button.style.backgroundImage = BUTTON_GRADIENT(0.2);
        button.style.translate = '';
        button.style.boxShadow = BUTTON_SHADOW;
    });
    button.addEventListener('mousedown', () => {
        button.style.translate = '0 1.5px';
        button.style.boxShadow = BUTTON_SHADOW_PRESSED;
    });
    button.addEventListener('mouseup', () => {
        button.style.translate = '';
        button.style.boxShadow = BUTTON_SHADOW;
    });
    button.addEventListener('focus', () => {
        if (button.matches(':focus-visible')) button.style.outlineColor = 'oklch(0.999994 0.0000497986 none / 0.8)';
    });
    button.addEventListener('blur', () => { button.style.outlineColor = 'rgba(0, 0, 0, 0)'; });

    const buttonLabel = document.createElement('span');
    buttonLabel.textContent = `${isTeam ? 'Team r' : 'R'}ating graph`;
    button.append(buttonLabel);
    return button;
};

let lastPage = null;
let graphButton = null;
let graphLineBreak = null;

const runOnProfilePage = async (partner = null) => {
    // some styles are loaded later
    if ((! partner) && ! cn('profile-v2', '_buttons')) return;
    if (partner && ! cn('index', '_actions')) return;

    navigator.locks.request('userscript_duels_graph', async () => {
        let buttonContainer = null;
        if (! partner) buttonContainer = document.querySelector(`.${cn('profile-v2', '_buttons')}`);
        else buttonContainer = document.querySelector(`.${cn('index', '_actions')}`);
        if (! buttonContainer) return;

        if (lastPage == location.pathname) return;
        lastPage = location.pathname;

        if (graphButton) {
            graphLineBreak?.remove();
            graphButton.remove();
            graphButton = null;
            graphLineBreak = null;
        }
        closeModalIfNavigated();

        openDB().then(async (db) => {
            if (partner && db.version < DATABASE_MIN_TEAM_DUELS_VERSION) return;

            const userId = await fetchUserId();
            const latest = await extremalGameDate(db, userId, true, partner);

            graphButton = makeButton(partner != null);
            buttonContainer.insertAdjacentElement('afterbegin', graphButton);
            if (partner) {
                buttonContainer.style.gap = '0.5rem 1rem';
                graphLineBreak = document.createElement('div');
                graphLineBreak.style.cssText = 'flex-basis: 100%; height: 0';
                graphButton.insertAdjacentElement('afterend', graphLineBreak);
            }
            graphButton.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                try {
                    openModal(partner);
                } catch (e) {
                    console.error('[Rating graph modal] failed to open', e);
                }
            });
        }).catch((e) => {
            if (e) console.warn('Rating graph:', e);
        });
    });
};

const run = async () => {
    if (location.pathname.match(/^\/(..\/)?me\/profile$/)) {
        scanStyles().then(runOnProfilePage);
    } else if (location.pathname.match(/^\/(..\/)?user/)) {
        const partner = location.pathname.split('/').pop();
        scanStyles().then(runOnProfilePage(partner));
    } else {
        lastPage = null;
        closeModalIfNavigated();
    }
};
new MutationObserver(run).observe(document.body, { subtree: true, childList: true });
run();

})();
