FROM node:22-alpine AS base
WORKDIR /app
ENV DATABASE_URL=postgresql://pariksha:pariksha@postgres:5432/parikshahub?schema=public
ENV EXAM_DATABASE_URL=postgresql://pariksha:pariksha@postgres:5432/parikshahub_exam?schema=public
ENV ELIGIBILITY_DATABASE_URL=postgresql://pariksha:pariksha@postgres:5432/parikshahub_eligibility?schema=public
COPY package.json package-lock.json ./
COPY apps ./apps
COPY services ./services
COPY workers ./workers
COPY packages ./packages
COPY scripts ./scripts
COPY docs ./docs
COPY infra ./infra
RUN npm ci
RUN npm run db:generate --workspaces --if-present
RUN npm run build --workspaces --if-present

FROM nginx:1.27-alpine AS web
COPY --from=base /app/apps/web/dist /usr/share/nginx/html
COPY infra/nginx/default.conf /etc/nginx/conf.d/default.conf
EXPOSE 80

FROM base AS runtime
ENV NODE_ENV=development
CMD ["npm", "run", "dev:candidate"]

