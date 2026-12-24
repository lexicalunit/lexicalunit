"""Editing API for the pen catalog at /pens, mounted by studio.py at /api/pens.

pens/data.json holds three collections (pens, nibs, inks) that refer to each
other by id. The fields of a record are described by pens/schema.json and are
not checked here; this module only looks after identity, the references between
records, and photos.
"""

import json
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
from http import HTTPStatus
from pathlib import Path

KINDS = ("pens", "nibs", "inks")
PHOTO_NAME = re.compile(r"[a-z0-9][a-z0-9-]*\.jpg")
MAX_UPLOAD_BYTES = 60 * 1024 * 1024
PHOTO_GEOMETRY = "1600x1600>"
SRGB = Path("/System/Library/ColorSync/Profiles/sRGB Profile.icc")


class PensApi:
    def __init__(self, studio):
        # studio.py runs as __main__, so importing it here would load a second
        # copy with its own ApiError. It passes itself in instead.
        self.studio = studio
        self.root = studio.REPO / "pens"
        self.data_path = self.root / "data.json"
        self.photos = self.root / "photos"
        # The server is threaded and every edit is a read-modify-write.
        self.lock = threading.RLock()

    def fail(self, status, message):
        raise self.studio.ApiError(status, message)

    # ------------------------------------------------------------- data file

    def read(self):
        return json.loads(self.data_path.read_text(encoding="utf-8"))

    def write(self, data):
        for kind in KINDS:
            data[kind].sort(key=lambda record: record["id"])
        text = json.dumps(data, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
        tmp = self.data_path.with_suffix(".json.tmp")
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, self.data_path)

    def find(self, data, kind, id_):
        for record in data[kind]:
            if record["id"] == id_:
                return record
        self.fail(HTTPStatus.NOT_FOUND, f"no {kind[:-1]} known as {id_}")

    @staticmethod
    def photos_of(record):
        return {photo["file"] for photo in record.get("photos", [])}

    def trash_unused(self, data, names):
        used = set()
        for kind in KINDS:
            for record in data[kind]:
                used |= self.photos_of(record)
        for name in names - used:
            self.studio.trash(self.photos / name)

    # --------------------------------------------------------------- records

    def check(self, data, kind, record):
        """Validate the parts of a record that other records depend on."""
        for name in self.photos_of(record):
            if not PHOTO_NAME.fullmatch(name) or not (self.photos / name).is_file():
                self.fail(HTTPStatus.BAD_REQUEST, f"no such photo: {name}")
        if kind != "pens":
            return
        nibs = {nib["id"] for nib in data["nibs"]}
        inks = {ink["id"] for ink in data["inks"]}
        fitted = record.setdefault("nibs", [])
        installed = record.setdefault("nib", None)
        if installed and installed not in fitted:
            fitted.append(installed)
        for id_ in fitted:
            if id_ not in nibs:
                self.fail(HTTPStatus.BAD_REQUEST, f"no such nib: {id_}")
        inkings = record.setdefault("inkings", [])
        for inking in inkings:
            if inking.get("ink") not in inks:
                self.fail(HTTPStatus.BAD_REQUEST, f"no such ink: {inking.get('ink')}")
            if not inking.get("filled"):
                self.fail(HTTPStatus.BAD_REQUEST, "an inking needs a fill date")
            if inking.get("emptied") and inking["emptied"] < inking["filled"]:
                self.fail(HTTPStatus.BAD_REQUEST, "emptied date is before the fill date")
        if sum(1 for inking in inkings if not inking.get("emptied")) > 1:
            self.fail(HTTPStatus.BAD_REQUEST, "a pen can only hold one ink at a time")
        inkings.sort(key=lambda inking: (inking["filled"], inking.get("emptied") or "9999"))

    def settle_nib(self, data, pen):
        """A nib is in one pen at a time: installing it takes it out of others."""
        for other in data["pens"]:
            if other is not pen and pen["nib"] and other.get("nib") == pen["nib"]:
                other["nib"] = None

    def save(self, kind, id_, body):
        record = body.get("record")
        if not isinstance(record, dict):
            self.fail(HTTPStatus.BAD_REQUEST, "missing record")
        with self.lock:
            data = self.read()
            before = set()
            self.check(data, kind, record)
            if id_ is None:
                base = self.studio.slugify(str(body.get("name") or "")) or kind[:-1]
                taken = {entry["id"] for entry in data[kind]}
                id_, index = base, 2
                while id_ in taken:
                    id_, index = f"{base}-{index}", index + 1
                record["id"] = id_
                data[kind].append(record)
            else:
                current = self.find(data, kind, id_)
                before = self.photos_of(current)
                record["id"] = id_
                data[kind][data[kind].index(current)] = record
            if kind == "pens":
                self.settle_nib(data, record)
            self.write(data)
            self.trash_unused(data, before)
        return {"record": record}

    def delete(self, kind, id_):
        with self.lock:
            data = self.read()
            record = self.find(data, kind, id_)
            if kind == "inks":
                users = [
                    " ".join(filter(None, [pen.get("brand"), pen.get("model")]))
                    for pen in data["pens"]
                    if any(inking["ink"] == id_ for inking in pen.get("inkings", []))
                ]
                if users:
                    self.fail(
                        HTTPStatus.CONFLICT,
                        f"this ink is in the history of {', '.join(users)}. If you "
                        "ran out, mark it used up instead.",
                    )
            if kind == "nibs":
                for pen in data["pens"]:
                    pen["nibs"] = [nib for nib in pen.get("nibs", []) if nib != id_]
                    if pen.get("nib") == id_:
                        pen["nib"] = None
                    for inking in pen.get("inkings", []):
                        if inking.get("nib") == id_:
                            inking["nib"] = None
            data[kind].remove(record)
            self.write(data)
            self.trash_unused(data, self.photos_of(record))
        return {"deleted": id_}

    # ---------------------------------------------------------------- photos

    def add_photo(self, handler, query):
        """Store the raw request body as an upright, sRGB, metadata-free JPEG."""
        length = int(handler.headers.get("Content-Length") or 0)
        if not length:
            self.fail(HTTPStatus.BAD_REQUEST, "empty upload")
        if length > MAX_UPLOAD_BYTES:
            # The body is still unread, so this connection cannot be reused.
            handler.close_connection = True
            self.fail(HTTPStatus.BAD_REQUEST, "photo is larger than 60 MB")
        base = self.studio.slugify((query.get("name") or [""])[0])[:60].strip("-")
        name = f"{base or 'photo'}-{secrets.token_hex(3)}.jpg"
        work = Path(tempfile.mkdtemp(prefix="pens-photo-"))
        try:
            source, output = work / "source", work / name
            source.write_bytes(handler.rfile.read(length))
            # Rotation and color profile live in metadata, so both have to be
            # applied to the pixels before -strip removes them (along with GPS).
            command = ["convert", f"{source}[0]", "-auto-orient"]
            if SRGB.exists():
                command += ["-profile", str(SRGB)]
            command += [
                "-strip", "-resize", PHOTO_GEOMETRY, "-background", "white",
                "-flatten", "-quality", "85", "-interlace", "Plane", str(output),
            ]
            result = subprocess.run(command, capture_output=True, text=True)
            if result.returncode != 0 or not output.exists():
                detail = (result.stderr or result.stdout).strip().splitlines()
                self.fail(
                    HTTPStatus.BAD_REQUEST,
                    f"could not read that as an image: {detail[-1] if detail else 'no detail'}",
                )
            self.photos.mkdir(exist_ok=True)
            shutil.move(str(output), str(self.photos / name))
            (self.photos / name).chmod(0o644)
        finally:
            shutil.rmtree(work, ignore_errors=True)
        return {"file": name}

    def discard_photo(self, name):
        """Drop an upload whose form was cancelled; saved photos are kept."""
        if not PHOTO_NAME.fullmatch(name):
            self.fail(HTTPStatus.BAD_REQUEST, "bad photo name")
        with self.lock:
            self.trash_unused(self.read(), {name})
        return {}

    # ------------------------------------------------------------------- git

    def status(self):
        lines = self.studio.git(
            "status", "--porcelain", "--untracked-files=all", "--", "pens"
        ).splitlines()
        return {
            "changes": [line for line in lines if line.strip()],
            "branch": self.studio.git("rev-parse", "--abbrev-ref", "HEAD").strip(),
        }

    def commit(self, body):
        message = (body.get("message") or "").strip() or "Update pens"
        with self.lock:
            if not self.status()["changes"]:
                self.fail(HTTPStatus.BAD_REQUEST, "nothing to commit")
            self.studio.git("add", "--all", "--", "pens")
            # The pathspec keeps anything else already staged out of the commit.
            self.studio.git("commit", "-m", message, "--", "pens")
        return {}

    # --------------------------------------------------------------- routing

    def route(self, handler, method, parts, query):
        if method == "GET" and parts == ["status"]:
            return self.status()
        if method == "POST" and parts == ["commit"]:
            return self.commit(handler.read_body())
        if method == "POST" and parts == ["photos"]:
            return self.add_photo(handler, query)
        if method == "DELETE" and len(parts) == 2 and parts[0] == "photos":
            return self.discard_photo(parts[1])
        if parts and parts[0] in KINDS:
            kind = parts[0]
            if method == "POST" and len(parts) == 1:
                return self.save(kind, None, handler.read_body())
            if len(parts) == 2:
                id_ = self.studio.check_slug(parts[1])
                if method == "PUT":
                    return self.save(kind, id_, handler.read_body())
                if method == "DELETE":
                    return self.delete(kind, id_)
        self.fail(HTTPStatus.NOT_FOUND, f"no such endpoint: pens/{'/'.join(parts)}")
