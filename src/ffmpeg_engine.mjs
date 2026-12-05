import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getBins, BIN_DIR } from './config.mjs';

export function stripMarkersForCaptions(rawScript) {
  return String(rawScript || '')
    .replace(/<break[^>]*>/gi, ' ')
    .replace(/\[[^\]]{1,45}\]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export async function generateLocalTransitionSfx(outPath) {
  const { ffmpeg } = getBins();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  // Crisp cinematic whoosh transition synthesized locally by FFmpeg (0 cost, 0 external API)
  await runCommandAsync(ffmpeg, [
    '-y',
    '-f', 'lavfi',
    '-i', 'anoisesrc=color=pink:r=48000:d=0.65:a=0.55',
    '-af', "highpass=f=180,lowpass=f=2400,afade=t=in:st=0:d=0.22:curve=qsin,afade=t=out:st=0.25:d=0.38:curve=exp,volume=1.6",
    '-ar', '48000',
    '-ac', '2',
    outPath,
  ]);
  return outPath;
}

const activeChildren = new Set();

export function killAllActiveProcesses() {
  for (const child of activeChildren) {
    try {
      child.kill('SIGTERM');
    } catch {}
  }
  activeChildren.clear();
}

export function runCommandAsync(bin, args, { env, cwd, onStdoutLine, onStderrLine } = {}) {
  return new Promise((resolve, reject) => {
    const extraPaths = [BIN_DIR, ...(process.platform === 'win32' ? ['C:\\ffmpeg\\bin'] : ['/usr/local/bin'])].filter(
      (p) => p && fs.existsSync(p)
    );
    const childEnv = {
      ...process.env,
      PATH: extraPaths.length > 0 ? `${extraPaths.join(path.delimiter)}${path.delimiter}${process.env.PATH || ''}` : process.env.PATH,
      ...(env || {}),
    };
    const child = spawn(bin, args, {
      cwd,
      env: childEnv,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildren.add(child);

    let stdout = '';
    let stderrTail = '';
    const MAX_BUF = 32000;

    child.stdout.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stdout = (stdout + s).slice(-MAX_BUF);
      if (onStdoutLine) {
        for (const line of s.split(/\r?\n/)) {
          if (line.trim()) onStdoutLine(line.trim());
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderrTail = (stderrTail + s).slice(-MAX_BUF);
      if (onStderrLine) {
        for (const line of s.split(/\r?\n/)) {
          if (line.trim()) onStderrLine(line.trim());
        }
      }
    });
    child.on('error', (err) => {
      activeChildren.delete(child);
      reject(err);
    });
    child.on('close', (code) => {
      activeChildren.delete(child);
      if (code === 0) {
        resolve({ stdout, stderr: stderrTail });
      } else {
        const err = new Error(`${path.basename(bin)} exited with code ${code}: ${stderrTail.slice(-600)}`);
        err.code = code;
        err.stderr = stderrTail;
        reject(err);
      }
    });
  });
}

export async function probeMedia(filePath) {
  const { ffprobe } = getBins();
  const ext = path.extname(filePath).toLowerCase();
  const isImageExt = ['.jpg', '.jpeg', '.png', '.webp', '.bmp'].includes(ext);

  try {
    const { stdout } = await runCommandAsync(ffprobe, [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ]);
    const data = JSON.parse(stdout);
    const videoStream = (data.streams || []).find((s) => s.codec_type === 'video');
    const audioStream = (data.streams || []).find((s) => s.codec_type === 'audio');
    const duration = Number(data?.format?.duration || videoStream?.duration || 0);
    return {
      duration: Number.isFinite(duration) ? duration : 0,
      size: Number(data?.format?.size || (fs.existsSync(filePath) ? fs.statSync(filePath).size : 0)),
      width: videoStream ? Number(videoStream.width) : 0,
      height: videoStream ? Number(videoStream.height) : 0,
      video_codec: videoStream ? videoStream.codec_name : null,
      audio_codec: audioStream ? audioStream.codec_name : null,
      has_audio: Boolean(audioStream),
      is_image: isImageExt || (!audioStream && duration <= 0.1 && Boolean(videoStream)),
    };
  } catch {
    return {
      duration: 0,
      size: fs.existsSync(filePath) ? fs.statSync(filePath).size : 0,
      width: 0,
      height: 0,
      video_codec: null,
      audio_codec: null,
      has_audio: false,
      is_image: isImageExt,
    };
  }
}

export async function downloadYoutubeSource({ youtubeUrl, jobId, outDir, onProgress = () => {} }) {
  const { ytDlp } = getBins();
  fs.mkdirSync(outDir, { recursive: true });
  const targetVideoPath = path.join(outDir, `${jobId}_yt.mp4`);
  const basePrefix = targetVideoPath.replace(/\.mp4$/, '');
  const outputTemplate = `${basePrefix}.%(ext)s`;
  const infoJsonPath = `${basePrefix}.info.json`;

  onProgress({ step: 'download', percent: 5, rawPercent: 0, message: 'جاري تحميل الفيديو الأصلي من اليوتيوب...' });

  let lastReportedPct = -1;
  const parseYtProgress = (line) => {
    const m = line.match(/(\d+(?:\.\d+)?)%/);
    if (!m) return;
    const rawPct = Math.max(0, Math.min(100, Math.round(Number(m[1]))));
    if (rawPct === lastReportedPct) return;
    lastReportedPct = rawPct;
    const mappedPct = Math.min(12, 4 + Math.round((rawPct / 100) * 8));
    onProgress({
      step: 'download',
      percent: mappedPct,
      rawPercent: rawPct,
      message: `جاري تحميل الفيديو الأصلي من اليوتيوب: ${rawPct}%`,
    });
  };

  await runCommandAsync(
    ytDlp,
    [
      '--no-playlist',
      '--no-warnings',
      '--newline',
      '-N', '4',
      '--restrict-filenames',
      '--write-info-json',
      '--format', 'bv*[ext=mp4][height<=1080]+ba[ext=m4a]/b[ext=mp4][height<=1080]/bv*[height<=1080]+ba/b',
      '--merge-output-format', 'mp4',
      '--output', outputTemplate,
      youtubeUrl,
    ],
    {
      onStdoutLine: parseYtProgress,
      onStderrLine: parseYtProgress,
    }
  );

  if (!fs.existsSync(targetVideoPath)) {
    throw new Error('فشل تحميل فيديو اليوتيوب — تأكد من صحة الرابط أو أنه غير محمي.');
  }

  // Best-effort subtitle download (Arabic or English)
  try {
    await runCommandAsync(ytDlp, [
      '--no-playlist',
      '--no-warnings',
      '--skip-download',
      '--ignore-errors',
      '--write-subs',
      '--write-auto-subs',
      '--sub-langs', 'ar,en',
      '--sub-format', 'srt/vtt/best',
      '--output', outputTemplate,
      youtubeUrl,
    ]);
  } catch {}

  let transcriptExcerpt = '';
  const subFiles = fs
    .readdirSync(outDir)
    .filter((f) => f.startsWith(path.basename(basePrefix)) && /\.(srt|vtt)$/i.test(f))
    .sort((a, b) => (a.endsWith('.srt') ? -1 : 1));
  if (subFiles.length > 0) {
    try {
      transcriptExcerpt = fs.readFileSync(path.join(outDir, subFiles[0]), 'utf8').slice(0, 14000);
    } catch {}
  }

  let title = '';
  let uploader = '';
  let description = '';
  if (fs.existsSync(infoJsonPath)) {
    try {
      const info = JSON.parse(fs.readFileSync(infoJsonPath, 'utf8'));
      title = info.title || '';
      uploader = info.uploader || '';
      description = String(info.description || '').slice(0, 1000);
    } catch {}
  }

  const probe = await probeMedia(targetVideoPath);
  return {
    type: 'video',
    path: targetVideoPath,
    filename: path.basename(targetVideoPath),
    title,
    uploader,
    description,
    duration: probe.duration,
    width: probe.width,
    height: probe.height,
    has_audio: probe.has_audio,
    transcriptExcerpt,
  };
}

function escapeFilterPath(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.replace(/^([A-Za-z]):/, '$1\\:') : normalized.replace(/:/g, '\\:');
}

function formatSrtTimestamp(sec) {
  const clamped = Math.max(0, sec);
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = Math.floor(clamped % 60);
  const ms = Math.round((clamped - Math.floor(clamped)) * 1000);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(ms, 3)}`;
}

function formatAssTimestamp(sec) {
  const clamped = Math.max(0, sec);
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = Math.floor(clamped % 60);
  const cs = Math.min(99, Math.round((clamped - Math.floor(clamped)) * 100));
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${hours}:${pad(minutes)}:${pad(seconds)}.${pad(cs)}`;
}

function escapeAssText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\r?\n/g, '\\N')
    .trim();
}

