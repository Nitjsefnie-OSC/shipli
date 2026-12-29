# per Prüfsumme wie alles von aussen: ein Tag kann jemand nachträglich austauschen
FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS build
WORKDIR /app
COPY package.json package-lock.json ./
# ohne Install-Skripte wie in test.yml: ein Paket soll beim Bauen nichts ausführen
RUN npm ci --ignore-scripts
COPY . .
RUN npx next build

FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
# npm braucht zur Laufzeit niemand, seine Pakete bringen aber Sicherheitslücken mit
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# Schema beim Start einspielen (CREATE/ALTER ... IF NOT EXISTS, also wiederholbar)
COPY --from=build /app/db ./db
COPY --from=build /app/scripts/db-init.ts ./scripts/db-init.ts
COPY --from=build /app/src/db.ts ./src/db.ts
# Werte in der Datenbank verschlüsseln, nach dem Ausrollen (infra/rollout.sh)
COPY --from=build /app/scripts/seal.ts ./scripts/seal.ts
COPY --from=build /app/src/crypt.ts ./src/crypt.ts
# zot-sync läuft mit demselben Image als eigener Pod (deploy/shipli.yaml)
COPY --from=build /app/scripts/zot-sync.ts ./scripts/zot-sync.ts
COPY --from=build /app/src/zot-sync.ts /app/src/zot-config.json ./src/
# Backup-Wächter, ebenso (CronJob backup-waechter)
COPY --from=build /app/scripts/backup-check.ts ./scripts/backup-check.ts
COPY --from=build /app/src/backup-check.ts ./src/backup-check.ts
COPY --from=build /app/node_modules/bcryptjs ./node_modules/bcryptjs
# steht in der Fusszeile (src/version.ts); am Schluss, damit eine neue Version keine Schicht davor neu baut
ARG SHIPLI_BUILD= SHIPLI_BUILD_REPO=
ENV SHIPLI_BUILD=$SHIPLI_BUILD SHIPLI_BUILD_REPO=$SHIPLI_BUILD_REPO
USER node
EXPOSE 3000
CMD ["sh", "-c", "node scripts/db-init.ts && exec node server.js"]
