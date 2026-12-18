/* ==========================================================================
   GRAPES SPS — Pure Wi-Fi Telemetry Engine (144H Edition)
   - ZERO USB / ZERO Web Serial dependency!
   - Automatically works in BOTH Wi-Fi modes:
       1. Bridge Mode (via python server.py at http://127.0.0.1:5000 or PC LAN IP)
          -> full 144H CSV logging, JSON history, auto-subnet discovery.
       2. Direct ESP32 Mode (open index.html directly in Chrome/Edge on the same Wi-Fi)
          -> connects directly to http://<ESP32_IP>/api/telemetry & /api/cmd.
   - 144H Run Limit = 12 x 12H + 6 x 24H + 1 x 144H = 19 PNG graphs/factor (114 total).
   ========================================================================== */

const MAX_RUN_HOURS = 144;
const MAX_RUN_SECONDS = MAX_RUN_HOURS * 3600;
const DEFAULT_ESP32_HOST = "192.168.8.109";

let wifiConnected = false;
let hardwareRunning = false;
let activePeriod = "LIVE";
let experimentId = "EXP_AWAITING_WIFI";
let elapsedSeconds = 0;
let currentBlock = 1;

// Connection mode: "auto" -> detects "bridge" (server.py) vs "direct" (ESP32 HTTP)
let linkMode = "auto";
let esp32Host = localStorage.getItem("grapes_esp32_host") || DEFAULT_ESP32_HOST;
let bridgeAvailable = false;
let serverPushHint = "";

// Real sensor history (persisted in localStorage for Direct mode)
let realHistory = [];
let minRecordedMass = null;
let lastDirectPushSec = -10;
let lastValidScale = 420.5;

const canvasHoverState = {};
let sweepPhase = 0;

// -------------------- 1. HELPERS --------------------
function cleanHost(raw) {
  return String(raw || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .trim();
}

function getEspBaseUrl() {
  return `http://${cleanHost(esp32Host) || DEFAULT_ESP32_HOST}`;
}

function formatStopwatch(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const secs = sec % 60;
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function updateLiveWallClock() {
  const el = document.getElementById("topClockDisplay");
  if (el) el.textContent = new Date().toTimeString().split(" ")[0];
}

function setFeedback(id, text, isError) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.style.color = isError ? "#f87171" : "#4ade80";
}

function checkHttpsMixedContent() {
  const warnEl = document.getElementById("httpsWarningBar");
  if (!warnEl) return false;
  if (window.location.protocol === "https:") {
    warnEl.style.display = "block";
    warnEl.innerHTML =
      "⚠ <b>تنبيه المتصفح (HTTPS):</b> الصفحة دي مفتوحة على رابط <code>https://</code> زي GitHub Pages، " +
      "والمتصفح بيمنع أي صفحة <code>https</code> من الاتصال المباشر بـ IP داخلي زي " +
      `<code>http://${cleanHost(esp32Host)}</code>. ` +
      "عشان تشتغل بالواي فاي افتح: <b><code>http://127.0.0.1:5000</code></b> (بعد تشغيل <code>START_WINDOWS.bat</code>) " +
      `أو افتح ملف <b><code>index.html</code></b> محلياً من جهازك أو افتح <b><code>http://${cleanHost(esp32Host)}</code></b> مباشرة.`;
    return true;
  }
  warnEl.style.display = "none";
  return false;
}

function loadDirectHistoryFromStorage() {
  try {
    const raw = localStorage.getItem("grapes_direct_history_v1");
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved && Array.isArray(saved.history)) {
      realHistory = saved.history;
      if (saved.experiment_id) experimentId = saved.experiment_id;
    }
  } catch (_) {}
}

function saveDirectHistoryToStorage() {
  try {
    localStorage.setItem(
      "grapes_direct_history_v1",
      JSON.stringify({
        experiment_id: experimentId,
        history: realHistory.slice(-2000)
      })
    );
  } catch (_) {}
}

// -------------------- 2. UI STATE (DISCONNECTED / CONNECTED) --------------------
function setDisconnectedState(reasonText) {
  wifiConnected = false;
  hardwareRunning = false;

  const banner = document.getElementById("topStatusBanner");
  if (banner) {
    banner.textContent = reasonText || `AWAITING Wi-Fi CONNECTION | ESP32 TARGET: ${cleanHost(esp32Host)}`;
    banner.className = "telemetry-banner disconnected";
  }

  const espBadge = document.getElementById("espConnBadge");
  if (espBadge) {
    espBadge.textContent = "ESP32: DISCONNECTED";
    espBadge.className = "status-offline";
  }

  const syncBadge = document.getElementById("tgSyncBadge");
  if (syncBadge) {
    syncBadge.textContent = "DUAL-BOX: OFFLINE";
    syncBadge.className = "status-offline";
  }

  const ipEl = document.getElementById("espIpText");
  if (ipEl) ipEl.textContent = `IP: ${cleanHost(esp32Host)}`;

  const timerDisp = document.getElementById("uiStopwatchDisplay");
  if (timerDisp) timerDisp.className = "timer-digits offline";

  const pill = document.getElementById("uiTimerStatePill");
  if (pill) {
    pill.textContent = "AWAITING Wi-Fi";
    pill.className = "state-pill offline";
  }

  const setOverlay = (id, text) => {
    const el = document.getElementById(id);
    if (el) {
      el.style.display = "flex";
      el.textContent = text;
    }
  };
  setOverlay("noSignalMass", `AWAITING ESP32 OVER Wi-Fi (${cleanHost(esp32Host)})`);
  setOverlay("noSignalLoss", "AWAITING INITIAL SAMPLE MASS LOCK");
  setOverlay("noSignalHumidity", "AWAITING SMART BOX DHT SENSOR (GPIO 18)");
  setOverlay("noSignalTemp", "AWAITING SMART BOX DHT SENSOR (GPIO 18)");
  setOverlay("noSignalCtrlHumidity", "AWAITING CONTROL BOX DHT SENSOR (GPIO 19)");
  setOverlay("noSignalCtrlTemp", "AWAITING CONTROL BOX DHT SENSOR (GPIO 19)");

  ["valMass", "valLoss", "valHumidity", "valTemp", "valCtrlHumidity", "valCtrlTemp"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = "---";
  });

  const wSum = document.getElementById("wifiStatusSummary");
  if (wSum) {
    wSum.textContent = `Status: Disconnected — check ESP32 power & Wi-Fi ("Night") at http://${cleanHost(esp32Host)}`;
    wSum.style.color = "#f87171";
  }
}

