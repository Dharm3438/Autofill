"""A sample dealer update PDF with made-up customers, for the WhatsApp template's sample file
(MSG91 / Meta ask for one when a template has a Document header). No real data in it.

    python scripts/dealer_update_sample.py [--out sample_dealer_update.pdf]
"""
import argparse
import os
import sys
from datetime import timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://unused")
os.environ.setdefault("JWT_SECRET", "x" * 40)

from app.core.localtime import local_today  # noqa: E402
from app.services.dealer_update import build_dealer_updates, message_values  # noqa: E402
from app.services.dealer_update_pdf import dealer_pdf  # noqa: E402

NAMES = ["Sample Customer A", "Sample Customer B", "Sample Customer C", "Sample Customer D",
         "Sample Customer E", "Sample Customer F", "Sample Customer G"]


def sample_customers(today):
    plan = [  # name, structure up, days since portal date, received, bank loan, inverter done
        (0, True, 42, 40000, None, True), (1, True, 33, 107000, None, False), (2, True, 18, 60000, "Sample Bank", False),
        (3, False, 38, 25000, None, False), (4, False, 24, 0, None, False), (5, False, 9, 10000, "Sample Bank", False),
        (6, False, None, 0, None, False),
    ]
    out = []
    for i, structure, days, paid, loan, inverter in plan:
        d = (today - timedelta(days=days)).isoformat() if days is not None else None
        steps = ([{"key": "structure", "status": "done"}] if structure else []) + \
                ([{"key": "inverter", "status": "done"}] if inverter else [])
        out.append({"_id": i, "CONSUMER_NAME": NAMES[i], "CONSUMER_PHONE": "90000000%02d" % i,
                    "INSTALLATION_CITY": "Sample Village", "DEALER_NAME": "Sample Dealer", "SOLAR_CAPACITY": 3,
                    "PANEL_COMPANY": "Brand", "PANEL_WATT": 550, "NO_OF_PANEL": 6, "INVERTER_MAKE": "Brand",
                    "INVERTER_CAPACITY": 3, "SYSTEM_COST": 185000,
                    "received_payments": [{"amount": paid}] if paid else [], "SUBSIDY_APP_DATE": d,
                    "REGISTERED_DATE": d or today.isoformat(), "BANK_LOAN": loan, "portal_found": d is not None,
                    "installation_steps": steps})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="sample_dealer_update.pdf")
    args = ap.parse_args()
    today = local_today()
    update = build_dealer_updates(sample_customers(today), [{"value": "Sample Dealer", "phone": "9000000000"}],
                                  today)["dealers"][0]
    with open(args.out, "wb") as f:
        f.write(dealer_pdf(update, today))
    print(f"Wrote {args.out}")
    print("Sample values for the template's variables {{1}}..{{7}}:", message_values(update, today))


if __name__ == "__main__":
    main()
