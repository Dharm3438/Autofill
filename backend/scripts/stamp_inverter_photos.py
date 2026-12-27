"""
RETIRED: a location is no longer copied onto a photo (every badge is made on the
phone, from its own GPS: frontend/src/utils/geoStamp.js). Kept for `undo`.

Put a small geo-tag on the inverter photos (inverter + serial label) sent from
the site link before they were geo-tagged on the phone.

The location is the one on the same customer's solar installation photo
(site.panels.geo): where the site is, not a GPS reading taken with the inverter
photo, so it is stored on the photo as geo {lat, lng, source: "site"}. The time
printed is the inverter photo's own (left out when it isn't known).

    python scripts/stamp_inverter_photos.py list
    python scripts/stamp_inverter_photos.py preview [--customer ID]  # local copies only
    python scripts/stamp_inverter_photos.py run     [--customer ID]  # asks for STAMP
    python scripts/stamp_inverter_photos.py undo --backup DIR        # asks for UNDO

The strip is added below the photo, so nothing in it (a serial number) is
covered. `run` first saves every original and its record to
backups/inverter-geo-<time>/. Photos already stamped are skipped, so it can be
run again when more installation photos have come in.
"""
import argparse
import io
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

BACKUPS_DIR = BACKEND_DIR / "backups"
FONT = BACKEND_DIR / "DOCS" / "pdf" / "fonts" / "Carlito-Bold.ttf"
SLOTS = ("inverter", "label")
MAX_ACCURACY_M = 200   # rougher than this (sc.geo_warnings) is not copied
IST = timezone(timedelta(hours=5, minutes=30))


def site_location(customer: dict, any_accuracy: bool = False) -> tuple[dict | None, str]:
    """({lat, lng}, "") from the installation photo, or (None, why not)."""
    saved = customer.get("site_location") or {}   # services/site_location.py
    if saved.get("lat") is not None and (any_accuracy or (saved.get("accuracy") or 0) <= MAX_ACCURACY_M):
        return {"lat": saved["lat"], "lng": saved["lng"]}, ""
    panels = (customer.get("site") or {}).get("panels") or {}
    geo = panels.get("geo") or {}
    if not panels:
        return None, "panels not sent yet"
    if geo.get("lat") is None or geo.get("lng") is None:
        return None, "installation photo has no GPS"
    if (geo.get("accuracy") or 0) > MAX_ACCURACY_M and not any_accuracy:
        return None, f"installation photo location is rough (±{geo['accuracy']} m)"
    return {"lat": geo["lat"], "lng": geo["lng"]}, ""


def time_text(taken_at) -> str:
    """"14/12/2026 11:42 AM" in India, or "" when it isn't known."""
    try:
        at = datetime.fromisoformat(str(taken_at).replace("Z", "+00:00"))
    except ValueError:
        return ""
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    return at.astimezone(IST).strftime("%d/%m/%Y %I:%M %p")


def stamp(data: bytes, geo: dict, when: str, name: str, rotate: int = 0, max_bytes: int = 400 * 1024) -> bytes:
    """The photo (turned as the office saved it) with the strip below it."""
    img = Image.open(io.BytesIO(data)).convert("RGB")
    if rotate:
        img = img.rotate(-rotate, expand=True)   # PIL turns the other way
    w, h = img.size
    lines = [f"Lat {geo['lat']:.6f}   Long {geo['lng']:.6f}", "   ".join(x for x in (when, name) if x)]
    fs = max(11, round(min(w, h) * 0.029))
    pad = round(fs * 0.6)
    text_x = pad * 2 + fs
    fonts = []
    for line in lines:
        size = fs
        font = ImageFont.truetype(str(FONT), size)
        while size > 8 and font.getlength(line) > w - text_x - pad:
            size -= 1
            font = ImageFont.truetype(str(FONT), size)
        fonts.append(font)
    step = round(fs * 1.25)
    out = Image.new("RGB", (w, h + pad * 2 + step * 2), (24, 28, 26))
    out.paste(img, (0, 0))
    g = ImageDraw.Draw(out)
    r, cx, cy = fs * 0.5, pad + fs * 0.5, h + pad + step * 0.75
    g.polygon([(cx - r * 0.85, cy + r * 0.5), (cx + r * 0.85, cy + r * 0.5), (cx, cy + r * 2)], fill="#e53935")
    g.ellipse([cx - r, cy - r, cx + r, cy + r], fill="#e53935")
    g.ellipse([cx - r * 0.38, cy - r * 0.38, cx + r * 0.38, cy + r * 0.38], fill="white")
    for i, line in enumerate(lines):
        g.text((text_x, h + pad + step * i + step / 2), line, font=fonts[i], fill="white", anchor="lm")
    for quality in (90, 84, 76, 68, 60):
        buf = io.BytesIO()
        out.save(buf, "JPEG", quality=quality, optimize=True)
        if buf.tell() <= max_bytes:
            return buf.getvalue()
    raise ValueError("still too large after stamping")


