import os
import re

import psutil

IGNORED_FSTYPES = {
    "tmpfs", "devtmpfs", "squashfs", "overlay", "proc", "sysfs", "devfs",
    "autofs", "cgroup", "cgroup2", "efivarfs", "fusectl", "debugfs",
}
IGNORED_MOUNT_PREFIXES = ("/sys", "/proc", "/dev", "/run", "/snap")
NETWORK_FSTYPES = {"nfs", "nfs4", "cifs", "smb3", "smbfs", "sshfs", "fuse.sshfs", "afpfs"}
EXTERNAL_PREFIXES = ("/media", "/run/media", "/mnt", "/Volumes")
SYS_BLOCK = "/sys/block"


def _is_real(part) -> bool:
    if part.fstype in IGNORED_FSTYPES:
        return False
    if part.mountpoint.startswith("/run/media"):  # where desktop Linux mounts USB drives
        return True
    return not part.mountpoint.startswith(IGNORED_MOUNT_PREFIXES)


def _base_block_device(device: str):
    """/dev/sda1 -> sda, /dev/mmcblk0p2 -> mmcblk0, /dev/nvme0n1p1 -> nvme0n1."""
    name = os.path.basename(device)
    if not device.startswith("/dev/"):
        return None
    for candidate in (name, re.sub(r"p?\d+$", "", name)):
        if candidate and os.path.isdir(os.path.join(SYS_BLOCK, candidate)):
            return candidate
    return None


def classify(device: str, mountpoint: str, fstype: str) -> str:
    """internal | usb | removable | network, from the filesystem, the kernel's block-device
    flags and, as a fallback, where it is mounted."""
    if fstype in NETWORK_FSTYPES:
        return "network"
    base = _base_block_device(device)
    if base:
        try:
            if "/usb" in os.path.realpath(os.path.join(SYS_BLOCK, base)):
                return "usb"
            with open(os.path.join(SYS_BLOCK, base, "removable")) as f:
                if f.read().strip() == "1":
                    return "removable"
        except OSError:
            pass
        return "internal"
    return "removable" if mountpoint.startswith(EXTERNAL_PREFIXES) else "internal"


def _partitions() -> list:
    partitions = []
    for part in psutil.disk_partitions(all=False):
        if not _is_real(part):
            continue
        try:
            usage = psutil.disk_usage(part.mountpoint)
        except OSError:
            continue
        partitions.append({
            "device": part.device,
            "mountpoint": part.mountpoint,
            "fstype": part.fstype,
            "total": usage.total,
            "used": usage.used,
            "free": usage.free,
            "percent": usage.percent,
            "kind": classify(part.device, part.mountpoint, part.fstype),
        })
    return partitions


def _io() -> dict:
    try:
        counters = psutil.disk_io_counters()
    except Exception:
        return None
    if counters is None:
        return None
    return {
        "read_bytes": counters.read_bytes,
        "write_bytes": counters.write_bytes,
        "read_count": counters.read_count,
        "write_count": counters.write_count,
    }


def collect() -> dict:
    return {"partitions": _partitions(), "io": _io()}
