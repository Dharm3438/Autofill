"""The dealer's daily PDF (A4, English): our header, three figures, then the two lists
(panels pending, not started), oldest first. Drawn with PyMuPDF's Story (HTML + CSS) so long
lists flow onto more pages by themselves. Call through `pdf_work.run_pdf` (PyMuPDF isn't
thread-safe). The standard fonts have no ₹, so amounts print as "Rs.".
"""
import io
from datetime import date
from html import escape

import fitz

from .dealer_update import LATE_DAYS, WARN_DAYS
from .formatting import fmt_date, fmt_inr

COMPANY = "Rajlaxmi Agency"
OFFICE_PHONE = "9975701977"
GREEN = "#1a3a2a"

CSS = f"""
* {{ font-family: sans-serif; }}
body {{ font-size: 9pt; color: #1f2937; }}
.band {{ background-color: {GREEN}; color: #ffffff; padding: 8pt 10pt; }}
.band .co {{ font-size: 14pt; font-weight: bold; }}
.band .sub {{ font-size: 9pt; color: #d1fae5; }}
.who {{ font-size: 13pt; font-weight: bold; margin-top: 8pt; }}
.when {{ color: #6b7280; font-size: 9pt; }}
table.tiles {{ width: 100%; margin-top: 6pt; border-collapse: collapse; }}
table.tiles td {{ border: 1px solid #d1d5db; padding: 5pt 7pt; width: 33%; }}
.tl {{ font-size: 8pt; color: #6b7280; }}
.tv {{ font-size: 13pt; font-weight: bold; }}
.ta {{ font-size: 9pt; }}
h2 {{ font-size: 11pt; margin-top: 12pt; margin-bottom: 2pt; color: {GREEN}; }}
.note {{ font-size: 8pt; color: #6b7280; margin-bottom: 4pt; }}
table.list {{ width: 100%; border-collapse: collapse; }}
table.list th {{ background-color: #f3f4f6; font-size: 8pt; text-align: left; padding: 3pt 4pt;
                 border-bottom: 1px solid #9ca3af; }}
table.list td {{ padding: 3pt 4pt; border-bottom: 1px solid #e5e7eb; vertical-align: top; font-size: 8.5pt; }}
.r {{ text-align: right; }}
.nm {{ font-weight: bold; }}
.sm {{ font-size: 7.5pt; color: #6b7280; }}
.late {{ color: #b91c1c; font-weight: bold; }}
.warn {{ color: #b45309; font-weight: bold; }}
.ok {{ color: #15803d; font-weight: bold; }}
.due {{ font-weight: bold; }}
.paid {{ color: #15803d; }}
tr.tot td {{ font-weight: bold; border-top: 1px solid #9ca3af; border-bottom: none; }}
.foot {{ margin-top: 12pt; font-size: 8pt; color: #6b7280; }}
"""


def _rs(n) -> str:
    return f"Rs.&#160;{fmt_inr(n)}"  # one line: "Rs." never wraps away from the amount


def _days(row) -> str:
    d = row["days"]
    if d is None:
        return '<span class="sm">No portal date</span>'
    cls = "late" if d > LATE_DAYS else "warn" if d >= WARN_DAYS else "ok"
    return f'<span class="{cls}">{d}</span><br/><span class="sm">{escape(fmt_date(row["portal_date"]))}</span>'


def _collect(row) -> str:
    if row["own_share"] is None:
        return '<span class="sm">Cost not set</span>'
    if row["to_collect"] <= 0:
        return '<span class="paid">Paid</span>'
    return f'<span class="due">{_rs(row["to_collect"])}</span>'


def _row(i: int, row: dict, section: str) -> str:
    tags = []
    if section == "panels":
        tags.append("Inverter done" if row["inverter_done"] else "Inverter pending")
    if row["bank_loan"]:
        tags.append(f"Bank loan: {row['bank_loan']}")
    if not row["on_portal"]:
        tags.append("Not on portal")
    place = " · ".join(x for x in (row["city"], row["phone"]) if x)
    return (
        f"<tr><td>{i}</td>"
        f'<td><span class="nm">{escape(row["name"])}</span><br/><span class="sm">{escape(place)}</span>'
        + (f'<br/><span class="sm">{escape(" · ".join(tags))}</span>' if tags else "")
        + f"</td><td>{escape(row['system'] or '-')}</td>"
        f'<td class="r">{_days(row)}</td>'
        f'<td class="r">{_rs(row["received"])}</td>'
        f'<td class="r">{_rs(row["subsidy"])}</td>'
        f'<td class="r">{_collect(row)}</td></tr>'
    )


