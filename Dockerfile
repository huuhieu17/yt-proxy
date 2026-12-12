FROM node:22-slim AS dependencies

# Dependency stage: this is reused when only application source changes.
RUN apt-get update \
		&& apt-get install -y --no-install-recommends \
			ca-certificates \
			python3 \
			ffmpeg \
			wget \
		&& ln -sf /usr/bin/python3 /usr/local/bin/python \
		&& rm -rf /var/lib/apt/lists/*

RUN wget https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
		-O /usr/local/bin/yt-dlp \
		&& chmod a+rx /usr/local/bin/yt-dlp \
		&& printf '%s\n' '--js-runtimes node' '--remote-components ejs:github' > /etc/yt-dlp.conf

WORKDIR /app

COPY package*.json ./
RUN npm install --production

FROM dependencies AS app

WORKDIR /app
COPY . .

ENV PORT=7777
ENV YTDLP_BIN=/usr/local/bin/yt-dlp
ENV FFMPEG_BIN=/usr/bin/ffmpeg

EXPOSE 7777

CMD ["node", "index.js"]