function applyLiveTelemetryFrame(data) {
  if (!data || !data.wifi_connected) {
    setDisconnectedState(`ESP32 Wi-Fi OFFLINE — TARGET: ${cleanHost(esp32Host)}`);
    return;
  }

  wifiConnected = true;
  hardwareRunning = Boolean(data.running);
  elapsedSeconds = Number(data.elapsed_sec || 0);
  currentBlock = Number(data.block || 1);
  if (data.experiment_id) experimentId = data.experiment_id;

  const actualIp = data.wifi_ip || data.esp32_host || cleanHost(esp32Host);
  if (data.wifi_ip) {
    esp32Host = data.wifi_ip;
    localStorage.setItem("grapes_esp32_host", esp32Host);
  }
  if (typeof data.scale_factor === "number" && Math.abs(data.scale_factor) > 0.1) {
    lastValidScale = data.scale_factor;
    const calEl = document.getElementById("calFactorInput");
    if (calEl && document.activeElement !== calEl) {
      calEl.value = lastValidScale.toFixed(1);
    }
  }

  const elapsedHours = elapsedSeconds / 3600;
  const ssid = data.wifi_ssid || "Night";
  const rssi = Number(data.wifi_rssi || 0);

  const banner = document.getElementById("topStatusBanner");
  if (banner) {
    banner.textContent = `LIVE Wi-Fi TELEMETRY (${ssid}) | SMART & CONTROL BOX ACTIVE`;
    banner.className = "telemetry-banner";
  }

  const espBadge = document.getElementById("espConnBadge");
  if (espBadge) {
    espBadge.textContent = "ESP32: CONNECTED (Wi-Fi)";
    espBadge.className = "status-online";
  }

  const sigEl = document.getElementById("wifiSignalBadge");
  if (sigEl) sigEl.textContent = `SSID: ${ssid} • RSSI: ${rssi} dBm`;

  const ipEl = document.getElementById("espIpText");
  if (ipEl) ipEl.textContent = `IP: ${actualIp}`;

  const syncBadge = document.getElementById("tgSyncBadge");
  if (syncBadge) {
    syncBadge.textContent = "DUAL-BOX: SYNCED";
    syncBadge.className = "status-online";
  }

  const relayBadge = document.getElementById("relayBadge");
  if (relayBadge) {
    relayBadge.textContent =
      `MIST:${data.mist_on ? "ON" : "OFF"} | COOL:${data.cool_on ? "ON" : "OFF"} | FAN:${data.fan_on ? "ON" : "OFF"}`;
  }

  const expBox = document.getElementById("expIdDisplay");
  if (expBox) expBox.textContent = experimentId;

  const metaBlock = document.getElementById("metaBlock");
  if (metaBlock) {
    metaBlock.textContent = `${String(currentBlock).padStart(2, "0")}/12 (${elapsedHours.toFixed(2)}h / 144.0h)`;
  }

  const timerDisp = document.getElementById("uiStopwatchDisplay");
  if (timerDisp) {
    timerDisp.textContent = formatStopwatch(elapsedSeconds);
    timerDisp.className = "timer-digits";
  }

  const pill = document.getElementById("uiTimerStatePill");
  if (pill) {
    pill.textContent = hardwareRunning ? "RUNNING (Wi-Fi LIVE)" : "PAUSED";
    pill.className = "state-pill";
  }

  const wSum = document.getElementById("wifiStatusSummary");
  if (wSum) {
    wSum.textContent =
      `Connected to "${ssid}" | IP: ${actualIp} | RSSI: ${rssi} dBm | mDNS: ${data.mdns || "grapes-sps.local"} | Uptime: ${data.uptime_sec || 0}s`;
    wSum.style.color = "#4ade80";
  }

  // Sensor overlay helpers with diagnostic status
  const setOverlay = (id, isOk, errMsg) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.style.display = isOk ? "none" : "flex";
    if (!isOk && errMsg) el.textContent = errMsg;
  };

  const hasMass = data.hx711_ok !== false && data.mass_g !== null && data.mass_g !== undefined;
  const hasSmart = data.smart_temp !== null && data.smart_hum !== null && data.smart_temp !== undefined;
  const hasCtrl = data.ctrl_temp !== null && data.ctrl_hum !== null && data.ctrl_temp !== undefined;

  const smartPin = data.smart_pin || 18;
  const ctrlPin = data.ctrl_pin || 19;
  const dhtType = data.dht_type || "DHT22";

  const smartErr = `SMART ${dhtType} NO DATA — CHECK GPIO ${smartPin} / 3.3V / 10kΩ PULL-UP / ${dhtType} vs DHT11`;
  const ctrlErr = `CONTROL ${dhtType} NO DATA — CHECK GPIO ${ctrlPin} / 3.3V / 10kΩ PULL-UP / ${dhtType} vs DHT11`;

  setOverlay("noSignalMass", hasMass, "HX711 NOT READY — CHECK GPIO 4 (DT) / GPIO 5 (SCK) / POWER");
  setOverlay("noSignalLoss", hasMass, "AWAITING HX711 INITIAL MASS LOCK");
  setOverlay("noSignalHumidity", hasSmart, smartErr);
  setOverlay("noSignalTemp", hasSmart, smartErr);
  setOverlay("noSignalCtrlHumidity", hasCtrl, ctrlErr);
  setOverlay("noSignalCtrlTemp", hasCtrl, ctrlErr);

  // Digital readouts
  if (hasMass) {
    const m = Number(data.mass_g);
    document.getElementById("valMass").textContent = m.toFixed(1);
    if (minRecordedMass === null || m < minRecordedMass) minRecordedMass = m;
    document.getElementById("valMinMass").textContent = `MIN: ${minRecordedMass.toFixed(1)}`;
    document.getElementById("valInitMass").textContent = `INIT: ${Number(data.init_mass_g || 0).toFixed(1)}`;
    document.getElementById("valLoss").textContent = Number(data.loss_pct || 0).toFixed(1);
    document.getElementById("valLossGrams").textContent = `-${Number(data.loss_g || 0).toFixed(1)}g`;
  } else {
    document.getElementById("valMass").textContent = "---";
    document.getElementById("valLoss").textContent = "---";
  }

  if (hasSmart) {
    document.getElementById("valHumidity").textContent = Number(data.smart_hum).toFixed(1);
    document.getElementById("valTemp").textContent = Number(data.smart_temp).toFixed(1);
    document.getElementById("valBlockRight").textContent = `BLK ${String(currentBlock).padStart(2, "0")}/12`;
  } else {
    document.getElementById("valHumidity").textContent = "---";
    document.getElementById("valTemp").textContent = "---";
  }

  if (hasCtrl) {
    document.getElementById("valCtrlHumidity").textContent = Number(data.ctrl_hum).toFixed(1);
    document.getElementById("valCtrlTemp").textContent = Number(data.ctrl_temp).toFixed(1);
  } else {
    document.getElementById("valCtrlHumidity").textContent = "---";
    document.getElementById("valCtrlTemp").textContent = "---";
  }

  if (Array.isArray(data.history)) {
    realHistory = data.history;
  }
}

