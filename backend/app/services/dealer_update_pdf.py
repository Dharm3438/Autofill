"""The dealers' daily PDFs (A4, English): the payment update (panels pending, not started, money
to collect) and the agreement pending list. Drawn with PyMuPDF's Story (HTML + CSS). Call through
`pdf_work.run_pdf` (PyMuPDF isn't thread-safe). The standard fonts have no ₹, so amounts print as "Rs.".

Pages are laid out here, not by Story: a long table left to Story cut rows in half at a page
break and left a heading alone at a page foot. Each piece (intro, section title, column header,
each customer row, total) is its own small table/block, measured, then packed: a row never
splits, a section title stays with its column header and first row, and a list that runs on
repeats its title ("continued") and column header at the top of the next page.
"""
import io
from datetime import date
from html import escape

import fitz

from .dealer_agreement import LATE_DAYS as A_LATE, WARN_DAYS as A_WARN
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
table.list {{ width: 100%; border-collapse: collapse; margin: 0; }}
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
th.r {{ text-align: right; }}
.todo {{ margin-top: 8pt; padding: 6pt 8pt; border: 1px solid #fca5a5; background-color: #fef2f2; font-size: 8.5pt; line-height: 1.45; }}
.box {{ border-left: 1px solid #e5e7eb; }}
.foot {{ margin-top: 12pt; font-size: 8pt; color: #6b7280; }}
"""


def _rs(n) -> str:
    return f"Rs.&#160;{fmt_inr(n)}"  # one line: "Rs." never wraps away from the amount


# ── page layout ──────────────────────────────────────────────────────────────

PAGE = fitz.paper_rect("a4")
WHERE = PAGE + (30, 30, -30, -36)


def _cells(cells: list, widths: list, tag: str = "td") -> str:
    """One table row (<tr>). Every page's table starts with the header row, whose widths set the
    columns, so they line up on every page."""
    tds = ""
    for (html, cls), w in zip(cells, widths):
        css = f' class="{cls}"' if cls else ""   # outside the f-string below: Python 3.11 (the server)
        tds += f'<{tag} width="{w}%"{css}>{html}</{tag}>'
    return f"<tr>{tds}</tr>"


def _section(title: str, note: str, head: str, rows: list, total: str | None = None) -> dict:
    return {"title": f"<h2>{escape(title)} ({len(rows)})</h2>" + (f'<p class="note">{note}</p>' if note else ""),
            "more": f'<h2>{escape(title)} (continued)</h2>', "head": head, "rows": rows, "total": total,
            "empty": f'<h2>{escape(title)} (0)</h2><p class="note">None.</p>'}


def _tops(html: str) -> dict:
    """Where each element with an id starts, laid out in one tall column."""
    story = fitz.Story(html=html, user_css=CSS)
    story.place(fitz.Rect(0, 0, WHERE.width, 1_000_000))
    tops = {}
    story.element_positions(lambda pos: tops.setdefault(pos.id, fitz.Rect(pos.rect).y0) if pos.id else None)
    return tops


def _height(html: str) -> float:
    tops = _tops(f'<div id="a"></div>{html}<div id="z"></div>')
    return tops["z"] - tops["a"]


def _table(trs: list) -> str:
    return '<table class="list" width="100%">' + "".join(trs) + "</table>"


def _measure(b: dict) -> tuple:
    """(title height, header row height, each row's height, total row height), measured with the
    whole list in one table, as it is drawn."""
    rows = b["rows"] + ([b["total"]] if b["total"] else [])
    trs = [b["head"].replace("<tr", '<tr id="h"', 1)]
    trs += [r.replace("<tr", f'<tr id="r{i}"', 1) for i, r in enumerate(rows)]
    tops = _tops(f'<div id="a"></div>{b["title"]}{_table(trs)}<div id="z"></div>')
    marks = ["h"] + [f"r{i}" for i in range(len(rows))] + ["z"]
    sizes = [tops[marks[i + 1]] - tops[marks[i]] for i in range(len(marks) - 1)]
    title = tops["h"] - tops["a"]
    head, heights = sizes[0], sizes[1:]
    total = heights.pop() if b["total"] else 0.0
    return title, head, heights, total


def _pages(blocks: list) -> list:
    """Pack the blocks into pages: a list of HTML strings, one per page."""
    room = WHERE.height - 4
    pages, y = [[]], 0.0
    open_rows: list = []          # <tr>s of the table being filled on this page

    def flush():
        if open_rows:
            pages[-1].append(_table(open_rows))
            open_rows.clear()

    def new_page():
        nonlocal y
        flush()
        pages.append([])
        y = 0.0

    def put(html, h):
        nonlocal y
        if y + h > room and (pages[-1] or open_rows):
            new_page()
        flush()
        pages[-1].append(html)
        y += h

    def put_row(tr, h):
        nonlocal y
        open_rows.append(tr)
        y += h

    for b in blocks:
        if isinstance(b, str):
            put(b, _height(b))
            continue
        if not b["rows"]:
            put(b["empty"], _height(b["empty"]))
            continue
        title, head, heights, total = _measure(b)
        more = _height(b["more"])
        if y + title + head + heights[0] > room and pages[-1]:
            new_page()                      # never a title alone at the foot of a page
        put(b["title"], title)
        put_row(b["head"], head)
        rows = list(zip(b["rows"], heights)) + ([(b["total"], total)] if b["total"] else [])
        for tr, h in rows:
            if y + h > room:
                new_page()
                put(b["more"], more)
                put_row(b["head"], head)
            put_row(tr, h)
        flush()
    flush()
    return ["".join(p) for p in pages if p]


def blocks_pdf(blocks: list) -> bytes:
    """A4 PDF of the blocks (page numbers at the foot when it runs to more pages)."""
    buf = io.BytesIO()
    writer = fitz.DocumentWriter(buf)
    for html in _pages(blocks):
        story = fitz.Story(html=html, user_css=CSS)
        more = True
        while more:   # only if a page came out taller than measured: carry on, never drop anything
            dev = writer.begin_page(PAGE)
            more, _ = story.place(WHERE)
            story.draw(dev)
            writer.end_page()
    writer.close()
    doc = fitz.open("pdf", buf.getvalue())
    if doc.page_count > 1:
        for i, page in enumerate(doc, 1):
            page.insert_text((PAGE.width - 90, PAGE.height - 18), f"Page {i} of {doc.page_count}",
                             fontsize=7.5, color=(0.42, 0.45, 0.5))
    data = doc.tobytes(garbage=3, deflate=True)
    doc.close()
    return data


# ── Payment update ───────────────────────────────────────────────────────────

PAY_WIDTHS = [4, 27, 23, 10, 12, 12, 12]
PAY_HEAD = _cells([("#", ""), ("Customer", ""), ("System", ""), ("Days", "r"), ("Received", "r"),
                   ("Subsidy pending", "r"), ("To collect", "r")], PAY_WIDTHS, "th")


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


def _who(row: dict, tags: list) -> str:
    place = " · ".join(x for x in (row["city"], row["phone"]) if x)
    return (f'<span class="nm">{escape(row["name"])}</span><br/><span class="sm">{escape(place)}</span>'
            + (f'<br/><span class="sm">{escape(" · ".join(tags))}</span>' if tags else ""))


def _row(i: int, row: dict, section: str) -> str:
    tags = []
    if section == "panels":
        tags.append("Inverter done" if row["inverter_done"] else "Inverter pending")
    if row["bank_loan"]:
        tags.append(f"Bank loan: {row['bank_loan']}")
    if not row["on_portal"]:
        tags.append("Not on portal")
    return _cells([(str(i), ""), (_who(row, tags), ""), (escape(row["system"] or "-"), ""), (_days(row), "r"),
                   (_rs(row["received"]), "r"), (_rs(row["subsidy"]), "r"), (_collect(row), "r")], PAY_WIDTHS)


def _pay_section(title: str, note: str, rows: list, totals: dict, section: str) -> dict:
    total = _cells([("", ""), ("Total", ""), ("", ""), ("", ""), (_rs(totals["received"]), "r"),
                    (_rs(totals["subsidy"]), "r"), (_rs(totals["to_collect"]), "r")], PAY_WIDTHS)
    total = total.replace("<tr>", '<tr class="tot">', 1)
    return _section(title, escape(note), PAY_HEAD, [_row(i, r, section) for i, r in enumerate(rows, 1)], total)


def dealer_blocks(update: dict, today: date) -> list:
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
    intro = (
        f'<div class="band"><div class="co">{COMPANY}</div>'
        f'<div class="sub">Daily customer update · payments to collect</div></div>'
        f'<div class="who">{escape(update["dealer"])}</div>'
        f'<div class="when">{today.strftime("%d-%m-%Y")} · Days = days since the portal date '
        f"(red over {LATE_DAYS}, amber {WARN_DAYS}-{LATE_DAYS}). "
        "Subsidy pending = the government subsidy still to come. "
        "To collect = system cost - received - subsidy pending: collect this from the customer.</div>"
        + tiles
    )
    return [
        intro,
        _pay_section("1. Panels pending", "Structure is up. Panels are ordered and installed once the "
                     "customer's own share is paid.", update["sections"]["panels"], t["panels"], "panels"),
        _pay_section("2. Not started", "Work starts once the payment comes in. Please review and plan.",
                     update["sections"]["not_started"], t["not_started"], "not_started"),
        f'<div class="foot">{COMPANY} · Questions: {OFFICE_PHONE}</div>',
    ]


def dealer_pdf(update: dict, today: date) -> bytes:
    """A4 PDF of one dealer's payment update."""
    return blocks_pdf(dealer_blocks(update, today))


# ── Agreement pending: Aadhaar copy + signature to collect ───────────────────

AGR_WIDTHS = [4, 30, 20, 20, 10, 16]
AGR_HEAD = _cells([("#", ""), ("Customer", ""), ("Consumer no / Portal app no", ""), ("System", ""),
                   ("Days", "r"), ("Sent on (date)", "")], AGR_WIDTHS, "th")


def _a_days(row) -> str:
    d = row["days"]
    if d is None:
        return '<span class="sm">-</span>'
    cls = "late" if d > A_LATE else "warn" if d >= A_WARN else "ok"
    return f'<span class="{cls}">{d}</span><br/><span class="sm">{escape(fmt_date(row["portal_date"]))}</span>'


def _a_row(i: int, row: dict) -> str:
    tags = []
    if row["work"]:
        tags.append(f"Done: {row['work']}")
    if row["name_change"]:
        tags.append("Name change")
    if row["bank_loan"]:
        tags.append(f"Bank loan: {row['bank_loan']}")
    nos = "<br/>".join(escape(x) for x in (row["consumer_no"], row["app_no"]) if x) or "-"
    return _cells([(str(i), ""), (_who(row, tags), ""), (f'<span class="sm">{nos}</span>', ""),
                   (escape(row["system"] or "-"), ""), (_a_days(row), "r"), ("&#160;", "box")], AGR_WIDTHS)


def agreement_blocks(update: dict, today: date) -> list:
    tiles = (
        '<table class="tiles" width="100%"><tr>'
        f'<td><div class="tl">Upload agreement pending</div><div class="tv late">{update["count"]}</div>'
        f'<div class="ta">{update["late"]} over {A_LATE} days · oldest {update["oldest"]} days</div></td>'
        f'<td><div class="tl">1. Work started</div><div class="tv late">{update["started"]}</div>'
        '<div class="ta"><b>send these signatures today</b></div></td>'
        f'<td><div class="tl">2. Work not started</div><div class="tv">{update["not_started"]}</div>'
        '<div class="ta">send next</div></td>'
        "</tr></table>"
    )
    steps = (
        '<div class="todo"><b>Please do this for every customer below, list 1 first:</b><br/>'
        "1. Take a clear copy (Xerox or photo) of the customer's Aadhaar card, front and back.<br/>"
        "2. Ask the customer to sign clearly on plain white paper with a blue or black pen "
        "(write the customer's name under the signature).<br/>"
        f"3. Send both to the office on WhatsApp ({OFFICE_PHONE}) and write the date in \"Sent on\".<br/>"
        "4. Follow up with us until we confirm the agreement is uploaded on the portal.<br/>"
        "<b>Under the new government rule, applications whose agreement is not uploaded in time are "
        "removed from the portal.</b></div>"
    )
    intro = (
        f'<div class="band"><div class="co">{COMPANY}</div>'
        '<div class="sub">Upload agreement pending · Aadhaar copy and signature needed</div></div>'
        f'<div class="who">{escape(update["dealer"])}</div>'
        f'<div class="when">{today.strftime("%d-%m-%Y")} · Days = days since the portal date '
        f"(red over {A_LATE}, amber {A_WARN}-{A_LATE}), oldest first.</div>"
        + tiles + steps
    )
    s = update["sections"]
    return [
        intro,
        _section("1. Work started: send signatures today", "<b>Work has started at these sites, but the agreement "
                 "is not uploaded. We need these signatures first.</b>", AGR_HEAD,
                 [_a_row(i, r) for i, r in enumerate(s["started"], 1)]),
        _section("2. Work not started: send next", "Send these once list 1 is done.", AGR_HEAD,
                 [_a_row(i, r) for i, r in enumerate(s["not_started"], 1)]),
        f'<div class="foot">{COMPANY} · Questions: {OFFICE_PHONE}</div>',
    ]


def agreement_pdf(update: dict, today: date) -> bytes:
    return blocks_pdf(agreement_blocks(update, today))
