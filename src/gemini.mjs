import fs from 'node:fs';
import path from 'node:path';

const TEXT_FALLBACK_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-flash-latest',
];

const IMAGE_FALLBACK_MODELS = [
  'gemini-3.1-flash-image-preview',
  'nano-banana-pro-preview',
  'gemini-3-pro-image-preview',
  'gemini-2.5-flash-image',
];

const TTS_FALLBACK_MODELS = [
  'gemini-2.5-flash-preview-tts',
  'gemini-2.5-pro-preview-tts',
];

export const GEMINI_VOICES = [
  { id: 'Orus', name: 'أوروس (Orus)', gender: 'رجالي', desc: 'صوت فخم وعميق — ممتاز للقصص والوثائقيات' },
  { id: 'Puck', name: 'باك (Puck)', gender: 'رجالي', desc: 'حماسي وحيوي — ممتاز للفيديوهات الفيرال والشورتس' },
  { id: 'Charon', name: 'شارون (Charon)', gender: 'رجالي', desc: 'واثق وإخباري — ممتاز للتحليل والأخبار' },
  { id: 'Fenrir', name: 'فنرير (Fenrir)', gender: 'رجالي', desc: 'درامي ومشوّق — ممتاز للأسرار والغموض' },
  { id: 'Kore', name: 'كوري (Kore)', gender: 'نسائي', desc: 'واضح واحترافي — ممتاز للشرح والترندات' },
  { id: 'Aoede', name: 'أوديه (Aoede)', gender: 'نسائي', desc: 'دافئ وقصصي — ممتاز للحكايات والمحتوى الثقافي' },
  { id: 'Zephyr', name: 'زيفير (Zephyr)', gender: 'نسائي', desc: 'نشيط وسريع — ممتاز للريلز والشورتس' },
  { id: 'Leda', name: 'ليدا (Leda)', gender: 'نسائي', desc: 'هادئ ومريح — ممتاز للمحتوى التعليمي' },
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function pcmToWavBuffer(pcmBuffer, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) {
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcmBuffer.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmBuffer]);
}

function cleanNarrationForGeminiTts(rawScript) {
  return String(rawScript || '')
    .replace(/\[short\s+pause\]/gi, '، ')
    .replace(/\[pause\]/gi, '... ')
    .replace(/\[(?:breath|exhale|inhale|sigh|beat|نفس|وقفة قصيرة|وقفة)\]/gi, ' ')
    .replace(/\[[^\]]{1,45}\]/g, ' ')
    .replace(/<break[^>]*>/gi, '... ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export async function synthesizeGeminiSpeech({
  apiKey,
  ttsModel = 'gemini-2.5-flash-preview-tts',
  voiceName = 'Orus',
  text,
  language = 'ar',
  stylePreset = 'viral',
  outPath,
  onWait = () => {},
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('مفتاح Gemini API غير موجود. أضفه في الإعدادات أولاً.');
  }
  const cleanText = cleanNarrationForGeminiTts(text);
  if (!cleanText) {
    throw new Error('النص فارغ ولا يمكن تحويله إلى صوت.');
  }

  const toneGuide = {
    viral: language === 'ar' ? 'اقرأ النص التالي بحماس وتشويق وإيقاع سريع جذاب كصانع محتوى يوتيوب محترف:' : 'Read the following script in an energetic, punchy, engaging YouTube narrator voice:',
    storytelling: language === 'ar' ? 'اقرأ النص التالي بأسلوب قصصي سينمائي دافئ ومعبّر:' : 'Read the following script in a warm, dramatic cinematic documentary voice:',
    analytical: language === 'ar' ? 'اقرأ النص التالي بنبرة واثقة وواضحة ومقنعة:' : 'Read the following script in a clear, confident, analytical narrator voice:',
    news: language === 'ar' ? 'اقرأ النص التالي بنبرة إخبارية سريعة وحماسية:' : 'Read the following script in a crisp, fast-paced breaking news tone:',
    comedy: language === 'ar' ? 'اقرأ النص التالي بخفة دم وحيوية طبيعية:' : 'Read the following script in a witty, playful, expressive tone:',
  }[stylePreset] || '';

  const promptText = toneGuide ? `${toneGuide}\n\n${cleanText}` : cleanText;
  const candidates = Array.from(new Set([ttsModel, ...TTS_FALLBACK_MODELS].filter(Boolean)));
  const validVoice = GEMINI_VOICES.some((v) => v.id === voiceName) ? voiceName : 'Orus';

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  let lastErr = null;

  for (const model of candidates) {
    const cleanModel = model.replace(/^models\//, '');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;

    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: promptText }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: validVoice },
                },
              },
            },
          }),
        });

        if (!res.ok) {
          const errText = await res.text();
          lastErr = new Error(`Gemini TTS (${cleanModel}) HTTP ${res.status}: ${errText.slice(0, 220)}`);
          if (res.status === 401 || res.status === 403) throw lastErr;
          if (res.status === 429 || res.status >= 500) {
            const waitSec = Math.min(25, 4 * attempt);
            onWait(`تنظيم سرعة الطلبات (انتظار ${waitSec} ث)...`);
            await sleep(waitSec * 1000);
            continue;
          }
          break; // try next model
        }

        const data = await res.json();
        const part = data?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
        if (!part) {
          lastErr = new Error(`Gemini TTS (${cleanModel}) لم يرجع بيانات صوت`);
          await sleep(1000);
          continue;
        }

        const rawBuf = Buffer.from(part.inlineData.data, 'base64');
        const mime = String(part.inlineData.mimeType || 'audio/L16;codec=pcm;rate=24000');
        let finalBuf = rawBuf;
        if (/pcm|L16/i.test(mime)) {
          const rateMatch = mime.match(/rate=(\d+)/i);
          const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
          finalBuf = pcmToWavBuffer(rawBuf, sampleRate, 1, 16);
        }
        fs.writeFileSync(outPath, finalBuf);
        return outPath;
      } catch (err) {
        lastErr = err;
        if (/HTTP 401|HTTP 403|API_KEY_INVALID/i.test(String(err.message))) throw err;
        if (attempt < 4) await sleep(1500 * attempt);
      }
    }
  }

  throw lastErr || new Error('تعذر توليد الصوت من Gemini TTS');
}

