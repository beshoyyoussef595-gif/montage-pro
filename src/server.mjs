import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fork, spawn } from 'node:child_process';
import express from 'express';
import multer from 'multer';
import QRCode from 'qrcode';
import {
  STUDIO_ROOT,
  UPLOADS_DIR,
  BGM_UPLOAD_DIR,
  BGM_PRESET_DIR,
  JOBS_DIR,
  VOICE_CACHE_DIR,
  RAW_DIR,
  OUTPUT_DIR,
  AUDIO_DIR,
  IMAGES_DIR,
  GALLERY_META_PATH,
  IS_CLOUD,
  ensureDirs,
  getBins,
  loadSettings,
  saveSettings,
  getPublicSettings,
  getLocalLanAddresses,
  listBgmFiles,
} from './config.mjs';
import { testGeminiKey, testAiProvider, reviseVideoPlan, generateImage, GEMINI_VOICES, synthesizeGeminiSpeech } from './gemini.mjs';
import { LOCAL_NEURAL_VOICES, synthesizeLocalPiperSpeech, isLocalPiperAvailable } from './local_tts.mjs';
import { probeMedia, downloadYoutubeSource } from './ffmpeg_engine.mjs';

ensureDirs();

const app = express();
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// CORS for local mobile testing if ever opened cross-origin
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Static PWA files
app.use(express.static(path.join(STUDIO_ROOT, 'public'), { etag: true }));

// Multer disk storage for large phone videos & photos (never buffered in RAM)
const mediaStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    cb(null, UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.bin';
    const safeName = `up_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${ext}`;
    cb(null, safeName);
  },
});

const uploadMedia = multer({
  storage: mediaStorage,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 }, // 2GB max per file
});

const bgmStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdirSync(BGM_UPLOAD_DIR, { recursive: true });
    cb(null, BGM_UPLOAD_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.mp3';
    const base = path.basename(file.originalname || 'bgm', ext).replace(/[^a-zA-Z0-9\u0600-\u06FF_-]+/g, '_').slice(0, 40);
    cb(null, `${base || 'bgm'}_${Date.now()}${ext}`);
  },
});
const uploadBgm = multer({ storage: bgmStorage, limits: { fileSize: 100 * 1024 * 1024 } });

const uploadRefImg = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});

// Active worker processes, standalone YT downloads, tunnel & SSE listeners
const activeWorkers = new Map(); // jobId -> ChildProcess
const sseClients = new Map(); // jobId -> Set<res>
const ytDownloads = new Map(); // dlId -> { id, status, percent, message, file, error }

let tunnelProc = null;
const tunnelState = {
  status: 'offline', // 'offline' | 'connecting' | 'online' | 'error'
  publicUrl: '',
  error: '',
};

function startPublicTunnel(port) {
  if (tunnelProc) {
    try { tunnelProc.kill('SIGTERM'); } catch {}
    tunnelProc = null;
  }
  const localBin = path.join(STUDIO_ROOT, 'bin', 'cloudflared.exe');
  const bin = fs.existsSync(localBin) ? localBin : 'cloudflared';
  tunnelState.status = 'connecting';
  tunnelState.publicUrl = '';
  tunnelState.error = '';

  try {
    const proc = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    tunnelProc = proc;

    const handleChunk = (chunk) => {
      const txt = chunk.toString('utf8');
      const m = txt.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && tunnelState.publicUrl !== m[0]) {
        tunnelState.publicUrl = m[0];
        tunnelState.status = 'online';
        tunnelState.error = '';
        console.log(`  🌐 Mobile 4G/5G (NO Wi-Fi Needed): ${m[0]}`);
        console.log('======================================================\n');
      }
    };

    proc.stdout.on('data', handleChunk);
    proc.stderr.on('data', handleChunk);

    proc.on('error', (err) => {
      tunnelState.status = 'error';
      tunnelState.error = err.message;
    });

    proc.on('exit', () => {
      if (tunnelProc === proc) {
        tunnelProc = null;
        if (tunnelState.status !== 'error') {
          tunnelState.status = 'offline';
        }
      }
    });
  } catch (err) {
    tunnelState.status = 'error';
    tunnelState.error = err.message;
  }
}

process.on('exit', () => {
  if (tunnelProc) {
    try { tunnelProc.kill(); } catch {}
  }
});

