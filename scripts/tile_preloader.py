#!/usr/bin/env python3
"""
Solaris Photorealistic 3D Map Tiles Instant Preloader & Local Cache Proxy.

Zero-dependency Python 3.11+ engine that:
  1. Recursively crawls Google Photorealistic 3D Tiles (root.json -> regional
     sub-tilesets -> city/building .glb meshes) around launch cities using exact
     WGS84 ECEF oriented-bounding-box / sphere / region distance and Screen-Space
     Error (SSE) priority traversal across 24 persistent keep-alive HTTPS workers.
  2. Stores prefetched .json and .glb tiles in a fast RAM LRU cache + persistent
     .tile_cache/ disk directory keyed by session-normalized canonical tile path.
  3. Serves a lightweight local HTTP proxy on 127.0.0.1:5179 (automatically
     bridged at /__tilecache/* by Vite) so Solaris's FlyPreloader animation loads
     the entire 3D city almost instantaneously (< 2 ms cache hits).

Usage:
  python scripts/tile_preloader.py                   # Start proxy + prewarm sunlit spawn cities
  python scripts/tile_preloader.py --lat 51.503 --lon -0.119 --max-tiles 160
  python scripts/tile_preloader.py --preset tokyo --once
"""

from __future__ import annotations

import argparse
import collections
import concurrent.futures
import datetime
import hashlib
import heapq
import http.client
import json
import math
import os
import pathlib
import ssl
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

GOOGLE_TILES_HOST = "tile.googleapis.com"
ROOT_TILESET_PATH = "/v1/3dtiles/root.json"
DEFAULT_PORT = 5179
DEFAULT_WORKERS = 24
DEFAULT_MAX_TILES = 180
DEFAULT_RADIUS_KM = 7.5
DEFAULT_RAM_MB = 512

# WGS84 ellipsoid constants (metres)
WGS84_A = 6378137.0
WGS84_F = 1.0 / 298.257223563
WGS84_E2 = WGS84_F * (2.0 - WGS84_F)

# Exact showcase launch landmarks matching SolarSystemScene.ts startFlyPage()
SHOWCASE_PRESETS: dict[str, tuple[str, float, float, float]] = {
    "manhattan": ("Manhattan, New York", 40.7128, -74.0060, 450.0),
    "golden-gate": ("Golden Gate, San Francisco", 37.8199, -122.4783, 450.0),
    "eiffel": ("Eiffel Tower, Paris", 48.8584, 2.2945, 420.0),
    "tokyo": ("Tokyo Tower, Japan", 35.6586, 139.7454, 450.0),
    "sydney": ("Sydney Opera House", -33.8568, 151.2153, 420.0),
    "hong-kong": ("Hong Kong Victoria Harbour", 22.2855, 114.1577, 480.0),
    "venice": ("Venice Grand Canal", 45.4371, 12.3326, 380.0),
    "chamonix": ("Chamonix Mont Blanc", 45.9237, 6.8694, 2600.0),
    "everest": ("Mount Everest, Himalayas", 27.9881, 86.9250, 9100.0),
    "grand-canyon": ("Grand Canyon / Williams, AZ", 36.1069, -112.1129, 2200.0),
    "matterhorn": ("Matterhorn, Alps", 45.9766, 7.6586, 4600.0),
    "rio": ("Christ the Redeemer, Rio", -22.9519, -43.2105, 850.0),
    "fuji": ("Mount Fuji, Japan", 35.3606, 138.7274, 4100.0),
    "colosseum": ("Colosseum, Rome", 41.8902, 12.4922, 380.0),
    "london": ("Tower Bridge, London", 51.5055, -0.0754, 380.0),
    "yosemite": ("Yosemite Valley", 37.7456, -119.5936, 1800.0),
}


def load_api_key(repo_root: pathlib.Path, explicit_key: str | None) -> str:
    if explicit_key:
        return explicit_key.strip()
    env_val = os.environ.get("VITE_GOOGLE_MAPS_API_KEY", "").strip()
    if env_val:
        return env_val
    for fname in (".env.local", ".env"):
        p = repo_root / fname
        if not p.is_file():
            continue
        for raw_line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip() == "VITE_GOOGLE_MAPS_API_KEY":
                val = v.strip().strip('"').strip("'")
                if val:
                    return val
    return ""