function cleanJsonString(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();

  // Extract the first balanced top-level JSON object {...} cleanly (handles trailing notes/extra braces)
  const start = s.indexOf('{');
  if (start < 0) return s;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
    } else {
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          return s.slice(start, i + 1);
        }
      }
    }
  }
  const lastBrace = s.lastIndexOf('}');
  return lastBrace > start ? s.slice(start, lastBrace + 1) : s.slice(start);
}

function parseJsonSafe(raw) {
  const extracted = cleanJsonString(raw);
  try {
    return JSON.parse(extracted);
  } catch {
    // Repair common LLM trailing commas before ] or }
    const repaired = extracted.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(repaired);
  }
}

async function callOpenAiCompatible({ baseUrl, apiKey, model, prompt, responseJson = true, temperature = 0.75, maxOutputTokens = 8192, extraHeaders = {} }) {
  const headers = {
    'Content-Type': 'application/json',
    ...(apiKey ? { Authorization: `Bearer ${apiKey.trim()}` } : {}),
    ...extraHeaders,
  };
  const body = {
    model,
    temperature,
    max_tokens: maxOutputTokens,
    messages: [
      {
        role: 'system',
        content: responseJson
          ? 'You are an elite YouTube video production director. Return strictly valid JSON only with no markdown fences or commentary.'
          : 'You are a helpful creative assistant.',
      },
      { role: 'user', content: prompt },
    ],
  };
  if (responseJson && !/pollinations/i.test(baseUrl)) {
    body.response_format = { type: 'json_object' };
  }
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`AI (${model}) HTTP ${res.status}: ${text.slice(0, 240)}`);
  }
  const data = JSON.parse(text);
  const rawText = data?.choices?.[0]?.message?.content || '';
  if (!rawText.trim()) throw new Error(`AI (${model}) returned empty response`);
  if (!responseJson) return { text: rawText.trim(), model };
  return { data: parseJsonSafe(rawText), model };
}

async function callFreeTextFallback({ prompt, responseJson = true, temperature = 0.75 }) {
  return callOpenAiCompatible({
    baseUrl: 'https://text.pollinations.ai/openai',
    apiKey: '',
    model: 'openai',
    prompt,
    responseJson,
    temperature,
    maxOutputTokens: 8192,
  });
}

