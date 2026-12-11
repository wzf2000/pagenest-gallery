// Client-side pre-upload image compression, resize, negative-optimization guard, and transparent HEIC/HEIF handling.

export const COMPRESS_FORMAT_OPTIONS = [
  { id: 'original', labelKey: '保持原图' },
  { id: 'webp', labelKey: '转为 WebP' },
  { id: 'avif', labelKey: '转为 AVIF' },
];

export const COMPRESS_MAX_EDGE_OPTIONS = [
  { id: '0', labelKey: '不限' },
  { id: '3840', label: '3840px' },
  { id: '2560', label: '2560px' },
  { id: '1920', label: '1920px' },
];

export const COMPRESS_QUALITY_OPTIONS = [
  { id: '75', label: '75%' },
  { id: '85', label: '85%' },
  { id: '92', label: '92%' },
];

const HEIC_MIMES = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
  'image/x-heic',
  'image/x-heif',
]);

const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'm4v', 'mkv', 'avi']);

function fileExtension(name) {
  const str = String(name || '');
  const idx = str.lastIndexOf('.');
  return idx > 0 ? str.slice(idx + 1).toLowerCase() : '';
}

export function isHeicFile(file) {
  if (!file) return false;
  const mime = String(file.type || '').toLowerCase();
  if (HEIC_MIMES.has(mime)) return true;
  const ext = fileExtension(file.name);
  return ext === 'heic' || ext === 'heif';
}

export function shouldSkipCompression(file) {
  if (!file) return { skip: true, kind: 'unknown' };
  const mime = String(file.type || '').toLowerCase();
  const ext = fileExtension(file.name);
  if (mime === 'image/gif' || ext === 'gif') return { skip: true, kind: 'gif' };
  if (mime === 'image/svg+xml' || ext === 'svg') return { skip: true, kind: 'svg' };
  if (mime.startsWith('video/') || VIDEO_EXTS.has(ext)) return { skip: true, kind: 'video' };
  return { skip: false, kind: isHeicFile(file) ? 'heic' : 'raster' };
}

export function computeTargetDimensions(width, height, maxEdge) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  const edge = Number(maxEdge) || 0;
  if (w < 1 || h < 1 || edge <= 0 || Math.max(w, h) <= edge) {
    return { width: w, height: h, resized: false };
  }
  const scale = edge / Math.max(w, h);
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    resized: true,
  };
}

export function buildCompressedFilename(originalName, targetMime) {
  const extByMime = {
    'image/webp': 'webp',
    'image/avif': 'avif',
    'image/jpeg': 'jpg',
    'image/png': 'png',
  };
  const nextExt = extByMime[targetMime];
  const base = String(originalName || 'image').trim() || 'image';
  if (!nextExt) return base;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `${stem}.${nextExt}`;
}

export function availableCompressFormats(mediaCapabilities = {}, browserEncoders = { webp: true, avif: false }) {
  const options = [{ id: 'original', labelKey: '保持原图' }];
  if (mediaCapabilities?.webp !== false && browserEncoders?.webp !== false) {
    options.push({ id: 'webp', labelKey: '转为 WebP' });
  }
  if (mediaCapabilities?.avif === true && browserEncoders?.avif === true) {
    options.push({ id: 'avif', labelKey: '转为 AVIF' });
  }
  return options;
}

export function formatCompressionSummary(entry, formatBytes, t = (s) => s) {
  if (!entry) return '';
  const orig = formatBytes(entry.originalSize);
  if (entry.status === 'compressed') {
    const next = formatBytes(entry.processedSize);
    if (entry.processedSize < entry.originalSize && entry.originalSize > 0) {
      const pct = Math.max(1, Math.round(((entry.originalSize - entry.processedSize) / entry.originalSize) * 100));
      return `${orig} → ${next} (-${pct}%)`;
    }
    return `${orig} → ${next} (${entry.targetWidth}×${entry.targetHeight})`;
  }
  if (entry.status === 'reverted') {
    return `${orig} · ${t('已回退原图（压缩未减小体积）')}`;
  }
  if (entry.status === 'skipped') {
    if (entry.kind === 'gif') return `${orig} · ${t('保留 GIF 动图')}`;
    if (entry.kind === 'svg') return `${orig} · ${t('保留 SVG 原图')}`;
    if (entry.kind === 'video') return `${t('视频')} · ${orig}`;
  }
  if (entry.status === 'server-heic') {
    return `${orig} · ${t('服务端将转码 HEIC')}`;
  }
  if (entry.status === 'unsupported') {
    return entry.error || t('当前浏览器无法解码 HEIC/HEIF，且服务端未开启转码；请在 Safari 上传或先转为 WebP/JPEG');
  }
  return orig;
}

