FROM node:24-bookworm-slim AS js
FROM python:3.13-slim-bookworm
COPY --from=js /usr/local/bin/node /usr/local/bin/node
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates libatomic1 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY main.py sources.py worker.py index.html style.css app.js ./
USER 10001
RUN node --version && python -c "import yt_dlp,yt_dlp_ejs" && ffmpeg -version
CMD ["python","main.py"]