def geodetic_to_ecef(lat_deg: float, lon_deg: float, alt_m: float = 0.0) -> tuple[float, float, float]:
    lat = math.radians(lat_deg)
    lon = math.radians(lon_deg)
    sin_lat = math.sin(lat)
    cos_lat = math.cos(lat)
    n = WGS84_A / math.sqrt(1.0 - WGS84_E2 * sin_lat * sin_lat)
    x = (n + alt_m) * cos_lat * math.cos(lon)
    y = (n + alt_m) * cos_lat * math.sin(lon)
    z = (n * (1.0 - WGS84_E2) + alt_m) * sin_lat
    return (x, y, z)


def distance_to_bounding_volume(
    bv: dict[str, Any] | None,
    target_ecef: tuple[float, float, float],
    target_lat_rad: float,
    target_lon_rad: float,
    target_alt_m: float,
) -> float:
    """Exact minimum Euclidean distance (metres) from target point to 3D Tiles boundingVolume."""
    if not bv:
        return 0.0

    box = bv.get("box")
    if isinstance(box, list) and len(box) == 12:
        dx = target_ecef[0] - box[0]
        dy = target_ecef[1] - box[1]
        dz = target_ecef[2] - box[2]
        # Half-axes vectors u, v, w
        ux, uy, uz = box[3], box[4], box[5]
        vx, vy, vz = box[6], box[7], box[8]
        wx, wy, wz = box[9], box[10], box[11]

        def clamp_axis(ax: float, ay: float, az: float) -> tuple[float, float, float]:
            len2 = ax * ax + ay * ay + az * az
            if len2 <= 1e-9:
                return (0.0, 0.0, 0.0)
            t = (dx * ax + dy * ay + dz * az) / len2
            if t < -1.0:
                t = -1.0
            elif t > 1.0:
                t = 1.0
            return (ax * t, ay * t, az * t)

        cx1, cy1, cz1 = clamp_axis(ux, uy, uz)
        cx2, cy2, cz2 = clamp_axis(vx, vy, vz)
        cx3, cy3, cz3 = clamp_axis(wx, wy, wz)
        rx = dx - (cx1 + cx2 + cx3)
        ry = dy - (cy1 + cy2 + cy3)
        rz = dz - (cz1 + cz2 + cz3)
        return math.sqrt(rx * rx + ry * ry + rz * rz)

    sphere = bv.get("sphere")
    if isinstance(sphere, list) and len(sphere) == 4:
        dx = target_ecef[0] - sphere[0]
        dy = target_ecef[1] - sphere[1]
        dz = target_ecef[2] - sphere[2]
        return max(0.0, math.sqrt(dx * dx + dy * dy + dz * dz) - sphere[3])

    region = bv.get("region")
    if isinstance(region, list) and len(region) == 6:
        west, south, east, north, min_h, max_h = region
        clat = min(max(target_lat_rad, south), north)
        clon = min(max(target_lon_rad, west), east)
        calt = min(max(target_alt_m, min_h), max_h)
        cx, cy, cz = geodetic_to_ecef(math.degrees(clat), math.degrees(clon), calt)
        dx = target_ecef[0] - cx
        dy = target_ecef[1] - cy
        dz = target_ecef[2] - cz
        return math.sqrt(dx * dx + dy * dy + dz * dz)

    return 0.0


def canonical_cache_key(url_or_path: str) -> str:
    """
    Normalize a tile.googleapis.com URL to a session/key-independent cache key.
    Note: root.json is kept separate from dataset tiles so fresh sessions still propagate cleanly.
    """
    parsed = urllib.parse.urlsplit(url_or_path)
    path = parsed.path or "/"
    q_pairs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=False)
    filtered = sorted((k, v) for k, v in q_pairs if k not in ("key", "session"))
    if filtered:
        return f"{path}?{urllib.parse.urlencode(filtered)}"
    return path


def is_root_tileset(url_or_path: str) -> bool:
    return urllib.parse.urlsplit(url_or_path).path.rstrip("/").endswith("/root.json")


def guess_content_type(path: str) -> str:
    low = path.lower()
    if low.endswith(".json"):
        return "application/json; charset=utf-8"
    if low.endswith(".glb") or low.endswith(".gltf"):
        return "model/gltf-binary"
    if low.endswith(".b3dm") or low.endswith(".cmpt"):
        return "application/octet-stream"
    return "application/octet-stream"


