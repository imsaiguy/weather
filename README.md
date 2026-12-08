# Weather

Personal weather web app (PWA). No ads, no accounts, no API keys.

**Data:** National Weather Service / NOAA (`api.weather.gov`) for current conditions
(nearest airport station), hourly and 7-day forecasts, alerts and the forecaster's
discussion. Radar is NOAA MRMS base reflectivity. US locations only.
Place search uses Open-Meteo geocoding / Zippopotam just to turn names and ZIPs into coordinates.

## Run locally

```powershell
python -m http.server 8765
```

Open http://localhost:8765. Test a place directly with `?lat=39.74&lon=-104.99&name=Denver`.

## Put it on your iPhone

The app has to be served over HTTPS (for location and Add to Home Screen).
Free options: GitHub Pages or Cloudflare Pages (just upload this folder).
Then in Safari: open the URL, Share, **Add to Home Screen**.

## Files

- `index.html`, `style.css`, `app.js`: the app
- `sw.js`, `manifest.webmanifest`, `icons/`: installable/offline support
- `vendor/`: Leaflet 1.9.4 (radar map)

## Releasing a change

The version string `2026-12-08j` appears in three places: `APP_VERSION` in `app.js`, the
`app-version` meta tag, and the `?v=` on the script and stylesheet in `index.html`.
Change all of them together on every release. If a phone ever loads an old page next to a
new script, `app.js` notices the mismatch, clears its cached copies once and reloads.