function chunkCaptionWords(cleanText, wordsPerLine = 5) {
  const words = cleanText.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const chunks = [];
  for (let i = 0; i < words.length; i += wordsPerLine) {
    chunks.push(words.slice(i, i + wordsPerLine).join(' '));
  }
  return chunks;
}

export function generateAssAndSrt({
  renderSegments,
  totalDuration,
  srtPath,
  assPath,
  width,
  height,
  targetFormat,
  language,
  burnCaptions = true,
  brandWatermark = '',
}) {
  const isShort = targetFormat === 'short';
  const isArabic = language === 'ar';
  const isWin = process.platform === 'win32';
  const captionFont = isWin ? (isArabic ? 'Tahoma' : 'Impact') : 'DejaVu Sans';
  const calloutFont = isWin ? (isArabic ? 'Tahoma' : 'Segoe UI') : 'DejaVu Sans';
  const capSize = isShort ? (isArabic ? 62 : 68) : (isArabic ? 54 : 54);
  const calloutSize = isShort ? (isArabic ? 50 : 46) : (isArabic ? 42 : 40);
  const marginV = isShort ? 380 : 68;
  const calloutMarginV = isShort ? 185 : 52;
  const encoding = isArabic ? 178 : 1; // 178 = Arabic Windows-1256 hint (libass uses UTF-8 + HarfBuzz)

  const timedSrt = [];
  const assEvents = [];
  let srtIdx = 1;

  if (burnCaptions) {
    const captionOwners = renderSegments.filter((s) => s.is_audio_owner && s.caption_text);
    for (const seg of captionOwners) {
      const clean = stripMarkersForCaptions(seg.caption_text);
      if (!clean) continue;
      const chunks = chunkCaptionWords(clean, isShort ? 4 : 6);
      const totalWords = chunks.reduce((a, l) => a + Math.max(1, l.split(/\s+/).length), 0);
      const blockStart = seg.timeline_start;
      const blockEnd = Math.min(totalDuration, seg.timeline_start + (seg.audio_duration || seg.duration));
      const dur = Math.max(0.5, blockEnd - blockStart);
      let cursor = blockStart;

      for (let i = 0; i < chunks.length; i++) {
        const w = Math.max(1, chunks[i].split(/\s+/).length);
        const slice = i === chunks.length - 1 ? Math.max(0.35, blockEnd - cursor) : Math.max(0.35, (w / totalWords) * dur);
        const end = Math.min(blockEnd, cursor + slice);
        const displayLine = isArabic ? chunks[i] : chunks[i].toUpperCase();
        timedSrt.push({ idx: srtIdx++, start: cursor, end, line: displayLine });
        assEvents.push(
          `Dialogue: 2,${formatAssTimestamp(cursor)},${formatAssTimestamp(end)},Caption,,0,0,0,,{\\fad(60,60)}${escapeAssText(displayLine)}`
        );
        cursor = end;
      }
    }
  }

  // Top Callout overlays & Original Clip badges via libass (100% Arabic RTL & English safe!)
  for (const seg of renderSegments) {
    const segStart = seg.timeline_start;
    const segEnd = Math.min(totalDuration, seg.timeline_start + seg.duration);
    if (seg.overlay_text && seg.overlay_text.trim()) {
      const showEnd = Math.min(segEnd - 0.1, segStart + 3.4);
      if (showEnd > segStart + 0.4) {
        const label = isArabic ? seg.overlay_text.trim() : seg.overlay_text.trim().toUpperCase();
        assEvents.push(
          `Dialogue: 1,${formatAssTimestamp(segStart + 0.08)},${formatAssTimestamp(showEnd)},Callout,,0,0,0,,{\\fad(120,120)}${escapeAssText(label)}`
        );
      }
    }
    if (seg.mode === 'original_clip') {
      const badgeLabel = isArabic ? '● مقطع أصلي' : '● ORIGINAL CLIP';
      assEvents.push(
        `Dialogue: 1,${formatAssTimestamp(segStart)},${formatAssTimestamp(segEnd)},OrigBadge,,0,0,0,,${escapeAssText(badgeLabel)}`
      );
    }
  }

  if (brandWatermark && brandWatermark.trim()) {
    assEvents.push(
      `Dialogue: 0,${formatAssTimestamp(0)},${formatAssTimestamp(totalDuration)},Watermark,,0,0,0,,${escapeAssText(brandWatermark.trim())}`
    );
  }

  const assHeader = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,${captionFont},${capSize},&H0000DDFF,&H00FFFFFF,&H00000000,&HC0000000,-1,0,0,0,100,100,0,0,1,5,3,2,64,64,${marginV},${encoding}
Style: Callout,${calloutFont},${calloutSize},&H00FFFFFF,&H0000DDFF,&H00000000,&HB8000000,-1,0,0,0,100,100,0,0,3,12,0,8,64,64,${calloutMarginV},${encoding}
Style: OrigBadge,${calloutFont},30,&H00FFFFFF,&H00FFFFFF,&H001409E5,&HE51409E5,-1,0,0,0,100,100,0,0,3,10,0,9,40,40,${isShort ? 360 : 48},${encoding}
Style: Watermark,${calloutFont},26,&H9900DDFF,&H99FFFFFF,&H99000000,&H66000000,-1,0,0,0,100,100,0,0,1,2,1,7,44,44,44,${encoding}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const srtContent = timedSrt
    .map((t) => `${t.idx}\n${formatSrtTimestamp(t.start)} --> ${formatSrtTimestamp(t.end)}\n${t.line}\n`)
    .join('\n');

  fs.mkdirSync(path.dirname(srtPath), { recursive: true });
  fs.mkdirSync(path.dirname(assPath), { recursive: true });
  fs.writeFileSync(srtPath, srtContent, 'utf8');
  fs.writeFileSync(assPath, assHeader + assEvents.join('\n') + '\n', 'utf8');
  return assEvents.length > 0;
}