let encoderProbePromise = null;

function testCanvasEncoder(mime) {
  return new Promise((resolve) => {
    try {
      if (typeof document === 'undefined') {
        resolve(false);
        return;
      }
      const canvas = document.createElement('canvas');
      canvas.width = 2;
      canvas.height = 2;
      const ctx = canvas.getContext('2d');
      if (!ctx || typeof canvas.toBlob !== 'function') {
        resolve(false);
        return;
      }
      ctx.fillStyle = '#355848';
      ctx.fillRect(0, 0, 2, 2);
      canvas.toBlob(
        (blob) => {
          canvas.width = 0;
          canvas.height = 0;
          resolve(Boolean(blob && blob.size > 0 && blob.type === mime));
        },
        mime,
        0.8,
      );
    } catch {
      resolve(false);
    }
  });
}

export function detectCanvasEncoders() {
  if (!encoderProbePromise) {
    encoderProbePromise = Promise.all([
      testCanvasEncoder('image/webp'),
      testCanvasEncoder('image/avif'),
    ]).then(([webp, avif]) => ({ webp, avif }));
  }
  return encoderProbePromise;
}

async function decodeImageForCanvas(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close?.(),
      };
    } catch {
      // Fall through to HTMLImageElement fallback.
    }
  }
  return new Promise((resolve, reject) => {
    if (typeof Image === 'undefined' || typeof URL === 'undefined') {
      reject(new Error('Image decoding is unavailable in this environment.'));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        release: () => {},
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Unable to decode image.'));
    };
    img.src = url;
  });
}

function encodeCanvasBlob(decoded, targetWidth, targetHeight, mime, qualityPercent) {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx || typeof canvas.toBlob !== 'function') {
      canvas.width = 0;
      canvas.height = 0;
      reject(new Error('Canvas 2D context is unavailable.'));
      return;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.source, 0, 0, targetWidth, targetHeight);
    canvas.toBlob(
      (blob) => {
        canvas.width = 0;
        canvas.height = 0;
        if (!blob || blob.size === 0) {
          reject(new Error('Canvas encoding returned an empty blob.'));
          return;
        }
        resolve(blob);
      },
      mime,
      Math.max(0.1, Math.min(1, Number(qualityPercent) / 100)),
    );
  });
}

function resolveRasterTargetMime(file, requestedFormat, { mediaCapabilities, encoders }) {
  if (requestedFormat === 'webp' && mediaCapabilities?.webp !== false && encoders.webp) {
    return 'image/webp';
  }
  if (requestedFormat === 'avif' && mediaCapabilities?.avif === true && encoders.avif) {
    return 'image/avif';
  }
  const origMime = String(file.type || '').toLowerCase();
  if (origMime === 'image/jpeg' || origMime === 'image/webp' || origMime === 'image/png') {
    return origMime;
  }
  if (mediaCapabilities?.webp !== false && encoders.webp) return 'image/webp';
  return 'image/jpeg';
}

