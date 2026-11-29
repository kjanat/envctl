FROM gcr.io/oss-fuzz-base/base-builder:v1@sha256:59e7b4ef11c42c72fb639f2c7f91dde034a3e9a36e6881084fff3ab2076e2288
COPY . $SRC/envctl
WORKDIR $SRC/envctl
COPY .clusterfuzzlite/build.sh $SRC/
