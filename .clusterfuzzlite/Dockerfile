FROM gcr.io/oss-fuzz-base/base-builder:v1@sha256:f28dcd7a3e9fe32b75fd71efa5e2aadb59869e5b63bad4d38a0c4daf397d52c7
COPY . $SRC/envctl
WORKDIR $SRC/envctl
COPY .clusterfuzzlite/build.sh $SRC/
