FROM gcr.io/oss-fuzz-base/base-builder:v1@sha256:668f653cc4918e950683f01e2b7d989b7809b708e138e8f3d835bf01939ccca0
COPY . $SRC/envctl
WORKDIR $SRC/envctl
COPY .clusterfuzzlite/build.sh $SRC/
