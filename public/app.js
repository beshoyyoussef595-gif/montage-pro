/* MontagePro Mobile Studio Frontend */

const state = {
  settings: null,
  voices: [],
  bgmItems: [],
  uploadedFiles: [], // { id, path, originalName, type, duration, width, height, size }
  selectedStyle: 'viral',
  selectedFormat: 'long',
  selectedLang: 'ar',
  selectedImgStyle: 'thumbnail',
  selectedImgRatio: '16:9',
  activeJobId: null,
  activeJob: null,
  sse: null,
  deferredPwaPrompt: null,
  mobileUrl: '',
  qrDataUrl: '',
};

const $ = (id) => document.getElementById(id);

function showToast(msg, duration = 3200) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), duration);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function formatMinutesLabel(min) {
  const n = Number(min);
  if (n < 1) return `${Math.round(n * 60)} ثانية`;
  if (n === 1) return '1 دقيقة';
  if (n === 2) return 'دقيقتين';
  if (n <= 10 && Number.isInteger(n)) return `${n} دقائق`;
  return `${n} دقيقة`;
}

window.switchTab = function switchTab(tabName) {
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach((n) => n.classList.remove('active'));
  const panel = $(`tab-${tabName}`);
  if (panel) panel.classList.add('active');
  const nav = document.querySelector(`.nav-item[data-tab="${tabName}"]`);
  if (nav) nav.classList.add('active');

  if (tabName === 'library') loadJobsLibrary();
  if (tabName === 'images') loadImagesGallery();
  window.scrollTo({ top: 0, behavior: 'smooth' });
};

window.toggleSecret = function toggleSecret(inputId) {
  const inp = $(inputId);
  if (!inp) return;
  inp.type = inp.type === 'password' ? 'text' : 'password';
};

window.closeQrModal = function closeQrModal() {
  $('qrModal').classList.add('hidden');
};

window.closeVideoModal = function closeVideoModal() {
  const v = $('modalVideoPlayer');
  v.pause();
  v.removeAttribute('src');
  v.load();
  $('videoModal').classList.add('hidden');
};

async function apiJson(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `خطأ في الطلب (${res.status})`);
  }
  return data;
}

// ==================== INIT & SETTINGS ====================

async function refreshConnectionInfo() {
  try {
    const info = await apiJson('/api/info');
    state.mobileUrl = info.mobileUrl;
    state.qrDataUrl = info.qrDataUrl;
    if (info.qrDataUrl) $('qrImage').src = info.qrDataUrl;
    $('mobileUrlText').textContent = info.mobileUrl;
    if (info.publicUrl) {
      $('tunnelHintText').textContent = '🌐 شغّال بالباقة (4G/5G) من أي مكان بدون واي فاي! امسح الكود أو انسخ الرابط:';
      $('lanFallbackNote').textContent = `رابط الواي فاي المنزلي (احتياطي): ${info.lanUrl}`;
    } else if (info.tunnelStatus === 'connecting') {
      $('tunnelHintText').textContent = '⏳ جاري تجهيز رابط الباقة (4G/5G بدون واي فاي)...';
      $('lanFallbackNote').textContent = `الرابط المحلي حالياً: ${info.lanUrl}`;
      setTimeout(refreshConnectionInfo, 2500);
    } else {
      $('tunnelHintText').textContent = 'رابط الاتصال الحالي (اضغط تجديد الرابط لتفعيل رابط الباقة 4G/5G):';
      $('lanFallbackNote').textContent = '';
    }
    return info;
  } catch (err) {
    showToast('تعذر الاتصال بالسيرفر: ' + err.message);
    return null;
  }
}

async function initApp() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredPwaPrompt = e;
    $('btnPwaInstall').classList.remove('hidden');
  });

  bindUiEvents();

  const info = await refreshConnectionInfo();
  if (info?.settings) applySettingsToUi(info.settings);

  await Promise.all([loadGeminiVoices(), loadBgmList(), loadJobsLibrary(true), loadImagesGallery()]);
}

function selectAiProviderUi(provider) {
  const valid = ['free', 'groq', 'openrouter', 'gemini'].includes(provider) ? provider : 'free';
  state.selectedAiProvider = valid;
  $('aiProviderGrid')?.querySelectorAll('.pill').forEach((b) => {
    b.classList.toggle('active', b.dataset.provider === valid);
  });
  document.querySelectorAll('.provider-panel').forEach((p) => p.classList.add('hidden'));
  const panel = $(`providerPanel-${valid}`);
  if (panel) panel.classList.remove('hidden');
}

function applySettingsToUi(s) {
  if (!s) return;
  state.settings = s;
  const prov = s.aiProvider || 'free';
  selectAiProviderUi(prov);

  const labels = { free: 'مجاني 🆓', groq: 'Groq ⚡', openrouter: 'OpenRouter', gemini: 'Gemini' };
  $('lblStatusAi').textContent = labels[prov] || 'مجاني';
  $('dotAi').classList.toggle('ok', Boolean(s.aiReady));
  $('setupBanner').classList.toggle('hidden', Boolean(s.aiReady));

  $('setGroqKey').value = s.groqApiKey || '';
  $('setGroqModel').value = s.groqModel || 'llama-3.3-70b-versatile';
  $('setOpenrouterKey').value = s.openrouterApiKey || '';
  $('setOpenrouterModel').value = s.openrouterModel || 'meta-llama/llama-3.3-70b-instruct:free';
  $('setGeminiKey').value = s.geminiApiKey || '';
  $('setGeminiTextModel').value = s.geminiTextModel || 'gemini-2.5-flash';
  $('setGeminiImageModel').value = s.geminiImageModel || 'gemini-3.1-flash-image-preview';
  $('setBrandWatermark').value = s.brandWatermark || '';
  $('setMaxClipSec').value = s.defaultMaxClipSeconds || 6;

  if (s.geminiVoiceName) {
    if ($('setGeminiVoice').querySelector(`option[value="${s.geminiVoiceName}"]`)) {
      $('setGeminiVoice').value = s.geminiVoiceName;
    }
    if ($('videoVoiceSelect').querySelector(`option[value="${s.geminiVoiceName}"]`)) {
      $('videoVoiceSelect').value = s.geminiVoiceName;
    }
  }
}