function getJobPath(jobId) {
  const cleanId = String(jobId).replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(JOBS_DIR, `${cleanId}.json`);
}

function readJob(jobId) {
  const p = getJobPath(jobId);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function writeJob(job) {
  const p = getJobPath(job.id);
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

function broadcastJobUpdate(job) {
  const listeners = sseClients.get(job.id);
  if (!listeners) return;
  const payload = `data: ${JSON.stringify(job)}\n\n`;
  for (const res of listeners) {
    try {
      res.write(payload);
    } catch {}
  }
}

function listAllJobs() {
  ensureDirs();
  const files = fs.readdirSync(JOBS_DIR).filter((f) => f.endsWith('.json'));
  const jobs = [];
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, f), 'utf8'));
      // If server restarted while a job was marked running, reflect interrupted state
      if (j.status === 'running' && !activeWorkers.has(j.id)) {
        j.status = 'failed';
        j.message = 'توقف السيرفر أثناء التنفيذ. يمكنك إعادة المحاولة.';
      }
      jobs.push(j);
    } catch {}
  }
  jobs.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  return jobs;
}

function spawnWorker(jobId, phase) {
  if (activeWorkers.has(jobId)) {
    throw new Error('هذه المهمة قيد التشغيل حالياً بالفعل.');
  }
  const jobPath = getJobPath(jobId);
  const workerScript = path.join(STUDIO_ROOT, 'src', 'worker.mjs');
  const child = fork(workerScript, ['--job', jobPath, '--phase', phase], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  activeWorkers.set(jobId, child);

  child.on('message', (msg) => {
    if (msg?.type === 'job_update' && msg.job) {
      broadcastJobUpdate(msg.job);
    }
  });

  child.on('exit', () => {
    activeWorkers.delete(jobId);
    const latest = readJob(jobId);
    if (latest) {
      if (latest.status === 'running') {
        latest.status = 'failed';
        latest.message = latest.error || 'توقف محرك المونتاج بشكل غير متوقع.';
        writeJob(latest);
      }
      broadcastJobUpdate(latest);
    }
  });

  return child;
}

// Gallery helpers for AI Images
function readGallery() {
  if (!fs.existsSync(GALLERY_META_PATH)) return [];
  try {
    const arr = JSON.parse(fs.readFileSync(GALLERY_META_PATH, 'utf8'));
    return Array.isArray(arr) ? arr.filter((it) => it.filename && fs.existsSync(path.join(IMAGES_DIR, it.filename))) : [];
  } catch {
    return [];
  }
}

function saveGallery(items) {
  fs.writeFileSync(GALLERY_META_PATH, JSON.stringify(items, null, 2), 'utf8');
}

// ======================= API ROUTES =======================

app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, status: 'healthy' });
});

app.get('/api/info', async (req, res) => {
  const settings = loadSettings();
  const port = Number(process.env.PORT || settings.port || 7860);
  const lanList = getLocalLanAddresses();
  const primaryIp = lanList[0]?.address || '127.0.0.1';
  const lanUrl = `http://${primaryIp}:${port}`;

  // In Cloud / Hugging Face Spaces, automatically use the permanent public HTTPS URL!
  let cloudPublicUrl = '';
  if (IS_CLOUD) {
    const fwdHost = req.headers['x-forwarded-host'] || req.headers.host || '';
    const proto = req.headers['x-forwarded-proto'] || (fwdHost.includes('localhost') ? 'http' : 'https');
    if (fwdHost) cloudPublicUrl = `${proto}://${fwdHost}`;
  }

  const publicUrl = cloudPublicUrl || tunnelState.publicUrl || '';
  const mobileUrl = publicUrl || lanUrl;
  let qrDataUrl = '';
  try {
    qrDataUrl = await QRCode.toDataURL(mobileUrl, {
      width: 240,
      margin: 1,
      color: { dark: '#0b0f19', light: '#ffffff' },
    });
  } catch {}
  const bins = getBins();
  res.json({
    ok: true,
    isCloud: IS_CLOUD,
    port,
    mobileUrl,
    publicUrl,
    lanUrl: IS_CLOUD ? publicUrl : lanUrl,
    tunnelStatus: IS_CLOUD ? 'online' : tunnelState.status,
    tunnelError: tunnelState.error,
    lanAddresses: lanList.map((x) => ({ name: x.name, url: `http://${x.address}:${port}` })),
    qrDataUrl,
    tools: {
      ffmpeg: fs.existsSync(bins.ffmpeg) || bins.ffmpeg === 'ffmpeg',
      ytDlp: fs.existsSync(bins.ytDlp) || bins.ytDlp === 'yt-dlp',
    },
    settings: getPublicSettings(),
  });
});

