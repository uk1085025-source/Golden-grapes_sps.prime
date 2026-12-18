"""
GRAPES SPS — Pure Wi-Fi Telemetry Bridge & 144-Hour Dashboard Server
====================================================================
- 100% Wi-Fi operation (NO USB cable / NO pyserial needed!).
- Connects to ESP32 over Wi-Fi via HTTP Pull (default: 192.168.8.109 or grapes-sps.local)
  AND accepts HTTP Push (POST /api/push) from the ESP32.
- Includes automatic LAN /24 subnet scanner if DHCP changes the ESP32 IP.
- Logs every real sensor reading with exact timestamps to CSV & JSON.
- Serves the full 144H dashboard on http://127.0.0.1:5000 (and http://<PC_IP>:5000).
"""

import os
import sys
import csv
import json
import time
import socket
import threading
import ipaddress
import urllib.request
import urllib.parse
import urllib.error
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from flask import Flask, jsonify, request, send_from_directory, send_file

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
os.makedirs(DATA_DIR, exist_ok=True)

CONFIG_PATH = os.path.join(DATA_DIR, "config.json")
CSV_LOG_PATH = os.path.join(DATA_DIR, "telemetry_144h.csv")
HISTORY_JSON_PATH = os.path.join(DATA_DIR, "history_144h.json")

MAX_HOURS = 144
DEFAULT_ESP32_HOST = "192.168.8.109"
DEFAULT_MDNS_HOST = "grapes-sps.local"
DEFAULT_PORT = 80
POLL_INTERVAL_SEC = 1.0
WATCHDOG_TIMEOUT_SEC = 5.0

app = Flask(__name__, static_folder=BASE_DIR)

state_lock = threading.Lock()
scan_lock = threading.Lock()
last_recorded_sec = -10
is_scanning = False


