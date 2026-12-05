import fs from 'node:fs';
import path from 'node:path';
import {
  JOBS_DIR,
  RAW_DIR,
  AUDIO_DIR,
  OUTPUT_DIR,
  IMAGES_DIR,
  loadSettings,
  ensureDirs,
} from './config.mjs';
import { generateVideoPlan, generateImage, synthesizeGeminiSpeech } from './gemini.mjs';
import { synthesizeLocalPiperSpeech, isLocalPiperAvailable } from './local_tts.mjs';
import {
  probeMedia,
  downloadYoutubeSource,
  renderVisualSegment,
  extractOriginalClipAudio,
  generateLocalTransitionSfx,
  runRecursiveXfade,
  runRecursiveAudioMix,
  generateAssAndSrt,
  renderFinalMaster,
  killAllActiveProcesses,
} from './ffmpeg_engine.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        out[k] = true;
      } else {
        out[k] = next;
        i++;
      }
    }
  }
  return out;
}

const args = parseArgs(process.argv);
const jobPath = args.job;
const phase = args.phase || 'full'; // 'full' | 'plan' | 'render'

if (!jobPath || !fs.existsSync(jobPath)) {
  console.error('Missing or invalid --job file');
  process.exit(1);
}

let job = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
let isCancelled = false;