app.post('/api/tunnel/restart', (req, res) => {
  if (IS_CLOUD) {
    return res.json({ ok: true, tunnelStatus: 'online' });
  }
  const settings = loadSettings();
  const port = Number(process.env.PORT || settings.port || 7860);
  startPublicTunnel(port);
  res.json({ ok: true, tunnelStatus: tunnelState.status });
});

app.get('/api/settings', (req, res) => {
  res.json({ ok: true, settings: getPublicSettings() });
});

app.post('/api/settings', (req, res) => {
  const body = req.body || {};
  const patch = { ...body };
  for (const secretField of ['geminiApiKey', 'groqApiKey', 'openrouterApiKey']) {
    if (typeof patch[secretField] === 'string' && patch[secretField].includes('••••')) {
      delete patch[secretField];
    }
  }
  saveSettings(patch);
  res.json({ ok: true, settings: getPublicSettings() });
});

app.post('/api/settings/test-ai', async (req, res) => {
  const current = loadSettings();
  const b = req.body || {};
  const pickSecret = (val, saved) => (val && !String(val).includes('••••') ? String(val) : saved);
  const result = await testAiProvider({
    provider: b.aiProvider || current.aiProvider || 'free',
    geminiApiKey: pickSecret(b.geminiApiKey, current.geminiApiKey),
    geminiTextModel: b.geminiTextModel || current.geminiTextModel,
    groqApiKey: pickSecret(b.groqApiKey, current.groqApiKey),
    groqModel: b.groqModel || current.groqModel,
    openrouterApiKey: pickSecret(b.openrouterApiKey, current.openrouterApiKey),
    openrouterModel: b.openrouterModel || current.openrouterModel,
  });
  res.json(result);
});

app.post('/api/settings/test-gemini', async (req, res) => {
  const current = loadSettings();
  const inputKey = req.body?.apiKey;
  const key = inputKey && !inputKey.includes('••••') ? inputKey : current.geminiApiKey;
  const model = req.body?.model || current.geminiTextModel;
  const result = await testGeminiKey(key, model);
  res.json(result);
});

app.get('/api/voices', (req, res) => {
  const autoLocal = {
    id: 'local:auto',
    name: '⚡ تلقائي محلي مجاني بلا حدود (موصى به — لا يستهلك باقة Gemini!)',
    gender: 'عربي + English',
    desc: 'يختار كريم للعربي و Ryan للإنجليزي تلقائياً بدون حدود',
    provider: 'local',
  };
  const localList = isLocalPiperAvailable() ? [autoLocal, ...LOCAL_NEURAL_VOICES] : [];
  const geminiList = GEMINI_VOICES.map((v) => ({ ...v, name: `${v.name} (Gemini — قد يستهلك الباقة)`, provider: 'gemini' }));
  res.json({ ok: true, voices: [...localList, ...geminiList] });
});