def typed_locations(texts: list[str]) -> dict:
    """{name: {lat, lng}} from --location "NAME=lat,lng"."""
    out = {}
    for t in texts:
        name, _, at = t.rpartition("=")
        lat, lng = (float(x) for x in at.split(","))
        if not name.strip() or not (6 < lat < 38 and 68 < lng < 98):
            raise SystemExit(f"{t!r}: expected NAME=lat,lng in India")
        out[name.strip().lower()] = {"lat": lat, "lng": lng}
    return out


def plan(customers, any_accuracy: bool = False, typed: dict | None = None) -> tuple[list[dict], list[tuple[str, str]]]:
    """(photos to stamp, [(customer name, why skipped)])."""
    jobs, skipped = [], []
    for c in customers:
        photos = c["site"]["inverter"].get("photos") or {}
        todo = [s for s in SLOTS if isinstance(photos.get(s), dict) and not photos[s].get("geo")]
        if not todo:
            continue
        geo, why = site_location(c, any_accuracy)
        geo = geo or (typed or {}).get((c.get("CONSUMER_NAME") or "").strip().lower())
        if not geo:
            skipped.append((c.get("CONSUMER_NAME") or "?", f"{why} ({len(todo)} photo(s))"))
            continue
        jobs += [{"_id": c["_id"], "name": c.get("CONSUMER_NAME") or "", "slot": s, "meta": photos[s], "geo": geo,
                  "sent_at": c["site"]["inverter"].get("sent_at")} for s in todo]
    return jobs, skipped


