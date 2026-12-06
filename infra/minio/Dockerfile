FROM golang:1.24-alpine AS build

RUN apk add --no-cache build-base git
RUN go install github.com/minio/minio@latest

FROM alpine:3.22
RUN apk add --no-cache ca-certificates \
    && addgroup -S minio \
    && adduser -S -G minio minio
COPY --from=build /go/bin/minio /usr/local/bin/minio
USER minio
WORKDIR /data
ENTRYPOINT ["/usr/local/bin/minio"]