// -------------------- 3. Wi-Fi POLLING (BRIDGE + DIRECT ESP32) --------------------
async function fetchWithTimeout(url, opts = {}, timeoutMs = 1800) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, cache: "no-store" });
  } finally {
    clearTimeout(timer);
  }
}

async function detectBridge() {
  if (window.location.protocol === "file:" || window.location.protocol === "https:") {
    bridgeAvailable = false;
    linkMode = "direct";
    return;
  }
  try {
    const res = await fetchWithTimeout("/api/health", {}, 1200);
    if (res.ok) {
      const j = await res.json();
      if (j && j.transport === "wifi") {
        bridgeAvailable = true;
        linkMode = "bridge";
        if (j.server_ip) {
          serverPushHint = `http://${j.server_ip}:5000/api/push`;
          const pInput = document.getElementById("pushUrlInput");
          if (pInput && !pInput.value) pInput.value = serverPushHint;
          const pNote = document.getElementById("pushHintNote");
          if (pNote) pNote.textContent = `Server Push Endpoint: ${serverPushHint}`;
        }
        return;
      }
    }
  } catch (_) {}
  bridgeAvailable = false;
  linkMode = "direct";
}

async function pollWifiTelemetry() {
  if (linkMode === "bridge" && bridgeAvailable) {
    try {
      const res = await fetchWithTimeout("/api/telemetry", {}, 2000);
      if (!res.ok) throw new Error("BRIDGE_ERR");
      const payload = await res.json();
      document.getElementById("cloudStatusText").textContent =
        `Wi-Fi BRIDGE: ONLINE (${(payload.link_mode || "pull").toUpperCase()})`;
      applyLiveTelemetryFrame(payload);
      return;
    } catch (_) {
      document.getElementById("cloudStatusText").textContent = "Wi-Fi BRIDGE: OFFLINE";
      setDisconnectedState("PYTHON Wi-Fi SERVER UNREACHABLE");
      return;
    }
  }

  // Direct ESP32 Wi-Fi polling mode (no Python required!)
  if (window.location.protocol === "https:") {
    document.getElementById("cloudStatusText").textContent = "HTTPS BLOCKED (USE LOCAL HTTP)";
    setDisconnectedState("OPEN http://127.0.0.1:5000 OR LOCAL index.html FOR Wi-Fi");
    return;
  }

  try {
    const res = await fetchWithTimeout(`${getEspBaseUrl()}/api/telemetry`, {}, 1800);
    if (!res.ok) throw new Error("ESP_HTTP_ERR");
    const pkt = await res.json();
    if (!pkt || pkt.device !== "GRAPES_SPS_DUAL_BOX") throw new Error("BAD_FRAME");

    document.getElementById("cloudStatusText").textContent = "Wi-Fi DIRECT: CONNECTED";

    // Detect ESP32 timer reset
    const eSec = Number(pkt.elapsed_sec || 0);
    if (eSec < elapsedSeconds - 5 && eSec <= 10) {
      realHistory = [];
      minRecordedMass = null;
      lastDirectPushSec = -10;
      const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
      experimentId = `EXP_${stamp.slice(0, 8)}_${stamp.slice(8, 14)}`;
    } else if (experimentId === "EXP_AWAITING_WIFI") {
      const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
      experimentId = `EXP_${stamp.slice(0, 8)}_${stamp.slice(8, 14)}`;
    }

    if (Math.abs(eSec - lastDirectPushSec) >= 5 || realHistory.length === 0) {
      lastDirectPushSec = eSec;
      realHistory.push({
        ts: Date.now(),
        clock: new Date().toTimeString().split(" ")[0],
        elapsed_sec: eSec,
        elapsed_hours: eSec / 3600,
        block: pkt.block || 1,
        mass_g: pkt.mass_g,
        loss_pct: pkt.loss_pct,
        smart_hum: pkt.smart_hum,
        smart_temp: pkt.smart_temp,
        ctrl_hum: pkt.ctrl_hum,
        ctrl_temp: pkt.ctrl_temp
      });
      saveDirectHistoryToStorage();
    }

    applyLiveTelemetryFrame({
      ...pkt,
      wifi_connected: true,
      experiment_id: experimentId,
      history: realHistory
    });
  } catch (_) {
    document.getElementById("cloudStatusText").textContent = "Wi-Fi DIRECT: SEARCHING";
    setDisconnectedState(`CANNOT REACH ESP32 AT http://${cleanHost(esp32Host)}`);
  }
}