def get_local_lan_ip():
    """Returns this PC's active LAN IPv4 address on the Wi-Fi network."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        try:
            return socket.gethostbyname(socket.gethostname())
        except Exception:
            return "127.0.0.1"


def load_config():
    cfg = {
        "esp32_host": DEFAULT_ESP32_HOST,
        "esp32_port": DEFAULT_PORT,
        "mdns_host": DEFAULT_MDNS_HOST
    }
    if os.path.exists(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8") as f:
                saved = json.load(f)
                if isinstance(saved, dict):
                    cfg.update({k: saved[k] for k in cfg if k in saved and saved[k]})
        except Exception:
            pass
    # Allow CLI override: python server.py 192.168.8.120
    if len(sys.argv) > 1 and sys.argv[1].strip():
        raw_arg = sys.argv[1].strip().replace("http://", "").replace("https://", "").strip("/")
        if ":" in raw_arg:
            h, p = raw_arg.split(":", 1)
            cfg["esp32_host"] = h.strip()
            if p.isdigit():
                cfg["esp32_port"] = int(p)
        else:
            cfg["esp32_host"] = raw_arg
    return cfg


def save_config(cfg):
    try:
        with open(CONFIG_PATH, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2)
    except Exception:
        pass


config = load_config()
save_config(config)

telemetry_state = {
    "wifi_connected": False,
    "transport": "wifi",
    "link_mode": "pull",
    "esp32_host": config["esp32_host"],
    "esp32_port": config["esp32_port"],
    "mdns": config["mdns_host"],
    "wifi_ssid": "Night",
    "wifi_ip": "",
    "wifi_rssi": 0,
    "server_ip": get_local_lan_ip(),
    "push_url": "",
    "uptime_sec": 0,
    "experiment_id": datetime.now().strftime("EXP_%Y%m%d_%H%M%S"),
    "running": False,
    "elapsed_sec": 0,
    "elapsed_hours": 0.0,
    "max_hours": MAX_HOURS,
    "block": 1,
    "total_blocks": 12,
    "dht_type": "DHT22",
    "smart_pin": 18,
    "ctrl_pin": 19,
    "hx711_ok": False,
    "hx711_raw": 0,
    "scale_factor": 420.5,
    "smart_dht_ok": False,
    "ctrl_dht_ok": False,
    "smart_dht_status": "WAITING_WIFI",
    "ctrl_dht_status": "WAITING_WIFI",
    "mist_on": False,
    "cool_on": False,
    "fan_on": False,
    "mass_g": None,
    "init_mass_g": None,
    "init_locked": False,
    "loss_g": None,
    "loss_pct": None,
    "smart_temp": None,
    "smart_hum": None,
    "ctrl_temp": None,
    "ctrl_hum": None,
    "last_packet_ts": 0.0,
    "history": []
}

# Load persisted 144h history if resuming
if os.path.exists(HISTORY_JSON_PATH):
    try:
        with open(HISTORY_JSON_PATH, "r", encoding="utf-8") as f:
            saved = json.load(f)
            if isinstance(saved, dict) and isinstance(saved.get("history"), list):
                telemetry_state["experiment_id"] = saved.get("experiment_id", telemetry_state["experiment_id"])
                telemetry_state["history"] = saved["history"]
    except Exception:
        pass


def ensure_csv_header():
    if not os.path.exists(CSV_LOG_PATH):
        with open(CSV_LOG_PATH, "w", newline="", encoding="utf-8") as f:
            csv.writer(f).writerow([
                "timestamp", "clock", "elapsed_sec", "elapsed_hours", "block",
                "mass_g", "init_mass_g", "loss_g", "loss_pct",
                "smart_temp_c", "smart_hum_pct", "ctrl_temp_c", "ctrl_hum_pct",
                "wifi_ssid", "wifi_ip", "wifi_rssi"
            ])


ensure_csv_header()


def persist_history():
    try:
        with open(HISTORY_JSON_PATH, "w", encoding="utf-8") as f:
            json.dump({
                "experiment_id": telemetry_state["experiment_id"],
                "history": telemetry_state["history"][-10000:]
            }, f)
    except Exception:
        pass


def ingest_telemetry_packet(pkt, source_ip=None, mode="pull"):
    global last_recorded_sec
    if not isinstance(pkt, dict) or pkt.get("device") != "GRAPES_SPS_DUAL_BOX":
        return False

    now_dt = datetime.now()
    clock_str = now_dt.strftime("%H:%M:%S")
    ts_iso = now_dt.isoformat(timespec="seconds")
    elapsed_sec = int(pkt.get("elapsed_sec", 0))
    elapsed_h = round(elapsed_sec / 3600.0, 4)
    block = int(pkt.get("block", 1))

    with state_lock:
        # Detect reset from ESP32 side
        if elapsed_sec < telemetry_state["elapsed_sec"] - 5 and elapsed_sec <= 10:
            telemetry_state["experiment_id"] = datetime.now().strftime("EXP_%Y%m%d_%H%M%S")
            telemetry_state["history"] = []
            last_recorded_sec = -10

        telemetry_state["wifi_connected"] = True
        telemetry_state["transport"] = "wifi"
        telemetry_state["link_mode"] = mode
        telemetry_state["last_packet_ts"] = time.time()
        telemetry_state["server_ip"] = get_local_lan_ip()

        if source_ip:
            telemetry_state["esp32_host"] = source_ip
            config["esp32_host"] = source_ip

        telemetry_state["wifi_ssid"] = pkt.get("wifi_ssid", telemetry_state["wifi_ssid"])
        telemetry_state["wifi_ip"] = pkt.get("wifi_ip") or source_ip or telemetry_state["wifi_ip"]
        telemetry_state["wifi_rssi"] = pkt.get("wifi_rssi", 0)
        telemetry_state["mdns"] = pkt.get("mdns", DEFAULT_MDNS_HOST)
        telemetry_state["push_url"] = pkt.get("push_url", "")
        telemetry_state["uptime_sec"] = int(pkt.get("uptime_sec", 0))

        telemetry_state["running"] = bool(pkt.get("running", False))
        telemetry_state["elapsed_sec"] = elapsed_sec
        telemetry_state["elapsed_hours"] = elapsed_h
        telemetry_state["block"] = block
        telemetry_state["dht_type"] = pkt.get("dht_type", "DHT22")
        telemetry_state["smart_pin"] = pkt.get("smart_pin", 18)
        telemetry_state["ctrl_pin"] = pkt.get("ctrl_pin", 19)

        telemetry_state["hx711_ok"] = bool(pkt.get("hx711_ok", False))
        telemetry_state["hx711_raw"] = pkt.get("hx711_raw", 0)
        telemetry_state["scale_factor"] = pkt.get("scale_factor", 420.5)
        telemetry_state["smart_dht_ok"] = bool(pkt.get("smart_dht_ok", False))
        telemetry_state["ctrl_dht_ok"] = bool(pkt.get("ctrl_dht_ok", False))
        telemetry_state["smart_dht_status"] = pkt.get("smart_dht_status", "ERR")
        telemetry_state["ctrl_dht_status"] = pkt.get("ctrl_dht_status", "ERR")
        telemetry_state["mist_on"] = bool(pkt.get("mist_on", False))
        telemetry_state["cool_on"] = bool(pkt.get("cool_on", False))
        telemetry_state["fan_on"] = bool(pkt.get("fan_on", False))

        telemetry_state["mass_g"] = pkt.get("mass_g")
        telemetry_state["init_mass_g"] = pkt.get("init_mass_g")
        telemetry_state["init_locked"] = bool(pkt.get("init_locked", False))
        telemetry_state["loss_g"] = pkt.get("loss_g")
        telemetry_state["loss_pct"] = pkt.get("loss_pct")
        telemetry_state["smart_temp"] = pkt.get("smart_temp")
        telemetry_state["smart_hum"] = pkt.get("smart_hum")
        telemetry_state["ctrl_temp"] = pkt.get("ctrl_temp")
        telemetry_state["ctrl_hum"] = pkt.get("ctrl_hum")

        if abs(elapsed_sec - last_recorded_sec) >= 10 or len(telemetry_state["history"]) == 0:
            last_recorded_sec = elapsed_sec
            point = {
                "ts": int(time.time() * 1000),
                "clock": clock_str,
                "elapsed_sec": elapsed_sec,
                "elapsed_hours": elapsed_h,
                "block": block,
                "mass_g": pkt.get("mass_g"),
                "loss_pct": pkt.get("loss_pct"),
                "smart_hum": pkt.get("smart_hum"),
                "smart_temp": pkt.get("smart_temp"),
                "ctrl_hum": pkt.get("ctrl_hum"),
                "ctrl_temp": pkt.get("ctrl_temp")
            }
            telemetry_state["history"].append(point)

            with open(CSV_LOG_PATH, "a", newline="", encoding="utf-8") as cf:
                csv.writer(cf).writerow([
                    ts_iso, clock_str, elapsed_sec, elapsed_h, block,
                    pkt.get("mass_g"), pkt.get("init_mass_g"), pkt.get("loss_g"), pkt.get("loss_pct"),
                    pkt.get("smart_temp"), pkt.get("smart_hum"), pkt.get("ctrl_temp"), pkt.get("ctrl_hum"),
                    telemetry_state["wifi_ssid"], telemetry_state["wifi_ip"], telemetry_state["wifi_rssi"]
                ])

            if len(telemetry_state["history"]) % 6 == 0:
                persist_history()

    return True


def fetch_json_from_host(host, port=80, timeout=1.8):
    url = f"http://{host}:{port}/api/telemetry" if int(port) != 80 else f"http://{host}/api/telemetry"
    req = urllib.request.Request(url, headers={"Accept": "application/json", "Cache-Control": "no-cache"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="ignore")
        return json.loads(raw)


def probe_ip_for_esp32(ip_str, port=80):
    try:
        pkt = fetch_json_from_host(ip_str, port=port, timeout=0.55)
        if isinstance(pkt, dict) and pkt.get("device") == "GRAPES_SPS_DUAL_BOX":
            return ip_str, pkt
    except Exception:
        return None
    return None


def scan_subnet_for_esp32():
    """Scans the local /24 subnet to automatically find the ESP32 over Wi-Fi."""
    global is_scanning
    with scan_lock:
        if is_scanning:
            return None
        is_scanning = True

    try:
        lan_ip = get_local_lan_ip()
        candidates = []
        if lan_ip and lan_ip != "127.0.0.1":
            net = ipaddress.ip_network(f"{lan_ip}/24", strict=False)
            candidates = [str(ip) for ip in net.hosts()]

        # Prioritize current config & mDNS first
        with state_lock:
            port = int(config.get("esp32_port", 80))
            current_host = config.get("esp32_host", DEFAULT_ESP32_HOST)
            mdns_host = config.get("mdns_host", DEFAULT_MDNS_HOST)

        for first_try in (current_host, mdns_host):
            if first_try:
                res = probe_ip_for_esp32(first_try, port=port)
                if res:
                    ip_found, pkt = res
                    resolved_ip = pkt.get("wifi_ip") or ip_found
                    with state_lock:
                        config["esp32_host"] = resolved_ip
                        save_config(config)
                    ingest_telemetry_packet(pkt, source_ip=resolved_ip, mode="pull")
                    return resolved_ip

        if not candidates:
            return None

        with ThreadPoolExecutor(max_workers=40) as ex:
            futures = [ex.submit(probe_ip_for_esp32, ip, port) for ip in candidates]
            for fut in as_completed(futures):
                res = fut.result()
                if res:
                    ip_found, pkt = res
                    with state_lock:
                        config["esp32_host"] = ip_found
                        save_config(config)
                    ingest_telemetry_packet(pkt, source_ip=ip_found, mode="pull")
                    print(f"[AUTO-DISCOVERY] Found ESP32 at http://{ip_found}")
                    return ip_found
        return None
    finally:
        with scan_lock:
            is_scanning = False


def wifi_poll_worker():
    fail_streak = 0
    while True:
        with state_lock:
            host = config.get("esp32_host", DEFAULT_ESP32_HOST)
            mdns = config.get("mdns_host", DEFAULT_MDNS_HOST)
            port = int(config.get("esp32_port", 80))
            last_ts = telemetry_state["last_packet_ts"]

        # Skip redundant pull if ESP32 is actively pushing fresh packets
        if time.time() - last_ts < 1.2:
            time.sleep(0.6)
            continue

        connected_this_tick = False
        try:
            pkt = fetch_json_from_host(host, port=port, timeout=1.8)
            if ingest_telemetry_packet(pkt, source_ip=pkt.get("wifi_ip") or host, mode="pull"):
                connected_this_tick = True
                fail_streak = 0
        except Exception:
            pass

        if not connected_this_tick and fail_streak >= 2 and mdns and mdns != host:
            try:
                pkt = fetch_json_from_host(mdns, port=port, timeout=1.8)
                found_ip = pkt.get("wifi_ip") or mdns
                if ingest_telemetry_packet(pkt, source_ip=found_ip, mode="pull"):
                    with state_lock:
                        config["esp32_host"] = found_ip
                        save_config(config)
                    connected_this_tick = True
                    fail_streak = 0
            except Exception:
                pass

        if not connected_this_tick:
            fail_streak += 1
            with state_lock:
                if time.time() - telemetry_state["last_packet_ts"] > WATCHDOG_TIMEOUT_SEC:
                    telemetry_state["wifi_connected"] = False
                    telemetry_state["running"] = False

            # Periodically auto-scan subnet if offline (every ~20 failed attempts)
            if fail_streak in (8, 30, 60):
                scan_subnet_for_esp32()

        time.sleep(POLL_INTERVAL_SEC)


# -------------------- FLASK ROUTES --------------------
@app.after_request
def add_cors_headers(resp):
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    resp.headers["Access-Control-Allow-Private-Network"] = "true"
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.route("/")
def serve_index():
    return send_from_directory(BASE_DIR, "index.html")


@app.route("/<path:filename>")
def serve_static(filename):
    return send_from_directory(BASE_DIR, filename)


@app.route("/api/health", methods=["GET"])
def api_health():
    return jsonify({"ok": True, "transport": "wifi", "server_ip": get_local_lan_ip()})


@app.route("/api/telemetry", methods=["GET"])
def api_telemetry():
    with state_lock:
        if telemetry_state["wifi_connected"] and (time.time() - telemetry_state["last_packet_ts"] > WATCHDOG_TIMEOUT_SEC):
            telemetry_state["wifi_connected"] = False
            telemetry_state["running"] = False
        telemetry_state["esp32_host"] = config["esp32_host"]
        telemetry_state["server_ip"] = get_local_lan_ip()
        return jsonify(telemetry_state)


@app.route("/api/push", methods=["POST", "OPTIONS"])
def api_push():
    if request.method == "OPTIONS":
        return ("", 204)
    pkt = request.get_json(silent=True)
    if not pkt:
        return jsonify({"ok": False, "error": "INVALID_JSON"}), 400
    ok = ingest_telemetry_packet(pkt, source_ip=pkt.get("wifi_ip") or request.remote_addr, mode="push")
    if ok:
        with state_lock:
            save_config(config)
        return jsonify({"ok": True})
    return jsonify({"ok": False, "error": "INVALID_DEVICE_FRAME"}), 400


@app.route("/api/command", methods=["POST", "OPTIONS"])
def api_command():
    if request.method == "OPTIONS":
        return ("", 204)
    data = request.get_json(silent=True) or {}
    cmd = str(data.get("cmd", "")).strip()
    if not cmd:
        return jsonify({"ok": False, "error": "EMPTY_COMMAND"}), 400

    with state_lock:
        host = config.get("esp32_host", DEFAULT_ESP32_HOST)
        port = int(config.get("esp32_port", 80))

    base = f"http://{host}:{port}" if port != 80 else f"http://{host}"
    url = f"{base}/api/cmd?c={urllib.parse.quote(cmd, safe='')}"
    try:
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=3.0) as resp:
            body = json.loads(resp.read().decode("utf-8", errors="ignore"))

        if cmd.upper() == "RESET":
            with state_lock:
                telemetry_state["experiment_id"] = datetime.now().strftime("EXP_%Y%m%d_%H%M%S")
                telemetry_state["history"] = []
                global last_recorded_sec
                last_recorded_sec = -10
            persist_history()

        return jsonify({"ok": bool(body.get("ok", True)), "esp32": body, "sent": cmd})
    except Exception as e:
        return jsonify({"ok": False, "error": f"WIFI_CMD_FAILED: {e}", "host": host}), 502


@app.route("/api/wifi/config", methods=["GET", "POST", "OPTIONS"])
def api_wifi_config():
    if request.method == "OPTIONS":
        return ("", 204)
    if request.method == "GET":
        with state_lock:
            return jsonify({
                "ok": True,
                "esp32_host": config["esp32_host"],
                "esp32_port": config["esp32_port"],
                "mdns_host": config["mdns_host"],
                "server_ip": get_local_lan_ip(),
                "push_endpoint": f"http://{get_local_lan_ip()}:5000/api/push"
            })

    data = request.get_json(silent=True) or {}
    new_host = str(data.get("esp32_host", "")).strip().replace("http://", "").replace("https://", "").strip("/")
    if not new_host:
        return jsonify({"ok": False, "error": "EMPTY_HOST"}), 400

    new_port = int(data.get("esp32_port", 80) or 80)
    with state_lock:
        config["esp32_host"] = new_host
        config["esp32_port"] = new_port
        telemetry_state["esp32_host"] = new_host
        save_config(config)

    return jsonify({"ok": True, "esp32_host": new_host, "esp32_port": new_port})


@app.route("/api/wifi/scan", methods=["POST", "OPTIONS"])
def api_wifi_scan():
    if request.method == "OPTIONS":
        return ("", 204)
    found_ip = scan_subnet_for_esp32()
    if found_ip:
        return jsonify({"ok": True, "esp32_host": found_ip})
    return jsonify({"ok": False, "error": "ESP32_NOT_FOUND_ON_LAN"}), 404


@app.route("/api/export/csv", methods=["GET"])
def api_export_csv():
    ensure_csv_header()
    return send_file(CSV_LOG_PATH, as_attachment=True, download_name="GRAPES_SPS_144H_WiFi_Telemetry.csv")


if __name__ == "__main__":
    t = threading.Thread(target=wifi_poll_worker, daemon=True)
    t.start()
    lan_ip = get_local_lan_ip()
    print("============================================================")
    print(" GRAPES SPS 144H — PURE Wi-Fi SERVER (NO USB REQUIRED)")
    print(f" PC Dashboard   -> http://127.0.0.1:5000")
    print(f" Phone on Wi-Fi -> http://{lan_ip}:5000")
    print(f" ESP32 Target   -> http://{config['esp32_host']} (or http://{config['mdns_host']})")
    print(f" Push Endpoint  -> http://{lan_ip}:5000/api/push")
    print("============================================================")
    app.run(host="0.0.0.0", port=5000, debug=False)
