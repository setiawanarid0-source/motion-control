# Exercise the production install on the exact production base. No GPU, model or job data.
FROM pytorch/pytorch:2.9.1-cuda13.0-cudnn9-runtime@sha256:60f22fb80755fd0b470fb47928dbd55816aa9f847edd95cf43c93253507a9ddf
WORKDIR /build
COPY worker.py compact_nodes.py motion_nodes.py runtime/prepare.py runtime/check_photo.py runtime/deps.json relay/H3-Character-Swap-Relay-V2.api.json ./
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_CACHE_DIR=1
COPY runtime/check_openjutsu.py ./
COPY openjutsu/ ./openjutsu/
RUN python -u prepare.py && python -u check_openjutsu.py