export async function processUploadFile(file, settings = {}, options = {}) {
  const t = typeof options.t === 'function' ? options.t : (s) => s;
  const mediaCapabilities = options.mediaCapabilities || { webp: true, avif: false, heic_server_transcode: false };
  const heicServerTranscode = Boolean(mediaCapabilities.heic_server_transcode);
  const skipCheck = shouldSkipCompression(file);
  if (skipCheck.skip) {
    return {
      status: 'skipped',
      kind: skipCheck.kind,
      file,
      originalSize: file.size,
      processedSize: file.size,
      unsupported: false,
    };
  }

  const format = settings.compressFormat || 'original';
  const maxEdge = Number(settings.compressMaxEdge || 0);
  const quality = Number(settings.compressQuality || 85);
  const encoders = options.encoders || await detectCanvasEncoders();

  if (skipCheck.kind === 'heic') {
    let decoded = null;
    try {
      decoded = await decodeImageForCanvas(file);
    } catch {
      if (heicServerTranscode) {
        return {
          status: 'server-heic',
          kind: 'heic',
          file,
          originalSize: file.size,
          processedSize: file.size,
          unsupported: false,
        };
      }
      return {
        status: 'unsupported',
        kind: 'heic',
        file,
        originalSize: file.size,
        processedSize: file.size,
        unsupported: true,
        error: t('当前浏览器无法解码 HEIC/HEIF，且服务端未开启转码；请在 Safari 上传或先转为 WebP/JPEG'),
      };
    }

    try {
      const target = computeTargetDimensions(decoded.width, decoded.height, maxEdge);
      if (format === 'original' && !target.resized && heicServerTranscode) {
        return {
          status: 'server-heic',
          kind: 'heic',
          file,
          originalSize: file.size,
          processedSize: file.size,
          width: decoded.width,
          height: decoded.height,
          targetWidth: decoded.width,
          targetHeight: decoded.height,
          unsupported: false,
        };
      }
      // Browser natively decoded HEIC (e.g. Safari): transcode cleanly to WebP or JPEG.
      let targetMime = 'image/jpeg';
      if (format === 'avif' && mediaCapabilities.avif === true && encoders.avif) {
        targetMime = 'image/avif';
      } else if (
        (format === 'webp' || format === 'original')
        && mediaCapabilities.webp !== false
        && encoders.webp
      ) {
        targetMime = 'image/webp';
      }
      const blob = await encodeCanvasBlob(decoded, target.width, target.height, targetMime, quality);
      if (blob.type !== targetMime && targetMime !== 'image/jpeg') {
        const fallbackBlob = await encodeCanvasBlob(decoded, target.width, target.height, 'image/jpeg', quality);
        const jpegFile = new File([fallbackBlob], buildCompressedFilename(file.name, 'image/jpeg'), {
          type: 'image/jpeg',
          lastModified: file.lastModified,
        });
        return {
          status: 'compressed',
          kind: 'heic',
          file: jpegFile,
          originalSize: file.size,
          processedSize: jpegFile.size,
          width: decoded.width,
          height: decoded.height,
          targetWidth: target.width,
          targetHeight: target.height,
          resized: target.resized,
          unsupported: false,
        };
      }
      const outFile = new File([blob], buildCompressedFilename(file.name, targetMime), {
        type: targetMime,
        lastModified: file.lastModified,
      });
      return {
        status: 'compressed',
        kind: 'heic',
        file: outFile,
        originalSize: file.size,
        processedSize: outFile.size,
        width: decoded.width,
        height: decoded.height,
        targetWidth: target.width,
        targetHeight: target.height,
        resized: target.resized,
        unsupported: false,
      };
    } finally {
      decoded.release();
    }
  }

  // Standard raster images
  if (format === 'original' && maxEdge <= 0) {
    return {
      status: 'original',
      kind: 'raster',
      file,
      originalSize: file.size,
      processedSize: file.size,
      unsupported: false,
    };
  }

  let decoded;
  try {
    decoded = await decodeImageForCanvas(file);
  } catch {
    return {
      status: 'original',
      kind: 'raster',
      file,
      originalSize: file.size,
      processedSize: file.size,
      unsupported: false,
    };
  }

  try {
    const target = computeTargetDimensions(decoded.width, decoded.height, maxEdge);
    if (format === 'original' && !target.resized) {
      return {
        status: 'original',
        kind: 'raster',
        file,
        originalSize: file.size,
        processedSize: file.size,
        width: decoded.width,
        height: decoded.height,
        targetWidth: decoded.width,
        targetHeight: decoded.height,
        resized: false,
        unsupported: false,
      };
    }

    const targetMime = resolveRasterTargetMime(file, format, { mediaCapabilities, encoders });
    const blob = await encodeCanvasBlob(decoded, target.width, target.height, targetMime, quality);
    if (blob.type !== targetMime) {
      return {
        status: 'reverted',
        kind: 'raster',
        file,
        originalSize: file.size,
        processedSize: file.size,
        width: decoded.width,
        height: decoded.height,
        targetWidth: decoded.width,
        targetHeight: decoded.height,
        resized: false,
        unsupported: false,
      };
    }
    // Negative optimization guard: if size did not decrease and dimensions were not shrunk, keep original.
    if (!target.resized && blob.size >= file.size) {
      return {
        status: 'reverted',
        kind: 'raster',
        file,
        originalSize: file.size,
        processedSize: file.size,
        width: decoded.width,
        height: decoded.height,
        targetWidth: decoded.width,
        targetHeight: decoded.height,
        resized: false,
        unsupported: false,
      };
    }

    const outFile = new File([blob], buildCompressedFilename(file.name, targetMime), {
      type: targetMime,
      lastModified: file.lastModified,
    });
    return {
      status: 'compressed',
      kind: 'raster',
      file: outFile,
      originalSize: file.size,
      processedSize: outFile.size,
      width: decoded.width,
      height: decoded.height,
      targetWidth: target.width,
      targetHeight: target.height,
      resized: target.resized,
      unsupported: false,
    };
  } finally {
    decoded.release();
  }
}
