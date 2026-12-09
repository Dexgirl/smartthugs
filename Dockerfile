# SmartThugs: agent + API + website in one container.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
# wallets.json (your smart wallet list, made by the tracker) is copied if it is there
COPY tsconfig.json start-all.sh wallets.jso[n] ./
COPY src ./src
COPY web ./web
ENV DASHBOARD_HOST=0.0.0.0 \
    DASHBOARD_PORT=3000 \
    API_URL=http://127.0.0.1:8787
EXPOSE 3000
CMD ["sh", "start-all.sh"]
