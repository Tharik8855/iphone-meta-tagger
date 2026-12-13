FROM node:20-bookworm-slim

# ffmpeg = copies the video into a clean file (no re-encoding); perl is needed by exiftool
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg perl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .

ENV PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
