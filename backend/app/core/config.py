from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    MONGODB_URI: str
    JWT_SECRET: str
    JWT_EXPIRE_HOURS: int = 24

    # Look up the email domain's mail servers at sign-up / email change, so a
    # typo like "gmail.con" is caught before a code is sent. Tests turn it off.
    EMAIL_DNS_CHECK: bool = True

    BREVO_API_KEY: str = ""
    FROM_EMAIL: str = ""
    FROM_NAME: str = "Rajlaxmi Agency"

    # WhatsApp through MSG91 (services/whatsapp.py). Authkey: MSG91 > profile
    # menu > Authkey. The number is the one connected in MSG91 > WhatsApp,
    # with or without 91 in front. Empty = WhatsApp sending is off.
    MSG91_AUTHKEY: str = ""
    MSG91_WHATSAPP_NUMBER: str = ""
    # Approved Marathi template for the inverter photo link: {{1}} name, {{2}} link.
    INVERTER_PHOTO_TEMPLATE: str = "inverter_photo_request"

    FRONTEND_URL: str = "http://localhost:5173"

    # How many X-Forwarded-For entries, counted from the right, were added after
    # the visitor's. The browser calls Render directly; Render's side appends its
    # Cloudflare edge and its internal load balancer, e.g. "visitor, edge, lb".
    # Failed /api/auth requests log ip= and xff=, so check one in Render's logs
    # and override with the TRUSTED_PROXY_HOPS env var if it differs.
    TRUSTED_PROXY_HOPS: int = 2

    @property
    def allowed_origins(self) -> list[str]:
        origins = ["http://localhost:5173", "http://localhost:4173"]
        if self.FRONTEND_URL not in origins:
            origins.append(self.FRONTEND_URL)
        return origins

    R2_ACCOUNT_ID: str = ""
    R2_ACCESS_KEY_ID: str = ""
    R2_SECRET_ACCESS_KEY: str = ""
    R2_BUCKET_NAME: str = "solar-docs"
    R2_PUBLIC_URL: str = ""

    # When true, the signing review page redirects each (non-merged) document to
    # a short-lived presigned R2 URL so the browser downloads it straight from R2
    # instead of streaming through the backend. Requires R2 bucket CORS to allow
    # the frontend origin (see backend/scripts/configure_r2_cors.py). Off by
    # default so the code can deploy before CORS is configured, then be flipped.
    R2_PRESIGNED_REVIEW: bool = False

    DOWNLOAD_WINDOW_DAYS: int = 3

    # The signing link asks for a 6-digit code emailed to the customer before
    # they can sign. true = OTP on; false (default for now) = the link opens
    # straight away (no code, no email needed; the link itself is the only
    # check). Signings made with it off are marked otp_skipped. Restart to apply.
    SIGNING_OTP_REQUIRED: bool = False

    # Secret the scheduler sends (X-Digest-Key) to trigger the super admin's
    # daily digest email (routers/digest.py). 32+ random characters; empty = off.
    DIGEST_KEY: str = ""

    # "pdf" (default): fill the prebuilt PDF templates in DOCS/pdf/ directly
    # (fast, no LibreOffice). Every document must have an up-to-date template;
    # a missing or stale one fails the generation (never a silent DOCX
    # fallback: the Docker image has no LibreOffice). "docx": the old DOCX +
    # LibreOffice pipeline, kept in the code but needing LibreOffice installed.
    DOCGEN_ENGINE: str = "pdf"

    # Document generations allowed to run at once; the rest wait their turn.
    # Render's free plan has ~0.1 CPU, so running more at once doesn't finish
    # them sooner; 2 lets one start while another is uploading.
    DOCGEN_MAX_PARALLEL: int = 2


settings = Settings()

if len(settings.JWT_SECRET) < 32:
    print(
        "WARNING: JWT_SECRET is shorter than 32 characters. Anyone who guesses it "
        "can forge logins. Generate one with: python -c \"import secrets; print(secrets.token_urlsafe(48))\""
    )