app.post('/api/voices/preview', async (req, res) => {
  try {
    const current = loadSettings();
    const inputKey = req.body?.apiKey;
    const apiKey = inputKey && !String(inputKey).includes('••••') ? String(inputKey) : current.geminiApiKey;
    const voiceName = String(req.body?.voiceName || current.geminiVoiceName || 'local:auto');
    const lang = req.body?.language === 'en' ? 'en' : 'ar';

    const safeVoice = voiceName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'local_auto';
    const cacheFile = path.join(VOICE_CACHE_DIR, `preview_${safeVoice}_${lang}.wav`);
    const sampleText =
      lang === 'en'
        ? 'Welcome to Montage Pro! Ready to create unlimited viral videos with zero quota limits.'
        : 'أهلاً بك في مونتاج برو! جاهز نصنع فيديوهات احترافية بلا حدود وبدون انتهاء الباقة.';

    if (!fs.existsSync(cacheFile) || fs.statSync(cacheFile).size < 2000) {
      if (voiceName.startsWith('local:')) {
        await synthesizeLocalPiperSpeech({
          voiceId: voiceName,
          text: sampleText,
          language: lang,
          outPath: cacheFile,
        });
      } else {
        if (!apiKey) {
          return res.status(400).json({ ok: false, error: 'أضف مفتاح Gemini API أولاً أو اختر الصوت المحلي المجاني' });
        }
        try {
          await synthesizeGeminiSpeech({
            apiKey,
            ttsModel: current.geminiTtsModel,
            voiceName,
            text: sampleText,
            language: lang,
            stylePreset: 'viral',
            outPath: cacheFile,
          });
        } catch (err) {
          if (isLocalPiperAvailable()) {
            await synthesizeLocalPiperSpeech({ voiceId: 'local:auto', text: sampleText, language: lang, outPath: cacheFile });
          } else {
            throw err;
          }
        }
      }
    }

    res.json({ ok: true, audioUrl: `/api/voices/preview-file/${encodeURIComponent(path.basename(cacheFile))}` });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/voices/preview-file/:filename', (req, res) => {
  const safe = path.basename(req.params.filename);
  const full = path.join(VOICE_CACHE_DIR, safe);
  if (!fs.existsSync(full)) return res.sendStatus(404);
  res.sendFile(full);
});

app.get('/api/bgm', (req, res) => {
  res.json({ ok: true, items: listBgmFiles() });
});

app.post('/api/bgm/upload', uploadBgm.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: 'لم يتم اختيار ملف موسيقى' });
  res.json({
    ok: true,
    item: {
      id: `uploaded:${req.file.filename}`,
      name: (req.file.originalname || req.file.filename).replace(/\.[^.]+$/, ''),
      filename: req.file.filename,
      path: req.file.path,
      source: 'uploaded',
      size: req.file.size,
    },
  });
});

app.get('/api/bgm/stream/:source/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const dir = req.params.source === 'uploaded' ? BGM_UPLOAD_DIR : BGM_PRESET_DIR;
  const fullPath = path.join(dir, safeName);
  if (!fs.existsSync(fullPath)) return res.sendStatus(404);
  res.sendFile(fullPath);
});

