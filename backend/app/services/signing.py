import secrets
from datetime import datetime, timedelta, timezone
from ..core.config import settings
from .mailer import send_email as _send_email


SIGNING_LINK_HOURS = 72


async def create_signing_token(db, customer_id: str) -> tuple[str, str]:
    """A new signing link for the customer: (token, expires_at ISO)."""
    token = secrets.token_urlsafe(32)
    expires_at = (datetime.now(timezone.utc) + timedelta(hours=SIGNING_LINK_HOURS)).isoformat()

    await db.signing_submissions.insert_one({
        "token": token,
        "customer_id": customer_id,
        "expires_at": expires_at,
        "otp_hash": None,
        "otp_verified": False,
        "submitted": False,
        "created_at": datetime.now(timezone.utc).isoformat(),
    })
    return token, expires_at


def signing_url(token: str) -> str:
    """The customer's signing page. Sent on WhatsApp (see routers/signing.py)."""
    return f"{settings.FRONTEND_URL.rstrip('/')}/signing.html?token={token}"


def send_otp_email(customer: dict, otp: str):
    customer_name = customer.get("CONSUMER_NAME", "Customer")

    html = f"""
    <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
      <div style="background: #1a3a2a; padding: 20px 32px; border-radius: 12px 12px 0 0;">
        <h1 style="color: white; margin: 0; font-size: 20px;">Rajlaxmi Agency</h1>
      </div>
      <div style="background: #f7f7f5; padding: 32px; border: 1px solid #dddbd8; border-top: none; border-radius: 0 0 12px 12px;">
        <p style="color: #0f1117; font-size: 15px;">Dear <strong>{customer_name}</strong>,</p>
        <p style="color: #5a5f72; font-size: 14px; margin-top: 8px;">
          Your one-time verification code is:
        </p>
        <div style="text-align: center; margin: 28px 0;">
          <span style="font-size: 42px; font-weight: 700; letter-spacing: 12px;
                       color: #1a3a2a; font-family: monospace;">
            {otp}
          </span>
        </div>
        <p style="color: #9399aa; font-size: 12px; text-align: center;">
          This code expires in 10 minutes. Do not share it with anyone.
        </p>
      </div>
    </div>
    """

    _send_email(
        to=customer["CONSUMER_EMAIL"],
        subject="Your OTP for Document Signing",
        html=html,
    )
