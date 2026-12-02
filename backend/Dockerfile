FROM node:24-alpine

# Used to resize YouTube thumbnails - see src/youtube.js.
RUN apk add --no-cache ffmpeg

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .
RUN mkdir -p data uploads

EXPOSE 4000

CMD ["node", "src/index.js"]
