import os
from dataclasses import dataclass
from pathlib import Path

DEFAULT_FRONTEND_DIR = str(Path(__file__).resolve().parents[2] / "frontend")


@dataclass(frozen=True)
class Settings:
    host: str
    port: int
    db_path: str
    sample_interval: int
    flush_interval: int
    retention_days: int
    nginx_use_sudo: bool
    nginx_bin: str
    docker_socket: str
    scan_paths: str
    scan_interval: int
    frontend_dir: str


def load_settings() -> Settings:
    return Settings(
        host=os.getenv("PIVITALS_HOST", "127.0.0.1"),
        port=int(os.getenv("PIVITALS_PORT", "8000")),
        db_path=os.getenv("PIVITALS_DB_PATH", "pivitals.db"),
        sample_interval=int(os.getenv("PIVITALS_SAMPLE_INTERVAL", "5")),
        flush_interval=int(os.getenv("PIVITALS_FLUSH_INTERVAL", "30")),
        retention_days=int(os.getenv("PIVITALS_RETENTION_DAYS", "7")),
        nginx_use_sudo=os.getenv("PIVITALS_NGINX_USE_SUDO", "").lower() in ("1", "true", "yes"),
        nginx_bin=os.getenv("PIVITALS_NGINX_BIN", ""),
        docker_socket=os.getenv("PIVITALS_DOCKER_SOCKET", "/var/run/docker.sock"),
        scan_paths=os.getenv("PIVITALS_SCAN_PATHS", ""),
        scan_interval=int(os.getenv("PIVITALS_SCAN_INTERVAL", "86400")),
        frontend_dir=os.getenv("PIVITALS_FRONTEND_DIR", DEFAULT_FRONTEND_DIR),
    )


settings = load_settings()
