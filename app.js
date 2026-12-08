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

/* ---------- version check ----------
   index.html carries the same version number. If a phone has cached an old index.html next to a new
   app.js (or the reverse), the two disagree about which elements exist and the page can half-draw.
   When they disagree, drop the cached copies once and reload with a fresh URL. */

const APP_VERSION = '2026-12-08l';

const needsHeal = (() => {
  const meta = document.querySelector('meta[name="app-version"]');
  if (meta && meta.content === APP_VERSION) return false;
  try {
    if (sessionStorage.getItem('wx.healed') === APP_VERSION) return false; // already tried; don't loop
    sessionStorage.setItem('wx.healed', APP_VERSION);
  } catch { return false; }
  return true;
})();

if (needsHeal) {
  (async () => {
    try { for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); } catch { /* ignore */ }
    try { for (const k of await caches.keys()) await caches.delete(k); } catch { /* ignore */ }
    const u = new URL(location.href);
    u.searchParams.set('_v', Date.now());
    location.replace(u.toString());
  })();
}

/* Attach a listener only if the element exists in the page that was actually loaded. */
function on(sel, ev, fn) { const el = document.querySelector(sel); if (el) el.addEventListener(ev, fn); }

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
  if (/few clouds|scattered clouds/.test(t)) return isDay ? '🌤️' : '🌙';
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

/* Latest reading from each of the five nearest stations; use the nearest one unless a farther one
   is clearly fresher. (A station can go quiet for hours while its neighbours keep reporting.) */
async function getObservation(stationsUrl) {
  const list = await getJson(`${stationsUrl}?limit=5`);
  const readings = await Promise.all(list.features.slice(0, 5).map(async (f) => {
    const id = f.properties.stationIdentifier;
    try {
      const o = (await getJson(`${API}/stations/${id}/observations/latest`, 1)).properties;
      const t = tempF(o.temperature);
      const ms = o.timestamp ? new Date(o.timestamp).getTime() : 0;
      if (t == null || !ms || Date.now() - ms > 3 * 3600e3) return null;
      return {
        ms,
        station: id,
        stationName: f.properties.name,
        time: o.timestamp,
        tempF: t,
        feelsF: tempF(o.heatIndex) ?? tempF(o.windChill),
        desc: o.textDescription || '',
        windMph: speedMph(o.windSpeed),
        gustMph: speedMph(o.windGust),
        windDeg: val(o.windDirection),
        rh: val(o.relativeHumidity),
        dewF: tempF(o.dewpoint),
        visMi: visMiles(o.visibility),
        pressInHg: pressureInHg(o.barometricPressure) ?? pressureInHg(o.seaLevelPressure),
      };
    } catch { return null; }
  }));
  const valid = readings.filter(Boolean); // still ordered nearest first
  if (!valid.length) return null;
  const newest = Math.max(...valid.map((r) => r.ms));
  const best = valid.find((r) => newest - r.ms <= 45 * 60e3);
  const { ms, ...obs } = best;
  return obs;
}

/* Sun elevation in degrees (good to about a degree), used to pick sun or moon icons for past hours. */
function sunElevation(ms, lat, lon) {
  const r = Math.PI / 180;
  const d = ms / 86400000 + 2440587.5 - 2451545.0;
  const g = (357.529 + 0.98560028 * d) % 360;
  const q = (280.459 + 0.98564736 * d) % 360;
  const lam = q + 1.915 * Math.sin(g * r) + 0.020 * Math.sin(2 * g * r);
  const e = 23.439 - 0.00000036 * d;
  const ra = Math.atan2(Math.cos(e * r) * Math.sin(lam * r), Math.cos(lam * r)) / r;
  const dec = Math.asin(Math.sin(e * r) * Math.sin(lam * r));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const ha = (gmst * 15 + lon - ra) * r;
  return Math.asin(Math.sin(lat * r) * Math.sin(dec) + Math.cos(lat * r) * Math.cos(dec) * Math.cos(ha)) / r;
}

