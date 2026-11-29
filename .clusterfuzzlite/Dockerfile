FROM gcr.io/oss-fuzz-base/base-builder:v1@sha256:418fb26ed23f0bd75d002ac0954684ccf2de766d72d3c809ff3f4a5ae2906bfd
COPY . $SRC/envctl
WORKDIR $SRC/envctl
COPY .clusterfuzzlite/build.sh $SRC/