function buildMotionFilterCore(w, h, transform, clipDuration) {
  const dur = Math.max(1, Number(clipDuration) || 5).toFixed(2);
  const preW = Math.round(w * 1.12);
  const preH = Math.round(h * 1.12);
  const basePre = `scale=${preW}:${preH}:force_original_aspect_ratio=increase,crop=${preW}:${preH}`;

  if (transform === 'subtle_zoom_in') {
    return `${basePre},crop=w='iw/(1+0.08*min(t/${dur},1))':h='ih/(1+0.08*min(t/${dur},1))':x='(iw-ow)/2':y='(ih-oh)/2',scale=${w}:${h}:flags=bicubic`;
  }
  if (transform === 'subtle_zoom_out') {
    return `${basePre},crop=w='iw/(1.08-0.08*min(t/${dur},1))':h='ih/(1.08-0.08*min(t/${dur},1))':x='(iw-ow)/2':y='(ih-oh)/2',scale=${w}:${h}:flags=bicubic`;
  }
  if (transform === 'pan_right') {
    return `${basePre},crop=w=${w}:h=${h}:x='(iw-${w})*min(t/${dur},1)':y='(ih-${h})/2'`;
  }
  if (transform === 'pan_left') {
    return `${basePre},crop=w=${w}:h=${h}:x='(iw-${w})*(1-min(t/${dur},1))':y='(ih-${h})/2'`;
  }
  return `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`;
}