def pick_sunlit_presets(limit: int = 3) -> list[str]:
    """Select the top currently sunlit Solaris launch cities (matches SolarSystemScene.ts)."""
    now = datetime.datetime.now(datetime.timezone.utc)
    doy = now.timetuple().tm_yday
    decl = math.radians(23.44 * math.sin((2.0 * math.pi * (doy - 81)) / 365.0))
    sub_lon = (12.0 - (now.hour + now.minute / 60.0)) * 15.0
    scored: list[tuple[float, str]] = []
    for pid, (_name, lat, lon, _alt) in SHOWCASE_PRESETS.items():
        la = math.radians(lat)
        dl = math.radians(lon - sub_lon)
        elev = math.degrees(
            math.asin(max(-1.0, min(1.0, math.sin(la) * math.sin(decl) + math.cos(la) * math.cos(decl) * math.cos(dl))))
        )
        score = 70.0 - abs(elev - 34.0) if elev > 10.0 else elev
        scored.append((score, pid))
    scored.sort(reverse=True)
    return [pid for _s, pid in scored[:limit]]


class KeepAliveClientPool:
    """Thread-local persistent HTTPSConnection pool for low-latency Google 3D Tiles fetches."""

    def __init__(self, host: str = GOOGLE_TILES_HOST, timeout: float = 15.0) -> None:
        self.host = host
        self.timeout = timeout
        self._tls = threading.local()
        self._ssl_ctx = ssl.create_default_context()

    def _get_conn(self) -> http.client.HTTPSConnection:
        conn: http.client.HTTPSConnection | None = getattr(self._tls, "conn", None)
        if conn is None:
            conn = http.client.HTTPSConnection(self.host, 443, timeout=self.timeout, context=self._ssl_ctx)
            self._tls.conn = conn
        return conn

    def _reset_conn(self) -> None:
        conn: http.client.HTTPSConnection | None = getattr(self._tls, "conn", None)
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
            self._tls.conn = None

    def get(self, path_and_query: str) -> tuple[int, str, bytes]:
        headers = {
            "User-Agent": "SolarisTilePreloader/1.0",
            "Accept": "*/*",
            "Connection": "keep-alive",
        }
        last_err: Exception | None = None
        for attempt in range(2):
            conn = self._get_conn()
            try:
                conn.request("GET", path_and_query, headers=headers)
                resp = conn.getresponse()
                body = resp.read()
                ctype = resp.getheader("Content-Type") or guess_content_type(path_and_query)
                status = resp.status
                if resp.will_close:
                    self._reset_conn()
                return (status, ctype, body)
            except Exception as exc:
                last_err = exc
                self._reset_conn()
                if attempt == 1:
                    break
        raise RuntimeError(f"HTTPS GET failed for {path_and_query}: {last_err}")


class TileCacheStore:
    """Thread-safe RAM LRU + persistent disk cache for 3D Tiles JSON and GLB payloads."""

    def __init__(self, cache_dir: pathlib.Path, max_ram_bytes: int) -> None:
        self.cache_dir = cache_dir
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.max_ram_bytes = max_ram_bytes
        self._lock = threading.Lock()
        self._ram: collections.OrderedDict[str, tuple[str, bytes, float]] = collections.OrderedDict()
        self._ram_bytes = 0
        self.hits_ram = 0
        self.hits_disk = 0
        self.misses = 0

    def _disk_paths(self, key: str) -> tuple[pathlib.Path, pathlib.Path]:
        digest = hashlib.sha256(key.encode("utf-8")).hexdigest()
        subdir = self.cache_dir / digest[:2]
        return (subdir / f"{digest}.bin", subdir / f"{digest}.meta")

    def get(self, key: str, max_age_sec: float | None = None) -> tuple[str, bytes, str] | None:
        now = time.time()
        with self._lock:
            entry = self._ram.get(key)
            if entry is not None:
                ctype, data, ts = entry
                if max_age_sec is None or (now - ts) <= max_age_sec:
                    self._ram.move_to_end(key)
                    self.hits_ram += 1
                    return (ctype, data, "HIT-RAM")
                # Expired root entry
                self._ram_bytes -= len(data)
                del self._ram[key]

        # Check disk outside RAM lock
        bin_path, meta_path = self._disk_paths(key)
        if bin_path.is_file():
            try:
                st = bin_path.stat()
                if max_age_sec is not None and (now - st.st_mtime) > max_age_sec:
                    return None
                data = bin_path.read_bytes()
                ctype = meta_path.read_text(encoding="utf-8").strip() if meta_path.is_file() else guess_content_type(key)
                self._insert_ram(key, ctype, data, st.st_mtime)
                with self._lock:
                    self.hits_disk += 1
                return (ctype, data, "HIT-DISK")
            except OSError:
                return None
        return None

    def put(self, key: str, ctype: str, data: bytes) -> None:
        now = time.time()
        self._insert_ram(key, ctype, data, now)
        bin_path, meta_path = self._disk_paths(key)
        try:
            bin_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_bin = bin_path.with_suffix(".tmp")
            tmp_bin.write_bytes(data)
            tmp_bin.replace(bin_path)
            meta_path.write_text(ctype, encoding="utf-8")
        except OSError:
            pass

    def _insert_ram(self, key: str, ctype: str, data: bytes, ts: float) -> None:
        size = len(data)
        with self._lock:
            old = self._ram.pop(key, None)
            if old is not None:
                self._ram_bytes -= len(old[1])
            self._ram[key] = (ctype, data, ts)
            self._ram_bytes += size
            while self._ram_bytes > self.max_ram_bytes and len(self._ram) > 1:
                _k, evicted = self._ram.popitem(last=False)
                self._ram_bytes -= len(evicted[1])

    def stats(self) -> dict[str, Any]:
        with self._lock:
            ram_tiles = len(self._ram)
            ram_mb = round(self._ram_bytes / (1024.0 * 1024.0), 2)
            hits_ram = self.hits_ram
            hits_disk = self.hits_disk
            misses = self.misses
        return {
            "ramTiles": ram_tiles,
            "ramMB": ram_mb,
            "hitsRam": hits_ram,
            "hitsDisk": hits_disk,
            "misses": misses,
            "hitRate": round((hits_ram + hits_disk) / max(1, hits_ram + hits_disk + misses), 3),
        }


