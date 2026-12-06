"""Docker containers, read from the Docker Engine API over its unix socket.

Read-only by design: only GET requests, to a fixed set of paths. Container ids are checked
against a hex pattern before they go into a URL. Environment variables, commands and mounts are
never read or returned, because they routinely carry secrets.

Needs access to the socket. That means the service user must be in the `docker` group, which
is root-equivalent on the host: the installer only does it with `--docker`.
"""
import http.client
import json
import re
import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Dict, List, Optional

from app.config import settings

TIMEOUT = 5  # stats waits for a second sample, so give it room
CACHE_SECONDS = 5
MAX_STATS = 30  # containers we ask live CPU/memory for, per refresh
ID_RE = re.compile(r"^[0-9a-f]{12,64}$")
HEALTH_RE = re.compile(r"\((healthy|unhealthy|health: starting)\)")
ALL_INTERFACES = {"0.0.0.0", "::"}

_cache: Dict[str, object] = {"at": 0.0, "key": None, "value": None}
_lock = threading.Lock()


class _UnixConnection(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float = TIMEOUT):
        super().__init__("localhost", timeout=timeout)
        self._path = path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._path)
        self.sock = sock


def _get(path: str, url: str):
    """GET one fixed API path and decode the JSON body."""
    conn = _UnixConnection(path)
    try:
        conn.request("GET", url, headers={"Host": "docker"})
        res = conn.getresponse()
        body = res.read()
        if res.status != 200:
            raise RuntimeError(f"Docker API returned HTTP {res.status}")
        return json.loads(body)
    finally:
        conn.close()


def _unavailable(reason: str, detail: Optional[str] = None) -> dict:
    out = {"available": False, "reason": reason}
    if detail:
        out["detail"] = detail
    return out


def _ports(raw: list) -> List[dict]:
    """Collapse the IPv4 and IPv6 duplicates Docker reports for one published port."""
    seen = {}
    for p in raw or []:
        key = (p.get("PublicPort"), p.get("PrivatePort"), p.get("Type"))
        if key not in seen:
            seen[key] = {
                "ip": p.get("IP"),
                "public_port": p.get("PublicPort"),
                "private_port": p.get("PrivatePort"),
                "protocol": p.get("Type"),
            }
    out = list(seen.values())
    out.sort(key=lambda p: (p["public_port"] is None, p["public_port"] or 0, p["private_port"] or 0))
    return out


def _health(status: str) -> Optional[str]:
    m = HEALTH_RE.search(status or "")
    if not m:
        return None
    return "starting" if m.group(1) == "health: starting" else m.group(1)


def _cpu_percent(s: dict) -> Optional[float]:
    try:
        cpu, pre = s["cpu_stats"], s["precpu_stats"]
        cpu_delta = cpu["cpu_usage"]["total_usage"] - pre["cpu_usage"]["total_usage"]
        sys_delta = cpu["system_cpu_usage"] - pre["system_cpu_usage"]
        cpus = cpu.get("online_cpus") or len(cpu["cpu_usage"].get("percpu_usage") or []) or 1
    except (KeyError, TypeError):
        return None
    if sys_delta <= 0 or cpu_delta < 0:
        return None
    return round(cpu_delta / sys_delta * cpus * 100, 1)


def _memory(s: dict):
    """Usage without reclaimable page cache, the way `docker stats` reports it."""
    try:
        mem = s["memory_stats"]
        usage = mem["usage"]
        stats = mem.get("stats") or {}
        cache = stats.get("inactive_file", stats.get("total_inactive_file", stats.get("cache", 0)))
        return max(usage - cache, 0), mem.get("limit")
    except (KeyError, TypeError):
        return None, None


def _live_stats(sock_path: str, container_id: str) -> dict:
    if not ID_RE.match(container_id):
        return {}
    try:
        s = _get(sock_path, f"/containers/{container_id}/stats?stream=false")
    except (OSError, RuntimeError, ValueError):
        return {}
    used, limit = _memory(s)
    return {"cpu_percent": _cpu_percent(s), "memory_bytes": used, "memory_limit": limit}


def _container(raw: dict) -> dict:
    names = raw.get("Names") or []
    labels = raw.get("Labels") or {}
    status = raw.get("Status") or ""
    return {
        "id": (raw.get("Id") or "")[:12],
        "full_id": raw.get("Id") or "",
        "name": names[0].lstrip("/") if names else (raw.get("Id") or "")[:12],
        "image": raw.get("Image"),
        "state": raw.get("State"),
        "status": status,
        "health": _health(status),
        "created": raw.get("Created"),
        "project": labels.get("com.docker.compose.project"),
        "service": labels.get("com.docker.compose.service"),
        "ports": _ports(raw.get("Ports")),
        "cpu_percent": None,
        "memory_bytes": None,
        "memory_limit": None,
    }


def _summary(containers: List[dict]) -> dict:
    count = lambda pred: sum(1 for c in containers if pred(c))
    return {
        "total": len(containers),
        "running": count(lambda c: c["state"] == "running"),
        "stopped": count(lambda c: c["state"] in ("exited", "created", "dead")),
        "paused": count(lambda c: c["state"] == "paused"),
        "unhealthy": count(lambda c: c["health"] == "unhealthy" or c["state"] in ("restarting", "dead")),
        "exposed_ports": count(
            lambda c: any(p["public_port"] and p["ip"] in ALL_INTERFACES for p in c["ports"])
        ),
    }


def _collect(sock_path: str) -> dict:
    try:
        version = _get(sock_path, "/version")
        raw = _get(sock_path, "/containers/json?all=1")
    except FileNotFoundError:
        return _unavailable("not_found")
    except PermissionError:
        return _unavailable("permission_denied")
    except ConnectionRefusedError:
        return _unavailable("not_running")
    except (OSError, RuntimeError, ValueError) as exc:
        return _unavailable("error", f"{type(exc).__name__}: {exc}")

    containers = [_container(r) for r in raw if isinstance(r, dict)]
    containers.sort(key=lambda c: (c["state"] != "running", c["name"]))

    running = [c for c in containers if c["state"] == "running"][:MAX_STATS]
    if running:
        with ThreadPoolExecutor(max_workers=min(8, len(running))) as pool:
            for c, stats in zip(running, pool.map(lambda c: _live_stats(sock_path, c["full_id"]), running)):
                c.update(stats)
    for c in containers:
        del c["full_id"]

    return {
        "available": True,
        "engine": {"version": version.get("Version"), "api_version": version.get("ApiVersion")},
        "summary": _summary(containers),
        "containers": containers,
    }


def collect() -> dict:
    sock_path = settings.docker_socket
    if not sock_path:
        return _unavailable("disabled")
    with _lock:  # one refresh at a time; stats are slow and every tab poll would repeat them
        if _cache["key"] == sock_path and time.monotonic() - _cache["at"] < CACHE_SECONDS:
            return _cache["value"]
        value = _collect(sock_path)
        _cache.update(at=time.monotonic(), key=sock_path, value=value)
        return value