export async function renderVisualSegment({
  inputPath,
  isImage,
  sourceStart,
  duration,
  targetFormat,
  transform,
  isOriginalClip,
  sourceWidth,
  sourceHeight,
  outPath,
}) {
  const { ffmpeg } = getBins();
  const isShort = targetFormat === 'short';
  const width = isShort ? 1080 : 1920;
  const height = isShort ? 1920 : 1080;
  const isLandscapeInput = sourceWidth > 0 && sourceHeight > 0 ? sourceWidth >= sourceHeight : !isShort;

  let filterComplex = '';
  if (isShort && isLandscapeInput) {
    // Blurred vertical pillar-fill + crisp framed 16:9 card so horizontal video/photos never lose faces
    const cardW = 1044;
    const cardH = 740;
    const cardY = 460;
    const borderColor = isOriginalClip ? '#FFCC00' : '#FFFFFF';
    const fgMotion = buildMotionFilterCore(cardW, cardH, isOriginalClip ? 'subtle_zoom_in' : transform, duration);
    filterComplex = [
      `[0:v]split=2[vbg_in][vfg_in]`,
      `[vbg_in]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=24:4,eq=brightness=-0.24:saturation=0.85[vbg]`,
      `[vfg_in]${fgMotion},eq=contrast=1.05:saturation=1.08,pad=${cardW + 8}:${cardH + 8}:4:4:color=${borderColor}[vfg]`,
      `[vbg][vfg]overlay=(W-w)/2:${cardY},setsar=1,fps=30,format=yuv420p[vseg]`,
    ].join(';');
  } else {
    const fgMotion = buildMotionFilterCore(width, height, isOriginalClip ? 'subtle_zoom_in' : transform, duration);
    const vignette = isShort ? '' : ',vignette=angle=PI/7';
    filterComplex = `[0:v]${fgMotion},eq=contrast=1.05:saturation=1.08${vignette},setsar=1,fps=30,format=yuv420p[vseg]`;
  }

  const args = ['-y'];
  if (isImage) {
    args.push('-loop', '1', '-framerate', '30', '-t', String(duration), '-i', inputPath);
  } else {
    args.push('-ss', String(Math.max(0, sourceStart || 0)), '-t', String(duration), '-i', inputPath);
  }
  args.push(
    '-an',
    '-filter_complex', filterComplex,
    '-map', '[vseg]',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-r', '30',
    outPath
  );

  await runCommandAsync(ffmpeg, args);
  return outPath;
}