class TilePreloaderEngine:
    """Coordinates Google 3D Tiles sessions, request coalescing, and parallel spatial warmups."""

    def __init__(self, api_key: str, cache_dir: pathlib.Path, workers: int = DEFAULT_WORKERS, ram_mb: int = DEFAULT_RAM_MB) -> None:
        self.api_key = api_key
        self.cache = TileCacheStore(cache_dir, ram_mb * 1024 * 1024)
        self.http_pool = KeepAliveClientPool()
        self.executor = concurrent.futures.ThreadPoolExecutor(max_workers=workers, thread_name_prefix="tile-worker")
        self.warm_executor = concurrent.futures.ThreadPoolExecutor(max_workers=3, thread_name_prefix="tile-warm")

        self._session_lock = threading.Lock()
        self._session_token: str = ""
        self._root_json: dict[str, Any] | None = None
        self._root_fetched_at: float = 0.0

        self._inflight_lock = threading.Lock()
        self._inflight: dict[str, threading.Event] = {}
        self._inflight_result: dict[str, tuple[int, str, bytes]] = {}

        self._warm_lock = threading.Lock()
        self._active_warms: int = 0
        self._warmed_locations: list[dict[str, Any]] = []
        self._warmed_keys: set[str] = set()

    def _attach_auth(self, path_or_url: str, session_token: str = "") -> str:
        parsed = urllib.parse.urlsplit(path_or_url)
        path = parsed.path
        if not path.startswith("/"):
            path = "/" + path
        q = dict(urllib.parse.parse_qsl(parsed.query, keep_blank_values=False))
        if "key" not in q and self.api_key:
            q["key"] = self.api_key
        if session_token and "session" not in q and not path.endswith("/root.json"):
            q["session"] = session_token
        return f"{path}?{urllib.parse.urlencode(q)}" if q else path

    @staticmethod
    def _extract_session_from_tileset(node: Any) -> str:
        if not isinstance(node, dict):
            return ""
        content = node.get("content")
        if isinstance(content, dict):
            uri = content.get("uri") or content.get("url") or ""
            if "session=" in uri:
                q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(uri).query))
                if q.get("session"):
                    return q["session"]
        for child in node.get("children") or ():
            tok = TilePreloaderEngine._extract_session_from_tileset(child)
            if tok:
                return tok
        return ""

    def ensure_root(self, force: bool = False) -> tuple[dict[str, Any], str]:
        with self._session_lock:
            if not force and self._root_json is not None and (time.time() - self._root_fetched_at) < 1800.0:
                return (self._root_json, self._session_token)

        path_q = self._attach_auth(ROOT_TILESET_PATH)
        status, ctype, data = self.fetch_tile(f"https://{GOOGLE_TILES_HOST}{path_q}", allow_stale_root=not force)
        if status != 200:
            raise RuntimeError(f"Failed to load Google 3D Tiles root.json (HTTP {status})")
        parsed = json.loads(data.decode("utf-8"))
        token = self._extract_session_from_tileset(parsed.get("root"))
        with self._session_lock:
            self._root_json = parsed
            self._session_token = token
            self._root_fetched_at = time.time()
        return (parsed, token)

    def fetch_tile(self, full_url_or_path: str, allow_stale_root: bool = True) -> tuple[int, str, bytes]:
        """Fetch a tile with RAM/disk cache lookup + in-flight request coalescing."""
        parsed = urllib.parse.urlsplit(full_url_or_path)
        if parsed.netloc and parsed.netloc != GOOGLE_TILES_HOST:
            return (403, "text/plain", b"Only tile.googleapis.com URLs are permitted")

        key = canonical_cache_key(full_url_or_path)
        root_req = is_root_tileset(full_url_or_path)
        max_age = 1800.0 if (root_req and allow_stale_root) else (0.0 if root_req else None)

        if max_age is None or max_age > 0:
            cached = self.cache.get(key, max_age_sec=max_age)
            if cached is not None:
                ctype, data, _source = cached
                return (200, ctype, data)

        # Coalesce simultaneous requests for the exact same canonical tile
        wait_event: threading.Event | None = None
        with self._inflight_lock:
            existing = self._inflight.get(key)
            if existing is not None:
                wait_event = existing
            else:
                ev = threading.Event()
                self._inflight[key] = ev

        if wait_event is not None:
            wait_event.wait(timeout=20.0)
            res = self._inflight_result.get(key)
            if res is not None:
                return res

        try:
            with self._session_lock:
                tok = self._session_token
            path_q = self._attach_auth(full_url_or_path, session_token=tok)
            with self.cache._lock:
                self.cache.misses += 1
            status, ctype, body = self.http_pool.get(path_q)
            if status == 200 and body:
                self.cache.put(key, ctype, body)
                if root_req:
                    try:
                        parsed_root = json.loads(body.decode("utf-8"))
                        new_tok = self._extract_session_from_tileset(parsed_root.get("root"))
                        with self._session_lock:
                            self._root_json = parsed_root
                            if new_tok:
                                self._session_token = new_tok
                            self._root_fetched_at = time.time()
                    except Exception:
                        pass
            result = (status, ctype, body)
            self._inflight_result[key] = result
            return result
        finally:
            with self._inflight_lock:
                ev = self._inflight.pop(key, None)
                if ev is not None:
                    ev.set()

    def fetch_tile_with_header(self, full_url_or_path: str) -> tuple[int, str, bytes, str]:
        parsed = urllib.parse.urlsplit(full_url_or_path)
        if parsed.netloc and parsed.netloc != GOOGLE_TILES_HOST:
            return (403, "text/plain", b"Forbidden host", "DENY")
        key = canonical_cache_key(full_url_or_path)
        root_req = is_root_tileset(full_url_or_path)
        cached = self.cache.get(key, max_age_sec=1800.0 if root_req else None)
        if cached is not None:
            ctype, data, source = cached
            return (200, ctype, data, source)
        status, ctype, data = self.fetch_tile(full_url_or_path)
        return (status, ctype, data, "MISS")

    def warm_location(
        self,
        lat: float,
        lon: float,
        alt_m: float = 650.0,
        radius_km: float = DEFAULT_RADIUS_KM,
        max_tiles: int = DEFAULT_MAX_TILES,
        label: str = "",
    ) -> dict[str, Any]:
        """
        Recursively crawl and prefetch all relevant 3D Tiles JSON sub-trees and .glb meshes
        around (lat, lon, alt_m) in parallel using SSE priority order.
        """
        t0 = time.perf_counter()
        target_ecef = geodetic_to_ecef(lat, lon, alt_m)
        target_lat_rad = math.radians(lat)
        target_lon_rad = math.radians(lon)
        radius_m = max(1200.0, radius_km * 1000.0)

        with self._warm_lock:
            self._active_warms += 1

        fetched_json = 0
        fetched_glb = 0
        cache_reused = 0
        failed = 0

        try:
            root_doc, session_token = self.ensure_root()
            root_node = root_doc.get("root")
            if not isinstance(root_node, dict):
                return {"ok": False, "error": "root.json missing root node"}

            # Max-heap via negated priority: (-priority, seq, node, base_path)
            pq: list[tuple[float, int, dict[str, Any], str]] = []
            seq = 0
            visited_uris: set[str] = set()
            glb_queue: list[tuple[float, str]] = []
            glb_seen: set[str] = set()

            def resolve_uri(base_path: str, uri: str) -> str:
                if uri.startswith("http://") or uri.startswith("https://"):
                    return uri
                if uri.startswith("/"):
                    return f"https://{GOOGLE_TILES_HOST}{uri}"
                return urllib.parse.urljoin(f"https://{GOOGLE_TILES_HOST}{base_path}", uri)

            def push_node(node: dict[str, Any], base_path: str) -> None:
                nonlocal seq
                bv = node.get("boundingVolume")
                dist = distance_to_bounding_volume(bv, target_ecef, target_lat_rad, target_lon_rad, alt_m)
                geom_err = float(node.get("geometricError") or 0.0)
                # Keep tiles intersecting radius OR broad ancestors covering the region
                if dist > radius_m and dist > max(radius_m, geom_err * 28.0):
                    return
                # Screen-space error heuristic (higher = closer / coarser ancestor needed first)
                sse = (geom_err + 1.0) / max(dist + 80.0, 80.0)
                seq += 1
                heapq.heappush(pq, (-sse, seq, node, base_path))

            push_node(root_node, ROOT_TILESET_PATH)

            # Traverse JSON sub-tileset hierarchy in batched parallel waves
            max_json_fetches = max(24, min(90, max_tiles // 2))
            while pq and (fetched_json < max_json_fetches) and (len(glb_queue) < max_tiles * 2):
                json_batch: list[tuple[str, str]] = []
                while pq and len(json_batch) < 16:
                    neg_sse, _s, node, base_path = heapq.heappop(pq)
                    content = node.get("content")
                    if isinstance(content, dict):
                        raw_uri = content.get("uri") or content.get("url") or ""
                        if raw_uri:
                            full_uri = resolve_uri(base_path, raw_uri)
                            key = canonical_cache_key(full_uri)
                            low_path = urllib.parse.urlsplit(full_uri).path.lower()
                            if low_path.endswith(".json"):
                                if key not in visited_uris:
                                    visited_uris.add(key)
                                    json_batch.append((full_uri, urllib.parse.urlsplit(full_uri).path))
                            else:
                                if key not in glb_seen:
                                    glb_seen.add(key)
                                    glb_queue.append((-neg_sse, full_uri))
                    for child in node.get("children") or ():
                        if isinstance(child, dict):
                            push_node(child, base_path)

                if not json_batch:
                    break

                def fetch_json_item(item: tuple[str, str]) -> tuple[str, dict[str, Any] | None, bool]:
                    url_item, path_item = item
                    was_cached = self.cache.get(canonical_cache_key(url_item)) is not None
                    st, _ct, body = self.fetch_tile(self._attach_auth(url_item, session_token))
                    if st != 200:
                        return (path_item, None, was_cached)
                    try:
                        return (path_item, json.loads(body.decode("utf-8")), was_cached)
                    except Exception:
                        return (path_item, None, was_cached)

                futures = [self.executor.submit(fetch_json_item, item) for item in json_batch]
                for fut in concurrent.futures.as_completed(futures):
                    path_item, doc, was_cached = fut.result()
                    if doc is None:
                        failed += 1
                        continue
                    fetched_json += 1
                    if was_cached:
                        cache_reused += 1
                    sub_root = doc.get("root")
                    if isinstance(sub_root, dict):
                        push_node(sub_root, path_item)

            # Sort discovered 3D .glb tiles by highest visual priority (SSE) and prefetch in parallel!
            glb_queue.sort(key=lambda x: x[0], reverse=True)
            targets = [u for _prio, u in glb_queue[:max_tiles]]

            def fetch_glb_item(url_item: str) -> tuple[bool, bool]:
                was_cached = self.cache.get(canonical_cache_key(url_item)) is not None
                st, _ct, _body = self.fetch_tile(self._attach_auth(url_item, session_token))
                return (st == 200, was_cached)

            glb_futs = [self.executor.submit(fetch_glb_item, u) for u in targets]
            for fut in concurrent.futures.as_completed(glb_futs):
                ok, was_cached = fut.result()
                if ok:
                    fetched_glb += 1
                    if was_cached:
                        cache_reused += 1
                else:
                    failed += 1

            elapsed = round(time.perf_counter() - t0, 2)
            summary = {
                "ok": True,
                "label": label or f"{lat:.3f},{lon:.3f}",
                "lat": round(lat, 4),
                "lon": round(lon, 4),
                "jsonTiles": fetched_json,
                "glbTiles": fetched_glb,
                "reused": cache_reused,
                "failed": failed,
                "elapsedSec": elapsed,
            }
            with self._warm_lock:
                self._warmed_locations.append(summary)
                if len(self._warmed_locations) > 24:
                    self._warmed_locations.pop(0)
            print(
                f"[Solaris 3D Preloader] Warmed {summary['label']} -> "
                f"{fetched_json} tilesets + {fetched_glb} 3D GLBs ({cache_reused} cached) in {elapsed}s",
                flush=True,
            )
            return summary
        finally:
            with self._warm_lock:
                self._active_warms = max(0, self._active_warms - 1)

    def schedule_warm(
        self,
        lat: float,
        lon: float,
        alt_m: float = 650.0,
        radius_km: float = DEFAULT_RADIUS_KM,
        max_tiles: int = DEFAULT_MAX_TILES,
        label: str = "",
    ) -> bool:
        bucket = f"{round(lat, 2)}:{round(lon, 2)}"
        with self._warm_lock:
            if bucket in self._warmed_keys:
                return False
            self._warmed_keys.add(bucket)
        self.warm_executor.submit(self.warm_location, lat, lon, alt_m, radius_km, max_tiles, label)
        return True

    def health_payload(self) -> dict[str, Any]:
        cstats = self.cache.stats()
        with self._session_lock:
            session_ready = bool(self._session_token)
        with self._warm_lock:
            active = self._active_warms
            warmed = list(self._warmed_locations[-8:])
        return {
            "ok": True,
            "service": "solaris-3d-tile-preloader",
            "sessionReady": session_ready,
            "activeWarmJobs": active,
            "cachedTiles": cstats["ramTiles"],
            "cachedMB": cstats["ramMB"],
            "hitsRam": cstats["hitsRam"],
            "hitsDisk": cstats["hitsDisk"],
            "misses": cstats["misses"],
            "hitRate": cstats["hitRate"],
            "warmed": warmed,
        }


def make_handler(engine: TilePreloaderEngine) -> type[BaseHTTPRequestHandler]:
    class PreloaderHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            # Keep stdout crisp: log only warm/error summaries, not every individual tile hit
            pass

        def _send_json(self, code: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "*")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urllib.parse.urlsplit(self.path)
            route = parsed.path.rstrip("/") or "/"
            qs = dict(urllib.parse.parse_qsl(parsed.query, keep_blank_values=False))

            if route in ("/", "/health", "/stats"):
                self._send_json(200, engine.health_payload())
                return

            if route == "/warm":
                try:
                    lat = float(qs["lat"])
                    lon = float(qs["lon"])
                except (KeyError, ValueError):
                    self._send_json(400, {"ok": False, "error": "Missing numeric lat/lon query parameters"})
                    return
                alt_m = float(qs.get("altKm", "0.65")) * 1000.0
                radius_km = float(qs.get("radiusKm", str(DEFAULT_RADIUS_KM)))
                max_tiles = int(qs.get("maxTiles", str(DEFAULT_MAX_TILES)))
                label = qs.get("name", "")
                wait = qs.get("wait", "0") == "1"
                if wait:
                    res = engine.warm_location(lat, lon, alt_m, radius_km, max_tiles, label)
                    self._send_json(200, res)
                else:
                    scheduled = engine.schedule_warm(lat, lon, alt_m, radius_km, max_tiles, label)
                    self._send_json(200, {"ok": True, "scheduled": scheduled, **engine.health_payload()})
                return

            if route == "/tile":
                target_url = qs.get("url", "").strip()
                if not target_url:
                    self._send_json(400, {"ok": False, "error": "Missing url query parameter"})
                    return
                try:
                    status, ctype, data, source = engine.fetch_tile_with_header(target_url)
                except Exception as exc:
                    self._send_json(502, {"ok": False, "error": str(exc)})
                    return
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("X-Solaris-Tile-Cache", source)
                if status == 200 and not is_root_tileset(target_url):
                    self.send_header("Cache-Control", "public, max-age=86400")
                else:
                    self.send_header("Cache-Control", "no-store")
                self.end_headers()
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    pass
                return

            self._send_json(404, {"ok": False, "error": f"Unknown route {route}"})

    return PreloaderHandler


def main() -> int:
    repo_root = pathlib.Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description="Solaris Photorealistic 3D Map Tiles Instant Preloader & Cache Proxy")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"Local proxy port (default: {DEFAULT_PORT})")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--api-key", default=None, help="Google Maps 3D Tiles API key (defaults to .env.local)")
    parser.add_argument("--cache-dir", default=str(repo_root / ".tile_cache"), help="Persistent disk cache directory")
    parser.add_argument("--workers", type=int, default=DEFAULT_WORKERS, help="Concurrent HTTPS tile workers")
    parser.add_argument("--ram-mb", type=int, default=DEFAULT_RAM_MB, help="In-memory tile LRU cap (MB)")
    parser.add_argument("--max-tiles", type=int, default=DEFAULT_MAX_TILES, help="Max 3D .glb tiles prefetched per city")
    parser.add_argument("--radius-km", type=float, default=DEFAULT_RADIUS_KM, help="Spatial prefetch radius (km)")
    parser.add_argument("--lat", type=float, default=None, help="Specific latitude to warm immediately")
    parser.add_argument("--lon", type=float, default=None, help="Specific longitude to warm immediately")
    parser.add_argument("--preset", default="", help=f"Showcase city preset ({', '.join(sorted(SHOWCASE_PRESETS))})")
    parser.add_argument("--no-prewarm", action="store_true", help="Start proxy without background sunlit prewarm")
    parser.add_argument("--once", action="store_true", help="Prewarm requested location(s) to disk cache and exit")
    args = parser.parse_args()

    api_key = load_api_key(repo_root, args.api_key)
    if not api_key:
        print(
            "[Solaris 3D Preloader] ERROR: VITE_GOOGLE_MAPS_API_KEY not found in .env.local or environment.",
            file=sys.stderr,
        )
        return 1

    engine = TilePreloaderEngine(
        api_key=api_key,
        cache_dir=pathlib.Path(args.cache_dir),
        workers=max(4, args.workers),
        ram_mb=max(64, args.ram_mb),
    )

    print(
        f"[Solaris 3D Preloader] Initializing root session (cache={args.cache_dir}, workers={args.workers})...",
        flush=True,
    )
    try:
        engine.ensure_root()
    except Exception as exc:
        print(f"[Solaris 3D Preloader] WARNING: Initial root fetch failed: {exc}", file=sys.stderr)

    warm_targets: list[tuple[str, float, float, float]] = []
    if args.lat is not None and args.lon is not None:
        warm_targets.append((f"{args.lat:.3f},{args.lon:.3f}", args.lat, args.lon, 650.0))
    elif args.preset:
        pid = args.preset.strip().lower()
        if pid not in SHOWCASE_PRESETS:
            print(f"[Solaris 3D Preloader] Unknown preset '{pid}'. Choose from: {', '.join(sorted(SHOWCASE_PRESETS))}", file=sys.stderr)
            return 2
        warm_targets.append(SHOWCASE_PRESETS[pid])
    elif not args.no_prewarm:
        for pid in pick_sunlit_presets(limit=3):
            warm_targets.append(SHOWCASE_PRESETS[pid])

    if args.once:
        for name, lat, lon, alt_m in warm_targets:
            engine.warm_location(lat, lon, alt_m, args.radius_km, args.max_tiles, name)
        print(f"[Solaris 3D Preloader] Done! Stats: {json.dumps(engine.health_payload())}", flush=True)
        return 0

    for name, lat, lon, alt_m in warm_targets:
        engine.schedule_warm(lat, lon, alt_m, args.radius_km, args.max_tiles, name)

    class HighConcurrencyTileServer(ThreadingHTTPServer):
        # Windows default socket backlog is 5; Solaris issues up to 32 parallel tile requests!
        request_queue_size = 128
        daemon_threads = True
        allow_reuse_address = True

    server = HighConcurrencyTileServer((args.host, args.port), make_handler(engine))
    print(
        f"[Solaris 3D Preloader] Listening on http://{args.host}:{args.port} "
        f"(Vite bridges /__tilecache -> instant <2 ms 3D tiles)",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[Solaris 3D Preloader] Shutting down cleanly.", flush=True)
    finally:
        server.server_close()
        engine.executor.shutdown(wait=False)
        engine.warm_executor.shutdown(wait=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