def _section(title: str, note: str, rows: list, totals: dict, section: str) -> str:
    if not rows:
        return f'<h2>{escape(title)} (0)</h2><p class="note">None.</p>'
    body = "".join(_row(i, r, section) for i, r in enumerate(rows, 1))
    return (
        f"<h2>{escape(title)} ({totals['count']})</h2><p class=\"note\">{escape(note)}</p>"
        '<table class="list" width="100%"><tr><th width="4%">#</th><th width="27%">Customer</th><th width="23%">System</th>'
        '<th width="10%" align="right">Days</th><th width="12%" align="right">Received</th>'
        '<th width="12%" align="right">Subsidy pending</th><th width="12%" align="right">To collect</th></tr>'
        f"{body}"
        f'<tr class="tot"><td></td><td>Total</td><td></td><td></td>'
        f'<td class="r">{_rs(totals["received"])}</td><td class="r">{_rs(totals["subsidy"])}</td>'
        f'<td class="r">{_rs(totals["to_collect"])}</td></tr>'
        "</table>"
    )


def dealer_html(update: dict, today: date) -> str:
    t = update["totals"]
    tiles = (
        '<table class="tiles" width="100%"><tr>'
        f'<td><div class="tl">Panels pending</div><div class="tv">{t["panels"]["count"]}</div>'
        f'<div class="ta">to collect {_rs(t["panels"]["to_collect"])}</div></td>'
        f'<td><div class="tl">Not started</div><div class="tv">{t["not_started"]["count"]}</div>'
        f'<div class="ta">to collect {_rs(t["not_started"]["to_collect"])}</div></td>'
        f'<td><div class="tl">Over {LATE_DAYS} days since portal date</div>'
        f'<div class="tv late">{update["late"]}</div><div class="ta">oldest first below</div></td>'
        "</tr></table>"
    )
    return (
        f'<div class="band"><div class="co">{COMPANY}</div>'
        f'<div class="sub">Daily customer update · payments to collect</div></div>'
        f'<div class="who">{escape(update["dealer"])}</div>'
        f'<div class="when">{today.strftime("%d-%m-%Y")} · Days = days since the portal date '
        f"(red over {LATE_DAYS}, amber {WARN_DAYS}-{LATE_DAYS}). "
        "Subsidy pending = the government subsidy still to come. "
        "To collect = system cost - received - subsidy pending: collect this from the customer.</div>"
        + tiles
        + _section("1. Panels pending", "Structure is up. Panels are ordered and installed once the "
                   "customer's own share is paid.", update["sections"]["panels"], t["panels"], "panels")
        + _section("2. Not started", "Work starts once the payment comes in. Please review and plan.",
                   update["sections"]["not_started"], t["not_started"], "not_started")
        + f'<div class="foot">{COMPANY} · Questions: {OFFICE_PHONE}</div>'
    )


def dealer_pdf(update: dict, today: date) -> bytes:
    """A4 PDF of one dealer's update (page numbers at the foot when it runs to more pages)."""
    story = fitz.Story(html=dealer_html(update, today), user_css=CSS)
    buf = io.BytesIO()
    writer = fitz.DocumentWriter(buf)
    page_rect = fitz.paper_rect("a4")
    where = page_rect + (30, 30, -30, -36)
    more = True
    while more:
        dev = writer.begin_page(page_rect)
        more, _ = story.place(where)
        story.draw(dev)
        writer.end_page()
    writer.close()
    doc = fitz.open("pdf", buf.getvalue())
    if doc.page_count > 1:
        for i, page in enumerate(doc, 1):
            page.insert_text((page_rect.width - 90, page_rect.height - 18), f"Page {i} of {doc.page_count}",
                             fontsize=7.5, color=(0.42, 0.45, 0.5))
    data = doc.tobytes(garbage=3, deflate=True)
    doc.close()
    return data