export async function extractOriginalClipAudio({ inputPath, sourceStart, duration, outPath }) {
  const { ffmpeg } = getBins();
  await runCommandAsync(ffmpeg, [
    '-y',
    '-ss', String(Math.max(0, sourceStart || 0)),
    '-t', String(duration),
    '-i', inputPath,
    '-vn',
    '-af', 'aresample=48000,loudnorm=I=-15:TP=-1.5:LRA=11',
    '-ar', '48000',
    '-ac', '2',
    outPath,
  ]);
  return outPath;
}

/**
 * Recursive batched xfade chain (max 8 inputs per FFmpeg call) so even 20-minute videos (240+ segments)
 * never exhaust RAM or hit FFmpeg filter limits!
 */
export async function runRecursiveXfade({
  files,
  durations,
  transitions,
  xfadeDur = 0.2,
  tmpDir,
  outPath,
  level = 0,
  onProgress = () => {},
}) {
  const { ffmpeg } = getBins();
  const palette = ['smoothleft', 'fadeblack', 'wipeleft', 'fade'];
  const BATCH_SIZE = 8;

  if (files.length === 0) {
    throw new Error('لا توجد مقاطع لدمجها في الفيديو.');
  }
  if (files.length === 1) {
    fs.copyFileSync(files[0], outPath);
    return durations[0];
  }

  if (files.length <= BATCH_SIZE) {
    const xfArgs = ['-y'];
    files.forEach((f) => xfArgs.push('-i', f));
    const xfParts = [];
    let prevTag = '[0:v]';
    let runningDur = durations[0];
    for (let i = 1; i < files.length; i++) {
      const outTag = i === files.length - 1 ? '[vxf]' : `[vx${i}]`;
      const offset = Math.max(0, runningDur - xfadeDur).toFixed(3);
      const tr = transitions[i] || palette[i % palette.length];
      xfParts.push(`${prevTag}[${i}:v]xfade=transition=${tr}:duration=${xfadeDur}:offset=${offset}${outTag}`);
      prevTag = outTag;
      runningDur = runningDur + durations[i] - xfadeDur;
    }
    const scriptFile = path.join(tmpDir, `xfade_L${level}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.txt`);
    fs.writeFileSync(scriptFile, xfParts.join(';\n'), 'utf8');
    xfArgs.push(
      '-/filter_complex', scriptFile,
      '-map', '[vxf]',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '20',
      '-pix_fmt', 'yuv420p',
      '-r', '30',
      outPath
    );
    await runCommandAsync(ffmpeg, xfArgs);
    return Number(runningDur.toFixed(3));
  }

  const chunkFiles = [];
  const chunkDurs = [];
  const chunkTransitions = [];
  const totalBatches = Math.ceil(files.length / BATCH_SIZE);

  for (let b = 0; b < totalBatches; b++) {
    const start = b * BATCH_SIZE;
    const end = Math.min(files.length, start + BATCH_SIZE);
    const chunkOut = path.join(tmpDir, `xf_L${level}_chunk_${b}.mp4`);
    onProgress({
      message: `دمج الانتقالات (المستوى ${level + 1}: دفعة ${b + 1} من ${totalBatches})...`,
    });
    const dur = await runRecursiveXfade({
      files: files.slice(start, end),
      durations: durations.slice(start, end),
      transitions: transitions.slice(start, end),
      xfadeDur,
      tmpDir,
      outPath: chunkOut,
      level: level + 1,
    });
    chunkFiles.push(chunkOut);
    chunkDurs.push(dur);
    chunkTransitions.push(transitions[start] || palette[b % palette.length]);
  }

  return runRecursiveXfade({
    files: chunkFiles,
    durations: chunkDurs,
    transitions: chunkTransitions,
    xfadeDur,
    tmpDir,
    outPath,
    level: level + 1,
    onProgress,
  });
}

