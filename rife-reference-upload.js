import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import express from 'express';
import {canSubmitMachineMode} from './runninghub-instance.js';

const PART_BYTES = 1024 * 1024;
const IDLE_MS = 60 * 60 * 1000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const VIDEO_TYPES = {'.mp4':'video/mp4', '.mov':'video/quicktime', '.webm':'video/webm', '.mkv':'video/x-matroska'};

export function createRifeReferenceUpload({getDeviceId, queue, maxBytes, storageReady}) {
  const router = express.Router();
  const uploads = new Map();
  const root = path.join(os.tmpdir(), 'vanta-rife-uploads');
  const rawPart = express.raw({limit:PART_BYTES, inflate:false});

  function owned(jobId, deviceId) {
    const upload = uploads.get(jobId);
    return upload?.deviceId === deviceId ? upload : null;
  }

  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    req.uploadDeviceId = getDeviceId(req);
    if (!req.uploadDeviceId) return res.status(400).json({error:'Sesi perangkat tidak tersedia. Muat ulang halaman.'});
    next();
  });
  router.param('jobId', (_req, res, next, id) => {
    if (!UUID.test(id)) return res.status(400).json({error:'ID upload tidak valid.'});
    next();
  });

  router.put('/:jobId', (req, res) => {
    const {jobId} = req.params;
    const deviceId = req.uploadDeviceId;
    const job = queue.owned(jobId, deviceId);
    if (job) return res.status(202).json(job);

    const {name, size, type, mode, accountId = 'auto'} = req.body || {};
    if (!Number.isSafeInteger(size) || size <= 0) return res.status(400).json({error:'Pilih video sumber yang berisi data.'});
    if (size > maxBytes) return res.status(413).json({error:'Ukuran video maksimal 100 MB.'});
    if (!canSubmitMachineMode(mode)) return res.status(400).json({error:'Pilih mesin RunningHub Standard atau Plus.'});
    if (typeof accountId !== 'string' || !accountId)
      return res.status(400).json({error:'Pilihan akun RunningHub tidak valid.'});
    const originalname = typeof name === 'string' ? path.basename(name).slice(-255) : '';
    const mime = typeof type === 'string' ? type.toLowerCase() : '';
    const mimetype = !mime || mime === 'application/octet-stream' ? VIDEO_TYPES[path.extname(originalname).toLowerCase()] : mime;
    if (!originalname || !Object.values(VIDEO_TYPES).includes(mimetype))
      return res.status(415).json({error:'Format video tidak didukung. Pilih MP4, MOV, WebM, atau MKV.'});

    const existing = uploads.get(jobId);
    if (existing) {
      if (existing.deviceId !== deviceId) return res.status(404).json({error:'Unggahan tidak ditemukan.'});
      if (size !== existing.video.size || originalname !== existing.video.originalname || mimetype !== existing.video.mimetype ||
          mode !== existing.body.mode || accountId !== existing.body.accountId)
        return res.status(409).json({error:'Video atau pengaturan unggahan berubah. Mulai unggahan baru.'});
      existing.touchedAt = Date.now();
      return res.json({partBytes:PART_BYTES, receivedBytes:existing.receivedBytes});
    }
    uploads.set(jobId, {deviceId, body:{workflow:'rife60', mode, accountId},
      video:{originalname, mimetype, size, path:path.join(root, crypto.randomUUID())},
      receivedBytes:0, touchedAt:Date.now()});
    res.json({partBytes:PART_BYTES, receivedBytes:0});
  });

  router.put('/:jobId/parts/:offset', rawPart, async (req, res) => {
    const upload = owned(req.params.jobId, req.uploadDeviceId);
    if (!upload) return res.status(404).json({error:'Sesi unggahan terputus. Unggah kembali videonya.'});
    const offset = Number(req.params.offset);
    if (!/^\d+$/.test(req.params.offset) || offset % PART_BYTES !== 0 || offset >= upload.video.size ||
        !Buffer.isBuffer(req.body) || req.body.length !== Math.min(PART_BYTES, upload.video.size - offset))
      return res.status(400).json({error:'Potongan video tidak lengkap atau posisinya tidak valid.'});
    upload.touchedAt = Date.now();
    if (offset < upload.receivedBytes) return res.json({receivedBytes:upload.receivedBytes});
    if (offset !== upload.receivedBytes) return res.status(409).json({error:'Potongan video dikirim di luar urutan.'});
    if (upload.writing) return res.status(409).json({code:'RIFE_PART_BUSY', error:'Potongan video sedang disimpan.'});

    upload.writing = true;
    try {
      await fs.promises.mkdir(root, {recursive:true, mode:0o700});
      // A repeated write goes to the same offset, even after a partial disk write.
      await pipeline([req.body], fs.createWriteStream(upload.video.path, {flags:offset === 0 ? 'w' : 'r+', start:offset, mode:0o600}));
      upload.receivedBytes += req.body.length;
      res.json({receivedBytes:upload.receivedBytes});
    } catch (error) {
      console.warn('RIFE video part storage failed', error.code || error.name);
      return res.status(503).json({error:'Penyimpanan server belum dapat menyimpan potongan video.'});
    } finally {
      upload.writing = false;
    }
  });

  router.post('/:jobId/complete', async (req, res) => {
    const {jobId} = req.params;
    const deviceId = req.uploadDeviceId;
    const job = queue.owned(jobId, deviceId);
    if (job) return res.status(202).json(job);
    const upload = owned(jobId, deviceId);
    if (!upload) return res.status(404).json({error:'Sesi unggahan terputus. Unggah kembali videonya.'});
    if (upload.receivedBytes !== upload.video.size)
      return res.status(409).json({error:'Video belum lengkap. Unggah kembali videonya.'});
    if (!storageReady()) return res.status(503).json({error:'Penyimpanan media belum siap. Task belum dikirim ke RunningHub.'});

    upload.touchedAt = Date.now();
    // Simultaneous completion requests share one durable queue write.
    upload.completion ??= queue.stage({jobId, deviceId, body:upload.body, video:upload.video})
      .then(staged => {
        uploads.delete(jobId);
        void fs.promises.rm(upload.video.path, {force:true}).catch(() => {});
        return staged;
      });
    try {
      res.status(202).json(await upload.completion);
    } catch (error) {
      upload.completion = null;
      console.warn('RIFE reference staging failed', jobId, error.code || error.name);
      res.status(503).json({error:'Server belum dapat menyimpan video. Task belum dikirim ke RunningHub.'});
    }
  });

  router.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const tooLarge = error.type === 'entity.too.large';
    res.status(tooLarge ? 413 : 400).json({error:tooLarge ? 'Potongan video melebihi batas ukuran.' : 'Pengiriman potongan video terputus.'});
  });

  function pendingJob(jobId, deviceId) {
    if (!owned(jobId, deviceId)?.completion) return null;
    return {jobId, workflow:'rife60', stage:'saving_upload'};
  }

  async function prune() {
    const cutoff = Date.now() - IDLE_MS;
    for (const [id, upload] of uploads) {
      if (upload.touchedAt < cutoff && !upload.writing && !upload.completion) uploads.delete(id);
    }
    const files = await fs.promises.readdir(root, {withFileTypes:true}).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const activePaths = new Set([...uploads.values()].map(upload => upload.video.path));
    for (const file of files) {
      if (!file.isFile() || !UUID.test(file.name)) continue;
      const filename = path.join(root, file.name);
      if (activePaths.has(filename)) continue;
      const info = await fs.promises.stat(filename).catch(() => null);
      if (info && info.mtimeMs < cutoff) await fs.promises.rm(filename, {force:true});
    }
  }

  return {router, pendingJob, prune};
}