async function callAiText({
  provider = 'free',
  apiKey = '',
  groqApiKey = '',
  groqModel = 'llama-3.3-70b-versatile',
  openrouterApiKey = '',
  openrouterModel = 'meta-llama/llama-3.3-70b-instruct:free',
  preferredModel = '',
  prompt,
  responseJson = true,
  temperature = 0.75,
  maxOutputTokens = 8192,
}) {
  let lastError = null;

  // 1. Free Zero-Key AI (Pollinations)
  if (provider === 'free') {
    try {
      return await callFreeTextFallback({ prompt, responseJson, temperature });
    } catch (err) {
      lastError = err;
    }
  }

  // 2. Groq Free Ultra-Fast API (Llama 3.3 70B — 14,400 RPD Free!)
  if (provider === 'groq' && groqApiKey && groqApiKey.trim()) {
    const groqModels = Array.from(new Set([groqModel, 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant'].filter(Boolean)));
    for (const gm of groqModels) {
      try {
        return await callOpenAiCompatible({
          baseUrl: 'https://api.groq.com/openai/v1/chat/completions',
          apiKey: groqApiKey,
          model: gm,
          prompt,
          responseJson,
          temperature,
          maxOutputTokens,
        });
      } catch (err) {
        lastError = err;
      }
    }
  }

  // 3. OpenRouter Free API
  if (provider === 'openrouter' && openrouterApiKey && openrouterApiKey.trim()) {
    const orModels = Array.from(
      new Set([
        openrouterModel,
        'meta-llama/llama-3.3-70b-instruct:free',
        'deepseek/deepseek-chat-v3-0324:free',
        'qwen/qwen-2.5-72b-instruct:free',
      ].filter(Boolean))
    );
    for (const om of orModels) {
      try {
        return await callOpenAiCompatible({
          baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
          apiKey: openrouterApiKey,
          model: om,
          prompt,
          responseJson,
          temperature,
          maxOutputTokens,
          extraHeaders: { 'HTTP-Referer': 'http://localhost:3838', 'X-Title': 'MontagePro Studio' },
        });
      } catch (err) {
        lastError = err;
      }
    }
  }

  // 4. Gemini API (when selected or as fallback if key exists)
  if (provider === 'gemini' && apiKey && apiKey.trim()) {
    const candidates = Array.from(new Set([preferredModel, ...TEXT_FALLBACK_MODELS].filter(Boolean)));
    for (const model of candidates) {
      const cleanModel = model.replace(/^models\//, '');
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;
      try {
        const body = {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature,
            maxOutputTokens,
            ...(responseJson ? { responseMimeType: 'application/json' } : {}),
          },
        };
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        if (!res.ok) {
          lastError = new Error(`Gemini (${cleanModel}) HTTP ${res.status}: ${text.slice(0, 240)}`);
          continue;
        }
        const data = JSON.parse(text);
        const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
        if (!rawText.trim()) continue;
        if (!responseJson) return { text: rawText.trim(), model: cleanModel };
        return { data: parseJsonSafe(rawText), model: cleanModel };
      } catch (err) {
        lastError = err;
      }
    }
  }

  // Final automatic safety net: Zero-Key Free AI
  if (provider !== 'free') {
    try {
      return await callFreeTextFallback({ prompt, responseJson, temperature });
    } catch {}
  }

  throw lastError || new Error('تعذر الاتصال بمحرك الذكاء الاصطناعي حالياً');
}

// Keep alias for internal callers
const callGeminiText = callAiText;

export async function testAiProvider({ provider = 'free', geminiApiKey, geminiTextModel, groqApiKey, groqModel, openrouterApiKey, openrouterModel }) {
  try {
    if (provider === 'groq' && (!groqApiKey || !groqApiKey.trim())) {
      return { ok: false, error: 'أدخل مفتاح Groq المجاني أولاً' };
    }
    if (provider === 'openrouter' && (!openrouterApiKey || !openrouterApiKey.trim())) {
      return { ok: false, error: 'أدخل مفتاح OpenRouter المجاني أولاً' };
    }
    if (provider === 'gemini' && (!geminiApiKey || !geminiApiKey.trim())) {
      return { ok: false, error: 'أدخل مفتاح Gemini API أولاً' };
    }

    const res = await callAiText({
      provider,
      apiKey: geminiApiKey,
      preferredModel: geminiTextModel,
      groqApiKey,
      groqModel,
      openrouterApiKey,
      openrouterModel,
      prompt: 'Reply with JSON ONLY: {"status":"ok"}',
      responseJson: true,
      temperature: 0.1,
      maxOutputTokens: 64,
    });
    const labels = {
      free: 'الذكاء الاصطناعي المجاني بدون مفتاح',
      groq: 'Groq المجاني فائق السرعة',
      openrouter: 'OpenRouter المجاني',
      gemini: 'Gemini',
    };
    return {
      ok: true,
      model: res.model,
      message: `متصل بنجاح مع ${labels[provider] || provider} (${res.model}) ✅`,
    };
  } catch (err) {
    return {
      ok: false,
      error: `فشل الاختبار: ${err.message}`,
    };
  }
}

export async function testGeminiKey(apiKey, preferredModel) {
  if (!apiKey || !apiKey.trim()) {
    return { ok: false, error: 'لم يتم إدخال مفتاح Gemini API' };
  }
  try {
    const res = await callGeminiText({
      apiKey,
      preferredModel,
      prompt: 'Reply with JSON: {"status":"ok"}',
      responseJson: true,
      temperature: 0.1,
      maxOutputTokens: 64,
    });
    return {
      ok: true,
      model: res.model,
      message: `تم الاتصال بـ Gemini بنجاح (${res.model})`,
    };
  } catch (err) {
    return {
      ok: false,
      error: `فشل الاتصال بـ Gemini: ${err.message}`,
    };
  }
}

const STYLE_MAP = {
  viral: 'High-retention viral YouTube commentary: punchy 3-second hook, dramatic reveals, fast pacing, curiosity gaps, mini-hooks every 30-45 seconds.',
  storytelling: 'Cinematic documentary storytelling: emotional buildup, suspenseful pauses, vivid narrative flow, strong climax and memorable ending.',
  analytical: 'Deep analytical breakdown: sharp insights, frame-by-frame observations, clear logical structure, authoritative voice.',
  news: 'Fast energetic news & trending recap: crisp facts, high energy, zero fluff, urgent breaking tone.',
  comedy: 'Witty, entertaining, light sarcastic commentary: clever punchlines, playful reactions, engaging rhythm.',
};

function describeSources(sources) {
  if (!sources || sources.length === 0) {
    return 'No source videos provided. Generate cinematic AI visual prompts (`image_prompt`) for every scene so the engine creates AI B-roll scenes.';
  }
  return sources
    .map((s, idx) => {
      if (s.type === 'image') {
        return `- Source #${idx} [IMAGE]: "${s.title || s.filename}" (still image, use with Ken Burns motion)`;
      }
      return `- Source #${idx} [VIDEO]: "${s.title || s.filename}" — duration: ${Math.round(s.duration || 30)}s${s.uploader ? `, channel: ${s.uploader}` : ''}`;
    })
    .join('\n');
}

function normalizeSceneList(rawClips, sources, { maxClipSeconds, allowOriginalClips, preferAiImages }) {
  const safeMax = Math.max(2, Math.min(Number(maxClipSeconds) || 6, 12));
  const videoSources = sources.map((s, idx) => ({ ...s, idx })).filter((s) => s.type === 'video');
  const hasAnySource = sources.length > 0;
  const transforms = ['subtle_zoom_in', 'subtle_zoom_out', 'pan_right', 'pan_left'];
  const cues = ['whoosh_sfx', 'pop_sfx', 'hard_cut', 'whoosh_sfx'];

  return (Array.isArray(rawClips) ? rawClips : []).map((clip, i) => {
    let mode = String(clip.mode || 'commentary').toLowerCase();
    if (mode === 'original_clip' && (!allowOriginalClips || videoSources.length === 0)) {
      mode = 'commentary';
    }
    if (!hasAnySource) {
      mode = 'ai_image';
    } else if (preferAiImages && mode !== 'original_clip' && clip.image_prompt) {
      mode = 'ai_image';
    }
    if (!['commentary', 'original_clip', 'ai_image'].includes(mode)) {
      mode = 'commentary';
    }

    let sourceIndex = Number.isInteger(clip.source_index) ? clip.source_index : 0;
    if (sourceIndex < 0 || sourceIndex >= sources.length) {
      sourceIndex = videoSources.length > 0 ? videoSources[i % videoSources.length].idx : 0;
    }
    if (mode === 'original_clip' && sources[sourceIndex]?.type !== 'video') {
      sourceIndex = videoSources[0].idx;
    }

    const src = sources[sourceIndex];
    const srcDur = src?.type === 'video' ? Math.max(5, Number(src.duration) || 30) : 10;
    const duration = Number(Math.min(safeMax, Math.max(2.0, Number(clip.duration) || 5.0)).toFixed(2));
    const maxStart = Math.max(0, srcDur - duration);
    let sourceStart = Number(clip.source_start || 0);
    if (!Number.isFinite(sourceStart) || sourceStart < 0) sourceStart = 0;
    if (sourceStart > maxStart) {
      sourceStart = maxStart > 0 ? Number(((i * 7.3) % maxStart).toFixed(2)) : 0;
    }

    const voText = mode === 'original_clip' ? '' : String(clip.vo_text || '').trim();
    const validTransforms = ['subtle_zoom_in', 'subtle_zoom_out', 'pan_right', 'pan_left', 'crop_center'];
    const transform = validTransforms.includes(clip.transform) ? clip.transform : transforms[i % transforms.length];

    return {
      index: i + 1,
      mode,
      source_index: sourceIndex,
      source_start: Number(sourceStart.toFixed(2)),
      duration,
      vo_text: voText,
      transform,
      transition_cue: clip.transition_cue || cues[i % cues.length],
      overlay_text: String(clip.overlay_text || '').trim().slice(0, 46),
      image_prompt: String(clip.image_prompt || '').trim(),
      chapter: clip.chapter || '',
    };
  }).filter((c) => c.mode === 'original_clip' || c.vo_text.length > 0);
}

export async function generateVideoPlan({
  provider = 'free',
  apiKey = '',
  groqApiKey = '',
  groqModel = 'llama-3.3-70b-versatile',
  openrouterApiKey = '',
  openrouterModel = 'meta-llama/llama-3.3-70b-instruct:free',
  preferredModel = '',
  topic,
  instructions,
  stylePreset = 'viral',
  language = 'ar',
  targetFormat = 'long',
  targetMinutes = 3,
  maxClipSeconds = 6,
  allowOriginalClips = true,
  preferAiImages = false,
  sources = [],
  transcriptExcerpt = '',
  onProgress = () => {},
}) {
  const aiAuth = { provider, apiKey, groqApiKey, groqModel, openrouterApiKey, openrouterModel, preferredModel };
  const clampedMin = Math.max(0.4, Math.min(20, Number(targetMinutes) || 3));
  const isArabic = language === 'ar';
  const wordsPerMin = isArabic ? 120 : 145;
  const totalTargetWords = Math.max(65, Math.round(clampedMin * wordsPerMin));
  const styleDesc = STYLE_MAP[stylePreset] || STYLE_MAP.viral;
  const sourcesSummary = describeSources(sources);
  const langInstruction = isArabic
    ? 'Write ALL voiceover narration (`vo_text`), `overlay_text`, `seo_package` (titles, description, tags) in natural, engaging, punchy Modern/Conversational Arabic (العربية الفصحى السلسة أو بأسلوب يوتيوب العربي الجذاب حسب التعليمات). Keep `image_prompt` and `thumbnail_prompt` in detailed English for best AI image quality.'
    : 'Write ALL voiceover narration (`vo_text`), `overlay_text`, and `seo_package` in natural, energetic American English.';

  // Short or <= 3.5 min videos: single high-detail Gemini call
  if (clampedMin <= 3.5) {
    onProgress({ step: 'planning', percent: 15, message: 'جاري كتابة السكربت وخطة المونتاج بواسطة Gemini...' });
    const targetScenes = Math.max(5, Math.min(36, Math.round(clampedMin * 10)));
    const prompt = `You are an elite YouTube Video Producer and Montage Director.
Return STRICT JSON ONLY (no markdown fences).

PROJECT SPECS:
- Topic/Title: ${topic || sources[0]?.title || 'Engaging Video Breakdown'}
- User Directing Instructions: ${instructions || 'Make it super engaging, clean, high retention, and professional.'}
- Style Preset: ${styleDesc}
- Format: ${targetFormat === 'short' ? 'Vertical 9:16 Short/Reel' : 'Horizontal 16:9 YouTube Video'}
- Target Duration: ~${clampedMin.toFixed(1)} minutes (~${totalTargetWords} spoken words total across all commentary scenes!)
- Target Number of Scenes: ~${targetScenes} scenes
- Fair Use Max Visual Clip Duration: ${maxClipSeconds} seconds per cut
- Interleaved Original Video Clips Allowed: ${allowOriginalClips && sources.some((s) => s.type === 'video') ? 'YES (include 15-25% original_clip moments with empty vo_text where the original footage speaks for 3-6 seconds!)' : 'NO (use commentary or ai_image only)'}
- Prefer AI Generated Scene Images: ${preferAiImages || sources.length === 0 ? 'YES (provide rich English image_prompt for ai_image scenes, keeping visual style consistent)' : 'Optional (only if helpful)'}

AVAILABLE MEDIA SOURCES:
${sourcesSummary}

SOURCE TRANSCRIPT / CONTEXT (if any):
${(transcriptExcerpt || 'No transcript provided.').slice(0, 7000)}

LANGUAGE RULE:
${langInstruction}

PACING RULES:
- Include natural pacing markers like [short pause] and [pause] inside vo_text.
- Every scene with mode="commentary" or mode="ai_image" MUST have engaging vo_text (20-55 words per scene).
- NEVER invent timestamps outside a source video's duration.
- overlay_text should be short punchy callouts (2-4 words) on key scenes only (leave empty "" on half the scenes so screen stays clean).

REQUIRED JSON SCHEMA:
{
  "video_title": "Main catchy title",
  "sfx_prompt": "Short English ElevenLabs sound effect prompt for transitions",
  "thumbnail_prompt": "Ultra-detailed English prompt for a high-CTR viral YouTube thumbnail (no gibberish text)",
  "seo_package": {
    "titles": ["Title option 1", "Title option 2", "Title option 3"],
    "description": "Engaging YouTube description with hashtags",
    "tags": "comma separated tags under 450 chars"
  },
  "clips": [
    {
      "mode": "commentary | original_clip | ai_image",
      "source_index": 0,
      "source_start": 0,
      "duration": 5.0,
      "vo_text": "Narration for this scene (empty if original_clip)",
      "transform": "subtle_zoom_in | subtle_zoom_out | pan_right | pan_left",
      "transition_cue": "whoosh_sfx | pop_sfx | hard_cut",
      "overlay_text": "SHORT CALLOUT OR EMPTY",
      "image_prompt": "Detailed English scene description if mode is ai_image, else empty"
    }
  ]
}`;

    const { data, model } = await callAiText({
      ...aiAuth,
      prompt,
      responseJson: true,
      maxOutputTokens: 8192,
    });

    const clips = normalizeSceneList(data.clips, sources, {
      maxClipSeconds,
      allowOriginalClips,
      preferAiImages,
    });

    return {
      model,
      video_title: data.video_title || topic || 'مشروع مونتاج جديد',
      language,
      target_format: targetFormat,
      target_minutes: clampedMin,
      sfx_prompt: data.sfx_prompt || 'Clean crisp cinematic whoosh transition sound effect, short and punchy',
      thumbnail_prompt: data.thumbnail_prompt || `High-CTR viral YouTube thumbnail about ${topic || 'trending story'}, dramatic studio lighting, ultra sharp photography, cinematic colors`,
      seo_package: data.seo_package || {
        titles: [data.video_title || topic || 'Video'],
        description: '',
        tags: '',
      },
      chapters: [{ title: data.video_title || topic || 'المشهد الكامل', scene_count: clips.length }],
      clips,
    };
  }

  // Long-form videos (> 3.5 min up to 20 min): Multi-chapter pipeline so it NEVER truncates or loses depth!
  const numChapters = Math.max(3, Math.min(8, Math.round(clampedMin / 2.5)));
  const minutesPerChapter = Number((clampedMin / numChapters).toFixed(2));
  const wordsPerChapter = Math.round(totalTargetWords / numChapters);

  onProgress({
    step: 'planning',
    percent: 10,
    message: `جاري بناء هيكل الفيديو الطويل (${clampedMin} دقيقة — ${numChapters} فصول) بواسطة Gemini...`,
  });

  const outlinePrompt = `You are an elite Long-Form YouTube Documentary & Commentary Producer.
Design a compelling ${numChapters}-chapter master outline for a ~${clampedMin}-minute video (~${totalTargetWords} spoken words total).
Return STRICT JSON ONLY.

PROJECT SPECS:
- Topic/Title: ${topic || sources[0]?.title || 'Deep Dive Breakdown'}
- User Instructions: ${instructions || 'High retention, engaging storytelling, zero filler.'}
- Style: ${styleDesc}
- Available Media:
${sourcesSummary}
- Source Transcript Excerpt:
${(transcriptExcerpt || 'No transcript provided.').slice(0, 6000)}

LANGUAGE RULE:
${langInstruction}

REQUIRED JSON SCHEMA:
{
  "video_title": "Main catchy title",
  "sfx_prompt": "Short English ElevenLabs sound effect prompt",
  "thumbnail_prompt": "Ultra-detailed English prompt for a high-CTR viral YouTube thumbnail",
  "seo_package": {
    "titles": ["Title 1", "Title 2", "Title 3"],
    "description": "Detailed YouTube description with chapter timestamps placeholder and hashtags",
    "tags": "comma separated tags under 450 chars"
  },
  "chapters": [
    {
      "index": 1,
      "title": "Chapter title",
      "angle": "What happens in this chapter, key points, emotional hook, and mini-cliffhanger into the next chapter",
      "target_words": ${wordsPerChapter}
    }
  ]
}`;

  const { data: outline, model } = await callAiText({
    ...aiAuth,
    prompt: outlinePrompt,
    responseJson: true,
    maxOutputTokens: 4096,
  });

  const chapters = Array.isArray(outline.chapters) && outline.chapters.length > 0
    ? outline.chapters.slice(0, numChapters)
    : Array.from({ length: numChapters }, (_, idx) => ({
        index: idx + 1,
        title: `Chapter ${idx + 1}`,
        angle: `Part ${idx + 1} of ${topic || 'the story'}`,
        target_words: wordsPerChapter,
      }));

  const allClips = [];
  let prevEnding = '';
  const transcriptStr = String(transcriptExcerpt || '');
  const sliceLen = Math.ceil(transcriptStr.length / chapters.length);

  for (let cIdx = 0; cIdx < chapters.length; cIdx++) {
    const ch = chapters[cIdx];
    const pct = 12 + Math.round(((cIdx + 1) / chapters.length) * 18);
    onProgress({
      step: 'planning',
      percent: pct,
      message: `جاري كتابة الفصل ${cIdx + 1} من ${chapters.length}: ${ch.title}...`,
    });

    const chWords = Math.max(180, Number(ch.target_words) || wordsPerChapter);
    const chScenes = Math.max(6, Math.min(18, Math.round(minutesPerChapter * 4.5)));
    const tSlice = transcriptStr ? transcriptStr.slice(cIdx * sliceLen, (cIdx + 1) * sliceLen + 600).slice(0, 3000) : '';

    // Distribute source video time window cleanly across chapters
    const chapterSourcesNote = sources
      .map((s, sIdx) => {
        if (s.type === 'image') return `- Source #${sIdx} [IMAGE]: "${s.title || s.filename}"`;
        const dur = Math.max(10, Number(s.duration) || 30);
        const wStart = Math.floor((cIdx / chapters.length) * dur);
        const wEnd = Math.min(Math.floor(dur), Math.ceil(((cIdx + 1) / chapters.length) * dur));
        return `- Source #${sIdx} [VIDEO]: total ${Math.floor(dur)}s (suggested window for this chapter: ${wStart}s to ${wEnd}s, or anywhere inside 0..${Math.floor(dur - 5)}s)`;
      })
      .join('\n');

    const chPrompt = `You are writing Chapter ${cIdx + 1} of ${chapters.length} for the YouTube video "${outline.video_title || topic}".
Return STRICT JSON ONLY: { "clips": [ ... ] }

CHAPTER BRIEF:
- Chapter Title: ${ch.title}
- Chapter Angle: ${ch.angle}
- Target Spoken Words for THIS chapter: ~${chWords} words (IMPORTANT: write rich, complete narration to genuinely reach ~${chWords} words across ~${chScenes} scenes!)
- Previous Chapter Ending (continue smoothly without repeating): ${prevEnding || '(This is the opening hook of the video! Start with an unforgettable 3-second hook.)'}
- ${cIdx === chapters.length - 1 ? 'This is the FINAL chapter: deliver a strong payoff and a natural like/subscribe CTA at the end.' : 'End this chapter with a smooth curiosity bridge into the next chapter.'}
- User Instructions: ${instructions || 'Keep pacing sharp and engaging.'}
- Style: ${styleDesc}
- Fair Use Max Clip Duration: ${maxClipSeconds}s
- Original Clips Allowed: ${allowOriginalClips && sources.some((s) => s.type === 'video') ? 'YES (include 1-2 short original_clip moments per chapter with empty vo_text where appropriate)' : 'NO'}
- Prefer AI Images: ${preferAiImages || sources.length === 0 ? 'YES (write rich consistent English image_prompt for ai_image scenes — reuse a cohesive art style)' : 'NO'}

MEDIA SOURCES:
${chapterSourcesNote || 'No videos: use mode="ai_image" with detailed English image_prompt.'}

RELEVANT TRANSCRIPT EXCERPT:
${tSlice || '(None)'}

LANGUAGE RULE:
${langInstruction}

SCHEMA:
{
  "clips": [
    {
      "mode": "commentary | original_clip | ai_image",
      "source_index": 0,
      "source_start": 0,
      "duration": 5.5,
      "vo_text": "35-65 words of natural narration with [short pause] or [pause] markers",
      "transform": "subtle_zoom_in | subtle_zoom_out | pan_right | pan_left",
      "transition_cue": "whoosh_sfx | pop_sfx | hard_cut",
      "overlay_text": "SHORT CALLOUT OR EMPTY",
      "image_prompt": "Detailed English prompt if ai_image else empty"
    }
  ]
}`;

    const { data: chData } = await callAiText({
      ...aiAuth,
      preferredModel: model,
      prompt: chPrompt,
      responseJson: true,
      maxOutputTokens: 8192,
    });

    const normalized = normalizeSceneList(chData.clips, sources, {
      maxClipSeconds,
      allowOriginalClips,
      preferAiImages,
    }).map((c) => ({ ...c, chapter: ch.title }));

    for (const c of normalized) {
      allClips.push({ ...c, index: allClips.length + 1 });
    }
    const lastSpoken = [...normalized].reverse().find((c) => c.vo_text);
    if (lastSpoken) {
      prevEnding = lastSpoken.vo_text.slice(-260);
    }
  }

  return {
    model,
    video_title: outline.video_title || topic || 'فيديو طويل احترافي',
    language,
    target_format: targetFormat,
    target_minutes: clampedMin,
    sfx_prompt: outline.sfx_prompt || 'Clean crisp cinematic whoosh transition sound effect',
    thumbnail_prompt: outline.thumbnail_prompt || `High-CTR viral YouTube thumbnail for ${outline.video_title || topic}, ultra sharp cinematic photography`,
    seo_package: outline.seo_package || { titles: [outline.video_title || topic], description: '', tags: '' },
    chapters: chapters.map((c) => ({ title: c.title, angle: c.angle })),
    clips: allClips,
  };
}

export async function reviseVideoPlan({ provider = 'free', apiKey = '', groqApiKey = '', groqModel = '', openrouterApiKey = '', openrouterModel = '', preferredModel = '', plan, feedback }) {
  const prompt = `You are revising an existing YouTube montage edit plan based on the user's directing feedback.
Return STRICT JSON ONLY with the updated "clips" array (and optional updated "video_title").
Keep the exact same JSON structure, valid source_index/source_start ranges, and language (${plan.language === 'ar' ? 'Arabic' : 'English'}).

USER FEEDBACK / DIRECTION:
${feedback}

CURRENT PLAN (JSON):
${JSON.stringify({ video_title: plan.video_title, clips: plan.clips.slice(0, 60) }).slice(0, 24000)}

Return: { "video_title": "...", "clips": [ ... ] }`;

  const { data } = await callAiText({
    provider,
    apiKey,
    groqApiKey,
    groqModel,
    openrouterApiKey,
    openrouterModel,
    preferredModel,
    prompt,
    responseJson: true,
    maxOutputTokens: 8192,
  });

  if (!Array.isArray(data.clips) || data.clips.length === 0) {
    throw new Error('لم يُرجع Gemini مشاهد صالحة بعد التعديل');
  }
  return {
    ...plan,
    video_title: data.video_title || plan.video_title,
    clips: data.clips.map((c, idx) => ({ ...c, index: idx + 1 })),
  };
}

const IMAGE_STYLE_PROMPTS = {
  thumbnail: 'High-CTR viral YouTube thumbnail composition, dramatic contrast, expressive lighting, clean focal subject, ultra-sharp editorial photography, vibrant cinematic color grading, zero watermarks, zero gibberish text.',
  cinematic: 'Ultra-realistic cinematic film still, shot on 35mm lens, shallow depth of field, volumetric lighting, rich color grading, 8k photorealistic detail, no text or watermarks.',
  '3d': 'High-end Pixar / Unreal Engine 5 stylized 3D render, global illumination, soft rim lighting, expressive details, crisp textures, no text or watermarks.',
  digital_art: 'Masterpiece digital concept art illustration, dramatic atmosphere, rich brushwork, cinematic lighting, vibrant palette, no text or watermarks.',
  portrait: 'Professional studio editorial portrait photography, softbox lighting, crisp skin details, dramatic blurred backdrop, Leica 85mm look, no text or watermarks.',
};

export async function enhanceImagePrompt({ provider = 'free', apiKey = '', groqApiKey = '', groqModel = '', openrouterApiKey = '', openrouterModel = '', preferredModel = '', rawPrompt, stylePreset = 'cinematic', aspectRatio = '16:9' }) {
  try {
    const styleNote = IMAGE_STYLE_PROMPTS[stylePreset] || IMAGE_STYLE_PROMPTS.cinematic;
    const prompt = `Convert the user's idea (which may be in Arabic or English) into ONE concise, vivid, high-impact English image generation prompt.
- Style direction: ${styleNote}
- Aspect ratio: ${aspectRatio}
- If style is "thumbnail" and the user asked for specific short title text, keep ONLY that short bold text cleanly described; otherwise avoid random text.
- Return ONLY the final English prompt text, nothing else.

User Idea: ${rawPrompt}`;
    const { text } = await callAiText({
      provider,
      apiKey,
      groqApiKey,
      groqModel,
      openrouterApiKey,
      openrouterModel,
      preferredModel,
      prompt,
      responseJson: false,
      temperature: 0.7,
      maxOutputTokens: 350,
    });
    return text || rawPrompt;
  } catch {
    return `${rawPrompt}. ${IMAGE_STYLE_PROMPTS[stylePreset] || ''}`.trim();
  }
}

export async function generateImage({
  provider = 'free',
  apiKey = '',
  groqApiKey = '',
  groqModel = '',
  openrouterApiKey = '',
  openrouterModel = '',
  preferredModel = '',
  textModel = '',
  prompt,
  aspectRatio = '16:9',
  stylePreset = 'cinematic',
  enhance = true,
  referenceImageBase64 = '',
  referenceMimeType = 'image/jpeg',
  outPath,
}) {
  let finalPrompt = String(prompt || '').trim();
  if (!finalPrompt) {
    throw new Error('اكتب وصف الصورة المطلوبة أولاً.');
  }

  if (enhance) {
    finalPrompt = await enhanceImagePrompt({
      provider,
      apiKey,
      groqApiKey,
      groqModel,
      openrouterApiKey,
      openrouterModel,
      preferredModel: textModel,
      rawPrompt: finalPrompt,
      stylePreset,
      aspectRatio,
    });
  }

  let lastErr = null;

  // Use Gemini Image models only when Gemini provider is selected (or reference image provided with Gemini key)
  if (apiKey && apiKey.trim() && (provider === 'gemini' || referenceImageBase64)) {
    const candidates = Array.from(new Set([preferredModel, ...IMAGE_FALLBACK_MODELS].filter(Boolean)));
    const parts = [];
    if (referenceImageBase64) {
      parts.push({
        inlineData: {
          mimeType: referenceMimeType || 'image/jpeg',
          data: referenceImageBase64,
        },
      });
    }
    parts.push({ text: finalPrompt });

    for (const model of candidates) {
      const cleanModel = model.replace(/^models\//, '');
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: {
              responseModalities: ['IMAGE', 'TEXT'],
              imageConfig: { aspectRatio },
            },
          }),
        });
        const text = await res.text();
        if (!res.ok) {
          lastErr = new Error(`Image Model ${cleanModel} (${res.status}): ${text.slice(0, 220)}`);
          continue;
        }
        const data = JSON.parse(text);
        const resParts = data?.candidates?.[0]?.content?.parts || [];
        const imgPart = resParts.find((p) => p.inlineData?.data);
        if (!imgPart) continue;

        const buf = Buffer.from(imgPart.inlineData.data, 'base64');
        const mime = imgPart.inlineData.mimeType || 'image/png';
        const ext = mime.includes('jpeg') || mime.includes('jpg') ? '.jpg' : mime.includes('webp') ? '.webp' : '.png';
        const resolvedPath = outPath.replace(/\.(png|jpg|jpeg|webp)$/i, '') + ext;
        fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
        fs.writeFileSync(resolvedPath, buf);

        return {
          path: resolvedPath,
          mime,
          bytes: buf.length,
          model: cleanModel,
          finalPrompt,
        };
      } catch (err) {
        lastErr = err;
      }
    }
  }

  // 100% Free fallback (Pollinations AI, no extra API key or payment required) if Gemini free tier image quota is unavailable
  try {
    const dimMap = {
      '16:9': { w: 1280, h: 720 },
      '9:16': { w: 720, h: 1280 },
      '1:1': { w: 1024, h: 1024 },
      '4:5': { w: 896, h: 1120 },
      '3:4': { w: 864, h: 1152 },
    };
    const dims = dimMap[aspectRatio] || dimMap['16:9'];
    const seed = Math.floor(Math.random() * 999999);
    const pollUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(finalPrompt.slice(0, 600))}?width=${dims.w}&height=${dims.h}&seed=${seed}&nologo=true`;
    const pRes = await fetch(pollUrl);
    if (pRes.ok) {
      const buf = Buffer.from(await pRes.arrayBuffer());
      if (buf.length > 5000) {
        const resolvedPath = outPath.replace(/\.(png|jpg|jpeg|webp)$/i, '') + '.jpg';
        fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
        fs.writeFileSync(resolvedPath, buf);
        return {
          path: resolvedPath,
          mime: 'image/jpeg',
          bytes: buf.length,
          model: 'free-ai-image-fallback',
          finalPrompt,
        };
      }
    }
  } catch {}

  throw lastErr || new Error('تعذر توليد الصورة حالياً — حاول مرة أخرى بعد لحظة.');
}