// -------------------- 4. Wi-Fi COMMANDS & SETTINGS --------------------
async function sendHardwareCommand(cmd) {
  if (!cmd) return;
  if (cmd === "RESET") {
    realHistory = [];
    minRecordedMass = null;
    lastDirectPushSec = -10;
    elapsedSeconds = 0;
    saveDirectHistoryToStorage();
  }

  if (linkMode === "bridge" && bridgeAvailable) {
    try {
      const res = await fetchWithTimeout("/api/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cmd })
      }, 3200);
      const j = await res.json();
      if (!j.ok) {
        setFeedback("wifiModalMsg", `Command failed: ${j.error || "ERROR"}`, true);
        setFeedback("calFeedback", `Command failed: ${j.error || "ERROR"}`, true);
        alert(`ESP32 command failed: ${j.error || "CHECK Wi-Fi"}`);
        return false;
      }
      setFeedback("wifiModalMsg", `Sent over Wi-Fi: ${cmd}`, false);
      setFeedback("calFeedback", `Applied over Wi-Fi: ${cmd}`, false);
      return true;
    } catch (e) {
      setFeedback("wifiModalMsg", `Bridge error: ${e.message}`, true);
      return false;
    }
  }

  try {
    const res = await fetchWithTimeout(
      `${getEspBaseUrl()}/api/cmd?c=${encodeURIComponent(cmd)}`,
      {},
      3000
    );
    const j = await res.json();
    if (!j.ok) {
      setFeedback("wifiModalMsg", `ESP32 rejected command: ${j.error || "ERROR"}`, true);
      setFeedback("calFeedback", `Rejected: ${j.error || "ERROR"}`, true);
      return false;
    }
    setFeedback("wifiModalMsg", `Sent directly to ESP32: ${cmd}`, false);
    setFeedback("calFeedback", `Applied: ${cmd}`, false);
    return true;
  } catch (_) {
    setFeedback("wifiModalMsg", `Cannot reach ESP32 at ${getEspBaseUrl()}`, true);
    setFeedback("calFeedback", `ESP32 unreachable at ${getEspBaseUrl()}`, true);
    alert(`ESP32 is not reachable via Wi-Fi at ${getEspBaseUrl()}. Check Wi-Fi connection ("Night") and IP.`);
    return false;
  }
}

async function applyEsp32Host() {
  const input = document.getElementById("espHostInput");
  const nextHost = cleanHost(input ? input.value : "");
  if (!nextHost) {
    setFeedback("wifiModalMsg", "Enter a valid IP or mDNS hostname.", true);
    return;
  }
  esp32Host = nextHost;
  localStorage.setItem("grapes_esp32_host", esp32Host);

  if (linkMode === "bridge" && bridgeAvailable) {
    try {
      const res = await fetchWithTimeout("/api/wifi/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ esp32_host: esp32Host })
      }, 2500);
      const j = await res.json();
      if (!j.ok) throw new Error(j.error || "SAVE_ERR");
    } catch (e) {
      setFeedback("wifiModalMsg", `Could not update server target: ${e.message}`, true);
      return;
    }
  }
  checkHttpsMixedContent();
  setFeedback("wifiModalMsg", `Target updated to http://${esp32Host} — connecting...`, false);
  pollWifiTelemetry();
}

