FROM python:3.12-slim-bookworm

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY config /app/config
COPY src /app/src
COPY bin/ /usr/local/bin/

RUN chmod +x /usr/local/bin/status /usr/local/bin/retry \
    /usr/local/bin/regenerate /usr/local/bin/import \
    /usr/local/bin/migrate-local-api /usr/local/bin/delete \
    /usr/local/bin/covers /usr/local/bin/retry-cover

ENV PYTHONPATH=/app/src \
    PYTHONUNBUFFERED=1 \
    DATA_DIR=/data \
    MEDIA_DIR=/media \
    CONFIG_DIR=/app/config

CMD ["python", "-m", "pipeline", "serve"]
