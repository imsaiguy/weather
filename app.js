'use strict';

/* Personal weather app. All forecast data comes from the National Weather Service
   (NOAA) API at api.weather.gov. Radar is NOAA's MRMS base reflectivity. */

const API = 'https://api.weather.gov';
const RADAR_WMS = 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows';
const REFRESH_MS = 10 * 60 * 1000;

const $ = (s) => document.querySelector(s);

const store = {
  get(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- state ---------- */

let locations = store.get('wx.locations', []);
let currentId = store.get('wx.current', null);
let loadSeq = 0;
let lastUpdated = 0;
let model = null;

/* ---------- network ---------- */

async function getJson(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
      lastErr = new Error(`HTTP ${r.status}`);
      lastErr.status = r.status;
      if (r.status === 404) throw lastErr;
    } catch (e) {
      lastErr = e;
      if (e.status === 404) throw e;
    }
    await new Promise((res) => setTimeout(res, 400 * (i + 1) ** 2));
  }
  throw lastErr;
}

/* ---------- unit helpers ---------- */

const val = (q) => (q && q.value != null ? q.value : null);
const cToF = (c) => (c * 9) / 5 + 32;
const tempF = (q) => { const v = val(q); if (v == null) return null; return /degF/.test(q.unitCode || '') ? v : cToF(v); };
const speedMph = (q) => { const v = val(q); if (v == null) return null; return /m_s-1/.test(q.unitCode || '') ? v * 2.23694 : v * 0.621371; };
const pressureInHg = (q) => { const v = val(q); return v == null ? null : v / 3386.389; };
const visMiles = (q) => { const v = val(q); return v == null ? null : v / 1609.344; };

const DIRS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const compass = (deg) => (deg == null ? '' : DIRS[Math.round(deg / 22.5) % 16]);
const round = (n) => (n == null ? '—' : Math.round(n));
const deg = (n) => (n == null ? '—' : `${Math.round(n)}°`);

function parseWind(str) {
  const nums = (str || '').match(/\d+/g);
  return nums ? Math.max(...nums.map(Number)) : null;
}

/* ---------- icons (emoji from NWS short forecast text) ---------- */

function iconFor(text, isDay = true) {
  const t = (text || '').toLowerCase();
  if (t.includes('thunder')) return '⛈️';
  if (/snow|flurr|blizzard|wintry/.test(t)) return '🌨️';
  if (/sleet|freezing|ice|hail/.test(t)) return '🌨️';
  if (/rain|shower|drizzle/.test(t)) return (/partly|mostly sunny|slight/.test(t) && isDay) ? '🌦️' : '🌧️';
  if (/fog|haze|smoke|mist|dust/.test(t)) return '🌫️';
  if (/overcast|mostly cloudy|^cloudy/.test(t)) return '☁️';
  if (/partly (sunny|cloudy)/.test(t)) return isDay ? '⛅' : '☁️';
  if (/mostly (sunny|clear)/.test(t)) return isDay ? '🌤️' : '🌙';
  if (/sunny|clear|fair/.test(t)) return isDay ? '☀️' : '🌙';
  if (/wind|breezy/.test(t)) return '💨';
  if (/cloud/.test(t)) return '☁️';
  return isDay ? '🌡️' : '🌙';
}

/* ---------- time helpers ---------- */

const fmt = (opts, tz) => new Intl.DateTimeFormat('en-US', { ...opts, timeZone: tz });
const hourLabel = (iso, tz) => fmt({ hour: 'numeric' }, tz).format(new Date(iso));
const hour24 = (iso, tz) => Number(fmt({ hour: 'numeric', hour12: false }, tz).format(new Date(iso))) % 24;
const weekdayShort = (iso, tz) => fmt({ weekday: 'short' }, tz).format(new Date(iso));
const clock = (iso, tz) => fmt({ hour: 'numeric', minute: '2-digit' }, tz).format(new Date(iso));
const dayTime = (iso, tz) => fmt({ weekday: 'short', hour: 'numeric', minute: '2-digit' }, tz).format(new Date(iso));

