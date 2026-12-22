"""
Check the MSG91 WhatsApp setup and send a test template with a PDF to one number.

Run from backend/ (on Render: the Shell tab). Uses MSG91_AUTHKEY / MSG91_WHATSAPP_NUMBER
(and the R2 settings, for the PDF) from the environment or backend/.env.

  python scripts/whatsapp_test.py check
      Shows the settings, the numbers active on the account and every template with its
      status (approved / pending / rejected). Run this first: it proves the authkey works.

  python scripts/whatsapp_test.py send --to 98XXXXXXXX --template dealer_payment_update
         [--pdf report.pdf] [--var "Om Traders" --var 12 ...] [--language mr] [--no-filename]
      Sends the approved template to that number. --pdf: the file for the template's
      document header (uploaded to R2 under whatsapp/test/, sent as a 7-day link); without
      it a one-page sample PDF is made. --var: the body's {{1}}, {{2}}, … in order.
      Prints MSG91's request_id.

  python scripts/whatsapp_test.py logs [--request-id ID] [--days 1]
      MSG91's delivery report (last 1-3 days): sent / delivered / read / failed + reason.

Common problems:
  401 / "Unauthorized"            -> MSG91_AUTHKEY wrong, or the key's IP whitelist is on
                                      (MSG91 > Authkey > turn off IP security: Render's IPs change)
  template not found / not approved -> check the name and language with `check`
  failed in logs, "balance"       -> top up the WhatsApp wallet in MSG91
"""
import argparse
import json
import os
import sys
import time
from datetime import date, timedelta
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

LINK_SECONDS = 7 * 24 * 3600


def show(title, data):
    print(f"\n== {title} ==")
    print(json.dumps(data, indent=2, ensure_ascii=False)[:6000])


def sample_pdf() -> bytes:
    import fitz  # PyMuPDF

    doc = fitz.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((60, 90), "Rajlaxmi Agency - 45-day plan (test)", fontsize=20)
    page.insert_text((60, 130), f"Sample PDF sent by scripts/whatsapp_test.py on {date.today():%d-%m-%Y}.",
                     fontsize=11)
    page.insert_text((60, 150), "If this reached your WhatsApp, the MSG91 setup works.", fontsize=11)
    data = doc.tobytes()
    doc.close()
    return data


def cmd_check(wa, settings):
    key = settings.MSG91_AUTHKEY
    print(f"MSG91_AUTHKEY         : {'set (' + key[:6] + '…)' if key else 'NOT SET'}")
    print(f"MSG91_WHATSAPP_NUMBER : {wa.wa_number(settings.MSG91_WHATSAPP_NUMBER) or 'NOT SET'}")
    print(f"R2 bucket             : {settings.R2_BUCKET_NAME if settings.R2_ACCOUNT_ID else 'NOT SET (needed for the PDF)'}")
    if not key:
        return 1
    show("Numbers active on the account", wa.activated_numbers())
    if settings.MSG91_WHATSAPP_NUMBER:
        show("Templates", wa.templates())
    return 0


def cmd_send(wa, args):
    from app.services import storage

    if args.pdf:
        path = Path(args.pdf)
        data, name = path.read_bytes(), path.name
    else:
        data, name = sample_pdf(), "45-day-plan-test.pdf"
    key = f"whatsapp/test/{int(time.time())}_{name}"
    storage.upload_bytes(data, key, "application/pdf")
    url = storage.presigned_url(key, LINK_SECONDS, filename=name, content_type="application/pdf")
    print(f"PDF uploaded: {key} ({len(data) // 1024} KB), link valid 7 days")

    answer = wa.send_template(
        args.template, args.to, language=args.language, body=args.var,
        document_url=url, filename=None if args.no_filename else name,
    )
    show("MSG91 answer", answer)
    print("\nDelivery is reported a little later:  python scripts/whatsapp_test.py logs")
    return 0


def cmd_logs(wa, args):
    end = date.today()
    start = end - timedelta(days=max(0, min(args.days, 3) - 1))
    show(f"Delivery report {start} .. {end}", wa.delivery_logs(str(start), str(end), args.request_id))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("check")
    send = sub.add_parser("send")
    send.add_argument("--to", required=True, help="10-digit mobile")
    send.add_argument("--template", required=True, help="template name exactly as in MSG91")
    send.add_argument("--language", default="mr", help="template language code (Marathi = mr)")
    send.add_argument("--pdf", help="PDF for the document header (default: a sample)")
    send.add_argument("--var", action="append", default=[], help="body variable, in order; repeat")
    send.add_argument("--no-filename", action="store_true", help="leave out the header's filename field")
    logs = sub.add_parser("logs")
    logs.add_argument("--request-id")
    logs.add_argument("--days", type=int, default=1)
    args = parser.parse_args()

    os.chdir(BACKEND_DIR)  # so pydantic-settings finds backend/.env
    from app.core.config import settings
    from app.services import whatsapp as wa

    try:
        if args.cmd == "check":
            return cmd_check(wa, settings)
        if args.cmd == "send":
            return cmd_send(wa, args)
        return cmd_logs(wa, args)
    except (wa.WhatsAppError, wa.WhatsAppNotConfigured) as exc:
        print(f"\nFAILED: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