async function autoScanEsp32() {
  setFeedback("wifiModalMsg", "Scanning Wi-Fi network for ESP32...", false);
  if (linkMode === "bridge" && bridgeAvailable) {
    try {
      const res = await fetchWithTimeout("/api/wifi/scan", { method: "POST" }, 15000);
      const j = await res.json();
      if (j.ok && j.esp32_host) {
        esp32Host = j.esp32_host;
        localStorage.setItem("grapes_esp32_host", esp32Host);
        const inp = document.getElementById("espHostInput");
        if (inp) inp.value = esp32Host;
        setFeedback("wifiModalMsg", `Found ESP32 at http://${esp32Host}!`, false);
        pollWifiTelemetry();
      } else {
        setFeedback("wifiModalMsg", "ESP32 not found on LAN. Make sure it is powered on and joined Night.", true);
      }
    } catch (e) {
      setFeedback("wifiModalMsg", `Scan error: ${e.message}`, true);
    }
    return;
  }

  // Direct mode quick try of mDNS + saved IP
  for (const cand of ["grapes-sps.local", cleanHost(esp32Host), DEFAULT_ESP32_HOST]) {
    try {
      const r = await fetchWithTimeout(`http://${cand}/api/health`, {}, 1200);
      if (r.ok) {
        esp32Host = cand;
        localStorage.setItem("grapes_esp32_host", esp32Host);
        const inp = document.getElementById("espHostInput");
        if (inp) inp.value = esp32Host;
        setFeedback("wifiModalMsg", `Found ESP32 at http://${esp32Host}!`, false);
        pollWifiTelemetry();
        return;
      }
    } catch (_) {}
  }
  setFeedback("wifiModalMsg", "Auto-scan requires running server.py (START_WINDOWS.bat).", true);
}

async function updateEsp32WifiCreds() {
  const ssid = (document.getElementById("newWifiSsid").value || "").trim();
  const pass = document.getElementById("newWifiPass").value || "";
  if (!ssid) {
    setFeedback("wifiModalMsg", "Enter the new Wi-Fi SSID first.", true);
    return;
  }
  await sendHardwareCommand(`WIFI:${ssid}:${pass}`);
}

async function applyPushUrl() {
  const url = (document.getElementById("pushUrlInput").value || "").trim();
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    setFeedback("wifiModalMsg", "Push URL must start with http:// or https://", true);
    return;
  }
  await sendHardwareCommand(`SERVER:${url}`);
}

function openEspDirectPage() {
  window.open(getEspBaseUrl(), "_blank");
}

function sendCalibration() {
  const raw = document.getElementById("calFactorInput").value;
  const val = Number(raw);
  if (!Number.isFinite(val) || Math.abs(val) <= 0.1) {
    setFeedback("calFeedback", "Enter a valid non-zero calibration number (e.g. 420.5).", true);
    return;
  }
  sendHardwareCommand(`CAL:${val}`);
}

// -------------------- 5. 144H PERIOD SELECTION --------------------
function setGraphPeriod(period, btnEl) {
  activePeriod = period;
  document.querySelectorAll(".softkey[data-period]").forEach(b => b.classList.remove("active"));
  if (btnEl) btnEl.classList.add("active");

  const labels = {
    "LIVE": "LIVE STREAM",
    "12H": "12 HOURS BLOCK (12x12H = 144H)",
    "24H": "24 HOURS DAILY (6x24H = 144H)",
    "144H": "FULL 144 HOURS (6-DAY RUN)"
  };
  const metaPeriod = document.getElementById("metaPeriod");
  if (metaPeriod) metaPeriod.textContent = labels[period] || "LIVE STREAM";
}

function getFilteredTimeSeries(key) {
  const valid = realHistory.filter(p => p[key] !== null && p[key] !== undefined);
  if (valid.length === 0) return [];
  const latestSec = valid[valid.length - 1].elapsed_sec;
  if (activePeriod === "12H") {
    return valid.filter(p => p.elapsed_sec >= Math.max(0, latestSec - 12 * 3600));
  }
  if (activePeriod === "24H") {
    return valid.filter(p => p.elapsed_sec >= Math.max(0, latestSec - 24 * 3600));
  }
  return valid;
}

// -------------------- 6. WAVEFORM RENDERER --------------------
function hexToRgba(hex, alpha) {
  const c = hex.replace("#", "");
  return `rgba(${parseInt(c.slice(0, 2), 16)},${parseInt(c.slice(2, 4), 16)},${parseInt(c.slice(4, 6), 16)},${alpha})`;
}