function ago(iso) {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 2) return 'just now';
  if (m < 90) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}

/* ---------- data fetching and normalising ---------- */

async function getObservation(stationsUrl) {
  const list = await getJson(`${stationsUrl}?limit=5`);
  for (const f of list.features.slice(0, 5)) {
    const id = f.properties.stationIdentifier;
    try {
      const o = (await getJson(`${API}/stations/${id}/observations/latest`, 1)).properties;
      const t = tempF(o.temperature);
      const fresh = o.timestamp && Date.now() - new Date(o.timestamp).getTime() < 3 * 3600 * 1000;
      if (t == null || !fresh) continue;
      const wc = tempF(o.windChill);
      const hi = tempF(o.heatIndex);
      return {
        station: id,
        stationName: f.properties.name,
        time: o.timestamp,
        tempF: t,
        feelsF: hi ?? wc,
        desc: o.textDescription || '',
        windMph: speedMph(o.windSpeed),
        gustMph: speedMph(o.windGust),
        windDeg: val(o.windDirection),
        rh: val(o.relativeHumidity),
        dewF: tempF(o.dewpoint),
        visMi: visMiles(o.visibility),
        pressInHg: pressureInHg(o.barometricPressure) ?? pressureInHg(o.seaLevelPressure),
      };
    } catch { /* try next station */ }
  }
  return null;
}

function normaliseHourly(data) {
  return data.properties.periods.slice(0, 48).map((p) => ({
    t: p.startTime,
    tempF: p.temperatureUnit === 'C' ? cToF(p.temperature) : p.temperature,
    short: p.shortForecast,
    pop: val(p.probabilityOfPrecipitation) ?? 0,
    windMph: parseWind(p.windSpeed),
    windDir: p.windDirection,
    isDay: p.isDaytime,
  }));
}

function normaliseDaily(data) {
  const days = [];
  let cur = null;
  for (const p of data.properties.periods) {
    const temp = p.temperatureUnit === 'C' ? cToF(p.temperature) : p.temperature;
    const pop = val(p.probabilityOfPrecipitation) ?? 0;
    if (p.isDaytime) {
      cur = { name: /^(this |today)/i.test(p.name) ? 'Today' : p.name, hi: temp, lo: null, short: p.shortForecast, pop, detailDay: p.detailedForecast, detailNight: '', isDay: true };
      days.push(cur);
    } else if (cur && cur.lo == null && !cur.closed) {
      cur.lo = temp;
      cur.pop = Math.max(cur.pop, pop);
      cur.detailNight = `${p.name}: ${p.detailedForecast}`;
      cur.closed = true;
    } else {
      cur = { name: p.name, hi: null, lo: temp, short: p.shortForecast, pop, detailDay: '', detailNight: p.detailedForecast, isDay: false, closed: true };
      days.push(cur);
    }
  }
  return days;
}

function normaliseAlerts(data) {
  return data.features.map((f) => ({
    id: f.id,
    event: f.properties.event,
    headline: f.properties.headline,
    severity: f.properties.severity,
    description: f.properties.description,
    instruction: f.properties.instruction,
    ends: f.properties.ends || f.properties.expires,
    sender: f.properties.senderName,
  }));
}

async function getAfd(wfo) {
  const list = await getJson(`${API}/products/types/AFD/locations/${wfo}`);
  const first = list['@graph'] && list['@graph'][0];
  if (!first) return null;
  const p = await getJson(first['@id']);
  return { text: p.productText, time: p.issuanceTime, office: p.issuingOfficeName || p.issuingOffice || wfo };
}

