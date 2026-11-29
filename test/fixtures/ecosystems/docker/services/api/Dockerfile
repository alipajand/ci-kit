# syntax=docker/dockerfile:1
FROM acme/base:latest AS build
WORKDIR /src
COPY libs/core ./libs/core
COPY services/api/ ./services/api/
RUN --mount=type=cache,target=/root/.cache/go-build \
    go build -o /out/api ./services/api

FROM gcr.io/distroless/static-debian12
COPY --from=build /out/api /api
ENTRYPOINT ["/api"]
