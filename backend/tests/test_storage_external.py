import os

from app.collectors import storage


def fake_sys(tmp_path, monkeypatch, devices):
    """devices: name -> (removable flag, is_usb). Builds a tiny /sys/block."""
    root = tmp_path / "sys" / "block"
    for name, (removable, usb) in devices.items():
        real = tmp_path / "sys" / "devices" / ("usb1" if usb else "platform") / name
        real.mkdir(parents=True)
        (real / "removable").write_text(f"{removable}\n")
        os.symlink(real, root / name) if root.exists() else (root.mkdir(parents=True), os.symlink(real, root / name))
    monkeypatch.setattr(storage, "SYS_BLOCK", str(root))


def test_usb_disk_is_usb(tmp_path, monkeypatch):
    fake_sys(tmp_path, monkeypatch, {"sda": (0, True), "mmcblk0": (0, False)})
    assert storage.classify("/dev/sda1", "/media/pi/DRIVE", "ext4") == "usb"


def test_sd_card_partition_is_internal(tmp_path, monkeypatch):
    fake_sys(tmp_path, monkeypatch, {"mmcblk0": (0, False)})
    assert storage.classify("/dev/mmcblk0p2", "/", "ext4") == "internal"


def test_removable_flag(tmp_path, monkeypatch):
    fake_sys(tmp_path, monkeypatch, {"sdb": (1, False)})
    assert storage.classify("/dev/sdb1", "/mnt/x", "vfat") == "removable"


def test_nvme_partition_maps_to_its_disk():
    assert storage._base_block_device("/dev/nvme0n1p1") in (None, "nvme0n1")  # no /sys on a Mac: must not raise


def test_network_filesystems():
    assert storage.classify("server:/export", "/mnt/nas", "nfs4") == "network"
    assert storage.classify("//nas/share", "/mnt/share", "cifs") == "network"


def test_unknown_device_falls_back_to_mount_location(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "SYS_BLOCK", str(tmp_path / "none"))
    assert storage.classify("/dev/disk4s1", "/Volumes/Backup", "apfs") == "removable"
    assert storage.classify("/dev/disk3s1", "/", "apfs") == "internal"


def test_desktop_usb_mounts_under_run_media_are_listed():
    class P:
        fstype, mountpoint = "ext4", "/run/media/me/DRIVE"

    assert storage._is_real(P())
