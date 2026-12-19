FROM node:20-alpine

WORKDIR /app
COPY server.js ./

ENV NODE_ENV=production
ENV PORT=4001

USER node
EXPOSE 4001

HEALTHCHECK --interval=10s --timeout=3s --start-period=3s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4001/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