async function fetchModel(loc) {
  const pts = (await getJson(`${API}/points/${loc.lat.toFixed(4)},${loc.lon.toFixed(4)}`)).properties;
  const rel = pts.relativeLocation && pts.relativeLocation.properties;
  const [fc, hr, al, ob, afd] = await Promise.allSettled([
    getJson(pts.forecast),
    getJson(pts.forecastHourly),
    getJson(`${API}/alerts/active?point=${loc.lat.toFixed(4)},${loc.lon.toFixed(4)}`),
    getObservation(pts.observationStations),
    getAfd(pts.gridId),
  ]);
  if (fc.status === 'rejected' && hr.status === 'rejected') throw fc.reason;
  return {
    fetchedAt: Date.now(),
    lat: loc.lat,
    lon: loc.lon,
    place: rel ? `${rel.city}, ${rel.state}` : loc.name,
    tz: pts.timeZone,
    wfo: pts.gridId,
    daily: fc.status === 'fulfilled' ? normaliseDaily(fc.value) : null,
    hourly: hr.status === 'fulfilled' ? normaliseHourly(hr.value) : null,
    alerts: al.status === 'fulfilled' ? normaliseAlerts(al.value) : null,
    obs: ob.status === 'fulfilled' ? ob.value : null,
    afd: afd.status === 'fulfilled' ? afd.value : null,
  };
}

/* ---------- rendering ---------- */

function renderCurrent(m) {
  const el = $('#current');
  const o = m.obs;
  const today = m.daily && m.daily[0];
  const h0 = m.hourly && m.hourly[0];
  if (!o && !h0) { el.hidden = true; return; }

  const temp = o ? o.tempF : h0.tempF;
  const desc = o ? (o.desc || (h0 && h0.short) || '') : h0.short;
  const isDay = h0 ? h0.isDay : true;
  const feels = o && o.feelsF != null ? o.feelsF : null;

  // The forecast high can lag a warmer observation, so never show a high below the current temperature.
  const todayHi = today && today.hi != null ? Math.max(today.hi, temp) : null;
  const hilo = today
    ? `H ${deg(todayHi ?? today.lo)}${todayHi != null && today.lo != null ? `  ·  L ${deg(today.lo)}` : ''}`
    : '';

  const wind = o && o.windMph != null
    ? `${compass(o.windDeg)} ${round(o.windMph)} mph${o.gustMph ? `, gusts ${round(o.gustMph)}` : ''}`
    : (h0 && h0.windMph != null ? `${h0.windDir} ${h0.windMph} mph` : '—');

  const facts = [];
  if (feels != null && Math.abs(feels - temp) >= 1) facts.push(['Feels like', deg(feels)]);
  facts.push(['Wind', wind]);
  if (o) {
    facts.push(['Humidity', o.rh != null ? `${Math.round(o.rh)}%` : '—']);
    facts.push(['Dew point', deg(o.dewF)]);
    facts.push(['Visibility', o.visMi != null ? `${o.visMi >= 10 ? '10+' : o.visMi.toFixed(1)} mi` : '—']);
    facts.push(['Pressure', o.pressInHg != null ? `${o.pressInHg.toFixed(2)} inHg` : '—']);
  }

  const alertsLine = m.alerts && m.alerts.length === 0 ? '<div class="noalerts">No active alerts for this location.</div>' : '';
  const src = o
    ? `Observed at ${esc(o.stationName)} (${esc(o.station)}), ${esc(ago(o.time))}`
    : 'No recent station observation. Showing the forecast for this hour.';

  el.innerHTML = `
    <div class="place">${esc(m.place)}</div>
    <div class="main">
      <div class="icon">${iconFor(desc, isDay)}</div>
      <div class="big">${Math.round(temp)}°</div>
      <div>
        <div class="desc">${esc(desc)}</div>
        <div class="hilo">${esc(hilo)}</div>
      </div>
    </div>
    <div class="facts">${facts.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>
    ${alertsLine}
    <div class="src">${src}</div>`;
  el.hidden = false;
}

