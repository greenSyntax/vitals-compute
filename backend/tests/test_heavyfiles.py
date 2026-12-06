import os

from app.collectors import heavyfiles


def make(path, size):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x" * size)


def test_finds_largest_files_sorted(tmp_path):
    make(tmp_path / "a.bin", 100)
    make(tmp_path / "sub" / "b.bin", 5000)
    make(tmp_path / "sub" / "deep" / "c.bin", 900)
    out = heavyfiles.scan([str(tmp_path)], top_n=2, pause=0)
    assert [(os.path.basename(f["path"]), f["size"]) for f in out["files"]] == [("b.bin", 5000), ("c.bin", 900)]
    assert out["files"][0]["mount"] == str(tmp_path)
    assert out["partial"] is False


def test_symlinks_are_not_followed(tmp_path):
    outside = tmp_path / "outside"
    make(outside / "huge.bin", 9000)
    scanned = tmp_path / "scanned"
    scanned.mkdir()
    os.symlink(outside, scanned / "link_dir")
    os.symlink(outside / "huge.bin", scanned / "link_file")
    make(scanned / "small.bin", 10)
    out = heavyfiles.scan([str(scanned)], pause=0)
    assert [os.path.basename(f["path"]) for f in out["files"]] == ["small.bin"]


def test_unreadable_directories_are_skipped_not_fatal(tmp_path):
    make(tmp_path / "ok.bin", 10)
    locked = tmp_path / "locked"
    make(locked / "secret.bin", 999)
    locked.chmod(0)
    try:
        out = heavyfiles.scan([str(tmp_path)], pause=0)
    finally:
        locked.chmod(0o755)
    assert "ok.bin" in [os.path.basename(f["path"]) for f in out["files"]]


def test_time_limit_marks_result_partial(tmp_path):
    make(tmp_path / "a.bin", 10)
    ticks = iter(range(0, 1000, 100))
    out = heavyfiles.scan([str(tmp_path)], time_limit=50, pause=0, clock=lambda: next(ticks))
    assert out["partial"] is True


def test_missing_root_is_ignored(tmp_path):
    assert heavyfiles.scan([str(tmp_path / "nope")], pause=0)["files"] == []


def test_scanner_snapshot_before_and_after(tmp_path):
    make(tmp_path / "a.bin", 42)
    s = heavyfiles.HeavyFileScanner(lambda: [str(tmp_path)], interval=0)
    snap = s.snapshot()
    assert snap["files"] == [] and snap["scanned_at"] is None and snap["scanning"] is False
    s._scan_once()
    snap = s.snapshot()
    assert snap["files"][0]["size"] == 42 and snap["scanned_at"] and snap["scanning"] is False


def test_rescan_is_rate_limited(tmp_path):
    s = heavyfiles.HeavyFileScanner(lambda: [str(tmp_path)], interval=0)
    s._scan_once()
    assert s.rescan() is False  # the last scan was moments ago
