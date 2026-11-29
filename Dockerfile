FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json ./

# Cài thư viện production + xóa 59 thư mục phiên bản Bedrock (~412MB) nhưng GIỮ LẠI bedrock/common (~145KB) & toàn bộ PC/Java
# -> Giảm ~412MB Docker image mà không lỗi thiếu features.json / protocolVersions.json / bản 26.1 khi chạy bot trên Render!
RUN npm ci --omit=dev --no-audit --no-fund --prefer-offline \
  && node -e "const fs=require('fs'),p=require('path'); \
    const bDir='node_modules/minecraft-data/minecraft-data/data/bedrock'; \
    if (fs.existsSync(bDir)) { \
      for (const d of fs.readdirSync(bDir)) { \
        if (d !== 'common') fs.rmSync(p.join(bDir,d),{recursive:true,force:true}); \
      } \
    }" \
  && node -e "const mf=require('mineflayer'), pf=require('mineflayer-pathfinder'), md=require('minecraft-data'); \
    for (const v of ['1.20.4','1.21.1','1.21.4','26.1']) { \
      const d=md(v); if (!d || !d.blocksByName) throw new Error('Missing mcData '+v); \
    } \
    console.log('Verified mineflayer + pathfinder + minecraft-data OK');" \
  && npm cache clean --force \
  && rm -rf /root/.npm /tmp/*

COPY server.js ./
COPY src ./src
COPY public ./public

RUN mkdir -p /tmp/luckyvn-data /app/data

ENV HOST=0.0.0.0
ENV DATA_DIR=/tmp/luckyvn-data
ENV LOW_MEMORY_MODE=true
ENV NODE_OPTIONS="--max-old-space-size=384"

EXPOSE 10000 3456

CMD ["node", "--expose-gc", "--optimize-for-size", "server.js"]
