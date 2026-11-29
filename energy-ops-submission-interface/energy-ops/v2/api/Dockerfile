FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 go build -trimpath -o /out/energy-api ./cmd/api

FROM alpine:3.23
RUN addgroup -S energy && adduser -S -G energy energy
COPY --from=build /out/energy-api /usr/local/bin/energy-api
USER energy
EXPOSE 8090
ENTRYPOINT ["/usr/local/bin/energy-api"]