function renderAlerts(m) {
  const el = $('#alerts');
  if (!m.alerts || !m.alerts.length) { el.innerHTML = ''; return; }
  el.innerHTML = m.alerts.map((a) => `
    <details class="alert ${esc(a.severity)}">
      <summary>⚠️ ${esc(a.event)}
        <span class="until">${a.ends ? `Until ${esc(dayTime(a.ends, m.tz))}` : ''}${a.sender ? ` · ${esc(a.sender)}` : ''}</span>
      </summary>
      <div class="body">${esc(a.headline || '')}

${esc(a.description || '')}${a.instruction ? `<strong>What to do</strong>${esc(a.instruction)}` : ''}</div>
    </details>`).join('');
}

function renderHourly(m) {
  const card = $('#hourlyCard');
  if (!m.hourly || !m.hourly.length) { card.hidden = true; return; }
  const H = m.hourly;
  $('#strip').innerHTML = H.slice(0, 24).map((h, i) => `
    <div class="hr">
      <div class="t">${i === 0 ? 'Now' : esc(hourLabel(h.t, m.tz))}</div>
      <div class="i">${iconFor(h.short, h.isDay)}</div>
      <div class="v">${Math.round(h.tempF)}°</div>
      <div class="p">${h.pop >= 10 ? `${h.pop}%` : ''}</div>
    </div>`).join('');
  $('#chart').innerHTML = chartSvg(H, m.tz);
  card.hidden = false;
}