function drawTimeIndexedChart(canvasId, seriesKey, strokeColor, unitLabel, minSpan, phase) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const box = canvas.parentElement;
  const w = box.clientWidth;
  const h = box.clientHeight;
  if (w <= 10 || h <= 10) return;

  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }

  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // Subtle oscilloscope grid
  ctx.strokeStyle = "rgba(148, 163, 184, 0.055)";
  ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 64) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
  for (let y = 0; y < h; y += 32) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }

  const series = getFilteredTimeSeries(seriesKey);
  if (!wifiConnected || series.length === 0) return;

  // Sweep highlight
  const sweepX = phase * w;
  const sg = ctx.createLinearGradient(sweepX - 70, 0, sweepX, 0);
  sg.addColorStop(0, "rgba(255,255,255,0)");
  sg.addColorStop(1, "rgba(255,255,255,0.035)");
  ctx.fillStyle = sg;
  ctx.fillRect(Math.max(0, sweepX - 70), 0, 70, h);

  const vals = series.map(p => Number(p[seriesKey]));
  let min = Math.min(...vals);
  let max = Math.max(...vals);
  const span = max - min;
  if (span < minSpan) {
    const mid = (max + min) / 2;
    min = mid - minSpan / 2;
    max = mid + minSpan / 2;
  } else {
    min -= span * 0.16;
    max += span * 0.16;
  }

  const padLeft = 14, padRight = 24, padTop = 26, padBottom = 18;
  const drawW = Math.max(20, w - padLeft - padRight);
  const drawH = Math.max(12, h - padTop - padBottom);

  const firstSec = series[0].elapsed_sec;
  const lastSec = series[series.length - 1].elapsed_sec;
  let windowStartSec = firstSec;
  let windowSpanSec = Math.max(60, lastSec - firstSec);

  if (activePeriod === "144H") {
    windowStartSec = 0;
    windowSpanSec = MAX_RUN_SECONDS;
  } else if (activePeriod === "24H") {
    windowStartSec = Math.floor(lastSec / 86400) * 86400;
    windowSpanSec = 86400;
  } else if (activePeriod === "12H") {
    windowStartSec = Math.floor(lastSec / 43200) * 43200;
    windowSpanSec = 43200;
  }

  const pts = series.map(p => {
    const timeRatio = Math.min(1, Math.max(0, (p.elapsed_sec - windowStartSec) / windowSpanSec));
    const x = padLeft + timeRatio * drawW;
    const norm = (Number(p[seriesKey]) - min) / (max - min);
    const y = padTop + (1 - norm) * drawH;
    return { x, y, val: Number(p[seriesKey]), clock: p.clock, hrs: p.elapsed_hours };
  });

  ctx.fillStyle = "rgba(127, 142, 163, 0.75)";
  ctx.font = "10px Consolas, monospace";
  if (activePeriod === "144H") {
    ctx.textAlign = "center";
    [0, 24, 48, 72, 96, 120, 144].forEach(hr => {
      ctx.fillText(`${hr}h`, padLeft + (hr / 144) * drawW, h - 4);
    });
  } else {
    ctx.textAlign = "left";
    ctx.fillText(series[0].clock, padLeft, h - 4);
    ctx.textAlign = "right";
    ctx.fillText(`${series[series.length - 1].clock} (${Number(series[series.length - 1].elapsed_hours || 0).toFixed(2)}h)`, w - padRight, h - 4);
  }

  ctx.beginPath();
  if (pts.length === 1) {
    ctx.moveTo(padLeft, pts[0].y);
    ctx.lineTo(pts[0].x, pts[0].y);
  } else {
    pts.forEach((pt, i) => (i === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
  }
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 2.2;
  ctx.stroke();

  const lastPt = pts[pts.length - 1];
  const firstPt = pts[0];
  ctx.lineTo(lastPt.x, h - padBottom);
  ctx.lineTo(firstPt.x, h - padBottom);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, padTop, 0, h - padBottom);
  grad.addColorStop(0, hexToRgba(strokeColor, 0.16));
  grad.addColorStop(1, hexToRgba(strokeColor, 0));
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.fillStyle = hexToRgba(strokeColor, 0.25);
  ctx.beginPath(); ctx.arc(lastPt.x, lastPt.y, 7, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = strokeColor;
  ctx.beginPath(); ctx.arc(lastPt.x, lastPt.y, 3.8, 0, Math.PI * 2); ctx.fill();

  const hover = canvasHoverState[canvasId];
  if (hover && pts.length > 0) {
    let nearest = pts[0];
    let minD = Math.abs(hover.x - pts[0].x);
    for (let i = 1; i < pts.length; i++) {
      const d = Math.abs(hover.x - pts[i].x);
      if (d < minD) { minD = d; nearest = pts[i]; }
    }
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "rgba(241, 245, 249, 0.45)";
    ctx.beginPath(); ctx.moveTo(nearest.x, 4); ctx.lineTo(nearest.x, h - padBottom); ctx.stroke();
    ctx.restore();

    const tip = `${nearest.clock} (${Number(nearest.hrs || 0).toFixed(2)}h): ${nearest.val.toFixed(1)} ${unitLabel}`;
    ctx.font = "bold 11px Consolas, monospace";
    const tw = ctx.measureText(tip).width + 14;
    const bx = Math.min(w - tw - 8, Math.max(8, nearest.x - tw / 2));
    ctx.fillStyle = "rgba(10, 15, 24, 0.95)";
    ctx.strokeStyle = strokeColor;
    ctx.fillRect(bx, 5, tw, 20);
    ctx.strokeRect(bx, 5, tw, 20);
    ctx.fillStyle = "#f1f5f9";
    ctx.textAlign = "center";
    ctx.fillText(tip, bx + tw / 2, 18.5);
  }
}

function animateLoop() {
  sweepPhase = (sweepPhase + 0.0025) % 1;
  drawTimeIndexedChart("canvasMass",         "mass_g",     "#2ee65b", "g",   4.0, sweepPhase);
  drawTimeIndexedChart("canvasLoss",         "loss_pct",   "#38bdf8", "%",   5.0, sweepPhase);
  drawTimeIndexedChart("canvasHumidity",     "smart_hum",  "#e879f9", "%RH", 8.0, sweepPhase);
  drawTimeIndexedChart("canvasTemp",         "smart_temp", "#facc15", "°C",  2.5, sweepPhase);
  drawTimeIndexedChart("canvasCtrlHumidity", "ctrl_hum",   "#2dd4bf", "%RH", 8.0, sweepPhase);
  drawTimeIndexedChart("canvasCtrlTemp",     "ctrl_temp",  "#fb923c", "°C",  2.5, sweepPhase);
  requestAnimationFrame(animateLoop);
}

// -------------------- 7. 144H PNG ARCHIVE (114 CHARTS TOTAL) --------------------
function build144hPngManifest() {
  const factors = [
    { key: "mass_g",     name: "MASS",        unit: "g",   color: "#2ee65b" },
    { key: "loss_pct",   name: "MASS_LOSS",   unit: "%",   color: "#38bdf8" },
    { key: "smart_hum",  name: "SMART_HUM",   unit: "%RH", color: "#e879f9" },
    { key: "smart_temp", name: "SMART_TEMP",  unit: "°C",  color: "#facc15" },
    { key: "ctrl_hum",   name: "CTRL_HUM",    unit: "%RH", color: "#2dd4bf" },
    { key: "ctrl_temp",  name: "CTRL_TEMP",   unit: "°C",  color: "#fb923c" }
  ];

  const items = [];
  factors.forEach(f => {
    for (let b = 1; b <= 12; b++) {
      const startH = (b - 1) * 12, endH = b * 12;
      items.push({
        factor: f.name, category: "12H",
        filename: `${f.name}_12H_Block_${String(b).padStart(2, "0")}_${startH}h_to_${endH}h.png`,
        title: `${f.name} — 12H Block ${b}/12 (${startH}h–${endH}h)`,
        startSec: startH * 3600, endSec: endH * 3600,
        key: f.key, unit: f.unit, color: f.color
      });
    }
    for (let d = 1; d <= 6; d++) {
      const startH = (d - 1) * 24, endH = d * 24;
      items.push({
        factor: f.name, category: "24H",
        filename: `${f.name}_24H_Day_${d}_${startH}h_to_${endH}h.png`,
        title: `${f.name} — 24H Daily ${d}/6 (${startH}h–${endH}h)`,
        startSec: startH * 3600, endSec: endH * 3600,
        key: f.key, unit: f.unit, color: f.color
      });
    }
    items.push({
      factor: f.name, category: "144H",
      filename: `${f.name}_144H_FINAL_0h_to_144h.png`,
      title: `${f.name} — 144H Final Run (0h–144h)`,
      startSec: 0, endSec: 144 * 3600,
      key: f.key, unit: f.unit, color: f.color
    });
  });
  return items;
}

function renderSingleFactorPng(item) {
  const W = 1280, H = 440;
  const padL = 70, padR = 30, padT = 65, padB = 45;
  const plotW = W - padL - padR, plotH = H - padT - padB;

  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d");

  ctx.fillStyle = "#06090f";
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "#1b2536";
  ctx.lineWidth = 2;
  ctx.strokeRect(10, 10, W - 20, H - 20);

  ctx.fillStyle = item.color;
  ctx.font = "bold 18px Consolas, monospace";
  ctx.textAlign = "left";
  ctx.fillText(`${experimentId} | ${item.title}`, 24, 38);

  const ptsData = realHistory.filter(p =>
    p[item.key] !== null && p[item.key] !== undefined &&
    p.elapsed_sec >= item.startSec && p.elapsed_sec <= item.endSec
  );

  if (ptsData.length === 0) {
    ctx.fillStyle = "#64748b";
    ctx.font = "bold 16px Consolas, monospace";
    ctx.textAlign = "center";
    ctx.fillText("NO Wi-Fi DATA RECORDED IN THIS TIME WINDOW YET", W / 2, H / 2);
    return cv.toDataURL("image/png");
  }

  const vals = ptsData.map(p => Number(p[item.key]));
  let min = Math.min(...vals), max = Math.max(...vals);
  if (max - min < 1.0) { min -= 1.0; max += 1.0; }
  else { const sp = max - min; min -= sp * 0.1; max += sp * 0.1; }

  // Grid & Y labels
  ctx.strokeStyle = "rgba(148,163,184,0.12)";
  ctx.lineWidth = 1;
  ctx.fillStyle = "#94a3b8";
  ctx.font = "12px Consolas, monospace";
  ctx.textAlign = "right";
  for (let i = 0; i <= 4; i++) {
    const gy = padT + (i / 4) * plotH;
    const gv = max - (i / 4) * (max - min);
    ctx.beginPath(); ctx.moveTo(padL, gy); ctx.lineTo(W - padR, gy); ctx.stroke();
    ctx.fillText(gv.toFixed(1), padL - 10, gy + 4);
  }

  // X ticks
  const startH = item.startSec / 3600, endH = item.endSec / 3600;
  ctx.textAlign = "center";
  for (let i = 0; i <= 6; i++) {
    const gx = padL + (i / 6) * plotW;
    const hr = startH + (i / 6) * (endH - startH);
    ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, H - padB); ctx.stroke();
    ctx.fillText(`${hr.toFixed(0)}h`, gx, H - 18);
  }

  const spanSec = Math.max(1, item.endSec - item.startSec);
  const mapped = ptsData.map(p => ({
    x: padL + ((p.elapsed_sec - item.startSec) / spanSec) * plotW,
    y: padT + (1 - (Number(p[item.key]) - min) / (max - min)) * plotH
  }));

  ctx.beginPath();
  mapped.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
  ctx.strokeStyle = item.color;
  ctx.lineWidth = 3;
  ctx.stroke();

  if (mapped.length >= 2) {
    ctx.lineTo(mapped[mapped.length - 1].x, H - padB);
    ctx.lineTo(mapped[0].x, H - padB);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, padT, 0, H - padB);
    g.addColorStop(0, hexToRgba(item.color, 0.22));
    g.addColorStop(1, hexToRgba(item.color, 0));
    ctx.fillStyle = g;
    ctx.fill();
  }

  const last = ptsData[ptsData.length - 1];
  ctx.fillStyle = "#f1f5f9";
  ctx.font = "bold 15px Consolas, monospace";
  ctx.textAlign = "right";
  ctx.fillText(
    `LATEST: ${Number(last[item.key]).toFixed(1)} ${item.unit} @ ${Number(last.elapsed_hours || 0).toFixed(2)}h`,
    W - 24, 38
  );

  return cv.toDataURL("image/png");
}

