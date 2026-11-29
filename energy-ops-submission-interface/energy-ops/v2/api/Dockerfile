FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 go build -trimpath -o /out/energy-api ./cmd/api

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-rus tesseract-ocr-eng wget \
    && rm -rf /var/lib/apt/lists/* && groupadd --system energy && useradd --system --gid energy energy
COPY --from=build /out/energy-api /usr/local/bin/energy-api
USER energy
EXPOSE 8090
ENTRYPOINT ["/usr/local/bin/energy-api"]
