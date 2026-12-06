import dataclasses
import json
import os
import shutil
import socketserver
import tempfile
import threading

import pytest

from app.collectors import docker

CID = "a" * 64

CONTAINERS = [
    {
        "Id": CID, "Names": ["/web"], "Image": "nginx:1.27", "State": "running",
        "Status": "Up 3 hours (healthy)", "Created": 1700000000,
        "Labels": {"com.docker.compose.project": "shop", "com.docker.compose.service": "web", "secret": "x"},
        "Ports": [
            {"IP": "0.0.0.0", "PrivatePort": 80, "PublicPort": 8081, "Type": "tcp"},
            {"IP": "::", "PrivatePort": 80, "PublicPort": 8081, "Type": "tcp"},
            {"PrivatePort": 443, "Type": "tcp"},
        ],
        "Command": "nginx --password=hunter2", "Env": ["TOKEN=abc"],
    },
    {"Id": "b" * 64, "Names": ["/job"], "Image": "alpine", "State": "exited",
     "Status": "Exited (1) 2 days ago", "Created": 1690000000, "Labels": {}, "Ports": []},
    {"Id": "c" * 64, "Names": ["/db"], "Image": "postgres", "State": "running",
     "Status": "Up 1 minute (unhealthy)", "Created": 1700000100, "Labels": {},
     "Ports": [{"IP": "127.0.0.1", "PrivatePort": 5432, "PublicPort": 5432, "Type": "tcp"}]},
]

STATS = {
    "cpu_stats": {"cpu_usage": {"total_usage": 300}, "system_cpu_usage": 2000, "online_cpus": 4},
    "precpu_stats": {"cpu_usage": {"total_usage": 100}, "system_cpu_usage": 1000},
    "memory_stats": {"usage": 100 * 1024 * 1024, "limit": 512 * 1024 * 1024, "stats": {"inactive_file": 20 * 1024 * 1024}},
}


def use_socket(monkeypatch, path):
    monkeypatch.setattr(docker, "settings", dataclasses.replace(docker.settings, docker_socket=path))


@pytest.fixture(autouse=True)
def fresh_cache(monkeypatch):
    docker._cache.update(at=0.0, key=None, value=None)
    use_socket(monkeypatch, "/fake.sock")


@pytest.fixture
def fake_api(monkeypatch):
    calls = []

    def get(path, url):
        calls.append(url)
        if url == "/version":
            return {"Version": "27.1.0", "ApiVersion": "1.46"}
        if url == "/containers/json?all=1":
            return CONTAINERS
        if "/stats" in url:
            return STATS
        raise AssertionError(url)

    monkeypatch.setattr(docker, "_get", get)
    return calls


def test_collect_shape_and_summary(fake_api):
    out = docker.collect()
    assert out["available"] is True
    assert out["engine"] == {"version": "27.1.0", "api_version": "1.46"}
    assert out["summary"] == {"total": 3, "running": 2, "stopped": 1, "paused": 0, "unhealthy": 1, "exposed_ports": 1}
    assert [c["name"] for c in out["containers"]] == ["db", "web", "job"]  # running first, then by name


def test_container_fields_and_ports_collapsed(fake_api):
    web = next(c for c in docker.collect()["containers"] if c["name"] == "web")
    assert web["id"] == "a" * 12 and web["health"] == "healthy"
    assert web["project"] == "shop" and web["service"] == "web"
    assert web["ports"] == [
        {"ip": "0.0.0.0", "public_port": 8081, "private_port": 80, "protocol": "tcp"},
        {"ip": None, "public_port": None, "private_port": 443, "protocol": "tcp"},
    ]


def test_live_stats_for_running_only(fake_api):
    out = docker.collect()
    web = next(c for c in out["containers"] if c["name"] == "web")
    job = next(c for c in out["containers"] if c["name"] == "job")
    assert web["cpu_percent"] == 80.0  # (200 / 1000) * 4 cpus * 100
    assert web["memory_bytes"] == 80 * 1024 * 1024 and web["memory_limit"] == 512 * 1024 * 1024
    assert job["cpu_percent"] is None and job["memory_bytes"] is None
    assert sum("/stats" in u for u in fake_api) == 2


def test_secrets_never_returned(fake_api):
    text = json.dumps(docker.collect())
    for secret in ("hunter2", "TOKEN", "abc", '"secret"', "Command", "Env"):
        assert secret not in text


def test_only_get_paths_are_fixed(fake_api):
    docker.collect()
    assert all(u == "/version" or u.startswith("/containers/") for u in fake_api)


def test_bad_container_id_is_never_put_in_a_url(monkeypatch):
    called = []
    monkeypatch.setattr(docker, "_get", lambda p, u: called.append(u))
    assert docker._live_stats("/s", "../../etc") == {}
    assert called == []


def test_result_is_cached(fake_api):
    docker.collect()
    n = len(fake_api)
    docker.collect()
    assert len(fake_api) == n


@pytest.mark.parametrize("exc,reason", [
    (FileNotFoundError(), "not_found"),
    (PermissionError(), "permission_denied"),
    (ConnectionRefusedError(), "not_running"),
    (OSError("boom"), "error"),
])
def test_unavailable_reasons(monkeypatch, exc, reason):
    def get(path, url):
        raise exc

    monkeypatch.setattr(docker, "_get", get)
    out = docker.collect()
    assert out["available"] is False and out["reason"] == reason


def test_disabled_when_socket_unset(monkeypatch):
    use_socket(monkeypatch, "")
    assert docker.collect() == {"available": False, "reason": "disabled"}


def test_http_client_talks_to_a_real_unix_socket():
    """Exercises _UnixConnection and the HTTP/JSON handling for real, without Docker."""
    tmp = tempfile.mkdtemp(dir="/tmp")  # unix socket paths are limited to ~100 characters
    path = os.path.join(tmp, "d.sock")
    seen = []

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            seen.append(self.rfile.readline().decode())
            body = b'{"Version": "9"}'
            self.wfile.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s" % (len(body), body))

    server = socketserver.UnixStreamServer(path, Handler)
    t = threading.Thread(target=server.handle_request)
    t.start()
    try:
        assert docker._get(path, "/version") == {"Version": "9"}
    finally:
        t.join()
        server.server_close()
        shutil.rmtree(tmp)
    assert seen == ["GET /version HTTP/1.1\r\n"]