app.post('/api/youtube/download', (req, res) => {
  const youtubeUrl = String(req.body?.youtubeUrl || '').trim();
  if (!youtubeUrl) {
    return res.status(400).json({ ok: false, error: 'أدخل رابط فيديو اليوتيوب أولاً.' });
  }
  const dlId = `ytdl_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
  const stateObj = {
    id: dlId,
    youtubeUrl,
    status: 'running',
    percent: 2,
    message: 'جاري الاتصال بيوتيوب وتحميل الفيديو الأصلي...',
    file: null,
    error: null,
  };
  ytDownloads.set(dlId, stateObj);

  downloadYoutubeSource({
    youtubeUrl,
    jobId: dlId,
    outDir: RAW_DIR,
    onProgress: (p) => {
      stateObj.percent = typeof p.rawPercent === 'number' ? p.rawPercent : stateObj.percent;
      stateObj.message = p.message || stateObj.message;
    },
  })
    .then((src) => {
      const stat = fs.existsSync(src.path) ? fs.statSync(src.path) : { size: 0 };
      stateObj.status = 'completed';
      stateObj.percent = 100;
      stateObj.message = 'تم تحميل الفيديو الأصلي بنجاح!';
      stateObj.file = {
        id: path.basename(src.path),
        path: src.path,
        filename: path.basename(src.path),
        originalName: src.title ? `${src.title}.mp4` : path.basename(src.path),
        title: src.title || '',
        uploader: src.uploader || '',
        type: 'video',
        duration: Number((src.duration || 0).toFixed(1)),
        width: src.width,
        height: src.height,
        size: stat.size,
        downloadUrl: `/api/media/raw/${encodeURIComponent(path.basename(src.path))}?download=1`,
        streamUrl: `/api/media/raw/${encodeURIComponent(path.basename(src.path))}`,
      };
    })
    .catch((err) => {
      stateObj.status = 'failed';
      stateObj.error = err.message || 'فشل تحميل الفيديو من اليوتيوب';
      stateObj.message = stateObj.error;
    });

  res.json({ ok: true, download: stateObj });
});

app.get('/api/youtube/download/:dlId', (req, res) => {
  const item = ytDownloads.get(req.params.dlId);
  if (!item) return res.status(404).json({ ok: false, error: 'عملية التحميل غير موجودة' });
  res.json({ ok: true, download: item });
});

app.get('/api/media/raw/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const fullPath = path.join(RAW_DIR, safeName);
  if (!fs.existsSync(fullPath)) return res.sendStatus(404);

  const stat = fs.statSync(fullPath);
  const fileSize = stat.size;
  if (req.query.download === '1') {
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', fileSize);
    return fs.createReadStream(fullPath).pipe(res);
  }
  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : Math.min(start + 4 * 1024 * 1024, fileSize - 1);
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': 'video/mp4',
    });
    fs.createReadStream(fullPath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'Content-Length': fileSize, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' });
    fs.createReadStream(fullPath).pipe(res);
  }
});

app.post('/api/uploads/media', uploadMedia.array('files', 30), async (req, res) => {
  try {
    const files = req.files || [];
    if (files.length === 0) {
      return res.status(400).json({ ok: false, error: 'لم يتم رفع أي ملفات' });
    }
    const items = [];
    for (const f of files) {
      const info = await probeMedia(f.path);
      items.push({
        id: path.basename(f.path),
        path: f.path,
        originalName: f.originalname,
        type: info.is_image ? 'image' : 'video',
        duration: Number((info.duration || 0).toFixed(1)),
        width: info.width,
        height: info.height,
        size: f.size,
      });
    }
    res.json({ ok: true, files: items });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ================= VIDEO JOBS =================

app.get('/api/jobs', (req, res) => {
  const jobs = listAllJobs();
  // Also list legacy finished videos in 04_Final_Output not yet tracked in mobile_studio jobs
  const trackedNames = new Set(jobs.map((j) => j.outputs?.videoFilename).filter(Boolean));
  const legacyVideos = [];
  if (fs.existsSync(OUTPUT_DIR)) {
    for (const f of fs.readdirSync(OUTPUT_DIR)) {
      if (!f.endsWith('.mp4') || trackedNames.has(f)) continue;
      const full = path.join(OUTPUT_DIR, f);
      const st = fs.statSync(full);
      if (st.isFile() && st.size > 10000) {
        legacyVideos.push({
          filename: f,
          size: st.size,
          modifiedAt: st.mtime.toISOString(),
        });
      }
    }
  }
  legacyVideos.sort((a, b) => new Date(b.modifiedAt) - new Date(a.modifiedAt));
  res.json({ ok: true, jobs, legacyVideos: legacyVideos.slice(0, 20) });
});

app.post('/api/jobs', (req, res) => {
  try {
    const body = req.body || {};
    const settings = loadSettings();
    const hasYt = Boolean(body.youtubeUrl && String(body.youtubeUrl).trim());
    const hasUploads = Array.isArray(body.uploadedFiles) && body.uploadedFiles.length > 0;
    const hasTopic = Boolean(body.topic && String(body.topic).trim());

    if (!hasYt && !hasUploads && !hasTopic) {
      return res.status(400).json({
        ok: false,
        error: 'أدخل رابط يوتيوب أو ارفع فيديو/صور من الموبايل أو اكتب فكرة الفيديو أولاً.',
      });
    }

    const mode = body.runMode === 'review' ? 'plan' : 'full';

    const now = new Date();
    const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const jobId = `vid_${stamp}_${crypto.randomBytes(2).toString('hex')}`;

    const job = {
      id: jobId,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      status: 'queued',
      step: 'starting',
      percent: 2,
      message: 'تم استلام المشروع وجاري بدء التجهيز...',
      config: {
        youtubeUrl: String(body.youtubeUrl || '').trim(),
        uploadedFiles: Array.isArray(body.uploadedFiles) ? body.uploadedFiles : [],
        topic: String(body.topic || '').trim(),
        instructions: String(body.instructions || '').trim(),
        stylePreset: body.stylePreset || 'viral',
        language: body.language || settings.defaultLanguage || 'ar',
        targetFormat: body.targetFormat === 'short' ? 'short' : 'long',
        targetMinutes: Math.max(0.5, Math.min(20, Number(body.targetMinutes) || 3)),
        maxClipSeconds: Math.max(2, Math.min(12, Number(body.maxClipSeconds) || settings.defaultMaxClipSeconds || 6)),
        voiceName: body.voiceName || settings.geminiVoiceName || 'Orus',
        bgmPath: body.bgmPath || '',
        bgmVolumeDb: Number(body.bgmVolumeDb ?? -12),
        enableSfx: body.enableSfx !== false,
        burnCaptions: body.burnCaptions !== false,
        showProgressBar: body.showProgressBar !== false,
        allowOriginalClips: body.allowOriginalClips !== false,
        preferAiImages: Boolean(body.preferAiImages),
        generateThumbnail: body.generateThumbnail !== false,
        brandWatermark: body.brandWatermark !== undefined ? String(body.brandWatermark) : settings.brandWatermark,
      },
      sources: [],
      plan: null,
      outputs: null,
      logs: [{ time: now.toISOString(), step: 'queued', message: 'تم إنشاء المشروع بنجاح' }],
      error: null,
    };

    writeJob(job);
    spawnWorker(jobId, mode);
    res.json({ ok: true, job });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/jobs/:id', (req, res) => {
  const job = readJob(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'المشروع غير موجود' });
  res.json({ ok: true, job });
});

app.get('/api/jobs/:id/events', (req, res) => {
  const jobId = req.params.id;
  const job = readJob(jobId);
  if (!job) return res.status(404).end();

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`data: ${JSON.stringify(job)}\n\n`);

  if (!sseClients.has(jobId)) sseClients.set(jobId, new Set());
  sseClients.get(jobId).add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {}
  }, 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.get(jobId)?.delete(res);
  });
});

app.put('/api/jobs/:id/plan', (req, res) => {
  const job = readJob(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'المشروع غير موجود' });
  if (activeWorkers.has(job.id)) {
    return res.status(400).json({ ok: false, error: 'لا يمكن التعديل أثناء الرندر' });
  }
  const updatedPlan = req.body?.plan;
  if (!updatedPlan || !Array.isArray(updatedPlan.clips)) {
    return res.status(400).json({ ok: false, error: 'خطة المشاهد غير صالحة' });
  }
  job.plan = updatedPlan;
  job.updatedAt = new Date().toISOString();
  writeJob(job);
  res.json({ ok: true, job });
});

app.post('/api/jobs/:id/revise', async (req, res) => {
  try {
    const job = readJob(req.params.id);
    if (!job || !job.plan) return res.status(404).json({ ok: false, error: 'لا توجد خطة للتعديل' });
    const feedback = String(req.body?.feedback || '').trim();
    if (!feedback) return res.status(400).json({ ok: false, error: 'اكتب التعديل المطلوب أولاً' });

    const settings = loadSettings();
    const revised = await reviseVideoPlan({
      provider: settings.aiProvider || 'free',
      apiKey: settings.geminiApiKey,
      groqApiKey: settings.groqApiKey,
      groqModel: settings.groqModel,
      openrouterApiKey: settings.openrouterApiKey,
      openrouterModel: settings.openrouterModel,
      preferredModel: settings.geminiTextModel,
      plan: job.plan,
      feedback,
    });
    job.plan = revised;
    job.updatedAt = new Date().toISOString();
    writeJob(job);
    res.json({ ok: true, job });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/jobs/:id/approve', (req, res) => {
  try {
    const job = readJob(req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: 'المشروع غير موجود' });
    job.status = 'running';
    job.message = 'تم اعتماد السكربت وجاري بدء الصوت والمونتاج...';
    writeJob(job);
    spawnWorker(job.id, 'render');
    res.json({ ok: true, job });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/jobs/:id/cancel', (req, res) => {
  const jobId = req.params.id;
  const child = activeWorkers.get(jobId);
  if (child) {
    try {
      child.kill('SIGTERM');
    } catch {}
    activeWorkers.delete(jobId);
  }
  const job = readJob(jobId);
  if (job) {
    job.status = 'cancelled';
    job.message = 'تم إيقاف المونتاج.';
    writeJob(job);
    broadcastJobUpdate(job);
  }
  res.json({ ok: true, job });
});

app.delete('/api/jobs/:id', (req, res) => {
  const jobId = req.params.id;
  if (activeWorkers.has(jobId)) {
    try {
      activeWorkers.get(jobId).kill('SIGTERM');
    } catch {}
    activeWorkers.delete(jobId);
  }
  const job = readJob(jobId);
  if (job?.outputs?.videoPath && req.query.deleteFiles === '1') {
    try { fs.unlinkSync(job.outputs.videoPath); } catch {}
  }
  const p = getJobPath(jobId);
  if (fs.existsSync(p)) fs.unlinkSync(p);
  res.json({ ok: true });
});

// ================= AI IMAGE & THUMBNAIL STUDIO =================

app.get('/api/images', (req, res) => {
  res.json({ ok: true, images: readGallery() });
});

app.post('/api/images/generate', uploadRefImg.single('referenceImage'), async (req, res) => {
  try {
    const settings = loadSettings();
    const prompt = String(req.body?.prompt || '').trim();
    if (!prompt) {
      return res.status(400).json({ ok: false, error: 'اكتب وصف الصورة أو الصورة المصغرة أولاً.' });
    }

    const aspectRatio = ['16:9', '9:16', '1:1', '4:5', '3:4'].includes(req.body?.aspectRatio)
      ? req.body.aspectRatio
      : '16:9';
    const stylePreset = req.body?.stylePreset || 'thumbnail';
    const enhance = req.body?.enhance !== 'false' && req.body?.enhance !== false;

    const id = `img_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    const outPath = path.join(IMAGES_DIR, `${id}.png`);

    const refBase64 = req.file ? req.file.buffer.toString('base64') : '';
    const refMime = req.file ? req.file.mimetype : '';

    const result = await generateImage({
      provider: settings.aiProvider || 'free',
      apiKey: settings.geminiApiKey,
      groqApiKey: settings.groqApiKey,
      groqModel: settings.groqModel,
      openrouterApiKey: settings.openrouterApiKey,
      openrouterModel: settings.openrouterModel,
      preferredModel: settings.geminiImageModel,
      textModel: settings.geminiTextModel,
      prompt,
      aspectRatio,
      stylePreset,
      enhance,
      referenceImageBase64: refBase64,
      referenceMimeType: refMime,
      outPath,
    });

    const item = {
      id,
      createdAt: new Date().toISOString(),
      prompt,
      finalPrompt: result.finalPrompt,
      stylePreset,
      aspectRatio,
      model: result.model,
      filename: path.basename(result.path),
      fullPath: result.path,
      bytes: result.bytes,
    };

    const gallery = readGallery();
    gallery.unshift(item);
    saveGallery(gallery.slice(0, 120));

    res.json({ ok: true, image: item });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/images/:id', (req, res) => {
  const gallery = readGallery();
  const target = gallery.find((x) => x.id === req.params.id);
  if (target) {
    try { fs.unlinkSync(path.join(IMAGES_DIR, target.filename)); } catch {}
  }
  saveGallery(gallery.filter((x) => x.id !== req.params.id));
  res.json({ ok: true });
});

