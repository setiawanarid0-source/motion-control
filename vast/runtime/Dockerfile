# Exercise the production install on the exact production base. No GPU, model or job data.
FROM pytorch/pytorch:2.9.1-cuda13.0-cudnn9-runtime@sha256:60f22fb80755fd0b470fb47928dbd55816aa9f847edd95cf43c93253507a9ddf
WORKDIR /build
COPY mdmz_nodes.py mdmz_469.py runtime/check_mdmz.py runtime/check_mdmz_469.py runtime/mdmz-check.json ./
COPY worker.py compact_nodes.py e_visual.py motion_nodes.py workflow_inputs.py workflow_guide.py single_scene.py fl2va_guide.py runtime/prepare.py runtime/check_photo.py runtime/check_fl2va.py runtime/fl2va-check.json runtime/check_akatz_single.py runtime/akatz-single-check.json runtime/check_single.py runtime/single-check.json runtime/e-ports.json runtime/deps.json relay/H3-Character-Swap-Relay-V2.api.json ./
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_CACHE_DIR=1
RUN python -u prepare.py
