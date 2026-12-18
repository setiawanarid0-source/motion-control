FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-opencv python3-numpy python3-pil python3-venv python3-matplotlib python3-cffi libportaudio2 ffmpeg ca-certificates gzip && rm -rf /var/lib/apt/lists/*
# Reuse Debian's OpenCV/numpy. Share the same MediaPipe runtime for the face and E60 body guides.
RUN python3 -m venv --system-site-packages /opt/vanta-face && /opt/vanta-face/bin/pip install --no-cache-dir --no-deps mediapipe==0.10.32 absl-py==2.3.1 flatbuffers==25.12.19 sounddevice==0.5.6 \
    && python3 -c "import urllib.request; urllib.request.urlretrieve('https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task','/opt/vanta-face/face_landmarker.task')" \
    && echo '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff  /opt/vanta-face/face_landmarker.task' | sha256sum --check \
    && /opt/vanta-face/bin/python -c "from mediapipe.tasks.python import vision; detector=vision.FaceLandmarker.create_from_model_path('/opt/vanta-face/face_landmarker.task'); detector.close()"
COPY scripts/rh-e60-torso.py scripts/install-e60-models.py /opt/vanta-face/
RUN /opt/vanta-face/bin/python /opt/vanta-face/install-e60-models.py
COPY scripts/install-fl2va-models.py /opt/vanta-face/
RUN /opt/vanta-face/bin/python /opt/vanta-face/install-fl2va-models.py
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY . .
RUN /opt/vanta-face/bin/python -B scripts/test-fl2va-guide.py /opt/vanta-face
RUN /opt/vanta-face/bin/python -B scripts/test-single-scene.py /opt/vanta-face
RUN gzip -dk camera-engine/camera_motion.py.gz && /usr/bin/python3 -c "import cv2,numpy; from PIL import ImageCms; print('camera-engine',cv2.__version__,'colour-engine',ImageCms.core.littlecms_version)"
ENV PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["npm","start"]
