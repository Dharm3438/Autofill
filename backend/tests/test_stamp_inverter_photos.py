"""Geo-tag strip on inverter photos sent before they were tagged (scripts/stamp_inverter_photos.py)."""
import io
import unittest

from PIL import Image

from scripts.stamp_inverter_photos import choose, plan, site_location, stamp, time_text, typed_locations

GEO = {"lat": 20.462113, "lng": 74.996541}


def customer(geo=None, photos=None, panels=True):
    site = {"inverter": {"photos": photos or {"inverter": {"bytes": 1}}, "sent_at": "x"}}
    if panels:
        site["panels"] = {"geo": geo, "sent_at": "x"}
    return {"_id": 1, "CONSUMER_NAME": "A", "site": site}


class LocationTest(unittest.TestCase):
    def test_copied_only_when_good(self):
        self.assertEqual(site_location(customer({**GEO, "accuracy": 3}))[0], GEO)
        self.assertIsNone(site_location(customer({**GEO, "accuracy": 2000}))[0])
        self.assertIsNone(site_location(customer({"missing": True}))[0])
        self.assertIsNone(site_location(customer(panels=False))[0])

    def test_already_tagged_photos_are_left_out(self):
        jobs, skipped = plan([customer(GEO, {"inverter": {"bytes": 1, "geo": GEO}, "label": {"bytes": 2}})])
        self.assertEqual([j["slot"] for j in jobs], ["label"])
        self.assertEqual(skipped, [])

    def test_skip_and_turn_must_match_one_photo(self):
        jobs = [{"name": "A B", "slot": "inverter"}, {"name": "A B", "slot": "label"}]
        self.assertEqual(choose(jobs, ["a b:label"], ["A B:inverter"]), [{"name": "A B", "slot": "inverter", "turn": 90}])
        with self.assertRaises(SystemExit):
            choose(jobs, ["C:label"], [])

    def test_typed_location_only_fills_a_missing_one(self):
        typed = typed_locations(["a=20.5,75.1"])
        self.assertEqual(plan([customer(panels=False)], typed=typed)[0][0]["geo"], {"lat": 20.5, "lng": 75.1})
        self.assertEqual(plan([customer(GEO)], typed=typed)[0][0]["geo"], GEO)
        with self.assertRaises(SystemExit):
            typed_locations(["a=75.1,20.5"])

    def test_time_is_indias(self):
        self.assertEqual(time_text("2026-12-21T09:21:34.128Z"), "21/12/2026 02:51 PM")
        self.assertEqual(time_text("2026-12-21T14:51:45+05:30"), "21/12/2026 02:51 PM")
        self.assertEqual(time_text(None), "")


class StampTest(unittest.TestCase):
    def photo(self, w, h):
        buf = io.BytesIO()
        img = Image.new("RGB", (w, h), "white")
        img.paste("blue", (0, 0, w, 40))
        img.save(buf, "JPEG")
        return buf.getvalue()

    def test_strip_is_below_the_whole_photo(self):
        for size in ((825, 1100), (1280, 964), (300, 300)):
            out = Image.open(io.BytesIO(stamp(self.photo(*size), GEO, "21/12/2026 02:51 PM", "A very long name " * 5)))
            self.assertEqual(out.width, size[0])
            self.assertTrue(size[1] < out.height < size[1] * 1.15)
            self.assertGreater(min(out.getpixel((size[0] // 2, size[1] - 5))), 240)

    def test_saved_rotation_is_applied(self):
        out = Image.open(io.BytesIO(stamp(self.photo(400, 600), GEO, "", "A", rotate=90)))
        self.assertEqual(out.width, 600)
        r, _, b = out.getpixel((590, 200))   # the top edge is now on the right
        self.assertTrue(b > 200 > 60 > r)


if __name__ == "__main__":
    unittest.main()
