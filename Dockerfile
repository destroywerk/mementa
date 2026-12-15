FROM python:3.12-slim-bookworm
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libgomp1 && rm -rf /var/lib/apt/lists/*
COPY requirements-speech.txt .
RUN python -m pip install --no-cache-dir -r requirements-speech.txt
COPY archive.py receiver.py speech.py titles.py ./
COPY static ./static
ENTRYPOINT ["python", "-B", "receiver.py", "--folder", "/archive"]