// ================= MEDIA STREAMING & DOWNLOAD =================

app.get('/api/media/video/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const fullPath = path.join(OUTPUT_DIR, safeName);
  if (!fs.existsSync(fullPath)) return res.sendStatus(404);

  const stat = fs.statSync(fullPath);
  const fileSize = stat.size;

  if (req.query.download === '1') {
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', fileSize);
    return fs.createReadStream(fullPath).pipe(res);
  }

  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : Math.min(start + 4 * 1024 * 1024, fileSize - 1);
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': 'video/mp4',
    });
    fs.createReadStream(fullPath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(fullPath).pipe(res);
  }
});

app.get('/api/media/image/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  let fullPath = path.join(IMAGES_DIR, safeName);
  if (!fs.existsSync(fullPath)) {
    fullPath = path.join(OUTPUT_DIR, safeName);
  }
  if (!fs.existsSync(fullPath)) return res.sendStatus(404);
  if (req.query.download === '1') {
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  }
  res.sendFile(fullPath);
});

app.get('/api/media/srt/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const fullPath = path.join(AUDIO_DIR, safeName);
  if (!fs.existsSync(fullPath)) return res.sendStatus(404);
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  res.sendFile(fullPath);
});

// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(STUDIO_ROOT, 'public', 'index.html'));
});

const settings = loadSettings();
const PORT = Number(process.env.PORT || settings.port || 7860);

app.listen(PORT, '0.0.0.0', () => {
  console.log('\n======================================================');
  console.log('  MontagePro Cloud Studio — 24/7 Mobile Montage Engine');
  console.log('======================================================');
  console.log(`  Listening on 0.0.0.0:${PORT} (Cloud Mode: ${IS_CLOUD})`);
  if (!IS_CLOUD && process.env.DISABLE_INTERNAL_TUNNEL !== '1') {
    console.log('  Starting free HTTPS link for 4G/5G (no Wi-Fi)...');
    startPublicTunnel(PORT);
  }
});
