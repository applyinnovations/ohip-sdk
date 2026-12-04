#!/usr/bin/env python3
"""Usage: python3 -I scripts/ci/unpack-staged-artifacts.py <release|upstream-watch> <oci-dir> <out-dir>

Stdlib-only extractor invoked with zero credentials from the trusted checkout.
Verifies the OCI image index, manifest digest, and single layer digest, then
extracts only flat regular non-symlink files matching the mode's strict
allowlist and size limits into <out-dir>.
"""

import hashlib
import json
import os
import pathlib
import re
import sys
import tarfile

DIGEST_RE = re.compile(r"^sha256:([0-9a-f]{64})$")
NPM_TARBALL_RE = re.compile(r"^applyinnovations-ohip-sdk-[0-9]+\.[0-9]+\.[0-9]+\.tgz$")

MAX_MANIFEST_BYTES = 1 * 1024 * 1024
MAX_LAYER_BYTES = {
    "release": 512 * 1024 * 1024,
    "upstream-watch": 256 * 1024 * 1024,
}

RELEASE_FIXED_LIMITS = {
    "go-tags": 64 * 1024,
    "go-modules.bundle": 256 * 1024 * 1024,
}
MAX_NPM_TARBALL_BYTES = 64 * 1024 * 1024

UPSTREAM_LIMITS = {
    "status": 64,
    "release": 128,
    "ref": 128,
    "commit": 128,
    "update.bundle": 256 * 1024 * 1024,
}
UPSTREAM_REQUIRED = frozenset({"status", "release", "ref"})


def fail(message, code=1):
    print(f"error: {message}", file=sys.stderr)
    sys.exit(code)


def read_blob(oci_dir, digest, max_bytes):
    if not isinstance(digest, str):
        fail(f"invalid digest: {digest!r}")
    match = DIGEST_RE.match(digest)
    if not match:
        fail(f"unsupported digest format: {digest!r}")
    blob = oci_dir / "blobs" / "sha256" / match.group(1)
    if blob.is_symlink() or not blob.is_file():
        fail(f"missing blob for {digest}")
    size = blob.stat().st_size
    if size > max_bytes:
        fail(f"blob {digest} exceeds limit ({size} > {max_bytes})")
    calc = hashlib.sha256()
    with blob.open("rb") as fh:
        while chunk := fh.read(65536):
            calc.update(chunk)
    actual = f"sha256:{calc.hexdigest()}"
    if actual != digest:
        fail(f"blob digest mismatch: expected {digest}, got {actual}")
    return blob


def member_limit(mode, name):
    if "/" in name or name in ("", ".", ".."):
        fail(f"unsafe tar member path: {name!r}")
    if mode == "release":
        if name in RELEASE_FIXED_LIMITS:
            return RELEASE_FIXED_LIMITS[name], name
        if NPM_TARBALL_RE.match(name):
            return MAX_NPM_TARBALL_BYTES, "npm-tarball"
        fail(f"unexpected release tar member: {name!r}")
    if mode == "upstream-watch":
        if name in UPSTREAM_LIMITS:
            return UPSTREAM_LIMITS[name], name
        fail(f"unexpected upstream-watch tar member: {name!r}")
    fail(f"unsupported mode: {mode!r}", 2)


def unpack(mode, oci_dir, out_dir):
    if mode not in MAX_LAYER_BYTES:
        fail(f"unsupported mode: {mode!r}", 2)
    oci_dir = pathlib.Path(oci_dir)
    out_dir = pathlib.Path(out_dir)
    index_path = oci_dir / "index.json"
    if index_path.is_symlink() or not index_path.is_file():
        fail("missing OCI index.json")
    try:
        index = json.loads(index_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"invalid index.json: {exc}")

    manifests = index.get("manifests")
    if not isinstance(manifests, list) or len(manifests) != 1:
        fail("expected exactly one manifest in OCI index")
    manifest_blob = read_blob(oci_dir, manifests[0].get("digest"), MAX_MANIFEST_BYTES)
    try:
        manifest = json.loads(manifest_blob.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"invalid OCI manifest: {exc}")

    layers = manifest.get("layers")
    if not isinstance(layers, list) or len(layers) != 1:
        fail("expected exactly one layer in OCI manifest")
    layer_blob = read_blob(oci_dir, layers[0].get("digest"), MAX_LAYER_BYTES[mode])

    out_dir.mkdir(parents=True, exist_ok=True)
    seen_names = set()
    seen_kinds = set()
    try:
        with tarfile.open(layer_blob, mode="r:*") as tf:
            for member in tf.getmembers():
                if member.issym() or member.islnk():
                    fail(f"tar member may not be a link: {member.name!r}")
                name = member.name
                while name.startswith("./"):
                    name = name[2:]
                if not member.isfile():
                    fail(f"tar member must be a regular file: {member.name!r}")
                limit, kind = member_limit(mode, name)
                if name in seen_names or kind in seen_kinds:
                    fail(f"duplicate tar member: {name!r}")
                if member.size < 0 or member.size > limit:
                    fail(f"tar member {name} exceeds limit ({member.size} > {limit})")
                stream = tf.extractfile(member)
                if stream is None:
                    fail(f"could not read tar member: {name}")
                dest = out_dir / name
                written = 0
                with dest.open("wb") as out_fh:
                    while True:
                        chunk = stream.read(65536)
                        if not chunk:
                            break
                        written += len(chunk)
                        if written > limit:
                            fail(f"tar member {name} exceeded limit while reading")
                        out_fh.write(chunk)
                os.chmod(dest, 0o644)
                seen_names.add(name)
                seen_kinds.add(kind)
    except tarfile.TarError as exc:
        fail(f"invalid layer tar: {exc}")

    if mode == "release":
        required = set(RELEASE_FIXED_LIMITS) | {"npm-tarball"}
    else:
        required = set(UPSTREAM_REQUIRED)
    missing = sorted(required - seen_kinds)
    if missing:
        fail(f"missing required staged {mode} artifacts: {', '.join(missing)}")


def main(argv):
    if len(argv) != 4:
        fail("usage: unpack-staged-artifacts.py <release|upstream-watch> <oci-dir> <out-dir>", 2)
    unpack(argv[1], argv[2], argv[3])


if __name__ == "__main__":
    main(sys.argv)
