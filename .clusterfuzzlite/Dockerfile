FROM gcr.io/oss-fuzz-base/base-builder:v1@sha256:2fb9c9e5323757d0ebc4e4c1a6f8a32207282e699baffb1c993fc7e84af87bc9
COPY . $SRC/envctl
WORKDIR $SRC/envctl
COPY .clusterfuzzlite/build.sh $SRC/