function chartSvg(H, tz) {
  if (H.length < 2) return '';
  const W = 720, Ht = 176, L = 14, R = 14, T = 24, B = 22, barH = 30;
  const temps = H.map((h) => h.tempF);
  let lo = Math.min(...temps), hi = Math.max(...temps);
  if (hi - lo < 8) { const mid = (hi + lo) / 2; lo = mid - 4; hi = mid + 4; }
  const plotBottom = Ht - B - barH - 8;
  const x = (i) => L + (i * (W - L - R)) / (H.length - 1);
  const y = (t) => T + ((hi - t) * (plotBottom - T)) / (hi - lo);
  const bw = (W - L - R) / H.length;

  const bars = H.map((h, i) => {
    const bh = (h.pop / 100) * barH;
    return bh > 0.5 ? `<rect class="chart-bar" x="${(x(i) - bw / 2 + 1).toFixed(1)}" y="${(Ht - B - bh).toFixed(1)}" width="${(bw - 2).toFixed(1)}" height="${bh.toFixed(1)}" rx="1.5"/>` : '';
  }).join('');

  const line = H.map((h, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(h.tempF).toFixed(1)}`).join(' ');

  let labels = '';
  H.forEach((h, i) => {
    const hr = hour24(h.t, tz);
    if (hr % 6 === 0 || i === 0) {
      const text = hr === 0 ? weekdayShort(h.t, tz) : hourLabel(h.t, tz);
      labels += `<text class="chart-text" x="${x(i).toFixed(1)}" y="${Ht - 6}">${esc(i === 0 ? 'Now' : text)}</text>`;
      labels += `<text class="chart-temp" x="${x(i).toFixed(1)}" y="${(y(h.tempF) - 8).toFixed(1)}">${Math.round(h.tempF)}°</text>`;
    }
  });

  return `<svg viewBox="0 0 ${W} ${Ht}" role="img" aria-label="Temperature and chance of precipitation, next 48 hours">
    <line class="chart-grid" x1="${L}" x2="${W - R}" y1="${Ht - B}" y2="${Ht - B}"/>
    ${bars}<path class="chart-line" d="${line}"/>${labels}
  </svg>
  <div class="muted small">Next 48 hours · line = temperature, bars = chance of precipitation</div>`;
}

function renderDaily(m) {
  const card = $('#dailyCard');
  if (!m.daily || !m.daily.length) { card.hidden = true; return; }
  const all = m.daily.flatMap((d) => [d.hi, d.lo]).filter((v) => v != null);
  const min = Math.min(...all), max = Math.max(...all);
  const span = Math.max(max - min, 1);
  $('#daily').innerHTML = m.daily.map((d) => {
    const a = d.lo ?? d.hi, b = d.hi ?? d.lo;
    const left = ((a - min) / span) * 100, width = Math.max(((b - a) / span) * 100, 3);
    return `
      <details class="day">
        <summary>
          <span class="n">${esc(d.name)}</span>
          <span class="i">${iconFor(d.short, d.isDay)}</span>
          <span class="p">${d.pop >= 10 ? `${d.pop}%` : ''}</span>
          <span class="range">
            <span class="lo">${d.lo != null ? `${Math.round(d.lo)}°` : ''}</span>
            <span class="track"><span class="fill" style="left:${left.toFixed(1)}%;width:${width.toFixed(1)}%"></span></span>
            <span class="hi">${d.hi != null ? `${Math.round(d.hi)}°` : ''}</span>
          </span>
        </summary>
        <div class="detail">${d.detailDay || d.detailNight ? dayDetail(d) : ''}</div>
      </details>`;
  }).join('');
  card.hidden = false;
}

function dayDetail(d) {
  const parts = [];
  if (d.detailDay) parts.push(`<p><b>${esc(d.name)}.</b> ${esc(d.detailDay)}</p>`);
  if (d.detailNight) {
    const i = d.detailNight.indexOf(': ');
    if (d.detailDay && i > -1) parts.push(`<p><b>${esc(d.detailNight.slice(0, i))}.</b> ${esc(d.detailNight.slice(i + 2))}</p>`);
    else parts.push(`<p><b>${esc(d.name)}.</b> ${esc(d.detailNight)}</p>`);
  }
  return parts.join('');
}

function renderAfd(m) {
  const card = $('#afdCard');
  if (!m.afd) { card.hidden = true; return; }
  $('#afdMeta').textContent = `${m.afd.office} · issued ${dayTime(m.afd.time, m.tz)}`;
  $('#afd').textContent = m.afd.text;
  card.hidden = false;
}

/* ---------- radar ---------- */

let map, radarLayer, marker;

function showRadar(lat, lon) {
  $('#radarCard').hidden = false;
  if (!map) {
    map = L.map('map', { zoomControl: true }).setView([lat, lon], 7);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 12, attribution: '&copy; OpenStreetMap' }).addTo(map);
    radarLayer = L.tileLayer.wms(RADAR_WMS, {
      layers: 'conus_bref_qcd', format: 'image/png', transparent: true, opacity: 0.75, version: '1.1.1',
      attribution: 'Radar: NOAA/NWS',
    }).addTo(map);
    marker = L.circleMarker([lat, lon], { radius: 6, color: '#fff', weight: 2, fillColor: '#e53935', fillOpacity: 1 }).addTo(map);
  } else {
    map.setView([lat, lon], map.getZoom());
    marker.setLatLng([lat, lon]);
    map.invalidateSize();
    reloadRadar();
  }
}

function reloadRadar() {
  if (radarLayer) radarLayer.setParams({ _t: Date.now() });
}

function render(m, { stale = false } = {}) {
  model = m;
  $('#empty').hidden = true;
  $('#error').hidden = true;
  renderAlerts(m);
  renderCurrent(m);
  renderHourly(m);
  renderDaily(m);
  renderAfd(m);
  showRadar(m.lat, m.lon);
  $('#wxlink').innerHTML = ` <a href="https://forecast.weather.gov/MapClick.php?lat=${m.lat.toFixed(4)}&lon=${m.lon.toFixed(4)}" target="_blank" rel="noopener">Open this point on weather.gov</a>.`;
  document.title = `${Math.round((m.obs ? m.obs.tempF : m.hourly && m.hourly[0] ? m.hourly[0].tempF : 0))}° ${m.place}`;
  if (stale) setStatus(`Showing saved data from ${clock(new Date(m.fetchedAt).toISOString(), m.tz)}…`);
}

function showError(msg) {
  $('#empty').hidden = true;
  const e = $('#error');
  e.hidden = false;
  e.innerHTML = `<h2>Couldn't load weather</h2><p>${esc(msg)}</p>`;
  for (const id of ['#current', '#hourlyCard', '#dailyCard', '#radarCard', '#afdCard']) $(id).hidden = true;
  $('#alerts').innerHTML = '';
}

function setStatus(t) { $('#status').textContent = t || ''; }

/* ---------- locations ---------- */

function locId(lat, lon) { return `${lat.toFixed(3)},${lon.toFixed(3)}`; }
const saveLocations = () => store.set('wx.locations', locations);

function addLocation(loc) {
  if (!loc.id) loc.id = locId(loc.lat, loc.lon);
  const existing = locations.find((l) => l.id === loc.id);
  if (!existing) { locations.push(loc); saveLocations(); }
  return existing || loc;
}

function renderChips() {
  $('#chips').innerHTML = locations.map((l) => `
    <span class="chip ${l.id === currentId ? 'active' : ''}" role="tab" aria-selected="${l.id === currentId}">
      <button type="button" data-id="${esc(l.id)}">${l.gps ? '📍 ' : ''}${esc(l.name)}</button>
      <button type="button" class="x" data-del="${esc(l.id)}" aria-label="Remove ${esc(l.name)}">×</button>
    </span>`).join('');
}

function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('This browser has no location support.'));
    navigator.geolocation.getCurrentPosition(resolve, (e) => reject(new Error(e.code === 1 ? 'Location permission was denied.' : 'Could not get your location.')), { timeout: 12000, maximumAge: 5 * 60 * 1000 });
  });
}

