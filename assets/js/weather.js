/* Local weather + forecast from the National Weather Service (the data behind
 * forecast.weather.gov). The NWS exposes it through https://api.weather.gov,
 * which allows cross-origin browser requests and needs no API key.
 * US locations only. */

(function () {
  "use strict";

  const API = "https://api.weather.gov";
  const FALLBACK = { lat: 40.015, lon: -105.2705, name: "Boulder, CO" }; // used if geolocation is denied
  const REFRESH_MS = 15 * 60 * 1000;

  const $ = (id) => document.getElementById(id);
  const headers = { Accept: "application/geo+json" };

  let current = null;     // {lat, lon}
  let refreshTimer = null;

  /* ---------- helpers ---------- */

  async function getJSON(url) {
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`NWS request failed (${res.status}) for ${url}`);
    return res.json();
  }

  const cToF = (c) => (c * 9) / 5 + 32;
  const kmhToMph = (k) => k * 0.621371;
  const paToInHg = (p) => p * 0.00029530;
  const mToMi = (m) => m / 1609.344;
  const round = (n) => Math.round(n);

  function setStatus(msg, isError) {
    const el = $("wx-status");
    el.textContent = msg || "";
    el.classList.toggle("wx-error", !!isError);
  }

  function fmtHour(iso) {
    return new Date(iso).toLocaleTimeString([], { hour: "numeric" });
  }

  function fmtDateTime(iso) {
    return new Date(iso).toLocaleString([], {
      weekday: "short", hour: "numeric", minute: "2-digit"
    });
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function icon(url, alt) {
    // NWS icon URLs accept a size parameter; request a larger one.
    const img = el("img", "wx-icon");
    img.src = url ? url.replace("size=small", "size=medium") : "";
    img.alt = alt || "";
    img.loading = "lazy";
    img.width = 36;
    img.height = 36;
    return img;
  }

  /* ---------- location ---------- */

  function locate() {
    setStatus("Locating…");
    if (!navigator.geolocation) return load(FALLBACK.lat, FALLBACK.lon, "geolocation unavailable");
    navigator.geolocation.getCurrentPosition(
      (pos) => load(pos.coords.latitude, pos.coords.longitude),
      () => load(FALLBACK.lat, FALLBACK.lon, "location permission denied, showing " + FALLBACK.name),
      { timeout: 10000, maximumAge: 10 * 60 * 1000 }
    );
  }

  /* ---------- main load ---------- */

  async function load(lat, lon, note) {
    lat = Number(lat.toFixed(4));   // the API redirects/rejects >4 decimals
    lon = Number(lon.toFixed(4));
    current = { lat, lon };
    $("wx-lat").value = lat;
    $("wx-lon").value = lon;
    setStatus("Loading forecast…");

    try {
      const point = await getJSON(`${API}/points/${lat},${lon}`);
      const p = point.properties;
      const rel = p.relativeLocation && p.relativeLocation.properties;
      $("wx-place").textContent = rel ? `${rel.city}, ${rel.state}` : "Local Weather";

      // Fire everything that only depends on the point lookup in parallel.
      const [daily, hourly, alerts] = await Promise.all([
        getJSON(p.forecast),
        getJSON(p.forecastHourly),
        getJSON(`${API}/alerts/active?point=${lat},${lon}`).catch(() => null)
      ]);

      renderDaily(daily.properties.periods);
      renderHourly(hourly.properties.periods.slice(0, 24));
      renderAlerts(alerts);
      renderMap(lat, lon);
      renderGraph(lat, lon, p);

      // Current conditions come from the nearest station that reports.
      renderCurrent(p.observationStations, hourly.properties.periods[0]).catch(() => {
        $("wx-current").hidden = true;
      });

      const updated = new Date(daily.properties.updateTime || Date.now());
      setStatus(
        `Forecast updated ${updated.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` +
        (note ? ` (${note})` : "")
      );
    } catch (err) {
      console.error(err);
      setStatus(
        "Couldn't load weather. The NWS only covers US locations; check the coordinates and try again.",
        true
      );
    }

    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => current && load(current.lat, current.lon), REFRESH_MS);
  }

  /* ---------- radar + hourly forecast graph ---------- */

  // NWS "tinfo" code for the graph: <zone letter><Y if DST observed><standard UTC offset>,
  // e.g. MY7 = Mountain, DST observed, UTC-7.
  function tinfo(tz) {
    try {
      const off = (ms) => {
        const str = new Date(ms).toLocaleString("en-US", { timeZone: tz, timeZoneName: "shortOffset" });
        const m = str.match(/GMT([+-]\d+)/);
        return m ? parseInt(m[1], 10) : 0;
      };
      const jan = off(Date.UTC(2026, 0, 1)), jul = off(Date.UTC(2026, 6, 1));
      const std = -Math.min(jan, jul);
      const letter = { 4: "A", 5: "E", 6: "C", 7: "M", 8: "P", 9: "A", 10: "H" }[std];
      return letter ? `${letter}${jan !== jul ? "Y" : "N"}${std}` : "MY7";
    } catch (_) {
      return "MY7";
    }
  }

  function renderGraph(lat, lon, p) {
    const card = $("wx-graph-card");
    const wfo = p.cwa || p.gridId;
    const zcode = (p.forecastZone || "").split("/").pop();
    if (!wfo || !zcode) { card.hidden = true; return; }

    const url =
      `https://forecast.weather.gov/meteograms/Plotter.php?lat=${lat}&lon=${lon}` +
      `&wfo=${wfo}&zcode=${zcode}&gset=15&gdiff=3&unit=0&tinfo=${tinfo(p.timeZone)}` +
      `&ahour=0&pcmd=11011111111110000000000000000000000000000000000000000000000` +
      `&lg=en&indu=1!1!1!&dd=&bw=&hrspan=48&pqpfhr=6&psnwhr=6`;

    $("wx-graph").src = url;
    $("wx-graph-link").href =
      `https://forecast.weather.gov/MapClick.php?lat=${lat}&lon=${lon}&unit=0&lg=english&FcstType=graphical`;
    card.hidden = false;
  }

  /* ---------- radar + sky cover map (Leaflet) ---------- */

  // NWS time-enabled radar image service (MRMS base reflectivity, Web Mercator)
  const RADAR_SVC =
    "https://mapservices.weather.noaa.gov/eventdriven/rest/services/radar/radar_base_reflectivity_time/ImageServer";
  const RADAR_FRAMES = 12;      // number of animation frames
  const RADAR_STEP_MIN = 5;     // minutes between frames
  const RADAR_OPACITY = 0.75;

  // Sky cover is built by sampling NWS point forecasts on a lattice that spans the
  // current map view (padded 10%), then interpolating between the sample points.
  const SKY_COLS = 8;           // lattice columns; rows follow the map's aspect ratio
  const SKY_MIN_ROWS = 4;
  const SKY_MAX_ROWS = 8;       // worst case 8 x 8 = 64 samples (~128 requests, cached)
  const SKY_HOURS = 24;         // forecast hours to animate
  const SKY_MIN_ZOOM = 6;       // zoomed out further than this is too coarse to be useful
  const SKY_CONCURRENCY = 6;
  const FRAME_MS = 600;

  let map = null, marker = null, lastKey = null, programmatic = false;
  let mode = "radar";
  let frames = [], frameIdx = 0, playTimer = null, moveTimer = null;
  let skyData = null, skyOverlay = null, skyDots = null, skyToken = 0;
  let osmLayer = null;
  const pointCache = new Map();   // "lat,lon" -> gridpoint URL
  const gridCache = new Map();    // gridpoint URL -> Map(hour ms -> sky cover %)

  function setMapStatus(msg, isError) {
    const e = $("wx-map-status");
    e.textContent = msg || "";
    e.classList.toggle("wx-error", !!isError);
  }

  function stopPlay() {
    clearInterval(playTimer);
    playTimer = null;
    $("wx-play").textContent = "Play";
  }

  function play() {
    if (frames.length < 2) return;
    stopPlay();
    $("wx-play").textContent = "Pause";
    playTimer = setInterval(() => showFrame((frameIdx + 1) % frames.length), FRAME_MS);
  }

  function clearFrames() {
    stopPlay();
    frames.forEach((f) => f.dispose && f.dispose());
    frames = [];
    if (skyOverlay) { map.removeLayer(skyOverlay); skyOverlay = null; }
    if (skyDots) { map.removeLayer(skyDots); skyDots = null; }
    $("wx-slider").max = 0;
    $("wx-frame-label").textContent = "";
  }

  function showFrame(i) {
    if (!frames.length) return;
    frameIdx = i;
    frames[i].show();
    $("wx-slider").value = i;
    $("wx-frame-label").textContent = frames[i].label;
  }

  function startFrames(list) {
    frames = list;
    $("wx-slider").max = list.length - 1;
    showFrame(list.length - 1 > 0 && mode === "radar" ? list.length - 1 : 0);
    play();
  }

  /* ----- radar ----- */

  async function loadRadar() {
    clearFrames();
    setMapStatus("Loading radar…");

    // newest time the service has; fall back to "now - 10 min" if the lookup fails
    let end = Date.now() - 10 * 60000;
    try {
      const res = await fetch(`${RADAR_SVC}?f=json`);
      const info = await res.json();
      end = info.timeInfo.timeExtent[1];
    } catch (_) { /* keep fallback */ }

    if (mode !== "radar") return;           // user switched layers while we waited

    // Request each frame for exactly the current map view, in Web Mercator.
    const b = map.getBounds();
    const size = map.getSize();
    const sw = L.CRS.EPSG3857.project(b.getSouthWest());
    const ne = L.CRS.EPSG3857.project(b.getNorthEast());
    const bbox = [sw.x, sw.y, ne.x, ne.y].join(",");
    const w = Math.round(size.x), h = Math.round(size.y);

    let errors = 0, loaded = 0;
    const list = [];
    for (let k = RADAR_FRAMES - 1; k >= 0; k--) {
      const t = end - k * RADAR_STEP_MIN * 60000;
      const url = `${RADAR_SVC}/exportImage?f=image&format=png32&bbox=${bbox}` +
                  `&bboxSR=3857&imageSR=3857&size=${w},${h}&time=${t}`;
      const ov = L.imageOverlay(url, b, { opacity: 0, interactive: false }).addTo(map);
      ov.on("load", () => { if (++loaded === 1) setMapStatus(""); });
      ov.on("error", () => {
        if (++errors === RADAR_FRAMES) setMapStatus("Radar imagery couldn't be loaded right now.", true);
      });
      const time = new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      list.push({
        label: k === 0 ? `${time} (latest)` : time,
        show() { list.forEach((f) => f.overlay.setOpacity(f === this ? RADAR_OPACITY : 0)); },
        dispose() { map.removeLayer(ov); },
        overlay: ov
      });
    }
    startFrames(list);
  }

  /* ----- sky cover ----- */

  // "validTime": "2026-11-22T18:00:00+00:00/PT3H" series -> Map(hour ms -> value)
  function expandHourly(values) {
    const m = new Map();
    values.forEach(({ validTime, value }) => {
      const [startStr, dur] = validTime.split("/");
      const start = Date.parse(startStr);
      const d = /(\d+)D/.exec(dur), hh = /(\d+)H/.exec(dur);
      const hours = (d ? +d[1] * 24 : 0) + (hh ? +hh[1] : 0) || 1;
      for (let k = 0; k < hours; k++) m.set(start + k * 3600000, value);
    });
    return m;
  }

  // Sky cover series for one lat/lon. Each sample looks up its own forecast office/grid cell,
  // so the lattice can cross office boundaries.
  async function fetchSkyAt(lat, lon) {
    const key = `${lat},${lon}`;
    try {
      let url = pointCache.get(key);
      if (url === undefined) {
        const pt = await getJSON(`${API}/points/${key}`);
        url = pt.properties.forecastGridData;
        pointCache.set(key, url);
      }
      let series = gridCache.get(url);
      if (!series) {
        const g = await getJSON(url);
        series = expandHourly(g.properties.skyCover.values);
        gridCache.set(url, series);
      }
      return series;
    } catch (_) {
      return null;                                   // outside NWS coverage, ocean, or request failed
    }
  }

  async function fetchSky(token) {
    const b = map.getBounds().pad(0.1);
    const sw = L.CRS.EPSG3857.project(b.getSouthWest());
    const ne = L.CRS.EPSG3857.project(b.getNorthEast());
    const cols = SKY_COLS;
    const aspect = (ne.y - sw.y) / (ne.x - sw.x);
    const rows = Math.max(SKY_MIN_ROWS, Math.min(SKY_MAX_ROWS, Math.round(cols * aspect)));

    // Lattice evenly spaced in Web Mercator so it lines up with the image overlay. Row 0 = north.
    const nodes = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const x = sw.x + ((ne.x - sw.x) * c) / (cols - 1);
        const y = ne.y - ((ne.y - sw.y) * r) / (rows - 1);
        const ll = L.CRS.EPSG3857.unproject(L.point(x, y));
        nodes.push({ lat: +ll.lat.toFixed(4), lon: +ll.lng.toFixed(4), series: null });
      }
    }

    let next = 0, done = 0;
    const worker = async () => {
      while (next < nodes.length) {
        if (token !== skyToken) return;              // superseded by a newer request
        const n = nodes[next++];
        n.series = await fetchSkyAt(n.lat, n.lon);
        setMapStatus(`Sampling sky cover forecast… ${++done}/${nodes.length}`);
      }
    };
    await Promise.all(Array.from({ length: SKY_CONCURRENCY }, worker));
    if (token !== skyToken) return null;
    if (nodes.every((n) => !n.series)) throw new Error("no sky cover data");

    const start = Math.floor(Date.now() / 3600000) * 3600000;
    const hours = Array.from({ length: SKY_HOURS }, (_, k) => start + k * 3600000);

    const grids = hours.map((t) => {
      const v = nodes.map((n) => { const x = n.series && n.series.get(t); return x == null ? null : x; });
      const known = v.filter((x) => x !== null);
      const mean = known.length ? known.reduce((a, c) => a + c, 0) / known.length : 0;
      // fill gaps from known neighbours (3x3), else the overall mean
      return v.map((x, idx) => {
        if (x !== null) return x;
        const r = Math.floor(idx / cols), c = idx % cols;
        let sum = 0, cnt = 0;
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
          const rr = r + dr, cc = c + dc;
          if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
          const y = v[rr * cols + cc];
          if (y !== null) { sum += y; cnt++; }
        }
        return cnt ? sum / cnt : mean;
      });
    });

    return { hours, grids, nodes, rows, cols, bounds: b, aspect, cache: {} };
  }

  // Catmull-Rom cubic: smoother than bilinear, no diamond-shaped patches
  const cr = (p0, p1, p2, p3, t) =>
    0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t);

  // White clouds that thicken with cover; overcast tends to light grey
  function skyPixel(v) {
    const t = v / 100;
    const a = Math.pow(Math.max(0, (v - 8) / 92), 1.1) * 0.92;
    const shade = 248 - 60 * t * t;
    return [shade, shade + 3, shade + 8, a];
  }

  function skyDataURL(i) {
    if (skyData.cache[i]) return skyData.cache[i];
    const { rows, cols } = skyData, g = skyData.grids[i];
    const W = 512, H = Math.max(64, Math.min(1024, Math.round(W * skyData.aspect)));
    const cv = document.createElement("canvas");
    cv.width = W; cv.height = H;
    const ctx = cv.getContext("2d");
    const img = ctx.createImageData(W, H);
    const at = (r, c) => g[Math.max(0, Math.min(rows - 1, r)) * cols + Math.max(0, Math.min(cols - 1, c))];

    for (let py = 0; py < H; py++) {
      const fy = (py / (H - 1)) * (rows - 1);
      const r1 = Math.min(Math.floor(fy), rows - 2), ty = fy - r1;
      for (let px = 0; px < W; px++) {
        const fx = (px / (W - 1)) * (cols - 1);
        const c1 = Math.min(Math.floor(fx), cols - 2), tx = fx - c1;
        const row = (r) => cr(at(r, c1 - 1), at(r, c1), at(r, c1 + 1), at(r, c1 + 2), tx);
        let v = cr(row(r1 - 1), row(r1), row(r1 + 1), row(r1 + 2), ty);
        v = Math.max(0, Math.min(100, v));
        const [rr, gg, bb, aa] = skyPixel(v);
        const o = (py * W + px) * 4;
        img.data[o] = rr; img.data[o + 1] = gg; img.data[o + 2] = bb; img.data[o + 3] = aa * 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return (skyData.cache[i] = cv.toDataURL("image/png"));
  }

  function updateDots(i) {
    skyData.nodes.forEach((n, idx) => {
      if (n.dot) n.dot.setTooltipContent(`${Math.round(skyData.grids[i][idx])}% sky cover`);
    });
  }

  async function loadSky() {
    clearFrames();
    if (map.getZoom() < SKY_MIN_ZOOM) {
      setMapStatus("Zoom in a little to see the sky cover forecast.", true);
      return;
    }

    const token = ++skyToken;
    // reuse the last sample if it still covers the view
    if (!(skyData && skyData.bounds.contains(map.getBounds()))) {
      skyData = null;
      setMapStatus("Sampling sky cover forecast…");
      try {
        skyData = await fetchSky(token);
      } catch (err) {
        console.error(err);
        setMapStatus("Couldn't load the sky cover forecast.", true);
        return;
      }
      if (!skyData) return;                          // superseded
    }
    if (mode !== "sky" || token !== skyToken) return;
    setMapStatus("");

    skyOverlay = L.imageOverlay(skyDataURL(0), skyData.bounds, { opacity: 1, interactive: false }).addTo(map);
    skyDots = L.layerGroup().addTo(map);
    skyData.nodes.forEach((n) => {
      n.dot = n.series
        ? L.circleMarker([n.lat, n.lon], { radius: 3, weight: 1, color: "#fff", fillColor: "#fff", fillOpacity: 0.55 })
            .bindTooltip("", { direction: "top" }).addTo(skyDots)
        : null;
    });

    const list = skyData.hours.map((t, i) => ({
      label: new Date(t).toLocaleString([], { weekday: "short", hour: "numeric" }) + (i === 0 ? " (now)" : ""),
      show() { skyOverlay.setUrl(skyDataURL(i)); updateDots(i); }
    }));
    startFrames(list);
  }

  /* ----- map setup + glue ----- */

  function refreshMap() {
    skyData = null;                                  // forecasts change hourly; re-sample on refresh
    gridCache.clear();
    if (mode === "radar") loadRadar(); else loadSky();
  }

  function setMode(m) {
    mode = m;
    document.querySelectorAll(".wx-seg button").forEach((b) => b.classList.toggle("on", b.dataset.mode === m));
    $("wx-legend-radar").hidden = m !== "radar";
    $("wx-legend-sky").hidden = m !== "sky";
    // darken the same OSM tiles in sky mode so the white clouds stand out (no extra tile provider)
    map.getPane("tilePane").classList.toggle("wx-dark-tiles", m === "sky");
    if (m === "radar") loadRadar(); else loadSky();
  }

  function initMap(lat, lon) {
    map = L.map("wx-map", { scrollWheelZoom: false }).setView([lat, lon], 8);
    osmLayer = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 12,
      attribution: "&copy; OpenStreetMap contributors | Radar &amp; forecast: NOAA/NWS"
    }).addTo(map);
    marker = L.circleMarker([lat, lon], {
      radius: 6, color: "#fff", weight: 2, fillColor: "#b00020", fillOpacity: 1
    }).addTo(map);

    // after the user pans/zooms: reload radar for the new view, or re-sample sky cover if the view left it
    map.on("moveend", () => {
      if (programmatic) return;
      if (mode === "radar") {
        clearTimeout(moveTimer);
        moveTimer = setTimeout(loadRadar, 400);
      } else if (!(skyData && skyData.bounds.contains(map.getBounds()))) {
        clearTimeout(moveTimer);
        moveTimer = setTimeout(loadSky, 800);
      }
    });

    document.querySelectorAll(".wx-seg button").forEach((b) =>
      b.addEventListener("click", () => setMode(b.dataset.mode)));
    $("wx-play").addEventListener("click", () => (playTimer ? stopPlay() : play()));
    $("wx-slider").addEventListener("input", (e) => { stopPlay(); showFrame(+e.target.value); });
  }

  function renderMap(lat, lon) {
    if (typeof L === "undefined") { $("wx-map-card").hidden = true; return; }   // Leaflet failed to load
    $("wx-map-card").hidden = false;                  // must be visible before Leaflet measures it

    const key = `${lat},${lon}`;
    if (!map) {
      initMap(lat, lon);
    } else {
      marker.setLatLng([lat, lon]);
      if (key !== lastKey) {                          // new location: recentre without a double reload
        programmatic = true;
        map.setView([lat, lon], map.getZoom(), { animate: false });
        programmatic = false;
      }
    }
    lastKey = key;
    refreshMap();
  }

  /* ---------- rendering ---------- */

  async function renderCurrent(stationsUrl, hourNow) {
    const stations = await getJSON(stationsUrl);
    // Try the closest few stations; some report nulls or are offline.
    for (const s of stations.features.slice(0, 4)) {
      const id = s.properties.stationIdentifier;
      let obs;
      try {
        obs = (await getJSON(`${API}/stations/${id}/observations/latest`)).properties;
      } catch (_) { continue; }
      if (obs.temperature.value === null) continue;

      const t = obs.temperature.value;
      $("wx-temp").textContent = `${round(cToF(t))}°F`;
      $("wx-desc").textContent = obs.textDescription || hourNow.shortForecast;

      const ic = $("wx-current-icon");
      ic.src = (obs.icon || hourNow.icon || "").replace("size=small", "size=large");
      ic.alt = obs.textDescription || "";

      $("wx-station").textContent = `${s.properties.name} (${id})`;

      const feels = obs.heatIndex.value ?? obs.windChill.value ?? t;
      $("wx-feels").textContent = `${round(cToF(feels))}°F`;
      $("wx-humidity").textContent =
        obs.relativeHumidity.value !== null ? `${round(obs.relativeHumidity.value)}%` : "n/a";

      const wspd = obs.windSpeed.value;
      const wdir = obs.windDirection.value;
      $("wx-wind").textContent = wspd === null ? "n/a"
        : wspd < 1 ? "Calm"
        : `${compass(wdir)} ${round(kmhToMph(wspd))} mph` +
          (obs.windGust.value ? `, gusts ${round(kmhToMph(obs.windGust.value))}` : "");

      $("wx-pressure").textContent =
        obs.barometricPressure.value !== null
          ? `${paToInHg(obs.barometricPressure.value).toFixed(2)} inHg` : "n/a";
      $("wx-vis").textContent =
        obs.visibility.value !== null ? `${mToMi(obs.visibility.value).toFixed(1)} mi` : "n/a";
      $("wx-time").textContent = fmtDateTime(obs.timestamp);

      $("wx-current").classList.toggle("is-night", hourNow.isDaytime === false);
      $("wx-current").hidden = false;
      return;
    }
    throw new Error("No station returned current conditions");
  }

  function compass(deg) {
    if (deg === null || deg === undefined) return "";
    const dirs = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
                  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
    return dirs[Math.round(deg / 22.5) % 16];
  }

  function renderHourly(periods) {
    const box = $("wx-hourly");
    box.replaceChildren();

    const table = el("table", "wx-htable");
    const head = el("thead");
    const hr = el("tr");
    ["Time", "Temp", "Conditions", "Precip", "Wind", "Humidity"].forEach((t, i) => {
      const th = el("th", i === 5 ? "wx-h-hum" : "", t);
      hr.append(th);
    });
    head.append(hr);
    table.append(head);

    const body = el("tbody");
    let lastDay = null;
    periods.forEach((h, i) => {
      const d = new Date(h.startTime);
      const dayKey = d.toDateString();

      // Date divider whenever the day changes (and for the first row)
      if (dayKey !== lastDay) {
        const sep = el("tr", "wx-h-day");
        const td = el("td", "", d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" }));
        td.colSpan = 6;
        sep.append(td);
        body.append(sep);
        lastDay = dayKey;
      }

      const tr = el("tr");
      tr.append(el("td", "wx-h-time", i === 0 ? "Now" : fmtHour(h.startTime)));
      tr.append(el("td", "wx-h-temp", `${h.temperature}°`));
      tr.append(el("td", "wx-h-cond", h.shortForecast));
      const pop = h.probabilityOfPrecipitation && h.probabilityOfPrecipitation.value;
      tr.append(el("td", "wx-h-pop", pop ? `${pop}%` : "–"));
      tr.append(el("td", "wx-h-wind", `${h.windDirection} ${h.windSpeed}`));
      const rh = h.relativeHumidity && h.relativeHumidity.value;
      tr.append(el("td", "wx-h-hum", rh !== null && rh !== undefined ? `${round(rh)}%` : "–"));
      body.append(tr);
    });
    table.append(body);

    const wrap = el("div", "wx-hwrap");
    wrap.append(table);
    box.append(wrap);
  }

  // Merge the alternating day/night periods into one row per day with a
  // high/low range bar scaled to the whole week.
  function renderDaily(periods) {
    const box = $("wx-daily");
    box.replaceChildren();

    const days = [];
    periods.forEach((p) => {
      const last = days[days.length - 1];
      if (p.isDaytime) days.push({ day: p, night: null });
      else if (last && last.day && !last.night) last.night = p;
      else days.push({ day: null, night: p });
    });

    const temps = periods.map((p) => p.temperature);
    const min = Math.min(...temps);
    const max = Math.max(...temps);
    const span = Math.max(max - min, 1);

    days.forEach((d, i) => {
      const main = d.day || d.night;
      const hi = d.day ? d.day.temperature : null;
      const lo = d.night ? d.night.temperature : null;
      const label = i === 0 ? (d.day ? "Today" : "Tonight")
        : new Date(main.startTime).toLocaleDateString([], { weekday: "short", month: "numeric", day: "numeric" });

      const row = el("details", "wx-day");
      const sum = el("summary", "wx-day-row");
      sum.append(el("span", "wx-day-name", label));
      sum.append(icon(main.icon, main.shortForecast));

      const txt = el("span", "wx-day-text");
      txt.append(el("span", "wx-day-short", main.shortForecast));
      const pops = [d.day, d.night]
        .map((x) => x && x.probabilityOfPrecipitation && x.probabilityOfPrecipitation.value)
        .filter(Boolean);
      if (pops.length) txt.append(el("span", "wx-day-pop", `${Math.max(...pops)}% precip`));
      sum.append(txt);

      sum.append(el("span", "wx-lo", lo !== null ? `${lo}°` : ""));
      const range = el("span", "wx-range");
      const bar = el("span", "wx-range-bar");
      const a = lo !== null ? lo : hi;
      const b = hi !== null ? hi : lo;
      bar.style.left = ((a - min) / span) * 100 + "%";
      bar.style.width = Math.max(((b - a) / span) * 100, 6) + "%";
      range.append(bar);
      sum.append(range);
      sum.append(el("span", "wx-hi", hi !== null ? `${hi}°` : ""));

      row.append(sum);
      row.append(el("p", "wx-day-detail",
        [d.day && d.day.detailedForecast, d.night && d.night.detailedForecast].filter(Boolean).join("\n\n")));
      box.append(row);
    });
  }

  function renderAlerts(data) {
    const box = $("wx-alerts");
    box.replaceChildren();
    const feats = (data && data.features) || [];
    box.hidden = feats.length === 0;
    feats.forEach((f) => {
      const a = f.properties;
      const item = el("details", "wx-alert");
      item.append(el("summary", "", a.event + (a.expires ? ` (until ${fmtDateTime(a.expires)})` : "")));
      item.append(el("p", "", a.headline || ""));
      item.append(el("p", "", a.description || ""));
      box.append(item);
    });
  }

  /* ---------- events ---------- */

  $("wx-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const lat = parseFloat($("wx-lat").value);
    const lon = parseFloat($("wx-lon").value);
    if (Number.isNaN(lat) || Number.isNaN(lon)) return setStatus("Enter a latitude and longitude.", true);
    load(lat, lon);
  });
  $("wx-here").addEventListener("click", locate);

  // fallback message if the graph image fails, hide it again when it loads
  $("wx-graph").addEventListener("error", () => { $("wx-graph").hidden = true; $("wx-graph-msg").hidden = false; });
  $("wx-graph").addEventListener("load", () => { $("wx-graph").hidden = false; $("wx-graph-msg").hidden = true; });

  // keep the radar loop fresh (the service updates about every 5 minutes)
  setInterval(() => { if (map && mode === "radar") loadRadar(); }, 5 * 60 * 1000);

  locate();
})();
