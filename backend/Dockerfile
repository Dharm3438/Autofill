FROM python:3.11-slim

# No LibreOffice and no system fonts: documents are filled straight into the
# prebuilt PDF templates in DOCS/pdf/ (DOCGEN_ENGINE=pdf), whose fonts ship in
# DOCS/pdf/fonts/. PyMuPDF, Pillow and bcrypt install as self-contained wheels.
#
# To bring the old DOCX + LibreOffice pipeline back, add this before WORKDIR
# and set DOCGEN_ENGINE=docx on Render:
#   RUN apt-get update && apt-get install -y --no-install-recommends \
#       libreoffice fonts-liberation fonts-crosextra-carlito \
#       fonts-crosextra-caladea fonts-indic \
#       && fc-cache -f && apt-get clean && rm -rf /var/lib/apt/lists/*

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

EXPOSE 8000

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