def choose(jobs: list[dict], skip: list[str], turn: list[str]) -> list[dict]:
    """The jobs without the --skip ones, the --turn ones turned 90° clockwise.
    Each is "<name>:<slot>" as `list` prints them and must match exactly one."""
    def find(text):
        name, _, slot = text.rpartition(":")
        hits = [j for j in jobs if j["name"].strip().lower() == name.strip().lower() and j["slot"] == slot.strip()]
        if len(hits) != 1:
            raise SystemExit(f"{text!r} matches {len(hits)} photos, expected 1. Nothing changed.")
        return hits[0]

    out = [find(t) for t in skip]
    for j in [find(t) for t in turn]:
        j["turn"] = 90
    return [j for j in jobs if not any(j is x for x in out)]


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    for cmd in ("list", "preview", "run"):
        p = sub.add_parser(cmd)
        p.add_argument("--customer", help="only this customer id")
        p.add_argument("--any-accuracy", action="store_true", help="copy a rough location too")
        p.add_argument("--location", action="append", default=[], metavar="NAME=LAT,LNG",
                       help="for a customer without one: read off the stamp printed on their installation photo")
        p.add_argument("--skip", action="append", default=[], metavar="NAME:SLOT", help="leave this photo alone")
        p.add_argument("--turn", action="append", default=[], metavar="NAME:SLOT", help="turn it 90° clockwise first")
    sub.add_parser("undo").add_argument("--backup", required=True, type=Path)
    args = parser.parse_args(argv)

    from bson import ObjectId
    from pymongo import MongoClient
    from app.core.config import settings
    from app.services import site_capture as sc, storage

    db = MongoClient(settings.MONGODB_URI)["solar_docs"]

    if args.cmd == "undo":
        records = json.loads((args.backup / "records.json").read_text(encoding="utf-8"))
        if input(f"Type UNDO to put back {len(records)} original photo(s): ").strip() != "UNDO":
            return 1
        for r in records:
            field = f"site.inverter.photos.{r['slot']}"
            key = sc.photo_key(r["id"], "inverter", r["slot"])
            # Only while it is still the photo this run made.
            res = db.customers.update_one({"_id": ObjectId(r["id"]), f"{field}.bytes": r["new_bytes"],
                                           f"{field}.geo.source": "site"}, {"$set": {field: r["meta"]}})
            if res.matched_count:
                storage.upload_bytes((args.backup / f"{r['id']}_{r['slot']}.jpg").read_bytes(), key, "image/jpeg")
            print(f"  {'put back' if res.matched_count else 'SKIPPED (changed since)'}  {r['name']} · {r['slot']}")
        return 0

    query = {"site.inverter.photos": {"$exists": True}}
    if args.customer:
        query["_id"] = ObjectId(args.customer)
    jobs, skipped = plan(db.customers.find(query, {"CONSUMER_NAME": 1, "site_location": 1, "site.inverter": 1, "site.panels.geo": 1,
                                                   "site.panels.sent_at": 1}).sort("CONSUMER_NAME", 1),
                         args.any_accuracy, typed_locations(args.location))
    jobs = choose(jobs, args.skip, args.turn)
    for j in jobs:
        print(f"  {j['name']} · {j['slot']} · {j['geo']['lat']}, {j['geo']['lng']} · "
              f"{time_text(j['meta'].get('taken_at')) or 'time not known'}{' · turned' if j.get('turn') else ''}")
    print(f"{len(jobs)} photo(s) of {len({j['_id'] for j in jobs})} customer(s) to stamp.")
    for name, why in skipped:
        print(f"  skipped  {name}: {why}")
    if args.cmd == "list" or not jobs:
        return 0
    run = args.cmd == "run"
    if run and input("Type STAMP to replace these photos (originals are saved first): ").strip() != "STAMP":
        print("Nothing changed.")
        return 1

    folder = BACKUPS_DIR / f"inverter-geo-{'' if run else 'preview-'}{datetime.now():%Y%m%d-%H%M%S}"
    folder.mkdir(parents=True)
    records, done = [], 0
    for j in jobs:
        cid, slot, meta = str(j["_id"]), j["slot"], j["meta"]
        key, field = sc.photo_key(cid, "inverter", slot), f"site.inverter.photos.{slot}"
        try:
            data = storage.download_bytes(key)
            if len(data) != meta.get("bytes"):
                print(f"  SKIPPED  {j['name']} · {slot}: the worker is sending it again")
                continue
            turned = ((meta.get("rotate") or 0) + j.get("turn", 0)) % 360
            new = stamp(data, j["geo"], time_text(meta.get("taken_at")), j["name"], turned, sc.MAX_PHOTO_BYTES)
            if not run:
                (folder / f"{len(records) + 1:02d}_{slot}.jpg").write_bytes(new)
                records.append(j)
                continue
            (folder / f"{cid}_{slot}.jpg").write_bytes(data)
            records.append({"id": cid, "name": j["name"], "slot": slot, "meta": meta, "new_bytes": len(new)})
            (folder / "records.json").write_text(json.dumps(records, ensure_ascii=False, default=str, indent=1),
                                                 encoding="utf-8")
            now_meta = {k: v for k, v in meta.items() if k != "rotate"}
            now_meta.update(bytes=len(new), geo={**j["geo"], "source": "site"})
            res = db.customers.update_one({"_id": j["_id"], "site.inverter.sent_at": j["sent_at"], field: meta},
                                          {"$set": {field: now_meta}})
            if not res.matched_count:
                print(f"  SKIPPED  {j['name']} · {slot}: changed just now")
                continue
            try:
                storage.upload_bytes(new, key, "image/jpeg")
            except Exception:
                db.customers.update_one({"_id": j["_id"], field: now_meta}, {"$set": {field: meta}})
                raise
            done += 1
            print(f"  stamped  {j['name']} · {slot} ({len(data) // 1024} -> {len(new) // 1024} KB)")
        except Exception as e:   # one bad photo never stops the rest
            print(f"  FAILED   {j['name']} · {slot}: {e}")
    print(f"Stamped {done} of {len(jobs)}. Originals: {folder}" if run else f"{len(records)} preview(s): {folder}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
