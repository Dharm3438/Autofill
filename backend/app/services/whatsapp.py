"""WhatsApp messages sent by the server through MSG91 (docs: https://docs.msg91.com/whatsapp).

Meta only lets a business start a conversation with an approved *template*: fixed text with
numbered variables ({{1}}, {{2}} …) and, for us, a PDF in the header. The PDF is passed as a
link (a short-lived R2 link); WhatsApp downloads it when the message goes out.

Sending is asynchronous: MSG91 answers "in process" with a request_id, and whether the message
was delivered shows up later in its logs (`delivery_logs`).

Blocking (uses `requests`), like `mailer.py`: call it via `asyncio.to_thread` from async code.
"""
import re

import requests

from ..core.config import settings

API = "https://control.msg91.com/api/v5"
TIMEOUT = 20


class WhatsAppNotConfigured(RuntimeError):
    pass


class WhatsAppError(RuntimeError):
    pass


def wa_number(phone: str | None) -> str:
    """A 10-digit Indian mobile -> "91XXXXXXXXXX"; anything else as its digits."""
    digits = re.sub(r"\D", "", phone or "")
    return f"91{digits}" if len(digits) == 10 else digits


def _headers() -> dict:
    if not settings.MSG91_AUTHKEY:
        raise WhatsAppNotConfigured("MSG91_AUTHKEY is not set")
    return {
        "authkey": settings.MSG91_AUTHKEY,
        "accept": "application/json",
        "content-type": "application/json",
    }


def _sender() -> str:
    number = wa_number(settings.MSG91_WHATSAPP_NUMBER)
    if not number:
        raise WhatsAppNotConfigured("MSG91_WHATSAPP_NUMBER is not set")
    return number


def _answer(resp: requests.Response):
    """MSG91's JSON, or an error that keeps its own explanation (bad key, no balance…)."""
    try:
        body = resp.json()
    except ValueError:
        body = None
    failed = not resp.ok or (isinstance(body, dict) and (body.get("hasError") or body.get("status") == "fail"))
    if failed:
        detail = body if body is not None else resp.text[:500]
        raise WhatsAppError(f"MSG91 refused the request ({resp.status_code}): {detail}")
    return body


def activated_numbers():
    """The WhatsApp numbers active on the MSG91 account (checks the authkey too)."""
    return _answer(requests.get(f"{API}/whatsapp/whatsapp-activation/", headers=_headers(), timeout=TIMEOUT))


def templates(name: str | None = None, status: str | None = None):
    """Templates of our number, with their approval status (approved / pending / rejected)."""
    params = {k: v for k, v in {"template_name": name, "template_status": status}.items() if v}
    return _answer(requests.get(
        f"{API}/whatsapp/get-template-client/{_sender()}",
        headers=_headers(), params=params, timeout=TIMEOUT,
    ))


def template_payload(template: str, to: str, *, language: str, body: list[str] | None = None,
                     document_url: str | None = None, filename: str | None = None) -> dict:
    """The JSON for one template message (kept apart from the request so tests can check it)."""
    components: dict = {}
    if document_url:
        header = {"type": "document", "value": document_url}
        if filename:
            header["filename"] = filename
        components["header_1"] = header
    for i, value in enumerate(body or [], start=1):
        # Meta refuses variables with line breaks, tabs or 4+ spaces in a row.
        text = re.sub(r"\s{4,}", "   ", re.sub(r"[\r\n\t]+", " ", str(value))).strip()
        components[f"body_{i}"] = {"type": "text", "value": text}
    return {
        "integrated_number": _sender(),
        "content_type": "template",
        "payload": {
            "messaging_product": "whatsapp",
            "type": "template",
            "template": {
                "name": template,
                "language": {"code": language, "policy": "deterministic"},
                "to_and_components": [{"to": [wa_number(to)], "components": components}],
            },
        },
    }


def send_template(template: str, to: str, *, language: str = "mr", body: list[str] | None = None,
                  document_url: str | None = None, filename: str | None = None) -> dict:
    """Send one approved template. Answers MSG91's reply ({..., "request_id": ...})."""
    payload = template_payload(template, to, language=language, body=body,
                               document_url=document_url, filename=filename)
    return _answer(requests.post(
        f"{API}/whatsapp/whatsapp-outbound-message/bulk/",
        headers=_headers(), json=payload, timeout=TIMEOUT,
    ))


def delivery_logs(start: str, end: str, request_id: str | None = None):
    """MSG91's delivery report, dates YYYY-MM-DD within the last 3 days."""
    params = {"startDate": start, "endDate": end}
    if request_id:
        params["requestId"] = request_id
    return _answer(requests.get(f"{API}/report/logs/wa", headers=_headers(), params=params, timeout=TIMEOUT))
