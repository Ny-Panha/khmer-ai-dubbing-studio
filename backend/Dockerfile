FROM node:20-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=10000 \
    UV_THREADPOOL_SIZE=4 \
    VOICE_AUTH_REQUIRED=true \
    REMOTE_VOICE_ONLY=true \
    TTS_CONCURRENCY=2 \
    TTS_VOICE_BANK_MIRROR_BOTH=false \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    PYTHON_EXECUTABLE=/opt/venv/bin/python \
    EDGE_TTS_EXECUTABLE=/opt/venv/bin/edge-tts \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates \
       ffmpeg \
       python3 \
       python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/venv/bin/pip install --no-cache-dir "edge-tts>=7.0.0,<8.0.0"

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

RUN mkdir -p /app/uploads/_voice_jobs && chown -R node:node /app

USER node

EXPOSE 10000

CMD ["node", "server.js"]