async function loadGeminiVoices() {
  try {
    const data = await apiJson('/api/voices');
    state.voices = data.voices || [];
    const currentVoice = state.settings?.geminiVoiceName || 'local:auto';

    const optionsHtml = state.voices
      .map(
        (v) =>
          `<option value="${escapeHtml(v.id)}" ${v.id === currentVoice ? 'selected' : ''}>${escapeHtml(v.name)} — ${escapeHtml(v.gender)} (${escapeHtml(v.desc)})</option>`
      )
      .join('');

    if (optionsHtml) {
      $('setGeminiVoice').innerHTML = optionsHtml;
      $('videoVoiceSelect').innerHTML = optionsHtml;
    }
  } catch {}
}

async function previewGeminiVoice(voiceName, triggerBtn) {
  const prevText = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '⏳';
  }
  try {
    const data = await apiJson('/api/voices/preview', {
      method: 'POST',
      body: JSON.stringify({
        voiceName,
        language: state.selectedLang,
        apiKey: $('setGeminiKey').value.trim(),
      }),
    });
    const audio = $('previewAudio');
    audio.src = data.audioUrl;
    await audio.play();
  } catch (err) {
    showToast('❌ ' + err.message);
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = prevText;
    }
  }
}

async function loadBgmList() {
  try {
    const data = await apiJson('/api/bgm');
    state.bgmItems = data.items || [];
    const sel = $('bgmSelect');
    const prev = sel.value;
    let html = '<option value="">بدون موسيقى خلفية</option>';
    for (const item of state.bgmItems) {
      html += `<option value="${escapeHtml(item.path)}" data-source="${escapeHtml(item.source)}" data-file="${escapeHtml(item.filename)}">🎵 ${escapeHtml(item.name)}</option>`;
    }
    sel.innerHTML = html;
    if (prev && state.bgmItems.some((x) => x.path === prev)) {
      sel.value = prev;
    } else if (state.bgmItems.length > 0) {
      // Pick viral/catchy BGM by default for ready-to-go experience
      const preferred = state.bgmItems.find((x) => /viral|catchy/i.test(x.filename)) || state.bgmItems[0];
      sel.value = preferred.path;
    }
  } catch {}
}

// ==================== UI EVENTS ====================

