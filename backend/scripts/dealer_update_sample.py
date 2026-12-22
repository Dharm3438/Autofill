"""A sample dealer update PDF with made-up customers, for the WhatsApp template's sample file
(MSG91 / Meta ask for one when a template has a Document header). No real data in it.

    python scripts/dealer_update_sample.py [--out sample_dealer_update.pdf]
    python scripts/dealer_update_sample.py --report agreement --out sample_agreement_pending.pdf
"""
import argparse
import os
import sys
from datetime import timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://unused")
os.environ.setdefault("JWT_SECRET", "x" * 40)

from app.core.localtime import local_today  # noqa: E402
from app.services.dealer_agreement import agreement_values, build_agreement_updates  # noqa: E402
from app.services.dealer_update import build_dealer_updates, message_values  # noqa: E402
from app.services.dealer_update_pdf import agreement_pdf, dealer_pdf  # noqa: E402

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


def sample_agreement(today):
    plan = [  # days since portal date, bank loan, name change, site steps done
        (52, None, False, ["structure", "wiring", "inverter"]), (44, "Sample Bank", False, ["structure"]),
        (36, None, True, []), (31, None, False, ["structure", "panels"]),
        (27, None, False, []), (19, None, False, ["structure"]), (11, "Sample Bank", False, []), (4, None, False, []),
    ]
    out = []
    for i, (days, loan, rename, done) in enumerate(plan):
        d = (today - timedelta(days=days)).isoformat()
        out.append({"_id": i, "CONSUMER_NAME": f"Sample Customer {chr(65 + i)}", "CONSUMER_PHONE": "90000000%02d" % i,
                    "INSTALLATION_CITY": "Sample Village", "DEALER_NAME": "Sample Dealer",
                    "CONSUMER_NO": "0000000000%02d" % i, "SUBSIDY_APP_NO": "NP-SAMPLE-000%02d" % i,
                    "SOLAR_CAPACITY": 3, "PANEL_COMPANY": "Brand", "PANEL_WATT": 550, "NO_OF_PANEL": 6,
                    "INVERTER_MAKE": "Brand", "INVERTER_CAPACITY": 3, "SUBSIDY_APP_DATE": d, "REGISTERED_DATE": d,
                    "BANK_LOAN": loan, "NAME_CHANGE": rename, "portal_stage": "agreement",
                    "installation_steps": [{"key": k, "status": "done"} for k in done]})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--report", choices=["payment", "agreement"], default="payment")
    ap.add_argument("--out", default=None)
    args = ap.parse_args()
    today = local_today()
    dealer = [{"value": "Sample Dealer", "phone": "9000000000"}]
    if args.report == "agreement":
        out = args.out or "sample_agreement_pending.pdf"
        update = build_agreement_updates(sample_agreement(today), dealer, today)["dealers"][0]
        with open(out, "wb") as f:
            f.write(agreement_pdf(update, today))
        print(f"Wrote {out}")
        print("Sample values for the template's variables {{1}}..{{5}}:", agreement_values(update, today))
        return
    args.out = args.out or "sample_dealer_update.pdf"
    update = build_dealer_updates(sample_customers(today), [{"value": "Sample Dealer", "phone": "9000000000"}],
                                  today)["dealers"][0]
    with open(args.out, "wb") as f:
        f.write(dealer_pdf(update, today))
    print(f"Wrote {args.out}")
    print("Sample values for the template's variables {{1}}..{{7}}:", message_values(update, today))


if __name__ == "__main__":
    main()
