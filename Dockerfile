# The Playwright image carries the exact Chromium build that the pinned
# playwright package expects. Change both versions together.
FROM mcr.microsoft.com/playwright:v1.61.1-noble

WORKDIR /app

COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund && npx prisma generate

COPY . .
# No secrets are needed: the database client is created on first use. APP_URL is
# baked into the security headers, so rebuild after changing it.
ARG APP_URL=""
# COPY keeps the modes of the checkout, and a strict umask makes those unreadable
# for the user the app runs as. node_modules is left out: npm made it readable,
# and touching it would store all of it in the image a second time.
RUN find /app -mindepth 1 -maxdepth 1 ! -name node_modules -exec chmod -R a+rX {} + \
 && APP_URL="$APP_URL" npm run build

# Run as pwuser with uid and gid 1000, so files in the mounted ./data folder
# belong to the usual first user of the host. The base image gives that uid to
# an unused "ubuntu" account. The app's own files stay owned by root, read-only.
RUN if id ubuntu >/dev/null 2>&1; then userdel -r ubuntu 2>/dev/null || true; fi \
 && (getent group 1000 >/dev/null || groupmod -g 1000 pwuser) \
 && usermod -u 1000 -g 1000 pwuser \
 && mkdir -p /app/data /home/pwuser \
 && chown -R 1000:1000 /app/data /app/.next /home/pwuser

USER pwuser
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3008 DATA_DIR=/app/data
EXPOSE 3008
CMD ["npm", "start"]