function openPngGalleryModal() {
  document.getElementById("pngModal").style.display = "flex";
  document.getElementById("pngFilterTabs").innerHTML = `
    <button class="tab-btn active" data-cat="144H" onclick="renderGallerySubset('144H', this)">144H FINAL (6)</button>
    <button class="tab-btn" data-cat="24H" onclick="renderGallerySubset('24H', this)">24H DAILY (36)</button>
    <button class="tab-btn" data-cat="12H" onclick="renderGallerySubset('12H', this)">12H BLOCKS (72)</button>
    <button class="tab-btn" onclick="downloadAll144hZip()">⬇ ZIP ALL 114 PNGs</button>
  `;
  renderGallerySubset("144H");
}

function renderGallerySubset(cat, btnEl) {
  document.querySelectorAll("#pngFilterTabs .tab-btn[data-cat]").forEach(b => {
    b.classList.toggle("active", b === btnEl || (!btnEl && b.dataset.cat === cat));
  });
  const manifest = build144hPngManifest().filter(m => m.category === cat);
  const grid = document.getElementById("pngGridContainer");
  grid.innerHTML = manifest.map(item => {
    const url = renderSingleFactorPng(item);
    return `
      <div style="background:#06090f; border:1px solid #1b2536; padding:8px; border-radius:4px;">
        <img src="${url}" style="width:100%; display:block; border-radius:3px;" />
        <div style="display:flex; justify-content:space-between; align-items:center; margin-top:6px; font-size:11px;">
          <span>${item.title}</span>
          <a href="${url}" download="${item.filename}" style="color:#38bdf8; font-weight:700; text-decoration:none;">⬇ PNG</a>
        </div>
      </div>
    `;
  }).join("");
}