/**
 * Recursive batched audio track mixer (max 16 inputs per amix call) for 20-minute timelines.
 */
export async function runRecursiveAudioMix({ items, tmpDir, outPath, level = 0 }) {
  const { ffmpeg } = getBins();
  const BATCH_SIZE = 16;

  if (items.length === 0) {
    // Generate 1 second of silence as fallback
    await runCommandAsync(ffmpeg, [
      '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '1', outPath,
    ]);
    return outPath;
  }

  if (items.length <= BATCH_SIZE) {
    const bArgs = ['-y'];
    const bParts = [];
    const bTags = [];
    items.forEach((it, idx) => {
      bArgs.push('-i', it.file);
      const delayMs = Math.round((it.delaySec || 0) * 1000);
      const gain = it.gain || '1.0';
      if (delayMs > 0) {
        bParts.push(`[${idx}:a]aresample=48000,volume=${gain},adelay=${delayMs}|${delayMs}[a${idx}]`);
      } else {
        bParts.push(`[${idx}:a]aresample=48000,volume=${gain}[a${idx}]`);
      }
      bTags.push(`[a${idx}]`);
    });
    bParts.push(`${bTags.join('')}amix=inputs=${bTags.length}:duration=longest:normalize=0[aout]`);
    const scriptFile = path.join(tmpDir, `amix_L${level}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.txt`);
    fs.writeFileSync(scriptFile, bParts.join(';\n'), 'utf8');
    bArgs.push('-/filter_complex', scriptFile, '-map', '[aout]', '-ar', '48000', '-ac', '2', outPath);
    await runCommandAsync(ffmpeg, bArgs);
    return outPath;
  }

  const subWavs = [];
  for (let start = 0; start < items.length; start += BATCH_SIZE) {
    const slice = items.slice(start, start + BATCH_SIZE);
    const subOut = path.join(tmpDir, `amix_L${level}_b${subWavs.length}.wav`);
    await runRecursiveAudioMix({ items: slice, tmpDir, outPath: subOut, level: level + 1 });
    subWavs.push({ file: subOut, delaySec: 0, gain: '1.0' });
  }
  return runRecursiveAudioMix({ items: subWavs, tmpDir, outPath, level: level + 1 });
}

