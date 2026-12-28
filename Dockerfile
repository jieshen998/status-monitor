FROM node:22-alpine

WORKDIR /app
COPY app.js ./

ENV NODE_ENV=production
# DeployVera 通过 PORT 环境变量指定端口；本地默认 3000
EXPOSE 3000

USER node
CMD ["node", "app.js"]