async function loadLocation(loc) {
  const seq = ++loadSeq;
  currentId = loc.id;
  store.set('wx.current', currentId);
  renderChips();
  $('#results').hidden = true;

  const cached = store.get(`wx.cache.${loc.id}`);
  if (cached) render(cached, { stale: true }); else setStatus('Loading…');

  try {
    if (loc.gps) {
      try {
        const pos = await getPosition();
        loc.lat = pos.coords.latitude; loc.lon = pos.coords.longitude;
        saveLocations();
      } catch (e) {
        if (loc.lat == null) throw e;
      }
    }
    const m = await fetchModel(loc);
    if (seq !== loadSeq) return;
    store.set(`wx.cache.${loc.id}`, m);
    lastUpdated = Date.now();
    render(m);
    setStatus(`Updated ${clock(new Date().toISOString(), m.tz)}`);
  } catch (e) {
    if (seq !== loadSeq) return;
    if (e.status === 404) {
      showError('The National Weather Service only covers US locations. Try another place.');
      setStatus('');
    } else if (cached) {
      setStatus(`Couldn't reach weather.gov (${e.message}). Showing saved data from ${clock(new Date(cached.fetchedAt).toISOString(), cached.tz)}.`);
    } else {
      showError(`${e.message}. The NWS API is occasionally flaky, so try Refresh in a moment.`);
      setStatus('');
    }
  }
}

/* ---------- search ---------- */

