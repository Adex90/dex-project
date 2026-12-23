#!/usr/bin/env python3
"""Checks the OCI archive of an image built with `--sbom --provenance` and writes its attestations out.

    image_attestations.py <image.oci.tar> <out dir> [<image to compare with>]

Writes provenance.json (SLSA), sbom.spdx.json (the runtime image) and one sbom-<stage>.spdx.json per
build stage that was scanned. Fails if the provenance or the image's SBOM is missing, or, given a local
image, if the archive's layers are not that image's: the attestations must describe what was scanned.
"""

import json
import pathlib
import subprocess
import sys
import tarfile

SPDX = "https://spdx.dev/Document"
SLSA = "https://slsa.dev/provenance/"
INDEX_TYPES = ("application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json")


def main(archive: str, out: str, image: str | None) -> None:
    target = pathlib.Path(out)
    target.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive) as tar:

        def read(name: str):
            member = tar.extractfile(name)
            if member is None:
                sys.exit(f"{archive}: {name} is missing")
            return json.load(member)

        def blob(descriptor: dict):
            algorithm, digest = descriptor["digest"].split(":", 1)
            return read(f"blobs/{algorithm}/{digest}")

        # index.json names the image index; it holds the image manifest and its attestation manifest.
        manifests = []
        pending = list(read("index.json")["manifests"])
        while pending:
            descriptor = pending.pop(0)
            if descriptor["mediaType"] in INDEX_TYPES:
                pending.extend(blob(descriptor)["manifests"])
            else:
                manifests.append(descriptor)
        attested = [m for m in manifests if m.get("annotations", {}).get("vnd.docker.reference.type") == "attestation-manifest"]
        images = [m for m in manifests if m not in attested]
        if len(images) != 1 or len(attested) != 1:
            sys.exit(f"{archive}: expected one image and one attestation manifest, found {len(images)} and {len(attested)}")

        found = {}
        for layer in blob(attested[0])["layers"]:
            statement = blob(layer)
            kind, predicate = statement["predicateType"], statement["predicate"]
            if kind == SPDX:
                # "sbom" is the runtime image; "sbom-<stage>" a scanned build stage.
                name = predicate.get("name", "sbom")
                name = name if name.startswith("sbom-") else "sbom"
                found[f"{name}.spdx.json"] = predicate
            elif kind.startswith(SLSA):
                found["provenance.json"] = predicate

        for required in ("sbom.spdx.json", "provenance.json"):
            if required not in found:
                sys.exit(f"{archive}: no {required} among the attestations ({', '.join(sorted(found)) or 'none'})")

        if image:
            built = blob(blob(images[0])["config"])["rootfs"]["diff_ids"]
            scanned = json.loads(subprocess.check_output(["docker", "image", "inspect", image]))[0]["RootFS"]["Layers"]
            if built != scanned:
                sys.exit(f"{archive}: its layers are not those of {image}")

    for name, document in sorted(found.items()):
        (target / name).write_text(json.dumps(document))
        detail = f", {len(document.get('packages', []))} packages" if name.endswith(".spdx.json") else ""
        print(f"{name}: {(target / name).stat().st_size} bytes{detail}")


if __name__ == "__main__":
    if len(sys.argv) not in (3, 4):
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) == 4 else None)
