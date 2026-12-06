FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build
# API by default; workers override the command in docker-compose.yml
CMD ["node", "dist/main.js"]