/* Last ~26 hours of observations from one station, reduced to one reading per clock hour. */
async function getHistory(station, lat, lon) {
  const start = new Date(Date.now() - 26 * 3600e3).toISOString();
  const data = await getJson(`${API}/stations/${station}/observations?start=${encodeURIComponent(start)}&limit=150`, 2);
  const byHour = new Map();
  for (const f of data.features) {
    const p = f.properties;
    const temp = tempF(p.temperature);
    if (temp == null || !p.timestamp) continue;
    const ms = new Date(p.timestamp).getTime();
    const key = Math.round(ms / 3600e3);
    const dist = Math.abs(ms - key * 3600e3);
    const prev = byHour.get(key);
    if (!prev || dist < prev.dist) byHour.set(key, { dist, p, temp });
  }
  const rows = [...byHour.keys()].sort((a, b) => a - b).map((k) => {
    const { p, temp } = byHour.get(k);
    const mm = val(p.precipitationLastHour);
    return {
      t: new Date(k * 3600e3).toISOString(),
      tempF: temp,
      short: p.textDescription || '',
      windMph: speedMph(p.windSpeed),
      windDeg: val(p.windDirection),
      precipIn: mm != null ? mm / 25.4 : null,
      isDay: sunElevation(k * 3600e3, lat, lon) > -0.83,
    };
  });
  // Some readings have no text description; borrow the nearest one that does.
  rows.forEach((r, i) => {
    if (r.short) return;
    for (let d = 1; d < rows.length; d++) {
      const near = (rows[i - d] && rows[i - d].short) || (rows[i + d] && rows[i + d].short);
      if (near) { r.short = near; return; }
    }
  });
  return rows;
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

/* ---------- rain so far: NOAA MRMS radar rainfall estimates ----------
   NOAA publishes the latest 1-, 3-, 6-, 12-, 24-hour rain accumulations (radar-based, 1 km). Asking for the
   pixel at a point gives "rain in the last k hours". The service says inches but the numbers are millimetres. */

const QPE = 'https://mapservices.weather.noaa.gov/raster/rest/services/obs/mrms_qpe/ImageServer';

function qpeRegion(lat, lon) {
  if (lat >= 17 && lat <= 19.5 && lon >= -68.5 && lon <= -64) return 'carib';
  if (lat >= 18 && lat <= 23 && lon >= -161 && lon <= -154) return 'hawaii';
  if (lat >= 54.5 && (lon < -129 || lon > 172)) return 'alaska';
  return 'conus';
}

async function qpeInches(region, hours, lat, lon) {
  const params = new URLSearchParams({
    geometry: JSON.stringify({ x: lon, y: lat, spatialReference: { wkid: 4326 } }),
    geometryType: 'esriGeometryPoint',
    returnGeometry: 'false',
    returnCatalogItems: 'false',
    mosaicRule: JSON.stringify({ mosaicMethod: 'esriMosaicAttribute', where: `name='${region}_QPE_${String(hours).padStart(2, '0')}H'` }),
    f: 'json',
  });
  const r = await getJson(`${QPE}/identify?${params}`, 2);
  const mm = parseFloat(r.value);
  return Number.isFinite(mm) && mm >= 0 ? mm / 25.4 : null; // negative = no radar coverage
}

async function qpeValidEnd(region) {
  const params = new URLSearchParams({ where: `name='${region}_QPE_01H'`, outFields: 'idp_validendtime', returnGeometry: 'false', f: 'json' });
  const r = await getJson(`${QPE}/query?${params}`, 2);
  const f = r.features && r.features[0];
  return f ? f.attributes.idp_validendtime : null;
}

/* Returns { end, knots: [[hoursBack, inches], ...] }: rain in the k hours before `end`. Needs the 24 h value. */
async function getObservedRain(lat, lon) {
  const region = qpeRegion(lat, lon);
  const windows = [1, 3, 6, 12, 24];
  const [end, ...vals] = await Promise.all([qpeValidEnd(region), ...windows.map((h) => qpeInches(region, h, lat, lon))]);
  if (!end || vals[vals.length - 1] == null) return null;
  const knots = [[0, 0]];
  let top = 0;
  windows.forEach((h, i) => {
    if (vals[i] == null) return;
    top = Math.max(top, vals[i]); // longer windows can't hold less rain than shorter ones
    knots.push([h, top]);
  });
  return { end, knots };
}

/* ---------- rain this year: NOAA gauge records via ACIS (Regional Climate Centers) ----------
   Adds up the nearest suitable weather station's daily precipitation from Jan 1 to yesterday (local dates).
   Official airport stations are preferred; volunteer gauges are the fallback. */

const ACIS = 'https://data.rcc-acis.org';

async function acis(path, body) {
  let lastErr;
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(`${ACIS}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`ACIS ${r.status}`);
      const j = await r.json();
      if (j.error) throw new Error(j.error);
      return j;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

const miles = (la1, lo1, la2, lo2) => {
  const rad = Math.PI / 180;
  const a = Math.sin(((la2 - la1) * rad) / 2) ** 2 + Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(((lo2 - lo1) * rad) / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(a));
};

/* Local calendar facts for `tz` right now: today's date, yesterday's date, ms since local midnight. */
function localDay(tz, nowMs = Date.now()) {
  const p = {};
  for (const x of fmt({ year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }, tz).formatToParts(new Date(nowMs))) p[x.type] = x.value;
  const sinceMidnight = ((Number(p.hour) * 60 + Number(p.minute)) * 60 + Number(p.second)) * 1000;
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const todayUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day));
  return { year: Number(p.year), today: iso(todayUtc), yesterday: iso(todayUtc - 86400e3), midnightMs: nowMs - sinceMidnight };
}

/* Returns { inches, station, miles, through, missing } or null (or inches 0 on Jan 1). */
async function getYearRain(lat, lon, tz) {
  const d = localDay(tz);
  const jan1 = `${d.year}-01-01`;
  if (d.yesterday < jan1) return { inches: 0, station: null, miles: 0, through: null, missing: 0 };

  const dLat = 0.35, dLon = 0.35 / Math.max(Math.cos((lat * Math.PI) / 180), 0.2);
  const meta = await acis('StnMeta', {
    bbox: `${(lon - dLon).toFixed(3)},${(lat - dLat).toFixed(3)},${(lon + dLon).toFixed(3)},${(lat + dLat).toFixed(3)}`,
    elems: 'pcpn',
    meta: 'name,ll,sids,uid,valid_daterange',
  });
  const recent = new Date(Date.parse(d.yesterday) - 4 * 86400e3).toISOString().slice(0, 10);
  const cands = (meta.meta || [])
    .map((s) => {
      const vd = s.valid_daterange && s.valid_daterange[0];
      const official = (s.sids || []).some((x) => / (1|3|5)$/.test(x) && !/^US1/.test(x)); // WBAN / FAA / ICAO ids = airport stations
      return s.ll && vd && vd[0] <= jan1 && vd[1] >= recent
        ? { uid: s.uid, name: s.name, official, miles: miles(lat, lon, s.ll[1], s.ll[0]) }
        : null;
    })
    .filter(Boolean)
    .sort((a, b) => (a.official === b.official ? a.miles - b.miles : a.official ? -1 : 1));
  // an official station within 20 miles beats a closer volunteer gauge
  const ordered = [...cands.filter((c) => c.official && c.miles <= 20), ...cands.filter((c) => !(c.official && c.miles <= 20))];

  for (const c of ordered.slice(0, 5)) {
    try {
      const r = await acis('StnData', { uid: c.uid, sdate: jan1, edate: d.yesterday, elems: [{ name: 'pcpn', interval: 'dly' }] });
      let inches = 0, missing = 0;
      for (const [, v] of r.data) {
        if (v === 'M') missing++;
        else if (v !== 'T' && Number.isFinite(parseFloat(v))) inches += parseFloat(v);
      }
      if (missing <= 4) return { inches, station: c.name, miles: c.miles, through: d.yesterday, missing };
    } catch (e) { /* try the next station */ }
  }
  return null;
}

/* "PT6H" / "P1DT6H" -> hours */
function durationHours(iso) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?)?/.exec(iso || '');
  const h = m ? Number(m[1] || 0) * 24 + Number(m[2] || 0) : 0;
  return h > 0 ? h : 1;
}

/* NWS gridded forecast of liquid precipitation comes in multi-hour periods (usually 6 h), in mm.
   Spread each period evenly over its hours and return inches keyed by the hour's start time (ms). */
function parseQpf(data) {
  const q = data.properties && data.properties.quantitativePrecipitation;
  if (!q || !q.values) return null;
  const perMm = /mm/.test(q.uom || '') ? 1 / 25.4 : 1;
  const byHour = {};
  for (const v of q.values) {
    if (v.value == null) continue;
    const [start, dur] = v.validTime.split('/');
    const hours = durationHours(dur);
    const t0 = Date.parse(start);
    for (let h = 0; h < hours; h++) {
      const key = t0 + h * 3600e3;
      byHour[key] = (byHour[key] || 0) + (v.value * perMm) / hours;
    }
  }
  return byHour;
}

async function fetchModel(loc) {
  const pts = (await getJson(`${API}/points/${loc.lat.toFixed(4)},${loc.lon.toFixed(4)}`)).properties;
  const rel = pts.relativeLocation && pts.relativeLocation.properties;
  const [fc, hr, al, ob, afd, gr, rn, yr] = await Promise.allSettled([
    getJson(pts.forecast),
    getJson(pts.forecastHourly),
    getJson(`${API}/alerts/active?point=${loc.lat.toFixed(4)},${loc.lon.toFixed(4)}`),
    getObservation(pts.observationStations).then(async (o) => {
      if (o) o.history = await getHistory(o.station, loc.lat, loc.lon).catch(() => []);
      return o;
    }),
    getAfd(pts.gridId),
    getJson(pts.forecastGridData).then(parseQpf),
    getObservedRain(loc.lat, loc.lon),
    getYearRain(loc.lat, loc.lon, pts.timeZone),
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
    qpf: gr.status === 'fulfilled' ? gr.value : null,
    rain: rn.status === 'fulfilled' ? rn.value : null,
    year: yr.status === 'fulfilled' ? yr.value : null,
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
  const isDay = sunElevation(Date.now(), m.lat, m.lon) > -0.83;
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

const COL = 56; // px per hour. The hour columns and the graph share this width so they line up exactly.

function renderHourly(m) {
  const card = $('#hourlyCard');
  if (!m.hourly || !m.hourly.length) { card.hidden = true; return; }
  const H = m.hourly;

  // Past hours come from the station's observations: the 24 hours before the first forecast hour.
  const t0 = new Date(H[0].t).getTime();
  const past = ((m.obs && m.obs.history) || []).filter((h) => {
    const ms = new Date(h.t).getTime();
    return ms < t0 && ms >= t0 - 24 * 3600e3;
  });

  // NWS flags the hour around sunset/sunrise as day or night loosely, so work it out from the sun instead.
  const dayAt = (iso) => sunElevation(new Date(iso).getTime() + 1800e3, m.lat, m.lon) > -0.83;
  const entries = [
    ...past.map((h) => ({ ...h, past: true, isDay: dayAt(h.t) })),
    ...H.map((h) => ({ ...h, past: false, isDay: dayAt(h.t) })),
  ];

  // One column per clock hour. An hour with no observation gets an empty column so the timeline stays true.
  const base = new Date(entries[0].t).getTime();
  const slotOf = (iso) => Math.round((new Date(iso).getTime() - base) / 3600e3);
  const n = slotOf(entries[entries.length - 1].t) + 1;
  const bySlot = new Map(entries.map((e) => [slotOf(e.t), e]));
  const nowSlot = slotOf(H[0].t);

  // Sunrise / sunset: the column whose hour mark is nearest the moment the sun crosses the horizon gets a marker.
  const HORIZON = -0.83;
  const sunEvent = (ms) => {
    const a = ms - 1800e3, b = ms + 1800e3;
    const ea = sunElevation(a, m.lat, m.lon) - HORIZON, eb = sunElevation(b, m.lat, m.lon) - HORIZON;
    if (ea === 0 || ea * eb > 0) return null;
    let lo = a, hi = b;
    for (let k = 0; k < 14; k++) { // bisect down to a few seconds
      const mid = (lo + hi) / 2;
      if ((sunElevation(mid, m.lat, m.lon) - HORIZON) * ea > 0) lo = mid; else hi = mid;
    }
    return { rise: eb > ea, ms: Math.round((lo + hi) / 2) };
  };

  let lastDay = '';
  let cols = '';
  for (let s = 0; s < n; s++) {
    const iso = new Date(base + s * 3600e3).toISOString();
    const day = weekdayShort(iso, m.tz);
    const dayLabel = day !== lastDay ? esc(day) : '';
    lastDay = day;
    const label = s === nowSlot ? 'Now' : esc(hourLabel(iso, m.tz));
    const e = bySlot.get(s);
    if (!e) {
      cols += `<div class="hr gap"><div class="d">${dayLabel}</div><div class="t">${label}</div><div class="i">·</div><div class="v">–</div></div>`;
      continue;
    }
    // Chance of precipitation rides on the icon as a small badge (forecast hours only).
    const pop = !e.past && e.pop >= 10 ? `<span class="pop">${e.pop}%</span>` : '';
    const ev = sunEvent(base + s * 3600e3);
    let sun = '';
    if (ev) {
      const when = clock(new Date(ev.ms).toISOString(), m.tz);
      sun = `<span class="sunmark" title="${ev.rise ? 'Sunrise' : 'Sunset'} ${when}" aria-label="${ev.rise ? 'Sunrise' : 'Sunset'} ${when}">${ev.rise ? '🌅' : '🌇'}</span>`;
    }
    cols += `<div class="hr${e.past ? ' past' : ''}${s === nowSlot ? ' now' : ''}">
      <div class="d">${dayLabel}</div>
      <div class="t">${label}</div>
      <div class="i">${iconFor(e.short, e.isDay)}${sun}${pop}</div>
      <div class="v">${Math.round(e.tempF)}°</div>
    </div>`;
  }

  // Wind row: an arrow pointing the way the wind blows, and the speed in mph (forecast: NWS hourly; past: the station).
  let windCells = '', anyWind = false;
  for (let s = 0; s < n; s++) {
    const e = bySlot.get(s);
    let mph = e ? e.windMph : null;
    let from = e ? (e.windDeg != null ? e.windDeg : DIRS.indexOf(e.windDir) >= 0 ? DIRS.indexOf(e.windDir) * 22.5 : null) : null;
    if (mph == null) { windCells += '<div class="wc"></div>'; continue; }
    anyWind = true;
    mph = Math.round(mph);
    const arrow = from == null || mph === 0 ? '' : `<svg class="wa" viewBox="0 0 10 10" style="transform:rotate(${Math.round(from + 180)}deg)" aria-hidden="true"><path d="M5 .5 8.6 9 5 7.1 1.4 9z"/></svg>`;
    windCells += `<div class="wc${mph >= 25 ? ' strong' : mph <= 0 ? ' zero' : ''}" title="${from == null ? '' : `From the ${compass(from)}`}">${arrow}${mph === 0 ? 'calm' : mph}</div>`;
  }
  const windRow = anyWind ? `<div class="rainhead">Wind · mph, arrow points downwind</div><div class="windrow">${windCells}</div>` : '';

  // Rain row under the graph: one running total (inches) across the whole window.
  //  - up to Now: NOAA's radar rainfall estimate, counted from the start of its 24 hour window
  //  - from Now on: that total plus NWS's gridded rain forecast
  const fmtRain = (v) => (v <= 0 ? '0″' : v < 0.01 ? '<0.01″' : v < 100 ? `${v.toFixed(2)}″` : `${v.toFixed(1)}″`);
  const obsRain = m.rain && m.rain.knots && m.rain.knots.length > 1 ? m.rain : null;
  const total24 = obsRain ? obsRain.knots[obsRain.knots.length - 1][1] : 0;
  // Rain in the k hours before the estimate ended, interpolated between the 1/3/6/12/24 hour windows.
  const rainIn = (k) => {
    const K = obsRain.knots;
    if (k <= 0) return 0;
    for (let i = 1; i < K.length; i++) {
      if (k <= K[i][0]) return K[i - 1][1] + ((K[i][1] - K[i - 1][1]) * (k - K[i - 1][0])) / (K[i][0] - K[i - 1][0]);
    }
    return K[K.length - 1][1];
  };
  // With a year-to-date gauge total, the row is anchored to it: the gauge total through yesterday is the
  // value at local midnight, and the radar estimate shapes the hours around it (today's rain adds, last night's is taken off).
  const yr = m.year && m.year.station ? m.year : null;
  const ytdBase = yr ? yr.inches : m.year ? 0 : null; // 0 on Jan 1
  const cumulative = (t) => { // radar rain since the start of its window, up to time t (null = before the window)
    if (!obsRain) return null;
    const h = (obsRain.end - t) / 3600e3;
    if (h <= 0) return total24;
    return h <= 24 ? total24 - rainIn(h) : null;
  };
  const midnight = ytdBase != null ? localDay(m.tz).midnightMs : 0;
  const cMid = ytdBase != null && obsRain ? cumulative(midnight) ?? 0 : 0;
  const anchored = ytdBase != null;
  let forecastSum = 0;
  let rain = '';
  for (let s = 0; s < n; s++) {
    let value = null, forecast = false;
    const slotEnd = base + (s + 1) * 3600e3;
    if (s >= nowSlot) {
      forecastSum += (m.qpf && m.qpf[base + s * 3600e3]) || 0;
      if (anchored) { value = ytdBase + (obsRain ? total24 - cMid : 0) + forecastSum; forecast = true; }
      else if (m.qpf || obsRain) { value = total24 + forecastSum; forecast = true; }
    } else if (anchored) {
      const c = cumulative(slotEnd);
      value = obsRain ? (c == null ? null : ytdBase + c - cMid) : ytdBase;
    } else if (obsRain) {
      const c = cumulative(slotEnd);
      value = c; // earlier than the window: blank
    }
    const text = value == null ? '' : fmtRain(Math.max(0, value));
    const cls = value == null ? '' : `${forecast ? ' fc' : ' obs'}${value <= 0.0005 ? ' zero' : ''}`;
    rain += `<div class="rc${cls}">${text}</div>`;
  }
  const rainRow = m.qpf || obsRain || anchored
    ? `<div class="rainhead">Rain · inches, ${anchored ? 'this year, running total' : 'running total'}</div><div class="rainrow">${rain}</div>`
    : '';
  const pastCount = past.length;
  $('#hourly').innerHTML = `<div class="hourly-inner" style="width:${n * COL}px">
    <div class="nowband" style="left:${nowSlot * COL}px;width:${COL}px"></div>
    <div class="hours">${cols}</div>
    ${graphSvg(entries, pastCount, slotOf, n, base, m.tz)}
    ${windRow}
    ${rainRow}
  </div>`;

  card.hidden = false;

  // Open scrolled so "Now" is the first column; the past is one swipe to the left.
  $('#hourly').scrollLeft = Math.max(nowSlot * COL - 4, 0);
}

/* The graph sits directly under the hour columns, one hour per COL pixels, with a vertical line
   through the middle of each hour so a temperature above can be traced down to the curve. */
function graphSvg(entries, pastCount, slotOf, n, base, tz) {
  const W = n * COL, Ht = 150, T = 16, barH = 26;
  const temps = entries.map((e) => e.tempF);
  let lo = Math.min(...temps), hi = Math.max(...temps);
  if (hi - lo < 8) { const mid = (hi + lo) / 2; lo = mid - 4; hi = mid + 4; }
  const plotBottom = Ht - barH - 12;
  const x = (s) => s * COL + COL / 2;
  const y = (t) => T + ((hi - t) * (plotBottom - T)) / (hi - lo);
  const slot = entries.map((e) => slotOf(e.t));

  let grid = '';
  for (let s = 0; s < n; s++) {
    const midnight = hour24(new Date(base + s * 3600e3).toISOString(), tz) === 0;
    grid += `<line class="chart-hour${midnight ? ' midnight' : ''}" x1="${x(s)}" x2="${x(s)}" y1="0" y2="${Ht}"/>`;
  }

  const bars = entries.map((e, i) => {
    const bh = ((e.past ? 0 : e.pop) / 100) * barH;
    return bh > 0.5 ? `<rect class="chart-bar" x="${x(slot[i]) - (COL - 14) / 2}" y="${(Ht - 2 - bh).toFixed(1)}" width="${COL - 14}" height="${bh.toFixed(1)}" rx="2"/>` : '';
  }).join('');

  const pathFor = (from, to) => entries.slice(from, to + 1).map((e, i) => `${i ? 'L' : 'M'}${x(slot[from + i]).toFixed(1)},${y(e.tempF).toFixed(1)}`).join(' ');
  const pastLine = pastCount > 0 ? `<path class="chart-line past" d="${pathFor(0, pastCount)}"/>` : '';
  const futureLine = `<path class="chart-line" d="${pathFor(pastCount, entries.length - 1)}"/>`;
  const dots = entries.map((e, i) => `<circle class="chart-dot${e.past ? ' past' : ''}" cx="${x(slot[i])}" cy="${y(e.tempF).toFixed(1)}" r="3"/>`).join('');

  return `<svg width="${W}" height="${Ht}" viewBox="0 0 ${W} ${Ht}" role="img" aria-label="Temperature graph, one point per hour, lined up under the hourly columns above">
    ${grid}${bars}${pastLine}${futureLine}${dots}
  </svg>`;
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
    map = L.map('map', { zoomControl: true }).setView([lat, lon], 6);
    updateRadarTime();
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
  stopRadarLoop();
  if (radarLayer) radarLayer.setParams({ _t: Date.now() });
  updateRadarTime();
}

/* Radar loop: the WMS lists every frame it holds (about 2 hours, one every ~2 minutes) as its time dimension.
   Take roughly one frame per 10 minutes, load them all as hidden layers, then flip through them. */
let loopLayers = [], loopTimer = null, loopToken = 0;

async function radarFrameTimes() {
  const r = await fetch(`${RADAR_WMS}?service=WMS&version=1.1.1&request=GetCapabilities&_t=${Date.now()}`);
  const xml = await r.text();
  const m = /<Extent[^>]*name="time"[^>]*>([^<]+)</.exec(xml);
  const all = m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
  const picked = all.filter((_, i) => (all.length - 1 - i) % 5 === 0).slice(-12);
  return picked.length >= 3 ? picked : all.slice(-12);
}

function setRadarPlayLabel(text) { $('#radarPlay').textContent = text; }

function stopRadarLoop() {
  loopToken++; // cancels a loop that is still loading
  clearTimeout(loopTimer); loopTimer = null;
  for (const l of loopLayers) map && map.removeLayer(l);
  loopLayers = [];
  if (radarLayer) radarLayer.setOpacity(0.75);
  setRadarPlayLabel('▶ Play loop');
  if (map) updateRadarTime();
}

async function toggleRadarLoop() {
  if (!map || !radarLayer) return;
  if (loopTimer || loopLayers.length) { stopRadarLoop(); return; }
  const token = ++loopToken;
  setRadarPlayLabel('Loading…');
  let times;
  try { times = await radarFrameTimes(); } catch { times = []; }
  if (token !== loopToken) return;
  if (times.length < 3) { setRadarPlayLabel('▶ Play loop'); $('#radarTime').textContent = "Couldn't get the radar frames. Try again in a moment."; return; }

  loopLayers = times.map((t) => L.tileLayer.wms(RADAR_WMS, {
    layers: 'conus_bref_qcd', format: 'image/png', transparent: true, opacity: 0, version: '1.1.1', time: t, attribution: 'Radar: NOAA/NWS',
  }).addTo(map));
  radarLayer.setOpacity(0);

  // wait for the frames to load (but not forever), so the loop doesn't play with holes
  await Promise.race([
    Promise.all(loopLayers.map((l) => new Promise((res) => { if (!l._loading) res(); else l.once('load', res); }))),
    new Promise((res) => setTimeout(res, 9000)),
  ]);
  if (token !== loopToken) return;

  let i = 0;
  const tz = model && model.tz;
  const show = () => {
    loopLayers.forEach((l, k) => l.setOpacity(k === i ? 0.75 : 0));
    $('#radarTime').textContent = `Loop: ${clock(times[i], tz)} (${ago(times[i])}) · frame ${i + 1} of ${times.length}`;
    const last = i === times.length - 1;
    i = (i + 1) % times.length;
    loopTimer = setTimeout(show, last ? 1800 : 550);
  };
  setRadarPlayLabel('⏸ Stop loop');
  show();
}

/* The WMS capabilities name the newest radar frame as the time dimension's default. */
async function updateRadarTime() {
  const el = $('#radarTime');
  try {
    const r = await fetch(`${RADAR_WMS}?service=WMS&version=1.1.1&request=GetCapabilities&_t=${Date.now()}`);
    const xml = await r.text();
    const frame = (xml.match(/<Extent[^>]*name="time"[^>]*default="([^"]+)"/) || xml.match(/<Extent[^>]*default="([^"]+)"[^>]*name="time"/) || [])[1];
    if (!frame) { el.textContent = ''; return; }
    const tz = model && model.tz;
    el.textContent = `Radar frame: ${clock(frame, tz)} (${ago(frame)})`;
  } catch {
    el.textContent = '';
  }
}

function radarWide() { if (map) map.setView([38.5, -96], 4); }
function radarLocal() { if (map && model) map.setView([model.lat, model.lon], 6); }

/* ---------- satellite imagery: NOAA GOES (NESDIS STAR) ---------- */

const SAT = 'https://cdn.star.nesdis.noaa.gov';
// GOES-East (19) and GOES-West (18) regional sectors; lat/lon is each sector's centre. size = still-image size on the server.
const SAT_SECTORS = [
  { id: 'pnw', sat: 'GOES18', name: 'Pacific Northwest', lat: 45.5, lon: -121, size: '1200x1200', gif: '600x600' },
  { id: 'psw', sat: 'GOES18', name: 'Pacific Southwest', lat: 36, lon: -119, size: '1200x1200', gif: '600x600' },
  { id: 'nr', sat: 'GOES19', name: 'Northern Rockies', lat: 45, lon: -108, size: '1200x1200', gif: '600x600' },
  { id: 'sr', sat: 'GOES19', name: 'Southern Rockies', lat: 36, lon: -106, size: '1200x1200', gif: '600x600' },
  { id: 'sp', sat: 'GOES19', name: 'Southern Plains', lat: 33, lon: -98, size: '1200x1200', gif: '600x600' },
  { id: 'umv', sat: 'GOES19', name: 'Upper Mississippi Valley', lat: 44, lon: -93, size: '1200x1200', gif: '600x600' },
  { id: 'cgl', sat: 'GOES19', name: 'Great Lakes', lat: 43, lon: -84, size: '1200x1200', gif: '600x600' },
  { id: 'se', sat: 'GOES19', name: 'Southeast', lat: 32, lon: -83, size: '1200x1200', gif: '600x600' },
  { id: 'ne', sat: 'GOES19', name: 'Northeast', lat: 42.5, lon: -73.5, size: '1200x1200', gif: '600x600' },
  { id: 'ak', sat: 'GOES18', name: 'Alaska', lat: 63, lon: -150, size: '1000x1000', gif: '1000x1000' },
  { id: 'hi', sat: 'GOES18', name: 'Hawaii', lat: 21, lon: -157, size: '1200x1200', gif: '600x600' },
  { id: 'car', sat: 'GOES19', name: 'Caribbean', lat: 18, lon: -66, size: '1000x1000', gif: '1000x1000' },
];
const SAT_PRODUCTS = [
  { id: 'GEOCOLOR', label: 'Natural color', note: 'Natural color by day; at night, clouds show as grey over city lights.' },
  { id: '13', label: 'Infrared', note: 'Infrared shows cloud-top temperature, so it works day and night: brighter and whiter means higher, colder, stronger clouds.' },
  { id: '09', label: 'Water vapor', note: 'Water vapor shows moisture in the middle of the atmosphere, useful for spotting storm systems and jet-stream dry air even where there are no clouds.' },
];
let satView = null; // 'local' | 'us' | 'hemi'
let satProduct = 'GEOCOLOR';
let satLoop = false;
let satPlace = '';
const satLoopOk = new Map();
let satNotice = ''; // shown under the image when a loop can't be played

function nearestSatSector(lat, lon) {
  let best = null;
  for (const s of SAT_SECTORS) {
    const d = miles(lat, lon, s.lat, s.lon);
    if (!best || d < best.d) best = { s, d };
  }
  return best && best.d <= 800 ? best.s : null; // farther than that and the point is outside every regional view
}

/* Which image to show for the current place, view and image type. */
function satSource() {
  const m = model;
  const west = m.lon < -105;
  const prod = satProduct;
  const t = Math.floor(Date.now() / 300000);
  const sector = nearestSatSector(m.lat, m.lon);
  if (satView === 'local' && sector) {
    return {
      label: sector.name,
      still: `${SAT}/${sector.sat}/ABI/SECTOR/${sector.id}/${prod}/${sector.size}.jpg?t=${t}`,
      loop: `${SAT}/${sector.sat}/ABI/SECTOR/${sector.id}/${prod}/${sector.sat}-${sector.id.toUpperCase()}-${prod}-${sector.gif}.mp4`,
    };
  }
  if (satView === 'us') {
    const sat = west ? 'GOES18' : 'GOES19';
    return {
      label: `Continental US (${west ? 'GOES-West' : 'GOES-East'})`,
      still: `${SAT}/${sat}/ABI/CONUS/${prod}/1250x750.jpg?t=${t}`,
      loop: `${SAT}/${sat}/ABI/CONUS/${prod}/${sat}-CONUS-${prod}-625x375.mp4`,
    };
  }
  const sat = west ? 'GOES18' : 'GOES19';
  return { label: `Full disk (${west ? 'GOES-West' : 'GOES-East'})`, still: `${SAT}/${sat}/ABI/FD/${prod}/678x678.jpg?t=${t}`, loop: null };
}

function renderSat({ reload = false } = {}) {
  if (!model) return;
  const sector = nearestSatSector(model.lat, model.lon);
  if (!satView || (satView === 'local' && !sector)) satView = sector ? 'local' : 'us';
  const views = [
    ...(sector ? [{ id: 'local', label: `Near me` }] : []),
    { id: 'us', label: 'Whole US' },
    { id: 'hemi', label: 'Full disk' },
  ];
  $('#satView').innerHTML = views.map((v) => `<button type="button" class="satbtn${v.id === satView ? ' active' : ''}" data-view="${v.id}" aria-pressed="${v.id === satView}">${v.label}</button>`).join('');
  $('#satProduct').innerHTML = SAT_PRODUCTS.map((p) => `<button type="button" class="satbtn${p.id === satProduct ? ' active' : ''}" data-prod="${p.id}" aria-pressed="${p.id === satProduct}">${p.label}</button>`).join('');

  const src = satSource();
  if (!src.loop) satLoop = false;
  const loopBtn = $('#satLoop');
  loopBtn.hidden = !src.loop || satLoopOk.get(src.loop) === false;
  if (src.loop && !satLoopOk.has(src.loop)) { // some views have no loop video: find out once, then hide the button
    const u = src.loop;
    fetch(u, { method: 'HEAD' }).then((r) => r.ok).catch(() => false).then((ok) => { satLoopOk.set(u, ok); if (!ok) renderSat(); });
  }
  loopBtn.textContent = satLoop ? 'Stop loop' : 'Play loop';
  $('#satMeta').textContent = src.label + (satLoop ? ' · last few hours' : ' · latest image');
  $('#satNote').textContent = (satNotice ? `${satNotice} ` : '') + SAT_PRODUCTS.find((p) => p.id === satProduct).note;

  const img = $('#satImg'), vid = $('#satVideo'), msg = $('#satMsg');
  const fallBack = (why) => { satLoop = false; satNotice = why; renderSat(); };
  img.hidden = satLoop;
  vid.hidden = !satLoop;
  if (satLoop) {
    img.dataset.url = '';
    if (vid.dataset.url !== src.loop) {
      vid.dataset.url = src.loop;
      msg.textContent = 'Loading loop…';
      vid.onloadeddata = () => { msg.textContent = ''; };
      vid.onerror = () => fallBack("The loop isn't available for this view right now. Showing the latest image.");
      vid.src = src.loop;
      vid.play().catch(() => {});
    }
  } else {
    vid.pause();
    vid.removeAttribute('src');
    vid.dataset.url = '';
    let url = src.still;
    if (reload) url += `&r=${Date.now()}`;
    if (img.dataset.url !== url) {
      img.dataset.url = url;
      msg.textContent = 'Loading image…';
      img.onload = () => { msg.textContent = ''; };
      img.onerror = () => { msg.textContent = "Couldn't load the satellite image. Try Reload image."; };
      img.src = url;
    }
  }
  $('#satCard').hidden = false;
}

function satClick(e) {
  const b = e.target.closest('button');
  if (!b) return;
  satNotice = '';
  if (b.dataset.view) { satView = b.dataset.view; satLoop = false; }
  else if (b.dataset.prod) satProduct = b.dataset.prod;
  else return;
  renderSat();
}

/* ---------- earthquakes: USGS ---------- */

const QUAKE_API = 'https://earthquake.usgs.gov/fdsnws/event/1/query';
const QUAKE_MILES = 100;
let quakeToken = 0;

/* USGS describes a place as "8 km WSW of Kenwood, CA"; show miles instead. */
const quakePlace = (p) => (p || 'Unknown location').replace(/^(\d+(?:\.\d+)?) km /, (_, km) => `${Math.max(1, Math.round(km * 0.621371))} mi `);

async function quakeQuery(params) {
  const q = new URLSearchParams({ format: 'geojson', orderby: 'time', ...params });
  const j = await getJson(`${QUAKE_API}?${q}`, 2);
  return (j.features || []).map((f) => ({
    mag: f.properties.mag,
    place: f.properties.place,
    ms: f.properties.time,
    url: f.properties.url,
    lat: f.geometry.coordinates[1],
    lon: f.geometry.coordinates[0],
    depthKm: f.geometry.coordinates[2],
  }));
}

function quakeList(items, { showDistance, tz, lat, lon }) {
  if (!items.length) return '';
  return items.map((e) => {
    const mag = e.mag == null ? '–' : e.mag.toFixed(1);
    const cls = e.mag >= 6 ? ' m6' : e.mag >= 5 ? ' m5' : e.mag >= 3 ? ' m3' : '';
    const iso = new Date(e.ms).toISOString();
    const away = showDistance ? ` · ${Math.round(miles(lat, lon, e.lat, e.lon))} mi from you` : '';
    return `<li><a href="${esc(e.url)}" target="_blank" rel="noopener"><span class="qm${cls}">${mag}</span><span class="qi"><span class="qp">${esc(quakePlace(e.place))}</span><br><span class="qt">${esc(ago(iso))} · ${esc(dayTime(iso, tz))}${away}</span></span></a></li>`;
  }).join('');
}

async function renderQuakes(m) {
  const card = $('#quakeCard');
  card.hidden = false;
  const token = ++quakeToken;
  const near = $('#quakeNear'), world = $('#quakeWorld');
  near.innerHTML = world.innerHTML = '<li><span class="none">Loading…</span></li>';
  $('#quakeNearHead').textContent = `Within ${QUAKE_MILES} miles of ${m.place}, last 7 days`;
  const iso = (ms) => new Date(ms).toISOString().slice(0, 19);
  const opts = { tz: m.tz, lat: m.lat, lon: m.lon };
  const [n, w] = await Promise.allSettled([
    quakeQuery({ latitude: m.lat.toFixed(3), longitude: m.lon.toFixed(3), maxradiuskm: Math.round(QUAKE_MILES * 1.609344), starttime: iso(Date.now() - 7 * 86400e3), limit: 200 }),
    quakeQuery({ minmagnitude: 4.5, starttime: iso(Date.now() - 24 * 3600e3), orderby: 'magnitude', limit: 8 }),
  ]);
  if (token !== quakeToken) return; // a newer render replaced this one
  const none = (t) => `<li><span class="none">${t}</span></li>`;
  if (n.status === 'fulfilled') {
    const items = n.value;
    const shown = items.slice(0, 8);
    near.innerHTML = items.length
      ? quakeList(shown, { ...opts, showDistance: true }) + (items.length > shown.length ? none(`+ ${items.length - shown.length} more small quakes in the last 7 days. Biggest of all: M${Math.max(...items.map((e) => e.mag || 0)).toFixed(1)}.`) : '')
      : none('No earthquakes within 100 miles in the last 7 days.');
  } else near.innerHTML = none("Couldn't load nearby earthquakes.");
  if (w.status === 'fulfilled') {
    world.innerHTML = w.value.length ? quakeList(w.value, { ...opts, showDistance: false }) : none('No magnitude 4.5+ earthquakes in the last 24 hours.');
  } else world.innerHTML = none("Couldn't load worldwide earthquakes.");
}

let renderFailed = [];

/* Each section draws on its own, so one that fails can't blank the sections after it. */
function render(m, { stale = false } = {}) {
  model = m;
  renderFailed = [];
  const step = (name, fn) => { try { fn(); } catch (e) { console.error(`render ${name}:`, e); renderFailed.push(name); } };
  step('empty', () => { $('#empty').hidden = true; $('#error').hidden = true; });
  step('alerts', () => renderAlerts(m));
  step('current', () => renderCurrent(m));
  step('hourly', () => renderHourly(m));
  step('daily', () => renderDaily(m));
  step('discussion', () => renderAfd(m));
  step('radar', () => showRadar(m.lat, m.lon));
  step('satellite', () => {
    const id = `${m.lat},${m.lon}`;
    if (id !== satPlace) { satPlace = id; satView = null; satLoop = false; } // keep the choices across refreshes of the same place
    renderSat();
  });
  step('quakes', () => { renderQuakes(m).catch((e) => console.error('quakes:', e)); });
  step('footer', () => {
    $('#wxlink').innerHTML = ` <a href="https://forecast.weather.gov/MapClick.php?lat=${m.lat.toFixed(4)}&lon=${m.lon.toFixed(4)}" target="_blank" rel="noopener">Open this point on weather.gov</a>.`;
    document.title = `${Math.round((m.obs ? m.obs.tempF : m.hourly && m.hourly[0] ? m.hourly[0].tempF : 0))}° ${m.place}`;
  });
  if (stale) setStatus(`Showing saved data from ${clock(new Date(m.fetchedAt).toISOString(), m.tz)}…`);
}

function showError(msg) {
  $('#empty').hidden = true;
  const e = $('#error');
  e.hidden = false;
  e.innerHTML = `<h2>Couldn't load weather</h2><p>${esc(msg)}</p>`;
  for (const id of ['#current', '#hourlyCard', '#dailyCard', '#radarCard', '#afdCard', '#satCard', '#quakeCard']) $(id).hidden = true;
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
    setStatus(`Updated ${clock(new Date().toISOString(), m.tz)}${renderFailed.length ? ` · couldn't draw: ${renderFailed.join(', ')} (try reloading)` : ''}`);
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

on('#search', 'submit', async (e) => {
  e.preventDefault();
  const q = $('#q').value.trim();
  if (!q) return;
  setStatus('Searching…');
  try { await search(q); if ($('#results').hidden) { /* a pick started loading */ } else setStatus(''); }
  catch (err) { setStatus(`Search failed: ${err.message}`); }
});

on('#results', 'click', (e) => {
  const b = e.target.closest('[data-pick]');
  if (b) pick($('#results')._items[Number(b.dataset.pick)]);
});

on('#chips', 'click', (e) => {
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

on('#gps', 'click', () => {
  let loc = locations.find((l) => l.gps);
  if (!loc) loc = addLocation({ id: 'gps', gps: true, name: 'My location', lat: null, lon: null });
  loadLocation(loc);
});

function refresh() {
  const loc = locations.find((l) => l.id === currentId);
  if (loc) loadLocation(loc);
}
on('#refresh', 'click', refresh);
on('#radarRefresh', 'click', reloadRadar);
on('#radarWide', 'click', radarWide);
on('#radarPlay', 'click', toggleRadarLoop);
on('#quakeReload', 'click', () => model && renderQuakes(model));
on('#radarLocal', 'click', radarLocal);
on('#satView', 'click', satClick);
on('#satProduct', 'click', satClick);
on('#satReload', 'click', () => renderSat({ reload: true }));
on('#satLoop', 'click', () => { satLoop = !satLoop; satNotice = ''; renderSat(); });

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && lastUpdated && Date.now() - lastUpdated > REFRESH_MS) refresh();
});
setInterval(() => { if (document.visibilityState === 'visible' && Date.now() - lastUpdated > REFRESH_MS) refresh(); }, 60 * 1000);

/* ---------- start ---------- */

(function init() {
  if (needsHeal) return; // the page is about to reload with fresh files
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
