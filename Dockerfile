FROM node:22-slim

# Install FFmpeg (with libass + HarfBuzz + FriBidi for crisp Arabic RTL captions) & Arabic fonts
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    curl \
    ca-certificates \
    tar \
    gzip \
    fonts-dejavu-core \
    fonts-freefont-ttf \
    && rm -rf /var/lib/apt/lists/*

# Install latest standalone yt-dlp Linux binary
RUN curl -fSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp \
    && chmod +x /usr/local/bin/yt-dlp

WORKDIR /app

# Install local unlimited Piper Neural AI TTS (Linux x86_64) + Arabic & English neural voice models
RUN mkdir -p /app/bin/piper/models \
    && curl -fSL https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz -o /tmp/piper.tar.gz \
    && tar -xzf /tmp/piper.tar.gz -C /app/bin \
    && rm -f /tmp/piper.tar.gz \
    && chmod +x /app/bin/piper/piper \
    && curl -fSL https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/ar/ar_JO/kareem/medium/ar_JO-kareem-medium.onnx -o /app/bin/piper/models/ar_JO-kareem-medium.onnx \
    && curl -fSL https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/ar/ar_JO/kareem/medium/ar_JO-kareem-medium.onnx.json -o /app/bin/piper/models/ar_JO-kareem-medium.onnx.json \
    && curl -fSL https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/ryan/medium/en_US-ryan-medium.onnx -o /app/bin/piper/models/en_US-ryan-medium.onnx \
    && curl -fSL https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/ryan/medium/en_US-ryan-medium.onnx.json -o /app/bin/piper/models/en_US-ryan-medium.onnx.json \
    && curl -fSL https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx -o /app/bin/piper/models/en_US-lessac-medium.onnx \
    && curl -fSL https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json -o /app/bin/piper/models/en_US-lessac-medium.onnx.json

# Install Node dependencies
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Copy application source & assets
COPY src ./src
COPY public ./public
COPY workspace ./workspace

# Create runtime directories & grant permissions for Hugging Face non-root UID 1000
RUN mkdir -p /app/data/jobs /app/data/uploads/bgm /app/data/voice_previews \
    /app/workspace/raw /app/workspace/audio /app/workspace/bgm /app/workspace/output /app/workspace/images \
    && chown -R 1000:1000 /app \
    && chmod -R 775 /app/data /app/workspace

USER 1000

ENV PORT=7860
ENV CLOUD_MODE=1
EXPOSE 7860

CMD ["node", "src/server.mjs"]
