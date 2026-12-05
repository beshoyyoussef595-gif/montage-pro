import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const STUDIO_ROOT = path.resolve(__dirname, '..');
export const BIN_DIR = path.join(STUDIO_ROOT, 'bin');
export const WORKSPACE_DIR = path.join(STUDIO_ROOT, 'workspace');
export const DATA_DIR = path.join(STUDIO_ROOT, 'data');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
export const BGM_UPLOAD_DIR = path.join(UPLOADS_DIR, 'bgm');
export const BGM_PRESET_DIR = path.join(WORKSPACE_DIR, 'bgm');
export const JOBS_DIR = path.join(DATA_DIR, 'jobs');
export const VOICE_CACHE_DIR = path.join(DATA_DIR, 'voice_previews');
export const RAW_DIR = path.join(WORKSPACE_DIR, 'raw');
export const AUDIO_DIR = path.join(WORKSPACE_DIR, 'audio');
export const OUTPUT_DIR = path.join(WORKSPACE_DIR, 'output');
export const IMAGES_DIR = path.join(WORKSPACE_DIR, 'images');
export const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
export const GALLERY_META_PATH = path.join(DATA_DIR, 'images_gallery.json');

export const IS_CLOUD = Boolean(process.env.SPACE_ID || process.env.CLOUD_MODE === '1' || process.env.PORT === '7860');

export function ensureDirs() {
  for (const d of [
    BIN_DIR,
    WORKSPACE_DIR,
    DATA_DIR,
    UPLOADS_DIR,
    BGM_UPLOAD_DIR,
    BGM_PRESET_DIR,
    JOBS_DIR,
    VOICE_CACHE_DIR,
    RAW_DIR,
    AUDIO_DIR,
    OUTPUT_DIR,
    IMAGES_DIR,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

export function getBins() {
  const isWin = process.platform === 'win32';
  const ext = isWin ? '.exe' : '';
  const localFfmpeg = path.join(BIN_DIR, `ffmpeg${ext}`);
  const localFfprobe = path.join(BIN_DIR, `ffprobe${ext}`);
  const localYtDlp = path.join(BIN_DIR, `yt-dlp${ext}`);

  const ffmpeg = fs.existsSync(localFfmpeg)
    ? localFfmpeg
    : isWin && fs.existsSync('C:\\ffmpeg\\bin\\ffmpeg.exe')
    ? 'C:\\ffmpeg\\bin\\ffmpeg.exe'
    : 'ffmpeg';

  const ffprobe = fs.existsSync(localFfprobe)
    ? localFfprobe
    : isWin && fs.existsSync('C:\\ffmpeg\\bin\\ffprobe.exe')
    ? 'C:\\ffmpeg\\bin\\ffprobe.exe'
    : 'ffprobe';

  const ytDlp = fs.existsSync(localYtDlp)
    ? localYtDlp
    : !isWin && fs.existsSync('/usr/local/bin/yt-dlp')
    ? '/usr/local/bin/yt-dlp'
    : 'yt-dlp';

  return { ffmpeg, ffprobe, ytDlp };
}

const DEFAULT_SETTINGS = {
  aiProvider: process.env.AI_PROVIDER || 'free',
  groqApiKey: process.env.GROQ_API_KEY || '',
  groqModel: 'llama-3.3-70b-versatile',
  openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
  openrouterModel: 'meta-llama/llama-3.3-70b-instruct:free',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiTextModel: 'gemini-2.5-flash',
  geminiImageModel: 'gemini-3.1-flash-image-preview',
  geminiTtsModel: 'gemini-2.5-flash-preview-tts',
  geminiVoiceName: 'local:auto',
  brandWatermark: '',
  defaultMaxClipSeconds: 6,
  defaultLanguage: 'ar',
  port: Number(process.env.PORT || 7860),
};

export function loadSettings() {
  ensureDirs();
  let saved = {};
  if (fs.existsSync(SETTINGS_PATH)) {
    try {
      saved = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    } catch {}
  }
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
  };
}

export function saveSettings(patch) {
  ensureDirs();
  const current = loadSettings();
  const next = { ...current };
  for (const [k, v] of Object.entries(patch || {})) {
    if (k in DEFAULT_SETTINGS && v !== undefined) {
      next[k] = v;
    }
  }
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function maskSecret(secret) {
  if (!secret) return '';
  if (secret.length <= 8) return '••••••••';
  return `${secret.slice(0, 4)}••••••${secret.slice(-4)}`;
}

export function getPublicSettings() {
  const s = loadSettings();
  const provider = s.aiProvider || 'free';
  const isReady =
    provider === 'free' ||
    (provider === 'groq' && Boolean(s.groqApiKey && s.groqApiKey.trim().length > 5)) ||
    (provider === 'openrouter' && Boolean(s.openrouterApiKey && s.openrouterApiKey.trim().length > 5)) ||
    (provider === 'gemini' && Boolean(s.geminiApiKey && s.geminiApiKey.trim().length > 5));

  return {
    ...s,
    aiProvider: provider,
    groqApiKey: s.groqApiKey ? maskSecret(s.groqApiKey) : '',
    openrouterApiKey: s.openrouterApiKey ? maskSecret(s.openrouterApiKey) : '',
    geminiApiKey: s.geminiApiKey ? maskSecret(s.geminiApiKey) : '',
    hasGroqKey: Boolean(s.groqApiKey && s.groqApiKey.trim().length > 5),
    hasOpenrouterKey: Boolean(s.openrouterApiKey && s.openrouterApiKey.trim().length > 5),
    hasGeminiKey: Boolean(s.geminiApiKey && s.geminiApiKey.trim().length > 5),
    aiReady: isReady,
  };
}

export function getLocalLanAddresses() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
        const isVirtual = /vEthernet|WSL|VirtualBox|VMware|Hyper-V|Docker/i.test(name);
        list.push({ name, address: info.address, isVirtual });
      }
    }
  }
  list.sort((a, b) => Number(a.isVirtual) - Number(b.isVirtual));
  return list;
}

export function listBgmFiles() {
  ensureDirs();
  const results = [];
  const seen = new Set();

  const scanDir = (dir, source) => {
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      if (!/\.(mp3|wav|m4a|aac|ogg)$/i.test(f)) continue;
      const fullPath = path.join(dir, f);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size < 1000) continue;
      results.push({
        id: `${source}:${f}`,
        name: f.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '),
        filename: f,
        path: fullPath,
        source,
        size: stat.size,
      });
    }
  };

  scanDir(BGM_UPLOAD_DIR, 'uploaded');
  scanDir(BGM_PRESET_DIR, 'preset');
  return results;
}
