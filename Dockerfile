FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
RUN mkdir /data && chown node /data
ENV DB_PATH=/data/tomato.db PORT=3000
USER node
EXPOSE 3000
CMD ["node", "src/server.mjs"]
