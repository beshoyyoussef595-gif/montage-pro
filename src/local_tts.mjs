import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { STUDIO_ROOT } from './config.mjs';

export const LOCAL_NEURAL_VOICES = [
  {
    id: 'local:ar_JO-kareem-medium',
    modelFile: 'ar_JO-kareem-medium.onnx',
    name: 'كريم — صوت عربي مجاني بلا حدود ⚡',
    gender: 'رجالي (عربي)',
    lang: 'ar',
    desc: 'محلي 100% — بدون باقة أو حدود لحد 20 دقيقة',
    provider: 'local',
  },
  {
    id: 'local:en_US-ryan-medium',
    modelFile: 'en_US-ryan-medium.onnx',
    name: 'Ryan — صوت إنجليزي رجالي بلا حدود ⚡',
    gender: 'رجالي (English)',
    lang: 'en',
    desc: 'محلي 100% — بدون باقة أو حدود لحد 20 دقيقة',
    provider: 'local',
  },
  {
    id: 'local:en_US-lessac-medium',
    modelFile: 'en_US-lessac-medium.onnx',
    name: 'Lessac — صوت إنجليزي نسائي بلا حدود ⚡',
    gender: 'نسائي (English)',
    lang: 'en',
    desc: 'محلي 100% — بدون باقة أو حدود لحد 20 دقيقة',
    provider: 'local',
  },
];

export function getPiperPaths() {
  const piperDir = path.join(STUDIO_ROOT, 'bin', 'piper');
  const binName = process.platform === 'win32' ? 'piper.exe' : 'piper';
  const piperExe = path.join(piperDir, binName);
  const modelsDir = path.join(piperDir, 'models');
  return { piperDir, piperExe, modelsDir };
}

export function isLocalPiperAvailable() {
  const { piperExe } = getPiperPaths();
  return fs.existsSync(piperExe);
}

function cleanTextForPiper(rawScript) {
  return String(rawScript || '')
    .replace(/\[short\s+pause\]/gi, ', ')
    .replace(/\[pause\]/gi, '. ')
    .replace(/\[[^\]]{1,45}\]/g, ' ')
    .replace(/<break[^>]*>/gi, '. ')
    .replace(/[*_`#]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function resolveLocalVoice(voiceId, language = 'ar') {
  const exact = LOCAL_NEURAL_VOICES.find((v) => v.id === voiceId);
  if (exact) return exact;
  if (language === 'en') {
    return LOCAL_NEURAL_VOICES.find((v) => v.id === 'local:en_US-ryan-medium') || LOCAL_NEURAL_VOICES[1];
  }
  return LOCAL_NEURAL_VOICES.find((v) => v.id === 'local:ar_JO-kareem-medium') || LOCAL_NEURAL_VOICES[0];
}

export function synthesizeLocalPiperSpeech({ voiceId, text, language = 'ar', outPath }) {
  return new Promise((resolve, reject) => {
    const { piperDir, piperExe, modelsDir } = getPiperPaths();
    if (!fs.existsSync(piperExe)) {
      return reject(new Error('محرك الصوت المحلي (Piper) غير مثبت في bin/piper'));
    }

    const chosen = resolveLocalVoice(voiceId, language);
    let modelPath = path.join(modelsDir, chosen.modelFile);
    if (!fs.existsSync(modelPath)) {
      const anyOnnx = fs.existsSync(modelsDir)
        ? fs.readdirSync(modelsDir).find((f) => f.endsWith('.onnx'))
        : null;
      if (!anyOnnx) {
        return reject(new Error(`ملف الصوت المحلي غير موجود: ${chosen.modelFile}`));
      }
      modelPath = path.join(modelsDir, anyOnnx);
    }

    const cleanText = cleanTextForPiper(text);
    if (!cleanText) {
      return reject(new Error('النص فارغ ولا يمكن تحويله لصوت'));
    }

    const absOutPath = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absOutPath), { recursive: true });

    const args = [
      '--model', modelPath,
      '--output_file', absOutPath,
      '--length_scale', '0.96',
      '--sentence_silence', '0.25',
    ];

    const env = {
      ...process.env,
      ...(process.platform !== 'win32'
        ? { LD_LIBRARY_PATH: `${piperDir}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ''}` }
        : {}),
    };

    const child = spawn(piperExe, args, {
      cwd: piperDir,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code === 0 && fs.existsSync(absOutPath) && fs.statSync(absOutPath).size > 1000) {
        resolve(absOutPath);
      } else {
        reject(new Error(`Piper TTS failed (code ${code}): ${stderr.slice(-300)}`));
      }
    });

    child.stdin.write(cleanText + '\n', 'utf8');
    child.stdin.end();
  });
}
