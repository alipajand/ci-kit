# syntax=docker/dockerfile:1
FROM golang:1.22 AS build
WORKDIR /src
COPY go.work ./
COPY libs/common ./libs/common
COPY services/api ./services/api
RUN go build -o /out/api ./services/api

FROM gcr.io/distroless/static-debian12
COPY --from=build /out/api /api
ENTRYPOINT ["/api"]