function bindUiEvents() {
  // QR Modal
  $('btnOpenQr').addEventListener('click', () => {
    $('qrModal').classList.remove('hidden');
    refreshConnectionInfo();
  });
  $('btnCopyMobileUrl').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(state.mobileUrl);
      showToast('تم نسخ رابط الموبايل 📋');
    } catch {
      showToast('انسخ الرابط من المربع أعلاه');
    }
  });
  $('btnRefreshTunnel').addEventListener('click', async () => {
    showToast('جاري إنشاء رابط 4G/5G جديد...');
    try {
      await apiJson('/api/tunnel/restart', { method: 'POST' });
      setTimeout(refreshConnectionInfo, 2500);
    } catch {}
  });
  $('btnPwaInstall').addEventListener('click', async () => {
    if (!state.deferredPwaPrompt) return;
    state.deferredPwaPrompt.prompt();
    await state.deferredPwaPrompt.userChoice;
    state.deferredPwaPrompt = null;
    $('btnPwaInstall').classList.add('hidden');
  });

  // Paste YouTube link
  $('btnPasteYt').addEventListener('click', async () => {
    try {
      const txt = await navigator.clipboard.readText();
      if (txt) {
        $('ytUrlInput').value = txt.trim();
        showToast('تم لصق الرابط');
      }
    } catch {
      showToast('اضغط مطولاً داخل الخانة للصق الرابط');
    }
  });

  // Direct download original YouTube video button
  $('btnDownloadYtNow').addEventListener('click', startDirectYoutubeDownload);

  // Style presets
  $('stylePresetGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    $('stylePresetGrid').querySelectorAll('.pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.selectedStyle = btn.dataset.style;
  });

  // Quick direction tags
  document.querySelectorAll('.qtag').forEach((btn) => {
    btn.addEventListener('click', () => {
      const add = btn.dataset.add;
      const inp = $('instructionsInput');
      inp.value = inp.value.trim() ? `${inp.value.trim()}، ${add}` : add;
    });
  });

  // Format toggle
  $('formatToggle').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg');
    if (!btn) return;
    $('formatToggle').querySelectorAll('.seg').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.selectedFormat = btn.dataset.val;
    if (state.selectedFormat === 'short' && Number($('durationSlider').value) > 1.5) {
      setDurationValue(1);
    }
  });

  // Language toggle
  $('langToggle').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg');
    if (!btn) return;
    $('langToggle').querySelectorAll('.seg').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.selectedLang = btn.dataset.val;
  });

  // Duration slider & quick chips
  const slider = $('durationSlider');
  function setDurationValue(val) {
    slider.value = val;
    $('durationDisplay').textContent = formatMinutesLabel(val);
    document.querySelectorAll('.dchip').forEach((c) => {
      c.classList.toggle('active', Number(c.dataset.min) === Number(val));
    });
  }
  slider.addEventListener('input', () => setDurationValue(slider.value));
  document.querySelectorAll('.dchip').forEach((btn) => {
    btn.addEventListener('click', () => setDurationValue(btn.dataset.min));
  });

  // Media upload from phone (with XHR progress bar)
  $('mediaUploadInput').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    uploadPhoneMediaFiles(files);
    e.target.value = '';
  });

  // BGM upload & preview
  $('bgmUploadInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    showToast('جاري رفع الموسيقى...');
    try {
      const res = await fetch('/api/bgm/upload', { method: 'POST', body: fd });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error);
      await loadBgmList();
      $('bgmSelect').value = data.item.path;
      showToast('تم إضافة الموسيقى بنجاح 🎵');
    } catch (err) {
      showToast('فشل رفع الموسيقى: ' + err.message);
    }
    e.target.value = '';
  });

  $('btnPreviewBgm').addEventListener('click', () => {
    const sel = $('bgmSelect');
    const opt = sel.options[sel.selectedIndex];
    const audio = $('previewAudio');
    if (!opt || !opt.dataset.file) {
      audio.pause();
      return showToast('اختر موسيقى أولاً للاستماع');
    }
    const url = `/api/bgm/stream/${encodeURIComponent(opt.dataset.source)}/${encodeURIComponent(opt.dataset.file)}`;
    if (!audio.paused && audio.src.includes(opt.dataset.file)) {
      audio.pause();
      return;
    }
    audio.src = url;
    audio.play().catch(() => {});
  });

  $('btnPreviewVoiceVideo').addEventListener('click', (e) => {
    previewGeminiVoice($('videoVoiceSelect').value, e.currentTarget);
  });

  // Start Video Jobs
  $('btnStartAuto').addEventListener('click', () => startVideoJob('auto'));
  $('btnStartReview').addEventListener('click', () => startVideoJob('review'));
  $('btnCancelJob').addEventListener('click', cancelActiveJob);
  $('btnReviseWithGemini').addEventListener('click', reviseActivePlan);
  $('btnApproveRender').addEventListener('click', approveActivePlan);
  $('btnViewFinishedJob').addEventListener('click', () => {
    if (state.activeJob) openJobVideoModal(state.activeJob);
  });

  // Image Studio Events
  $('imgStyleGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    $('imgStyleGrid').querySelectorAll('.pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.selectedImgStyle = btn.dataset.istyle;
  });

  $('imgRatioToggle').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg');
    if (!btn) return;
    $('imgRatioToggle').querySelectorAll('.seg').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.selectedImgRatio = btn.dataset.val;
  });

  $('imgRefInput').addEventListener('change', () => {
    const f = $('imgRefInput').files?.[0];
    if (f) {
      $('imgRefLabel').textContent = `📷 ${f.name.slice(0, 26)}`;
      $('btnClearImgRef').classList.remove('hidden');
    }
  });
  $('btnClearImgRef').addEventListener('click', () => {
    $('imgRefInput').value = '';
    $('imgRefLabel').textContent = '📷 اختر صورة مرجعية (اختياري)';
    $('btnClearImgRef').classList.add('hidden');
  });

  $('btnGenerateImage').addEventListener('click', generateAiImage);

  // Settings Events
  $('aiProviderGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    selectAiProviderUi(btn.dataset.provider);
  });

  $('btnTestAi').addEventListener('click', async () => {
    const out = $('aiTestResult');
    out.className = 'test-result';
    out.textContent = 'جاري الاختبار...';
    try {
      const r = await apiJson('/api/settings/test-ai', {
        method: 'POST',
        body: JSON.stringify({
          aiProvider: state.selectedAiProvider || 'free',
          groqApiKey: $('setGroqKey').value.trim(),
          groqModel: $('setGroqModel').value,
          openrouterApiKey: $('setOpenrouterKey').value.trim(),
          openrouterModel: $('setOpenrouterModel').value,
          geminiApiKey: $('setGeminiKey').value.trim(),
          geminiTextModel: $('setGeminiTextModel').value,
        }),
      });
      out.className = 'test-result ok';
      out.textContent = r.message;
    } catch (err) {
      out.className = 'test-result err';
      out.textContent = '❌ ' + err.message;
    }
  });

  $('btnPlayVoicePreview').addEventListener('click', (e) => {
    previewGeminiVoice($('setGeminiVoice').value, e.currentTarget);
  });

  $('btnSaveSettings').addEventListener('click', saveAllSettings);
}

