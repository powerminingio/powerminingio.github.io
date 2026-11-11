#!/usr/bin/env python3
"""Publish a pm-miner build to the flasher's R2 bucket, or promote one to stable.

    python scripts/publish-firmware.py publish <board> --repo <pm-miner> [--channel beta]
    python scripts/publish-firmware.py promote <board> <version>
    python scripts/publish-firmware.py list

The contract this follows is docs/publishing-firmware.md. Before uploading anything,
`publish` checks that:
  * the image is the merged build_<board>/<board>.bin, not an _inject or _qc build;
  * the version is `git describe --tags` of a clean checkout;
  * the version embedded in the image is exactly "<ota_id>@<describe>" (cut to 31
    characters as the build does), with ota_id from boards/<board>.yaml, so the
    image really is that board and that commit;
  * the version folder does not exist yet (published versions are never overwritten).
The image is uploaded first and build.json last, so a half-finished upload is never
listed.

Needs Python 3.8+ and boto3 (`python -m pip install boto3`; the ESP-IDF Python is fine).
Credentials come from the environment, never from arguments:
  R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY   an R2 token with Object Read & Write on pm-firmware
  R2_ACCOUNT_ID                            optional; defaults to the account in wrangler.jsonc
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import struct
import subprocess
import sys
from pathlib import Path

BUCKET = "pm-firmware"
DEFAULT_ACCOUNT_ID = "ed2617088eb7c903b59cf7133a1c67b7"

# The device name the flasher shows. One per board, never shared (pm-miner's
# product_name is "Bitcube" on three boards, so it cannot be used as is).
NAMES = {
    "pm_bitcube": "Bitcube",
    "pm_bitcube_bm1373": "Bitcube BM1373",
    "pm_bitcube_aura": "Bitcube Aura",
    "aura_duo": "Aura Duo",
    "aura_duo_parasite": "Aura Duo Parasite",
    "aura_proto": "Aura Proto",
    "bitaxe_gamma": "Bitaxe Gamma",
    "nerdqaxe++": "NerdQAxe++",
    "hacknano": "HackNano",
}

BOARD_RE = re.compile(r"^[a-z0-9_+]{1,40}$")
VERSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$")
APP_DESC_MAGIC = 0xABCD5432
VERSION_FIELD = 31  # esp_app_desc_t.version is char[32]


class PublishError(Exception):
    pass


def fail(msg: str) -> None:
    raise PublishError(msg)


# --------------------------------------------------------------------------- image


def embedded_version(image: bytes) -> str:
    """esp_app_desc_t.version of the first app partition in a merged image."""
    app_offset = None
    for off in range(0x8000, 0x8000 + 0xC00, 32):  # the partition table
        entry = image[off:off + 32]
        if entry[:2] != b"\xaa\x50":
            break
        if entry[2] == 0x00:  # type app
            app_offset = struct.unpack_from("<I", entry, 4)[0]
            break
    if app_offset is None:
        fail("no app partition in the image's partition table; is this the merged <board>.bin?")
    # image header (24 bytes) + first segment header (8) = esp_app_desc_t
    desc = app_offset + 32
    magic = struct.unpack_from("<I", image, desc)[0]
    if magic != APP_DESC_MAGIC:
        fail(f"no app descriptor at {desc:#x}; is this the merged <board>.bin?")
    return image[desc + 16:desc + 48].split(b"\0", 1)[0].decode("ascii", "replace")


def ota_id(repo: Path, board: str) -> str:
    path = repo / "boards" / f"{board}.yaml"
    if not path.is_file():
        fail(f"{path} not found; --repo must be the pm-miner checkout the image was built from")
    text = path.read_text(encoding="utf-8")
    try:
        import yaml  # PyYAML ships with the ESP-IDF Python
        b = (yaml.safe_load(text) or {}).get("board", {})
        return str(b.get("ota_id") or b.get("name"))
    except ImportError:
        m = re.search(r'^\s+ota_id:\s*"?([a-z0-9_]+)"?', text, re.M) or \
            re.search(r'^\s+name:\s*"?([a-z0-9_+]+)"?', text, re.M)
        if not m:
            fail(f"cannot read board.ota_id / board.name from {path}")
        return m.group(1)


# --------------------------------------------------------------------------- git


def git(repo: Path, *args: str) -> str:
    try:
        out = subprocess.run(["git", "-C", str(repo), *args], check=True,
                             capture_output=True, text=True)
    except subprocess.CalledProcessError as e:
        fail(f"git {' '.join(args)} failed: {e.stderr.strip()}")
    return out.stdout.strip()


# --------------------------------------------------------------------------- R2


def r2():
    try:
        import boto3
        from botocore.config import Config
    except ImportError:
        fail("boto3 is not installed: python -m pip install boto3")
    key, secret = os.environ.get("R2_ACCESS_KEY_ID"), os.environ.get("R2_SECRET_ACCESS_KEY")
    if not key or not secret:
        fail("set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY (the R2 token for pm-firmware)")
    account = os.environ.get("R2_ACCOUNT_ID") or DEFAULT_ACCOUNT_ID
    try:  # newer botocore sends checksum headers R2 may refuse; only when required
        config = Config(request_checksum_calculation="when_required",
                        response_checksum_validation="when_required")
    except TypeError:
        config = Config()
    return boto3.client("s3", endpoint_url=f"https://{account}.r2.cloudflarestorage.com",
                        aws_access_key_id=key, aws_secret_access_key=secret,
                        region_name="auto", config=config)


def exists(s3, key: str) -> bool:
    from botocore.exceptions import ClientError
    try:
        s3.head_object(Bucket=BUCKET, Key=key)
        return True
    except ClientError as e:
        if e.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
            return False
        raise


# --------------------------------------------------------------------------- commands


def cmd_publish(a) -> None:
    board = a.board
    if not BOARD_RE.match(board):
        fail(f"bad board name {board!r}")
    repo = Path(a.repo).resolve()
    build_dir = Path(a.build_dir).resolve() if a.build_dir else repo / f"build_{board}"
    if build_dir.name.endswith(("_inject", "_qc")):
        fail(f"{build_dir.name} is a test image (--debug-inject / --production-test); never publish it")
    image_path = build_dir / f"{board}.bin"
    if not image_path.is_file():
        fail(f"{image_path} not found; build it with python tools/build_pipeline.py {board}")
    image = image_path.read_bytes()

    if a.version:  # republishing an old image whose checkout is gone
        version, commit = a.version, a.commit
        if not a.date:
            fail("--version needs --date as well")
        date = a.date
    else:
        if git(repo, "status", "--porcelain", "--untracked-files=no"):
            fail("the pm-miner checkout has uncommitted changes; commit or stash, rebuild, then publish")
        version = git(repo, "describe", "--tags", "--always")
        commit = git(repo, "rev-parse", "HEAD")
        date = a.date or git(repo, "log", "-1", "--format=%cI")
        if not re.search(r"^v", version):
            fail(f"git describe gives {version!r}: the release tags are missing; git fetch --tags (and push them)")
    if not VERSION_RE.match(version) or version.endswith("-dirty"):
        fail(f"version {version!r} cannot be published")

    expected = f"{ota_id(repo, board)}@{version}"[:VERSION_FIELD]
    actual = embedded_version(image)
    if actual != expected:
        fail(f"the image says {actual!r}, expected {expected!r}: it was built for another board, "
             f"from another commit, or as a test image. Rebuild from this checkout.")

    name = a.name or NAMES.get(board) or board
    meta = {
        "board": board, "name": name, "version": version, "commit": commit, "date": date,
        "file": f"{board}.bin", "size": len(image), "sha256": hashlib.sha256(image).hexdigest(),
    }
    if not meta["commit"]:
        del meta["commit"]
    folder = f"{a.channel}/{board}/{version}"

    print(f"image    {image_path}  ({len(image):,} bytes, embedded {actual!r})")
    print(f"target   r2://{BUCKET}/{folder}/")
    print(json.dumps(meta, indent=2))
    if a.dry_run:
        print("dry run: nothing uploaded")
        return

    s3 = r2()
    if exists(s3, f"{folder}/build.json") or exists(s3, f"{folder}/{board}.bin"):
        fail(f"{folder}/ already exists; published versions are never overwritten")
    s3.put_object(Bucket=BUCKET, Key=f"{folder}/{board}.bin", Body=image,
                  ContentType="application/octet-stream")
    s3.put_object(Bucket=BUCKET, Key=f"{folder}/build.json",
                  Body=(json.dumps(meta, indent=2) + "\n").encode(), ContentType="application/json")
    print(f"published {folder}; listed at https://flasher.powermining.io/firmware/manifest.json within a minute")


def cmd_promote(a) -> None:
    src, dst = f"beta/{a.board}/{a.version}", f"stable/{a.board}/{a.version}"
    s3 = r2()
    if not exists(s3, f"{src}/build.json"):
        fail(f"{src}/build.json not found; only a published beta can be promoted")
    if exists(s3, f"{dst}/build.json"):
        fail(f"{dst} is already stable")
    meta = json.loads(s3.get_object(Bucket=BUCKET, Key=f"{src}/build.json")["Body"].read())
    if a.dry_run:
        print(f"dry run: would copy {src}/ -> {dst}/")
        return
    # Same bytes, copied inside R2: the image first, build.json last.
    for name in (meta["file"], "build.json"):
        s3.copy_object(Bucket=BUCKET, Key=f"{dst}/{name}", CopySource={"Bucket": BUCKET, "Key": f"{src}/{name}"})
    print(f"promoted {a.board} {a.version} to stable")


def cmd_list(a) -> None:
    s3 = r2()
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=BUCKET):
        for obj in page.get("Contents", []):
            print(f"{obj['Size']:>12,}  {obj['Key']}")


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)

    pub = sub.add_parser("publish", help="upload a build")
    pub.add_argument("board", help="pm-miner board name, e.g. pm_bitcube")
    pub.add_argument("--repo", default=".", help="the pm-miner checkout the image was built from (default: .)")
    pub.add_argument("--build-dir", help="default: <repo>/build_<board>")
    pub.add_argument("--channel", choices=["beta", "stable"], default="beta")
    pub.add_argument("--name", help="device name in the flasher (default: built-in table)")
    pub.add_argument("--version", help="only to republish an old image: its git describe")
    pub.add_argument("--commit", help="with --version: its commit hash")
    pub.add_argument("--date", help="ISO 8601 build time (default: the commit time)")
    pub.add_argument("--dry-run", action="store_true", help="check everything, upload nothing")
    pub.set_defaults(func=cmd_publish)

    pro = sub.add_parser("promote", help="copy a published beta to stable")
    pro.add_argument("board")
    pro.add_argument("version")
    pro.add_argument("--dry-run", action="store_true")
    pro.set_defaults(func=cmd_promote)

    ls = sub.add_parser("list", help="list everything in the bucket")
    ls.set_defaults(func=cmd_list)

    a = p.parse_args()
    try:
        a.func(a)
    except PublishError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
