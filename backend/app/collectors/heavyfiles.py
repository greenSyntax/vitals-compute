"""The biggest files on disk, found by a slow background scan.

A scan only stats files: it never opens or reads one. It stays on one device per root (so a
USB drive is scanned as its own root, not through its parent), doesn't follow symlinks, skips
virtual filesystems, runs at the lowest CPU priority with short pauses, and has a time limit,
because walking a whole SD card is real work. Results live in memory only (nothing is written
to disk) and are refreshed on a schedule. The service user only sees what it can read.
"""
import heapq
import os
import threading
import time
from typing import Callable, Dict, List, Optional

SKIP_PREFIXES = ("/proc", "/sys", "/dev", "/run", "/snap")
TOP_N = 50
TIME_LIMIT = 600  # seconds per scan
PAUSE_EVERY = 200  # entries between short sleeps
PAUSE = 0.002
RESCAN_MIN_GAP = 600


def scan(roots: List[str], top_n: int = TOP_N, time_limit: float = TIME_LIMIT,
         pause: float = PAUSE, clock: Callable[[], float] = time.monotonic) -> dict:
    """Walk `roots` and return the `top_n` largest regular files."""
    deadline = clock() + time_limit
    heap: list = []  # (size, path, mtime, root), smallest on top
    seen = skipped = 0
    partial = False

    for root in roots:
        try:
            root_dev = os.stat(root).st_dev
        except OSError:
            continue
        stack = [root]
        while stack:
            if clock() > deadline:
                partial = True
                break
            directory = stack.pop()
            try:
                it = os.scandir(directory)
            except OSError:
                skipped += 1
                continue
            with it:
                for entry in it:
                    seen += 1
                    if pause and seen % PAUSE_EVERY == 0:
                        time.sleep(pause)
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            if entry.path.startswith(SKIP_PREFIXES) and root == "/":
                                continue
                            if entry.stat(follow_symlinks=False).st_dev == root_dev:
                                stack.append(entry.path)
                        elif entry.is_file(follow_symlinks=False):
                            st = entry.stat(follow_symlinks=False)
                            item = (st.st_size, entry.path, int(st.st_mtime), root)
                            if len(heap) < top_n:
                                heapq.heappush(heap, item)
                            elif item[0] > heap[0][0]:
                                heapq.heapreplace(heap, item)
                    except OSError:
                        continue
        if partial:
            break

    files = [
        {"path": p, "size": size, "modified": mtime, "mount": root}
        for size, p, mtime, root in sorted(heap, reverse=True)
    ]
    return {"files": files, "entries_seen": seen, "unreadable_dirs": skipped, "partial": partial}


class HeavyFileScanner:
    """Runs scans in a background thread and keeps the latest result."""

    def __init__(self, roots: Callable[[], List[str]], interval: int):
        self._roots = roots
        self._interval = interval
        self._lock = threading.Lock()
        self._result: Optional[dict] = None
        self._finished_at: Optional[int] = None
        self._started_at: Optional[float] = None
        self._scanning = False
        self._last_start = 0.0
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def start(self, first_delay: float = 60) -> None:
        self._thread = threading.Thread(target=self._run, args=(first_delay,), daemon=True, name="heavy-scan")
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _run(self, first_delay: float) -> None:
        if self._stop.wait(first_delay):
            return
        while True:
            self._scan_once()
            if self._interval <= 0 or self._stop.wait(self._interval):
                return

    def _scan_once(self) -> None:
        with self._lock:
            if self._scanning:
                return
            self._scanning = True
            self._started_at = time.time()
            self._last_start = time.monotonic()
        try:
            try:  # lowest CPU priority for this thread (Linux), so it never competes with the app
                os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), 19)
            except (AttributeError, OSError):
                pass
            result = scan(self._roots())
        except Exception as exc:
            result = {"files": [], "error": f"{type(exc).__name__}: {exc}"}
        with self._lock:
            self._result = result
            self._finished_at = int(time.time())
            self._scanning = False

    def rescan(self) -> bool:
        """Start a scan now unless one is running or the last one began recently."""
        with self._lock:
            if self._scanning or time.monotonic() - self._last_start < RESCAN_MIN_GAP and self._result is not None:
                return False
        threading.Thread(target=self._scan_once, daemon=True, name="heavy-scan-now").start()
        return True

    def snapshot(self) -> dict:
        with self._lock:
            out: Dict[str, object] = {
                "scanning": self._scanning,
                "scanned_at": self._finished_at,
                "scan_started_at": int(self._started_at) if self._scanning and self._started_at else None,
                "interval_seconds": self._interval,
            }
            if self._result:
                out.update(self._result)
            else:
                out["files"] = []
            return out
