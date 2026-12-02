# The API and the website, in one container. (Streamlit has its own file: Dockerfile.streamlit.)
#   docker build -t anomaly-auditor .
#   docker run --rm -p 8000:8000 anomaly-auditor        then open http://localhost:8000/
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=8000

WORKDIR /app

# The engine, installed as a normal package together with the API requirements only (no Streamlit, no test tools).
COPY pyproject.toml README.md ./
COPY src ./src
RUN pip install ".[api]"

# The API and the website it serves.
COPY api ./api
COPY web ./web

# Do not run as root inside the container.
RUN useradd --create-home --uid 10001 appuser
USER appuser

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ[\"PORT\"]}/health', timeout=4)"

# ONE worker on purpose: scored files are kept in this process's memory, so a second worker
# would not find the run that the first one created. $PORT lets hosting services choose the port.
CMD ["sh", "-c", "exec uvicorn api.main:app --host 0.0.0.0 --port ${PORT} --workers 1"]