export async function renderFinalMaster({
  videoPath,
  fgAudioPath,
  bgmPath,
  bgmVolumeDb = -12,
  sfxPath,
  sfxCues = [],
  assPath,
  hasAssEvents,
  totalDuration,
  targetFormat,
  showProgressBar = true,
  tmpDir,
  outputPath,
}) {
  const { ffmpeg } = getBins();
  const isShort = targetFormat === 'short';
  const width = isShort ? 1080 : 1920;
  const height = isShort ? 1920 : 1080;

  const ffArgs = ['-y', '-i', videoPath, '-i', fgAudioPath];
  const filterParts = [];
  const mixLabels = [];
  let nextIdx = 2;

  filterParts.push('[1:a]aresample=48000,volume=1.05[fg_audio]');

  const hasBgm = Boolean(bgmPath && fs.existsSync(bgmPath));
  if (hasBgm) {
    filterParts.push('[fg_audio]asplit=2[vo_main][vo_sc]');
    mixLabels.push('[vo_main]');
    ffArgs.push('-stream_loop', '-1', '-i', bgmPath);
    const fadeStart = Math.max(0, totalDuration - 1.5).toFixed(2);
    const db = Math.max(-30, Math.min(-4, Number(bgmVolumeDb) || -12));
    filterParts.push(
      `[${nextIdx}:a]aresample=48000,loudnorm=I=-16:TP=-1.5:LRA=8,volume=${db}dB,atrim=0:${totalDuration},afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeStart}:d=1.5[bgm_raw]`,
      `[bgm_raw][vo_sc]sidechaincompress=threshold=0.03:ratio=2.3:attack=30:release=400[bgm_ducked]`
    );
    mixLabels.push('[bgm_ducked]');
    nextIdx++;
  } else {
    mixLabels.push('[fg_audio]');
  }

  const hasSfx = Boolean(sfxPath && fs.existsSync(sfxPath) && sfxCues.length > 0);
  if (hasSfx) {
    ffArgs.push('-i', sfxPath);
    if (sfxCues.length === 1) {
      const ms = Math.round(sfxCues[0] * 1000);
      filterParts.push(`[${nextIdx}:a]aresample=48000,loudnorm=I=-15:TP=-1.5:LRA=7,volume=0.82,adelay=${ms}|${ms}[sfx0]`);
      mixLabels.push('[sfx0]');
    } else {
      const splitTags = sfxCues.map((_, i) => `[sfx_in${i}]`).join('');
      filterParts.push(`[${nextIdx}:a]aresample=48000,loudnorm=I=-15:TP=-1.5:LRA=7,volume=0.82,asplit=${sfxCues.length}${splitTags}`);
      sfxCues.forEach((sec, i) => {
        const ms = Math.round(sec * 1000);
        filterParts.push(`[sfx_in${i}]adelay=${ms}|${ms}[sfx${i}]`);
        mixLabels.push(`[sfx${i}]`);
      });
    }
    nextIdx++;
  }

  filterParts.push(
    `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=2:normalize=0,atrim=0:${totalDuration},alimiter=limit=0.95[aout]`
  );

  let vStage = '[0:v:0]';
  if (hasAssEvents && assPath && fs.existsSync(assPath)) {
    filterParts.push(`${vStage}ass='${escapeFilterPath(assPath)}'[v_sub]`);
    vStage = '[v_sub]';
  }

  if (showProgressBar) {
    const barY = isShort ? 1212 : (height - 10);
    const barH = isShort ? 10 : 8;
    const durSafe = Math.max(1, totalDuration).toFixed(2);
    filterParts.push(
      `${vStage}drawbox=x=0:y=${barY}:w=${width}:h=${barH}:color=white@0.20:t=fill[v_track]`,
      `color=c=#FFCC00:s=${width}x${barH}:r=30:d=${durSafe}[pbar]`,
      `[v_track][pbar]overlay=x='-W + W*min(t/${durSafe},1)':y=${barY}:shortest=1[vout]`
    );
    vStage = '[vout]';
  }

  const finalFcPath = path.join(tmpDir, 'final_master_fc.txt');
  fs.writeFileSync(finalFcPath, filterParts.join(';\n'), 'utf8');

  ffArgs.push(
    '-/filter_complex', finalFcPath,
    '-map', vStage,
    '-map', '[aout]',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '19',
    '-pix_fmt', 'yuv420p',
    '-r', '30',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-t', String(totalDuration),
    '-movflags', '+faststart',
    outputPath
  );

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  await runCommandAsync(ffmpeg, ffArgs);
  return outputPath;
}