const STATES = { AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming', DC: 'District of Columbia', PR: 'Puerto Rico' };

function showResults(items) {
  const ul = $('#results');
  if (!items.length) { ul.innerHTML = '<li class="none">No matches in the US.</li>'; ul.hidden = false; return; }
  ul.innerHTML = items.map((r, i) => `<li><button type="button" data-pick="${i}">${esc(r.name)} <span class="sub">${esc(r.sub || '')}</span></button></li>`).join('');
  ul.hidden = false;
  ul._items = items;
}

async function search(q) {
  const coords = q.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (coords) {
    const lat = Number(coords[1]), lon = Number(coords[2]);
    return pick({ name: `${lat.toFixed(2)}, ${lon.toFixed(2)}`, lat, lon });
  }
  if (/^\d{5}$/.test(q)) {
    const r = await fetch(`https://api.zippopotam.us/us/${q}`);
    if (!r.ok) return showResults([]);
    const z = await r.json();
    const p = z.places[0];
    return pick({ name: `${p['place name']}, ${p['state abbreviation']}`, lat: Number(p.latitude), lon: Number(p.longitude) });
  }
  const [city, stateRaw] = q.split(',').map((s) => s.trim());
  const hint = (stateRaw || '').toLowerCase();
  const hintFull = (STATES[(stateRaw || '').toUpperCase()] || '').toLowerCase();
  const r = await getJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=15&language=en&format=json&countryCode=US`, 2);
  let res = (r.results || []).filter((x) => x.country_code === 'US');
  if (hint) res = res.filter((x) => (x.admin1 || '').toLowerCase().startsWith(hintFull || hint));
  const items = res.slice(0, 8).map((x) => ({
    name: `${x.name}, ${x.admin1 || ''}`.replace(/, $/, ''),
    sub: x.admin2 ? `${x.admin2}` : '',
    lat: x.latitude, lon: x.longitude,
  }));
  if (items.length === 1) return pick(items[0]);
  showResults(items);
}

function pick(item) {
  const loc = addLocation({ name: item.name, lat: item.lat, lon: item.lon });
  $('#q').value = '';
  loadLocation(loc);
}

/* ---------- wiring ---------- */

$('#search').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('#q').value.trim();
  if (!q) return;
  setStatus('Searching…');
  try { await search(q); if ($('#results').hidden) { /* a pick started loading */ } else setStatus(''); }
  catch (err) { setStatus(`Search failed: ${err.message}`); }
});

$('#results').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pick]');
  if (b) pick($('#results')._items[Number(b.dataset.pick)]);
});

$('#chips').addEventListener('click', (e) => {
  const del = e.target.closest('[data-del]');
  if (del) {
    locations = locations.filter((l) => l.id !== del.dataset.del);
    saveLocations();
    if (currentId === del.dataset.del) {
      currentId = null;
      if (locations.length) loadLocation(locations[0]);
      else { renderChips(); model = null; location.reload(); }
    } else renderChips();
    return;
  }
  const b = e.target.closest('[data-id]');
  if (b) loadLocation(locations.find((l) => l.id === b.dataset.id));
});

$('#gps').addEventListener('click', () => {
  let loc = locations.find((l) => l.gps);
  if (!loc) loc = addLocation({ id: 'gps', gps: true, name: 'My location', lat: null, lon: null });
  loadLocation(loc);
});

function refresh() {
  const loc = locations.find((l) => l.id === currentId);
  if (loc) loadLocation(loc);
}
$('#refresh').addEventListener('click', refresh);
$('#radarRefresh').addEventListener('click', reloadRadar);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && lastUpdated && Date.now() - lastUpdated > REFRESH_MS) refresh();
});
setInterval(() => { if (document.visibilityState === 'visible' && Date.now() - lastUpdated > REFRESH_MS) refresh(); }, 60 * 1000);

/* ---------- start ---------- */

(function init() {
  const qs = new URLSearchParams(location.search);
  if (qs.has('lat') && qs.has('lon')) {
    const lat = Number(qs.get('lat')), lon = Number(qs.get('lon'));
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      const loc = addLocation({ name: qs.get('name') || `${lat.toFixed(2)}, ${lon.toFixed(2)}`, lat, lon });
      currentId = loc.id;
    }
  }
  renderChips();
  const loc = locations.find((l) => l.id === currentId) || locations[0];
  if (loc) loadLocation(loc);

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* app still works without it */ });
  }
})();
