FROM node:22-alpine AS youtube
RUN apk add --no-cache ffmpeg python3 py3-pip && \
    python3 -m venv /opt/youtube && \
    /opt/youtube/bin/pip install --no-cache-dir 'yt-dlp[default]'
ENV PATH="/opt/youtube/bin:${PATH}"
USER node

FROM youtube AS app
USER root
ENV YOUTUBE_RUNTIME=internal
WORKDIR /app
COPY --chown=node:node package.json server.mjs watchlist.mjs ponies.mjs youtube.mjs youtube-formats.mjs yani.mjs libria.mjs ice-config.mjs video-streams.mjs video-library.mjs library-control.mjs playback.mjs growing-file.mjs live-source.mjs local-source-control.mjs stream-local.mjs ./
COPY --chown=node:node public ./public
RUN mkdir /app/.data && chown node:node /app/.data
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