function saveJob(patch = {}) {
  job = {
    ...job,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  const tmpFile = `${jobPath}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(job, null, 2), 'utf8');
  fs.renameSync(tmpFile, jobPath);
  if (typeof process.send === 'function') {
    try {
      process.send({ type: 'job_update', job });
    } catch {}
  }
}

function reportProgress({ step, percent, message }) {
  const logs = Array.isArray(job.logs) ? job.logs.slice(-40) : [];
  if (message && logs[logs.length - 1]?.message !== message) {
    logs.push({ time: new Date().toISOString(), step, message });
  }
  saveJob({
    step: step || job.step,
    percent: typeof percent === 'number' ? Math.max(0, Math.min(100, Math.round(percent))) : job.percent,
    message: message || job.message,
    logs,
  });
}

process.on('SIGTERM', () => {
  isCancelled = true;
  killAllActiveProcesses();
  saveJob({ status: 'cancelled', message: 'تم إيقاف المهمة بواسطة المستخدم.' });
  process.exit(0);
});

process.on('SIGINT', () => {
  isCancelled = true;
  killAllActiveProcesses();
  saveJob({ status: 'cancelled', message: 'تم إيقاف المهمة.' });
  process.exit(0);
});

function checkCancelled() {
  if (isCancelled) {
    throw new Error('CANCELLED_BY_USER');
  }
}

async function prepareSources(cfg, tmpDir) {
  const sources = Array.isArray(job.sources) && job.sources.length > 0 ? [...job.sources] : [];
  let transcriptExcerpt = job.transcriptExcerpt || '';

  if (sources.length === 0) {
    if (cfg.youtubeUrl && cfg.youtubeUrl.trim()) {
      const ytSource = await downloadYoutubeSource({
        youtubeUrl: cfg.youtubeUrl.trim(),
        jobId: job.id,
        outDir: RAW_DIR,
        onProgress: reportProgress,
      });
      transcriptExcerpt = ytSource.transcriptExcerpt || '';
      sources.push(ytSource);
    }

    if (Array.isArray(cfg.uploadedFiles) && cfg.uploadedFiles.length > 0) {
      reportProgress({ step: 'media', percent: 10, message: 'جاري فحص الملفات المرفوعة من الموبايل...' });
      for (const up of cfg.uploadedFiles) {
        if (!up.path || !fs.existsSync(up.path)) continue;
        const info = await probeMedia(up.path);
        sources.push({
          type: info.is_image ? 'image' : 'video',
          path: up.path,
          filename: up.originalName || path.basename(up.path),
          title: (up.originalName || path.basename(up.path)).replace(/\.[^.]+$/, ''),
          duration: info.is_image ? 10 : Math.max(1, info.duration),
          width: info.width,
          height: info.height,
          has_audio: info.has_audio,
        });
      }
    }

    saveJob({ sources, transcriptExcerpt });
  }

  return { sources, transcriptExcerpt };
}

async function runPipeline() {
  ensureDirs();
  const settings = loadSettings();
  const cfg = job.config || {};
  const tmpDir = path.join(RAW_DIR, `tmp_ms_${job.id}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const provider = settings.aiProvider || 'free';
  const geminiKey = settings.geminiApiKey || '';
  const aiAuth = {
    provider,
    apiKey: geminiKey,
    groqApiKey: settings.groqApiKey || '',
    groqModel: settings.groqModel || 'llama-3.3-70b-versatile',
    openrouterApiKey: settings.openrouterApiKey || '',
    openrouterModel: settings.openrouterModel || 'meta-llama/llama-3.3-70b-instruct:free',
    preferredModel: cfg.geminiModel || settings.geminiTextModel,
  };

  saveJob({ status: 'running', error: null });

  // STEP 1: Media preparation
  const { sources, transcriptExcerpt } = await prepareSources(cfg, tmpDir);
  checkCancelled();

  // STEP 2: Generate Plan via Selected AI Provider (Free Zero-Key / Groq / OpenRouter / Gemini)
  let plan = job.plan;
  if (!plan || phase === 'plan') {
    plan = await generateVideoPlan({
      ...aiAuth,
      topic: cfg.topic || '',
      instructions: cfg.instructions || '',
      stylePreset: cfg.stylePreset || 'viral',
      language: cfg.language || settings.defaultLanguage || 'ar',
      targetFormat: cfg.targetFormat || 'long',
      targetMinutes: Number(cfg.targetMinutes) || 3,
      maxClipSeconds: Number(cfg.maxClipSeconds) || settings.defaultMaxClipSeconds || 6,
      allowOriginalClips: cfg.allowOriginalClips !== false,
      preferAiImages: Boolean(cfg.preferAiImages || sources.length === 0),
      sources,
      transcriptExcerpt,
      onProgress: reportProgress,
    });
    saveJob({ plan });
  }

  if (phase === 'plan') {
    saveJob({
      status: 'awaiting_approval',
      step: 'review',
      percent: 30,
      message: `السكربت وخطة المونتاج جاهزين (${plan.clips.length} مشهد). راجعهم واضغط ابدأ المونتاج!`,
    });
    return;
  }

  checkCancelled();

  // STEP 3: Generate AI Scene Images (for ai_image scenes)
  const targetFormat = (cfg.targetFormat || plan.target_format || 'long') === 'short' ? 'short' : 'long';
  const language = cfg.language || plan.language || 'ar';
  const maxClipSeconds = Math.max(2, Math.min(12, Number(cfg.maxClipSeconds) || settings.defaultMaxClipSeconds || 6));
  const aspectRatio = targetFormat === 'short' ? '9:16' : '16:9';

  const aiScenes = plan.clips.filter((c) => c.mode === 'ai_image' || sources.length === 0);
  const generatedAiImagePaths = [];
  // Cap unique AI scene images to 20 per video so a 20-min AI-only video stays fast and economical, rotating smoothly
  const maxUniqueAiImages = Math.min(aiScenes.length, 20);
  if (maxUniqueAiImages > 0) {
    const stride = Math.max(1, Math.floor(aiScenes.length / maxUniqueAiImages));
    let doneCount = 0;
    for (let i = 0; i < aiScenes.length && generatedAiImagePaths.length < maxUniqueAiImages; i += stride) {
      checkCancelled();
      const sc = aiScenes[i];
      const imgBase = path.join(tmpDir, `ai_scene_${String(doneCount + 1).padStart(3, '0')}.png`);
      doneCount++;
      reportProgress({
        step: 'ai_images',
        percent: 30 + Math.round((doneCount / maxUniqueAiImages) * 12),
        message: `توليد مشاهد بالذكاء الاصطناعي (${doneCount} من ${maxUniqueAiImages})...`,
      });
      try {
        const res = await generateImage({
          ...aiAuth,
          preferredModel: settings.geminiImageModel,
          textModel: settings.geminiTextModel,
          prompt: sc.image_prompt || `${plan.video_title || cfg.topic}, cinematic scene ${doneCount}`,
          aspectRatio,
          stylePreset: 'cinematic',
          enhance: false,
          outPath: imgBase,
        });
        sc._ai_image_path = res.path;
        generatedAiImagePaths.push(res.path);
      } catch (err) {
        // Fallback to any already generated image or source if one image fails
        if (generatedAiImagePaths.length > 0) {
          sc._ai_image_path = generatedAiImagePaths[generatedAiImagePaths.length - 1];
        } else if (sources.length === 0) {
          throw new Error(`فشل توليد صور المشاهد بالذكاء الاصطناعي: ${err.message}`);
        }
      }
    }
    // Assign generated images to remaining ai_image scenes smoothly
    let assignIdx = 0;
    for (const sc of aiScenes) {
      if (!sc._ai_image_path && generatedAiImagePaths.length > 0) {
        sc._ai_image_path = generatedAiImagePaths[assignIdx % generatedAiImagePaths.length];
        assignIdx++;
      }
    }
  }

  checkCancelled();

  // STEP 4: Synthesize Voiceover (Local Unlimited Neural AI default + optional Gemini TTS with auto-fallback!)
  const voiceName = cfg.voiceName || settings.geminiVoiceName || 'local:auto';
  const ttsModel = settings.geminiTtsModel || 'gemini-2.5-flash-preview-tts';
  let forceLocalVoice = voiceName.startsWith('local:') || !geminiKey;
  const xfadePalette = ['smoothleft', 'fadeblack', 'wipeleft', 'fade'];
  const xfadeDur = 0.2;
  const renderSegments = [];
  let segCounter = 1;

  const totalPlanClips = plan.clips.length;
  for (let i = 0; i < totalPlanClips; i++) {
    checkCancelled();
    const clip = plan.clips[i];
    const pct = 42 + Math.round(((i + 1) / Math.max(1, totalPlanClips)) * 20);
    const engineLabel = forceLocalVoice ? 'الصوت المحلي المجاني بلا حدود ⚡' : 'Gemini';
    reportProgress({
      step: 'voiceover',
      percent: pct,
      message: `توليد التعليق الصوتي بـ ${engineLabel} (مشهد ${i + 1} من ${totalPlanClips})...`,
    });

    const srcIdx = Number.isInteger(clip.source_index) && sources[clip.source_index] ? clip.source_index : 0;
    const src = sources[srcIdx] || null;

    if (clip.mode === 'original_clip' && src && src.type === 'video' && src.has_audio) {
      const d = Number(Math.min(maxClipSeconds, Math.max(2.0, Number(clip.duration) || 5)).toFixed(2));
      const clipAudioPath = path.join(tmpDir, `aud_orig_${segCounter}.wav`);
      if (!fs.existsSync(clipAudioPath) || fs.statSync(clipAudioPath).size < 1000) {
        await extractOriginalClipAudio({
          inputPath: src.path,
          sourceStart: clip.source_start || 0,
          duration: d,
          outPath: clipAudioPath,
        });
      }
      renderSegments.push({
        index: segCounter++,
        mode: 'original_clip',
        input_path: src.path,
        is_image: false,
        source_width: src.width || 1920,
        source_height: src.height || 1080,
        source_start: clip.source_start || 0,
        duration: d,
        transform: clip.transform || 'subtle_zoom_in',
        transition_cue: clip.transition_cue || 'whoosh_sfx',
        xfade_type: xfadePalette[i % xfadePalette.length],
        overlay_text: clip.overlay_text || '',
        audio_file: clipAudioPath,
        audio_duration: d,
        caption_text: '',
        is_audio_owner: true,
      });
      continue;
    }

    const voText = String(clip.vo_text || '').trim();
    if (!voText) continue;

    const segVoPath = path.join(tmpDir, `aud_vo_${segCounter}.wav`);
    if (!fs.existsSync(segVoPath) || fs.statSync(segVoPath).size < 1000) {
      if (forceLocalVoice) {
        await synthesizeLocalPiperSpeech({
          voiceId: voiceName,
          text: voText,
          language,
          outPath: segVoPath,
        });
      } else {
        try {
          await synthesizeGeminiSpeech({
            apiKey: geminiKey,
            ttsModel,
            voiceName,
            text: voText,
            language,
            stylePreset: cfg.stylePreset || 'viral',
            outPath: segVoPath,
            onWait: (msg) => reportProgress({ step: 'voiceover', percent: pct, message: msg }),
          });
        } catch (ttsErr) {
          // If Gemini TTS hits quota (429) or fails, automatically switch to Unlimited Local Neural Voice!
          if (isLocalPiperAvailable()) {
            forceLocalVoice = true;
            reportProgress({
              step: 'voiceover',
              percent: pct,
              message: 'باقة صوت Gemini وصلت للحد — تم التحويل تلقائياً للصوت المحلي المجاني بلا حدود ⚡...',
            });
            await synthesizeLocalPiperSpeech({
              voiceId: 'local:auto',
              text: voText,
              language,
              outPath: segVoPath,
            });
          } else {
            throw ttsErr;
          }
        }
      }
    }

    const voInfo = await probeMedia(segVoPath);
    const dVo = Math.max(2.0, (voInfo.duration || 4.0) + 0.35);

    // Split visual cuts strictly <= maxClipSeconds so pacing stays dynamic & Fair Use safe
    const numSubCuts = Math.max(1, Math.ceil(dVo / maxClipSeconds));
    const subDur = Number((dVo / numSubCuts).toFixed(2));

    const useAiImg = Boolean(clip._ai_image_path && fs.existsSync(clip._ai_image_path));
    const visualPath = useAiImg ? clip._ai_image_path : src?.path;
    const isVisualImage = useAiImg ? true : src?.type === 'image';
    const srcDur = src?.type === 'video' ? Math.max(5, src.duration || 30) : 30;
    const srcW = useAiImg ? (targetFormat === 'short' ? 1080 : 1920) : (src?.width || 1920);
    const srcH = useAiImg ? (targetFormat === 'short' ? 1920 : 1080) : (src?.height || 1080);

    const transformsCycle = ['subtle_zoom_in', 'pan_right', 'subtle_zoom_out', 'pan_left'];
    for (let s = 0; s < numSubCuts; s++) {
      const srcStart = isVisualImage
        ? 0
        : Number(Math.min(Math.max(0, srcDur - subDur), (clip.source_start || 0) + s * subDur).toFixed(2));
      const padForOverlap = s < numSubCuts - 1 ? xfadeDur : 0;
      const segDur = Number(Math.min(maxClipSeconds, Math.max(1.5, subDur + padForOverlap)).toFixed(2));

      renderSegments.push({
        index: segCounter++,
        mode: useAiImg ? 'ai_image' : 'commentary',
        input_path: visualPath,
        is_image: isVisualImage,
        source_width: srcW,
        source_height: srcH,
        source_start: srcStart,
        duration: segDur,
        transform: s === 0 ? (clip.transform || 'subtle_zoom_in') : transformsCycle[(i + s) % transformsCycle.length],
        transition_cue: s === 0 ? (clip.transition_cue || 'whoosh_sfx') : 'none',
        xfade_type: xfadePalette[(i + s) % xfadePalette.length],
        overlay_text: s === 0 ? (clip.overlay_text || '') : '',
        audio_file: s === 0 ? segVoPath : '',
        audio_duration: dVo,
        caption_text: s === 0 ? voText : '',
        is_audio_owner: s === 0,
      });
    }
  }

  if (renderSegments.length === 0) {
    throw new Error('لم يتم تجهيز أي مشاهد صالحة للمونتاج.');
  }

  // Compute exact xfade timeline offsets
  let cursor = 0;
  for (let i = 0; i < renderSegments.length; i++) {
    renderSegments[i].timeline_start = Number(cursor.toFixed(3));
    const overlap = i < renderSegments.length - 1 ? xfadeDur : 0;
    cursor += renderSegments[i].duration - overlap;
  }
  const totalTimelineDuration = Number(cursor.toFixed(3));

  // Free local FFmpeg cinematic transition SFX (0 external API calls, 0 cost)
  let sfxPath = '';
  if (cfg.enableSfx !== false) {
    reportProgress({ step: 'sfx', percent: 63, message: 'تجهيز مؤثرات الانتقال الصوتية السينمائية...' });
    try {
      const candidateSfx = path.join(tmpDir, 'whoosh_local_sfx.wav');
      sfxPath = await generateLocalTransitionSfx(candidateSfx);
    } catch {}
  }

  checkCancelled();

  // STEP 5: Render individual visual segments (1 at a time -> minimal RAM even for 20-min videos!)
  const segmentFiles = [];
  for (let i = 0; i < renderSegments.length; i++) {
    checkCancelled();
    const seg = renderSegments[i];
    const segFile = path.join(tmpDir, `seg_${String(seg.index).padStart(4, '0')}.mp4`);
    const pct = 64 + Math.round(((i + 1) / renderSegments.length) * 18);
    reportProgress({
      step: 'rendering_segments',
      percent: pct,
      message: `مونتاج وتجهيز المشاهد: ${i + 1} من ${renderSegments.length}...`,
    });

    if (!fs.existsSync(segFile) || fs.statSync(segFile).size < 5000) {
      await renderVisualSegment({
        inputPath: seg.input_path,
        isImage: seg.is_image,
        sourceStart: seg.source_start,
        duration: seg.duration,
        targetFormat,
        transform: seg.transform,
        isOriginalClip: seg.mode === 'original_clip',
        sourceWidth: seg.source_width,
        sourceHeight: seg.source_height,
        outPath: segFile,
      });
    }
    segmentFiles.push(segFile);
  }

  checkCancelled();

  // STEP 6: Recursive batched xfade transitions
  reportProgress({ step: 'transitions', percent: 83, message: 'جاري دمج الانتقالات السينمائية بين المشاهد...' });
  const transitionedVideoPath = path.join(tmpDir, 'video_xfade_master.mp4');
  await runRecursiveXfade({
    files: segmentFiles,
    durations: renderSegments.map((s) => s.duration),
    transitions: renderSegments.map((s) => s.xfade_type),
    xfadeDur,
    tmpDir,
    outPath: transitionedVideoPath,
    onProgress: ({ message }) => reportProgress({ step: 'transitions', percent: 86, message }),
  });

  checkCancelled();

  // STEP 7: Recursive batched foreground audio mix
  reportProgress({ step: 'audio_mix', percent: 88, message: 'جاري هندسة ومكساج الصوت والموسيقى الخلفية...' });
  const fgAudioWavPath = path.join(tmpDir, 'fg_audio_master.wav');
  const audioItems = renderSegments
    .filter((s) => s.is_audio_owner && s.audio_file && fs.existsSync(s.audio_file))
    .map((s) => ({
      file: s.audio_file,
      delaySec: s.timeline_start,
      gain: s.mode === 'original_clip' ? '1.22' : '1.08',
    }));
  await runRecursiveAudioMix({
    items: audioItems,
    tmpDir,
    outPath: fgAudioWavPath,
  });

  // STEP 8: Generate ASS & SRT captions (Arabic RTL & English)
  const width = targetFormat === 'short' ? 1080 : 1920;
  const height = targetFormat === 'short' ? 1920 : 1080;
  const captionsSrtPath = path.join(AUDIO_DIR, `${job.id}_captions.srt`);
  const captionsAssPath = path.join(tmpDir, 'captions.ass');
  const hasAssEvents = generateAssAndSrt({
    renderSegments,
    totalDuration: totalTimelineDuration,
    srtPath: captionsSrtPath,
    assPath: captionsAssPath,
    width,
    height,
    targetFormat,
    language,
    burnCaptions: cfg.burnCaptions !== false,
    brandWatermark: cfg.brandWatermark !== undefined ? cfg.brandWatermark : settings.brandWatermark,
  });

  // Select SFX cue timestamps (tastefully spaced)
  const sfxCues = [];
  if (sfxPath) {
    const minSpacing = targetFormat === 'long' ? 14.0 : 8.0;
    const maxHits = targetFormat === 'long' ? 24 : 4;
    let lastT = -15;
    for (let i = 1; i < renderSegments.length; i++) {
      const seg = renderSegments[i];
      if (!seg.transition_cue || seg.transition_cue === 'none' || seg.transition_cue === 'hard_cut') continue;
      const boundary = Math.max(0, Number((seg.timeline_start - 0.15).toFixed(2)));
      if (boundary < totalTimelineDuration - 1.0 && boundary - lastT >= minSpacing) {
        sfxCues.push(boundary);
        lastT = boundary;
        if (sfxCues.length >= maxHits) break;
      }
    }
  }

  checkCancelled();

  // STEP 9: Final Master Render
  reportProgress({ step: 'mastering', percent: 91, message: 'جاري تصدير الفيديو النهائي بجودة 1080p وحرق الكابشن...' });
  const outputVideoPath = path.join(OUTPUT_DIR, `${job.id}_final_${targetFormat}.mp4`);
  await renderFinalMaster({
    videoPath: transitionedVideoPath,
    fgAudioPath: fgAudioWavPath,
    bgmPath: cfg.bgmPath || '',
    bgmVolumeDb: Number(cfg.bgmVolumeDb ?? -12),
    sfxPath,
    sfxCues,
    assPath: captionsAssPath,
    hasAssEvents,
    totalDuration: totalTimelineDuration,
    targetFormat,
    showProgressBar: cfg.showProgressBar !== false,
    tmpDir,
    outputPath: outputVideoPath,
  });

  // STEP 10: Optional Viral Thumbnail Generation
  let thumbnailPath = '';
  if (cfg.generateThumbnail !== false) {
    reportProgress({ step: 'thumbnail', percent: 96, message: 'جاري تصميم الصورة المصغرة (Thumbnail) بالذكاء الاصطناعي...' });
    try {
      const thumbRes = await generateImage({
        ...aiAuth,
        preferredModel: settings.geminiImageModel,
        textModel: settings.geminiTextModel,
        prompt: plan.thumbnail_prompt || `High-CTR YouTube thumbnail for ${plan.video_title || cfg.topic}`,
        aspectRatio: targetFormat === 'short' ? '9:16' : '16:9',
        stylePreset: 'thumbnail',
        enhance: false,
        outPath: path.join(IMAGES_DIR, `${job.id}_thumbnail.png`),
      });
      thumbnailPath = thumbRes.path;
    } catch {
      // Never fail the finished video if thumbnail generation hits an issue
    }
  }

  const finalInfo = await probeMedia(outputVideoPath);

  // Clean up temporary render folder
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}

  saveJob({
    status: 'completed',
    step: 'done',
    percent: 100,
    message: 'تم المونتاج بنجاح! الفيديو جاهز للمشاهدة والتحميل على موبايلك.',
    outputs: {
      videoPath: outputVideoPath,
      videoFilename: path.basename(outputVideoPath),
      captionsSrtPath,
      thumbnailPath,
      thumbnailFilename: thumbnailPath ? path.basename(thumbnailPath) : '',
      duration: finalInfo.duration,
      size: finalInfo.size,
      width: finalInfo.width,
      height: finalInfo.height,
      segmentCount: renderSegments.length,
    },
  });
}

runPipeline().catch((err) => {
  if (err.message === 'CANCELLED_BY_USER') return;
  saveJob({
    status: 'failed',
    error: err.message || String(err),
    message: `حدث خطأ: ${err.message || String(err)}`,
  });
  process.exit(1);
});
