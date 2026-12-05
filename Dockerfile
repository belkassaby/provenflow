# The ProvenFlow editor and its API as a team server (docs/desktop.md, "Hosting the editor for a team").
# It listens on 0.0.0.0:3000 and refuses to start without OpenID Connect sign-in (PROVENFLOW_OIDC_*),
# so run it behind an https reverse proxy:
#
#   docker build -t provenflow .
#   docker run -p 3000:3000 --env-file provenflow.env provenflow
#
# nuXmv is licensed separately and not in the image: mount it and set NUXMV_PATH (without it, the
# explicit-state checker is used). The base image is pinned by digest; update both lines together.

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build
WORKDIR /src
COPY . .
RUN npm ci --ignore-scripts \
    && npm run build \
    && npm prune --omit=dev --ignore-scripts

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /opt/provenflow
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
# The packages as npm would publish them: out/, and the grammars, Semgrep rules and sources they read.
COPY --from=build /src/packages/language packages/language
COPY --from=build /src/packages/extract packages/extract
COPY --from=build /src/packages/server packages/server
COPY --from=build /src/packages/app/dist/app/browser packages/app/dist/app/browser
# Not root: the server runs analysers on uploaded code.
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD ["node", "-e", "fetch('http://127.0.0.1:3000/').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "packages/server/out/main.js"]