function closePngGalleryModal() { document.getElementById("pngModal").style.display = "none"; }

async function downloadAll144hZip() {
  if (typeof JSZip === "undefined") {
    alert("JSZip library unavailable offline.");
    return;
  }
  const manifest = build144hPngManifest();
  const zip = new JSZip();
  manifest.forEach(item => {
    const url = renderSingleFactorPng(item);
    zip.file(`${item.factor}/${item.filename}`, url.split(",")[1], { base64: true });
  });
  const blob = await zip.generateAsync({ type: "blob" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${experimentId}_144H_114_Charts.zip`;
  a.click();
}

function exportCsvData() {
  if (linkMode === "bridge" && bridgeAvailable) {
    window.location.href = "/api/export/csv";
    return;
  }
  const headers = ["clock", "elapsed_sec", "elapsed_hours", "mass_g", "loss_pct", "smart_hum", "smart_temp", "ctrl_hum", "ctrl_temp"];
  const rows = [headers.join(",")];
  realHistory.forEach(p => {
    rows.push([p.clock, p.elapsed_sec, p.elapsed_hours, p.mass_g, p.loss_pct, p.smart_hum, p.smart_temp, p.ctrl_hum, p.ctrl_temp].join(","));
  });
  const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${experimentId}_144H_WiFi_Data.csv`;
  a.click();
}

// -------------------- 8. MODALS --------------------
function openWifiModal() {
  document.getElementById("wifiModal").style.display = "flex";
  const inp = document.getElementById("espHostInput");
  if (inp) inp.value = cleanHost(esp32Host);
  setFeedback("wifiModalMsg", "", false);
}
function closeWifiModal() { document.getElementById("wifiModal").style.display = "none"; }

function openPinoutModal() {
  document.getElementById("pinoutModal").style.display = "flex";
  setFeedback("calFeedback", "", false);
}
function closePinoutModal() { document.getElementById("pinoutModal").style.display = "none"; }

// -------------------- 9. BOOTSTRAP --------------------
window.addEventListener("DOMContentLoaded", async () => {
  ["canvasMass", "canvasLoss", "canvasHumidity", "canvasTemp", "canvasCtrlHumidity", "canvasCtrlTemp"].forEach(id => {
    const cv = document.getElementById(id);
    if (!cv) return;
    cv.addEventListener("mousemove", e => {
      const r = cv.getBoundingClientRect();
      canvasHoverState[id] = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    cv.addEventListener("mouseleave", () => delete canvasHoverState[id]);
  });

  loadDirectHistoryFromStorage();
  checkHttpsMixedContent();
  setDisconnectedState();
  updateLiveWallClock();
  setInterval(updateLiveWallClock, 1000);

  await detectBridge();
  await pollWifiTelemetry();
  setInterval(pollWifiTelemetry, 1000);
  requestAnimationFrame(animateLoop);
});
