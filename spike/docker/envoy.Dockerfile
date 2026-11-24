# Spike: Envoy browser build + demo-mode engine in one container (target app only; agent runs on the host for S0).
# Build context: a `git archive` of Envoy (src/Envoy.Engine, src/Envoy.Frontend, src/global.json, tools/demo-console, schemas, VERSION).
FROM node:22-bookworm AS web
WORKDIR /w/src/Envoy.Frontend
COPY src/Envoy.Frontend/package.json src/Envoy.Frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . /w
RUN npm run build

FROM mcr.microsoft.com/dotnet/sdk:10.0 AS engine
WORKDIR /w
COPY . /w
RUN dotnet publish src/Envoy.Engine/Envoy.Engine.Api/Envoy.Engine.Api.csproj -c Release -o /out --nologo

FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=engine /out /app
COPY --from=web /w/src/Envoy.Frontend/dist /web
ENV ASPNETCORE_ENVIRONMENT=Development ENVOY_WEB_DEMO=1 ENVOY_WEB_ROOT=/web \
    XDG_DATA_HOME=/data XDG_CONFIG_HOME=/data/config Urls=http://0.0.0.0:8080 ASPNETCORE_URLS=http://0.0.0.0:8080
EXPOSE 8080
CMD ["sh","-c","rm -rf /data && mkdir -p /data/config && exec dotnet /app/Envoy.Engine.Api.dll"]