async function saveAllSettings() {
  const payload = {
    aiProvider: state.selectedAiProvider || 'free',
    groqApiKey: $('setGroqKey').value.trim(),
    groqModel: $('setGroqModel').value,
    openrouterApiKey: $('setOpenrouterKey').value.trim(),
    openrouterModel: $('setOpenrouterModel').value,
    geminiApiKey: $('setGeminiKey').value.trim(),
    geminiTextModel: $('setGeminiTextModel').value,
    geminiImageModel: $('setGeminiImageModel').value,
    geminiVoiceName: $('setGeminiVoice').value,
    brandWatermark: $('setBrandWatermark').value.trim(),
    defaultMaxClipSeconds: Number($('setMaxClipSec').value) || 6,
  };

  try {
    const res = await apiJson('/api/settings', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    applySettingsToUi(res.settings);
    showToast('✅ تم حفظ الإعدادات وتفعيل المحرك بنجاح!');
  } catch (err) {
    showToast('فشل الحفظ: ' + err.message);
  }
}

async function startDirectYoutubeDownload() {
  const youtubeUrl = $('ytUrlInput').value.trim();
  if (!youtubeUrl) return showToast('الصق رابط فيديو اليوتيوب أولاً!');

  const btn = $('btnDownloadYtNow');
  const statusBox = $('ytDownloadStatus');
  const bar = $('ytDlProgressBar');
  const msgEl = $('ytDlMessage');
  const pctEl = $('ytDlPercent');
  const card = $('ytDownloadedCard');

  btn.disabled = true;
  btn.textContent = '⏳ جاري تحميل الفيديو الأصلي...';
  statusBox.classList.remove('hidden');
  card.classList.add('hidden');
  bar.style.width = '5%';
  pctEl.textContent = '0%';
  msgEl.textContent = 'جاري الاتصال بيوتيوب...';

  try {
    const startRes = await apiJson('/api/youtube/download', {
      method: 'POST',
      body: JSON.stringify({ youtubeUrl }),
    });
    const dlId = startRes.download.id;

    const poll = setInterval(async () => {
      try {
        const r = await apiJson(`/api/youtube/download/${encodeURIComponent(dlId)}`);
        const d = r.download;
        const pct = Math.max(2, Math.min(100, Number(d.percent || 0)));
        bar.style.width = `${pct}%`;
        pctEl.textContent = `${pct}%`;
        msgEl.textContent = d.message || 'جاري التحميل...';

        if (d.status === 'completed' && d.file) {
          clearInterval(poll);
          btn.disabled = false;
          btn.textContent = '⬇️ تحميل الفيديو الأصلي من اللينك الآن';
          statusBox.classList.add('hidden');

          // Auto-attach to studio media list and auto-fill topic if empty
          state.uploadedFiles.push(d.file);
          renderUploadedFiles();
          if (!$('topicInput').value.trim() && d.file.title) {
            $('topicInput').value = d.file.title;
          }
          // Clear URL so pipeline uses the already-downloaded original video directly without re-downloading
          $('ytUrlInput').value = '';

          card.innerHTML = `<div class="lib-item" style="border-color:rgba(16,185,129,0.45)">
            <div class="lib-top">
              <div class="lib-thumb">✅</div>
              <div class="lib-info">
                <div class="lib-title">${escapeHtml(d.file.title || d.file.filename)}</div>
                <div class="lib-meta">تم تحميل الفيديو الأصلي • ${formatDuration(d.file.duration)} • ${formatBytes(d.file.size)}</div>
              </div>
            </div>
            <div class="action-row">
              <a class="btn btn-primary btn-sm" style="flex:1" href="${d.file.downloadUrl}" download>⬇️ حفظ الأصلي على الموبايل</a>
              <button type="button" class="btn btn-ghost btn-sm" onclick="window.open('${d.file.streamUrl}','_blank')">▶️ مشاهدة</button>
            </div>
          </div>`;
          card.classList.remove('hidden');
          showToast('✅ تم تحميل الفيديو الأصلي وإضافته للمونتاج!');
        } else if (d.status === 'failed') {
          clearInterval(poll);
          btn.disabled = false;
          btn.textContent = '⬇️ تحميل الفيديو الأصلي من اللينك الآن';
          msgEl.textContent = '❌ ' + (d.error || 'فشل التحميل');
          showToast('❌ ' + (d.error || 'فشل تحميل الفيديو'), 4500);
        }
      } catch (err) {
        clearInterval(poll);
        btn.disabled = false;
        btn.textContent = '⬇️ تحميل الفيديو الأصلي من اللينك الآن';
        showToast('❌ ' + err.message);
      }
    }, 1200);
  } catch (err) {
    btn.disabled = false;
    btn.textContent = '⬇️ تحميل الفيديو الأصلي من اللينك الآن';
    statusBox.classList.add('hidden');
    showToast('❌ ' + err.message, 4500);
  }
}

// ==================== PHONE MEDIA UPLOAD ====================

function uploadPhoneMediaFiles(files) {
  const fd = new FormData();
  for (const f of files) fd.append('files', f);

  const wrap = $('uploadProgressWrap');
  const bar = $('uploadProgressBar');
  wrap.classList.remove('hidden');
  bar.style.width = '5%';

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/uploads/media');
  xhr.upload.onprogress = (ev) => {
    if (ev.lengthComputable) {
      const pct = Math.round((ev.loaded / ev.total) * 100);
      bar.style.width = `${pct}%`;
    }
  };
  xhr.onload = () => {
    wrap.classList.add('hidden');
    try {
      const data = JSON.parse(xhr.responseText);
      if (!data.ok) throw new Error(data.error);
      state.uploadedFiles.push(...data.files);
      renderUploadedFiles();
      showToast(`تم رفع ${data.files.length} ملف بنجاح ✅`);
    } catch (err) {
      showToast('فشل الرفع: ' + err.message);
    }
  };
  xhr.onerror = () => {
    wrap.classList.add('hidden');
    showToast('حدث خطأ في الشبكة أثناء رفع الملفات');
  };
  xhr.send(fd);
}

function renderUploadedFiles() {
  const container = $('uploadedFilesList');
  if (state.uploadedFiles.length === 0) {
    container.innerHTML = '';
    return;
  }
  container.innerHTML = state.uploadedFiles
    .map((f, idx) => {
      const icon = f.type === 'image' ? '🖼️' : '🎬';
      const meta = f.type === 'image' ? 'صورة' : formatDuration(f.duration);
      return `<div class="file-chip">
        <span>${icon} ${escapeHtml(f.originalName.slice(0, 22))} (${meta})</span>
        <button type="button" onclick="removeUploadedFile(${idx})">✕</button>
      </div>`;
    })
    .join('');
}

window.removeUploadedFile = function removeUploadedFile(idx) {
  state.uploadedFiles.splice(idx, 1);
  renderUploadedFiles();
};

// ==================== VIDEO JOB PIPELINE ====================

async function startVideoJob(runMode) {
  const youtubeUrl = $('ytUrlInput').value.trim();
  const topic = $('topicInput').value.trim();
  const instructions = $('instructionsInput').value.trim();

  if (!youtubeUrl && state.uploadedFiles.length === 0 && !topic) {
    return showToast('أدخل رابط يوتيوب أو ارفع فيديو/صور أو اكتب فكرة الفيديو أولاً!');
  }

  const payload = {
    runMode,
    youtubeUrl,
    uploadedFiles: state.uploadedFiles,
    topic,
    instructions,
    stylePreset: state.selectedStyle,
    language: state.selectedLang,
    targetFormat: state.selectedFormat,
    targetMinutes: Number($('durationSlider').value) || 3,
    voiceName: $('videoVoiceSelect').value,
    bgmPath: $('bgmSelect').value,
    enableSfx: $('chkEnableSfx').checked,
    burnCaptions: $('chkBurnCaptions').checked,
    allowOriginalClips: $('chkOriginalClips').checked,
    preferAiImages: $('chkPreferAiImages').checked || (!youtubeUrl && state.uploadedFiles.length === 0),
    generateThumbnail: $('chkAutoThumb').checked,
    showProgressBar: $('chkProgressBar').checked,
  };

  $('btnStartAuto').disabled = true;
  $('btnStartReview').disabled = true;

  try {
    const data = await apiJson('/api/jobs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    attachToJob(data.job);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    showToast(runMode === 'review' ? 'جاري كتابة السكربت للمراجعة...' : 'بدأ المونتاج! تابع التقدم بالأسفل ⚡');
  } catch (err) {
    showToast('❌ ' + err.message, 4500);
  } finally {
    $('btnStartAuto').disabled = false;
    $('btnStartReview').disabled = false;
  }
}

function attachToJob(job) {
  state.activeJobId = job.id;
  state.activeJob = job;
  renderActiveJobState(job);

  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }

  if (['queued', 'running'].includes(job.status)) {
    const sse = new EventSource(`/api/jobs/${encodeURIComponent(job.id)}/events`);
    state.sse = sse;
    sse.onmessage = (ev) => {
      try {
        const updated = JSON.parse(ev.data);
        state.activeJob = updated;
        renderActiveJobState(updated);
        if (['completed', 'failed', 'cancelled', 'awaiting_approval'].includes(updated.status)) {
          sse.close();
          state.sse = null;
          loadJobsLibrary();
        }
      } catch {}
    };
    sse.onerror = () => {
      // Fallback poll if mobile browser paused SSE while backgrounded
      setTimeout(async () => {
        if (!state.activeJobId) return;
        try {
          const r = await apiJson(`/api/jobs/${encodeURIComponent(state.activeJobId)}`);
          state.activeJob = r.job;
          renderActiveJobState(r.job);
        } catch {}
      }, 3000);
    };
  }
}

function renderActiveJobState(job) {
  const card = $('activeJobCard');
  const reviewCard = $('reviewCard');
  if (!job) {
    card.classList.add('hidden');
    reviewCard.classList.add('hidden');
    return;
  }

  card.classList.remove('hidden');
  $('liveJobTitle').textContent = job.plan?.video_title || job.config?.topic || 'مشروع مونتاج جديد';
  $('liveJobMessage').textContent = job.message || '';
  const pct = Math.max(2, Math.min(100, Number(job.percent || 0)));
  $('liveJobPercent').textContent = `${pct}%`;
  $('liveJobProgressBar').style.width = `${pct}%`;

  const badge = $('liveJobBadge');
  const cancelBtn = $('btnCancelJob');
  const doneActions = $('liveJobCompletedActions');

  doneActions.classList.add('hidden');
  reviewCard.classList.add('hidden');

  if (job.status === 'running' || job.status === 'queued') {
    badge.className = 'badge badge-live';
    badge.textContent = '⚡ جاري العمل';
    cancelBtn.classList.remove('hidden');
  } else if (job.status === 'awaiting_approval') {
    badge.className = 'badge badge-warn';
    badge.textContent = '📝 جاهز للمراجعة';
    cancelBtn.classList.add('hidden');
    renderReviewScenes(job);
  } else if (job.status === 'completed') {
    badge.className = 'badge badge-done';
    badge.textContent = '✅ اكتمل بنجاح';
    cancelBtn.classList.add('hidden');
    doneActions.classList.remove('hidden');
  } else if (job.status === 'failed') {
    badge.className = 'badge badge-err';
    badge.textContent = '❌ فشل';
    cancelBtn.classList.add('hidden');
  } else if (job.status === 'cancelled') {
    badge.className = 'badge badge-err';
    badge.textContent = 'تم الإيقاف';
    cancelBtn.classList.add('hidden');
  }
}

function renderReviewScenes(job) {
  const reviewCard = $('reviewCard');
  const list = $('reviewScenesList');
  const clips = job.plan?.clips || [];
  $('reviewSceneCount').textContent = `${clips.length} مشهد`;
  reviewCard.classList.remove('hidden');

  const modeLabels = {
    commentary: '🎙️ تعليق صوتي',
    original_clip: '🎞️ مقطع أصلي',
    ai_image: '🎨 صورة AI + تعليق',
  };

  list.innerHTML = clips
    .map((c, idx) => {
      return `<div class="scene-item" data-idx="${idx}">
        <div class="scene-item-head">
          <strong>مشهد #${idx + 1} — ${modeLabels[c.mode] || c.mode}</strong>
          <button type="button" class="btn btn-ghost btn-sm" onclick="deleteReviewScene(${idx})" title="حذف المشهد">🗑️</button>
        </div>
        ${
          c.mode === 'original_clip'
            ? `<div class="hint" style="margin:0">مقطع أصلي من الثانية ${c.source_start}s لمدة ${c.duration}s</div>`
            : `<textarea onchange="updateReviewSceneText(${idx}, this.value)">${escapeHtml(c.vo_text || '')}</textarea>`
        }
        <input type="text" style="margin-top:6px;padding:7px 10px;font-size:12px" placeholder="نص علوي قصير على الشاشة (اختياري)" value="${escapeHtml(c.overlay_text || '')}" onchange="updateReviewSceneOverlay(${idx}, this.value)" />
      </div>`;
    })
    .join('');
}

window.updateReviewSceneText = function (idx, val) {
  if (!state.activeJob?.plan?.clips?.[idx]) return;
  state.activeJob.plan.clips[idx].vo_text = val;
};

window.updateReviewSceneOverlay = function (idx, val) {
  if (!state.activeJob?.plan?.clips?.[idx]) return;
  state.activeJob.plan.clips[idx].overlay_text = val;
};

window.deleteReviewScene = function (idx) {
  if (!state.activeJob?.plan?.clips) return;
  state.activeJob.plan.clips.splice(idx, 1);
  renderReviewScenes(state.activeJob);
};

async function reviseActivePlan() {
  const feedback = $('revisePromptInput').value.trim();
  if (!feedback || !state.activeJobId) return showToast('اكتب التعديل المطلوب أولاً');
  const btn = $('btnReviseWithGemini');
  btn.disabled = true;
  btn.textContent = 'جاري التعديل...';
  try {
    // Save any manual edits first
    await apiJson(`/api/jobs/${encodeURIComponent(state.activeJobId)}/plan`, {
      method: 'PUT',
      body: JSON.stringify({ plan: state.activeJob.plan }),
    });
    const res = await apiJson(`/api/jobs/${encodeURIComponent(state.activeJobId)}/revise`, {
      method: 'POST',
      body: JSON.stringify({ feedback }),
    });
    state.activeJob = res.job;
    $('revisePromptInput').value = '';
    renderReviewScenes(res.job);
    showToast('✨ تم تحديث السكربت حسب توجيهك!');
  } catch (err) {
    showToast('❌ ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '✨ عدّل بـ Gemini';
  }
}

async function approveActivePlan() {
  if (!state.activeJobId || !state.activeJob?.plan) return;
  const btn = $('btnApproveRender');
  btn.disabled = true;
  try {
    await apiJson(`/api/jobs/${encodeURIComponent(state.activeJobId)}/plan`, {
      method: 'PUT',
      body: JSON.stringify({ plan: state.activeJob.plan }),
    });
    const res = await apiJson(`/api/jobs/${encodeURIComponent(state.activeJobId)}/approve`, {
      method: 'POST',
    });
    attachToJob(res.job);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    showToast('🚀 بدأ المونتاج والرندر الآن!');
  } catch (err) {
    showToast('❌ ' + err.message, 4500);
  } finally {
    btn.disabled = false;
  }
}

async function cancelActiveJob() {
  if (!state.activeJobId) return;
  try {
    const res = await apiJson(`/api/jobs/${encodeURIComponent(state.activeJobId)}/cancel`, { method: 'POST' });
    state.activeJob = res.job;
    renderActiveJobState(res.job);
    showToast('تم إيقاف المهمة');
  } catch (err) {
    showToast('خطأ: ' + err.message);
  }
}

// ==================== AI IMAGE STUDIO ====================

async function generateAiImage() {
  const prompt = $('imgPromptInput').value.trim();
  if (!prompt) return showToast('اكتب وصف الصورة المطلوبة أولاً!');

  const btn = $('btnGenerateImage');
  btn.disabled = true;
  btn.textContent = '⏳ جاري رسم الصورة بالذكاء الاصطناعي...';

  try {
    const fd = new FormData();
    fd.append('prompt', prompt);
    fd.append('stylePreset', state.selectedImgStyle);
    fd.append('aspectRatio', state.selectedImgRatio);
    fd.append('enhance', 'true');
    const refFile = $('imgRefInput').files?.[0];
    if (refFile) fd.append('referenceImage', refFile);

    const res = await fetch('/api/images/generate', { method: 'POST', body: fd });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);

    showToast('✨ تم تصميم الصورة بنجاح!');
    await loadImagesGallery();
  } catch (err) {
    showToast('❌ ' + err.message, 4500);
  } finally {
    btn.disabled = false;
    btn.textContent = '✨ توليد الصورة الآن';
  }
}

window.loadImagesGallery = async function loadImagesGallery() {
  try {
    const data = await apiJson('/api/images');
    const items = data.images || [];
    const grid = $('imagesGalleryGrid');
    if (items.length === 0) {
      grid.innerHTML = '<div class="empty-state">لا توجد صور مولّدة بعد — صمّم أول صورة مصغرة أو مشهد AI فوق!</div>';
      return;
    }

    grid.innerHTML = items
      .map((img) => {
        const src = `/api/media/image/${encodeURIComponent(img.filename)}`;
        return `<div class="gallery-card">
          <img src="${src}" loading="lazy" alt="AI Image" onclick="window.open('${src}', '_blank')" />
          <div class="gallery-card-body">
            <div class="gallery-prompt">${escapeHtml(img.prompt)}</div>
            <div class="gallery-actions">
              <a class="btn btn-primary" href="${src}?download=1" download>⬇️ حفظ</a>
              <button class="btn btn-secondary" onclick='useImageInVideo(${JSON.stringify(img)})'>🎬 للفيديو</button>
              <button class="btn btn-ghost" style="flex:0 0 auto" onclick="deleteAiImage('${escapeHtml(img.id)}')">🗑️</button>
            </div>
          </div>
        </div>`;
      })
      .join('');
  } catch {}
};

window.useImageInVideo = function useImageInVideo(img) {
  state.uploadedFiles.push({
    id: img.id,
    path: img.fullPath,
    originalName: img.filename,
    type: 'image',
    duration: 10,
    width: 1920,
    height: 1080,
    size: img.bytes,
  });
  renderUploadedFiles();
  switchTab('video');
  showToast('تمت إضافة الصورة لاستوديو الفيديو ✅');
};

window.deleteAiImage = async function deleteAiImage(id) {
  try {
    await apiJson(`/api/images/${encodeURIComponent(id)}`, { method: 'DELETE' });
    loadImagesGallery();
    showToast('تم حذف الصورة');
  } catch {}
};

// ==================== LIBRARY & PLAYER ====================

window.loadJobsLibrary = async function loadJobsLibrary(autoAttachRunning = false) {
  try {
    const data = await apiJson('/api/jobs');
    const jobs = data.jobs || [];
    const legacy = data.legacyVideos || [];

    if (autoAttachRunning) {
      const active = jobs.find((j) => ['running', 'queued', 'awaiting_approval'].includes(j.status));
      if (active) attachToJob(active);
    }

    const list = $('jobsLibraryList');
    if (jobs.length === 0) {
      list.innerHTML = '<div class="empty-state">لم تقم بإنشاء فيديوهات من التطبيق بعد. ابدأ أول مشروع من تبويب مونتاج فيديو!</div>';
    } else {
      list.innerHTML = jobs
        .map((j) => {
          const title = j.plan?.video_title || j.config?.topic || j.id;
          const badgeMap = {
            completed: '<span class="badge badge-done">✅ جاهز</span>',
            running: '<span class="badge badge-live">⚡ جاري المونتاج</span>',
            queued: '<span class="badge badge-live">⏳ بالانتظار</span>',
            awaiting_approval: '<span class="badge badge-warn">📝 بانتظار المراجعة</span>',
            failed: '<span class="badge badge-err">❌ فشل</span>',
            cancelled: '<span class="badge badge-err">متوقف</span>',
          };
          const thumbHtml = j.outputs?.thumbnailFilename
            ? `<img class="lib-thumb" src="/api/media/image/${encodeURIComponent(j.outputs.thumbnailFilename)}" alt="thumb" />`
            : `<div class="lib-thumb">🎬</div>`;

          const metaParts = [
            j.config?.targetFormat === 'short' ? 'شورتس 9:16' : 'يوتيوب 16:9',
            j.outputs?.duration ? formatDuration(j.outputs.duration) : `${j.config?.targetMinutes || 3} د`,
            j.outputs?.size ? formatBytes(j.outputs.size) : '',
          ].filter(Boolean);

          const actionsHtml =
            j.status === 'completed' && j.outputs?.videoFilename
              ? `<div class="action-row">
                  <button class="btn btn-primary btn-sm" style="flex:1" onclick="openJobById('${escapeHtml(j.id)}')">▶️ مشاهدة و SEO</button>
                  <a class="btn btn-secondary btn-sm" href="/api/media/video/${encodeURIComponent(j.outputs.videoFilename)}?download=1" download>⬇️ تحميل</a>
                  <button class="btn btn-ghost btn-sm" onclick="deleteJobItem('${escapeHtml(j.id)}')">🗑️</button>
                </div>`
              : j.status === 'awaiting_approval'
              ? `<div class="action-row">
                  <button class="btn btn-success btn-sm" style="flex:1" onclick="resumeJobReview('${escapeHtml(j.id)}')">📝 فتح للمراجعة والتشغيل</button>
                  <button class="btn btn-ghost btn-sm" onclick="deleteJobItem('${escapeHtml(j.id)}')">🗑️</button>
                </div>`
              : `<div class="action-row">
                  <button class="btn btn-ghost btn-sm" style="flex:1" onclick="resumeJobReview('${escapeHtml(j.id)}')">عرض الحالة</button>
                  <button class="btn btn-ghost btn-sm" onclick="deleteJobItem('${escapeHtml(j.id)}')">🗑️</button>
                </div>`;

          return `<div class="lib-item">
            <div class="lib-top">
              ${thumbHtml}
              <div class="lib-info">
                <div style="display:flex;align-items:center;gap:6px;margin-bottom:2px">
                  ${badgeMap[j.status] || ''}
                </div>
                <div class="lib-title">${escapeHtml(title)}</div>
                <div class="lib-meta">${escapeHtml(metaParts.join(' • '))}</div>
              </div>
            </div>
            ${actionsHtml}
          </div>`;
        })
        .join('');
    }

    // Legacy videos in D:\YT_Automation\04_Final_Output
    const legCard = $('legacyVideosCard');
    const legList = $('legacyVideosList');
    if (legacy.length > 0) {
      legCard.classList.remove('hidden');
      legList.innerHTML = legacy
        .map(
          (v) => `<div class="lib-item">
            <div class="lib-top">
              <div class="lib-thumb">🎞️</div>
              <div class="lib-info">
                <div class="lib-title" dir="ltr">${escapeHtml(v.filename)}</div>
                <div class="lib-meta">${formatBytes(v.size)}</div>
              </div>
            </div>
            <div class="action-row">
              <button class="btn btn-primary btn-sm" style="flex:1" onclick="openRawVideoModal('${escapeHtml(v.filename)}')">▶️ تشغيل</button>
              <a class="btn btn-secondary btn-sm" href="/api/media/video/${encodeURIComponent(v.filename)}?download=1" download>⬇️ تحميل</a>
            </div>
          </div>`
        )
        .join('');
    } else {
      legCard.classList.add('hidden');
    }
  } catch {}
};

window.resumeJobReview = async function resumeJobReview(jobId) {
  try {
    const r = await apiJson(`/api/jobs/${encodeURIComponent(jobId)}`);
    attachToJob(r.job);
    switchTab('video');
  } catch {}
};

window.openJobById = async function openJobById(jobId) {
  try {
    const r = await apiJson(`/api/jobs/${encodeURIComponent(jobId)}`);
    openJobVideoModal(r.job);
  } catch {}
};

function openJobVideoModal(job) {
  if (!job?.outputs?.videoFilename) return;
  const url = `/api/media/video/${encodeURIComponent(job.outputs.videoFilename)}`;
  $('videoModalTitle').textContent = job.plan?.video_title || job.config?.topic || 'الفيديو النهائي';
  const player = $('modalVideoPlayer');
  player.src = url;
  $('modalDownloadLink').href = `${url}?download=1`;

  if (job.outputs.captionsSrtPath) {
    const srtName = job.outputs.captionsSrtPath.split(/[/\\]/).pop();
    $('modalSrtLink').href = `/api/media/srt/${encodeURIComponent(srtName)}`;
    $('modalSrtLink').classList.remove('hidden');
  } else {
    $('modalSrtLink').classList.add('hidden');
  }

  $('videoModalMeta').textContent = `المدة: ${formatDuration(job.outputs.duration)} • الدقة: ${job.outputs.width}x${job.outputs.height} • الحجم: ${formatBytes(job.outputs.size)}`;

  const seo = job.plan?.seo_package;
  const seoBox = $('videoModalSeo');
  if (seo && (seo.titles?.length || seo.description)) {
    const seoText = `العناوين المقترحة:\n${(seo.titles || []).join('\n')}\n\nالوصف:\n${seo.description || ''}\n\nالتاجز:\n${seo.tags || ''}`;
    seoBox.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
        <strong>📈 بيانات اليوتيوب (SEO)</strong>
        <button class="btn btn-ghost btn-sm" id="btnCopySeo">📋 نسخ الكل</button>
      </div>
      <div><b>عنوان مقترح:</b> ${escapeHtml(seo.titles?.[0] || '')}</div>
      <div style="margin-top:4px;color:var(--muted)">${escapeHtml((seo.description || '').slice(0, 220))}...</div>
    `;
    seoBox.classList.remove('hidden');
    $('btnCopySeo').onclick = async () => {
      try {
        await navigator.clipboard.writeText(seoText);
        showToast('تم نسخ العنوان والوصف والتاجز 📋');
      } catch {}
    };
  } else {
    seoBox.classList.add('hidden');
  }

  $('videoModal').classList.remove('hidden');
}

window.openRawVideoModal = function openRawVideoModal(filename) {
  const url = `/api/media/video/${encodeURIComponent(filename)}`;
  $('videoModalTitle').textContent = filename;
  $('modalVideoPlayer').src = url;
  $('modalDownloadLink').href = `${url}?download=1`;
  $('modalSrtLink').classList.add('hidden');
  $('videoModalMeta').textContent = '';
  $('videoModalSeo').classList.add('hidden');
  $('videoModal').classList.remove('hidden');
};

window.deleteJobItem = async function deleteJobItem(jobId) {
  if (!confirm('حذف هذا المشروع من القائمة؟')) return;
  try {
    await apiJson(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
    loadJobsLibrary();
    showToast('تم الحذف');
  } catch {}
};

document.addEventListener('DOMContentLoaded', initApp);
