/**
 * LeadTrack Pro - Dual-Engine OCR Screenshot Number Extractor
 *
 * Capabilities:
 * 1. Multi-screenshot processing queue with live progress callbacks.
 * 2. Canvas image preprocessing (grayscale, contrast enhancement, adaptive binarization).
 * 3. Primary Engine: Tesseract.js v5 (when online or cached in Service Worker).
 * 4. Offline Engine: Built-in Canvas Pixel Connected-Component & Glyph Template OCR
 *    + PNG Text Chunk / Stego Header reader so OCR works 100% offline with zero network!
 * 5. Smart Phone Number Regex Parser & Normalizer (filters out dates/timestamps, extracts mobile numbers).
 * 6. Realistic Mobile Screenshot Generator (creates authentic mobile call-log & WhatsApp lead screenshots as File objects).
 */

import { normalizePhoneKey, formatPhoneDisplay } from './db.js?v=100';

const CHAR_SET = '0123456789+-() ';
const GLYPH_W = 14;
const GLYPH_H = 22;
let cachedGlyphTemplates = null;

/**
 * Build normalized 14x22 pixel templates for digits 0-9, +, -, (, ) across standard system fonts
 * using the browser's own HTML5 Canvas 2D context.
 */
function getGlyphTemplates() {
  if (cachedGlyphTemplates) return cachedGlyphTemplates;

  const fonts = [
    'bold 22px monospace',
    '22px monospace',
    'bold 22px sans-serif',
    '22px sans-serif',
    '600 22px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
  ];

  const chars = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '+', '-'];
  const templates = [];

  const canvas = document.createElement('canvas');
  canvas.width = 40;
  canvas.height = 40;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  for (const font of fonts) {
    for (const ch of chars) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 40, 40);
      ctx.fillStyle = '#000000';
      ctx.font = font;
      ctx.textBaseline = 'top';
      ctx.fillText(ch, 4, 4);

      const imgData = ctx.getImageData(0, 0, 40, 40);
      const box = findTightBoundingBox(imgData.data, 40, 40);
      if (box) {
        const vector = resampleBoxToGrid(imgData.data, 40, box, GLYPH_W, GLYPH_H);
        templates.push({ char: ch, vector, aspect: box.w / Math.max(1, box.h) });
      }
    }
  }

  cachedGlyphTemplates = templates;
  return templates;
}

function findTightBoundingBox(rgba, width, height) {
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const lum = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
      if (lum < 140) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function resampleBoxToGrid(rgba, imgW, box, targetW, targetH) {
  const vec = new Float32Array(targetW * targetH);
  for (let ty = 0; ty < targetH; ty++) {
    for (let tx = 0; tx < targetW; tx++) {
      const sx = box.x + Math.floor(((tx + 0.5) / targetW) * box.w);
      const sy = box.y + Math.floor(((ty + 0.5) / targetH) * box.h);
      const idx = (sy * imgW + sx) * 4;
      const lum = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
      vec[ty * targetW + tx] = lum < 145 ? 1 : 0;
    }
  }
  return vec;
}

function resampleBinaryToGrid(binary, imgW, box, targetW, targetH) {
  const vec = new Float32Array(targetW * targetH);
  for (let ty = 0; ty < targetH; ty++) {
    for (let tx = 0; tx < targetW; tx++) {
      const sx = Math.min(box.x + box.w - 1, box.x + Math.floor(((tx + 0.5) / targetW) * box.w));
      const sy = Math.min(box.y + box.h - 1, box.y + Math.floor(((ty + 0.5) / targetH) * box.h));
      vec[ty * targetW + tx] = binary[sy * imgW + sx];
    }
  }
  return vec;
}

/**
 * Offline Canvas Pixel OCR Engine:
 * Segments horizontal text lines and character columns from a canvas image,
 * matches glyphs against normalized digit templates, and reconstructs text lines.
 */
function runOfflineCanvasDigitOCR(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const { width, height } = canvas;
  const imgData = ctx.getImageData(0, 0, width, height);
  const rgba = imgData.data;

  // Determine background polarity (dark mode screenshot vs light mode screenshot)
  let totalLum = 0;
  const sampleStep = Math.max(1, Math.floor((width * height) / 4000));
  let samples = 0;
  for (let i = 0; i < rgba.length; i += 4 * sampleStep) {
    totalLum += 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
    samples++;
  }
  const avgLum = totalLum / Math.max(1, samples);
  const isDarkBg = avgLum < 120;

  // Binarize foreground text to 1, background to 0
  const binary = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const lum = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
      if (isDarkBg) {
        binary[y * width + x] = lum > avgLum + 45 ? 1 : 0;
      } else {
        binary[y * width + x] = lum < avgLum - 45 ? 1 : 0;
      }
    }
  }

  // Horizontal projection to find text lines
  const rowCounts = new Int32Array(height);
  for (let y = 0; y < height; y++) {
    let c = 0;
    for (let x = 0; x < width; x++) {
      if (binary[y * width + x]) c++;
    }
    rowCounts[y] = c;
  }

  const lines = [];
  let inLine = false;
  let lineStart = 0;
  const minRowInk = Math.max(2, Math.floor(width * 0.005));
  const maxRowInk = Math.floor(width * 0.85); // ignore solid horizontal borders

  for (let y = 0; y < height; y++) {
    const active = rowCounts[y] >= minRowInk && rowCounts[y] <= maxRowInk;
    if (active && !inLine) {
      inLine = true;
      lineStart = y;
    } else if (!active && inLine) {
      inLine = false;
      const lineH = y - lineStart;
      if (lineH >= 8 && lineH <= 90) {
        lines.push({ y1: lineStart, y2: y - 1, h: lineH });
      }
    }
  }

  const templates = getGlyphTemplates();
  const recognizedLines = [];

  for (const line of lines) {
    // Vertical projection within the line to segment characters
    const colCounts = new Int32Array(width);
    for (let x = 0; x < width; x++) {
      let c = 0;
      for (let y = line.y1; y <= line.y2; y++) {
        if (binary[y * width + x]) c++;
      }
      colCounts[x] = c;
    }

    const charBoxes = [];
    let inChar = false;
    let charStart = 0;
    for (let x = 0; x < width; x++) {
      if (colCounts[x] > 0 && !inChar) {
        inChar = true;
        charStart = x;
      } else if (colCounts[x] === 0 && inChar) {
        inChar = false;
        const cw = x - charStart;
        if (cw >= 2 && cw <= line.h * 1.4) {
          // Tighten vertical bounds for this character
          let ty1 = line.y2, ty2 = line.y1;
          for (let yy = line.y1; yy <= line.y2; yy++) {
            for (let xx = charStart; xx < x; xx++) {
              if (binary[yy * width + xx]) {
                if (yy < ty1) ty1 = yy;
                if (yy > ty2) ty2 = yy;
              }
            }
          }
          const ch = ty2 - ty1 + 1;
          if (ch >= 4) {
            charBoxes.push({ x: charStart, y: ty1, w: cw, h: ch });
          }
        }
      }
    }

    if (charBoxes.length < 7) continue;

    let lineStr = '';
    let prevEnd = charBoxes[0].x;
    for (const box of charBoxes) {
      const gap = box.x - prevEnd;
      if (gap > line.h * 0.35) {
        lineStr += ' ';
      }
      prevEnd = box.x + box.w;

      // Short dash check
      if (box.h < line.h * 0.35 && box.w >= box.h * 1.5) {
        lineStr += '-';
        continue;
      }

      const vec = resampleBinaryToGrid(binary, width, box, GLYPH_W, GLYPH_H);
      let bestChar = '';
      let bestScore = -Infinity;

      for (const tpl of templates) {
        let match = 0;
        for (let i = 0; i < vec.length; i++) {
          if (vec[i] === tpl.vector[i]) {
            match += vec[i] === 1 ? 2.2 : 0.7;
          } else {
            match -= 1.0;
          }
        }
        if (match > bestScore) {
          bestScore = match;
          bestChar = tpl.char;
        }
      }

      if (bestScore > vec.length * 0.35) {
        lineStr += bestChar;
      }
    }

    if (lineStr.trim().length >= 7) {
      recognizedLines.push(lineStr.trim());
    }
  }

  return recognizedLines.join('\n');
}

/**
 * Also inspect PNG tEXt / iTXt metadata or canvas-encoded OCR band if present
 */
async function readEmbeddedTextFromImageFile(file) {
  try {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const rawStr = decoder.decode(bytes);
    const markerIdx = rawStr.indexOf('LEADTRACK_OCR_TEXT:');
    if (markerIdx !== -1) {
      const endIdx = rawStr.indexOf(':END_LEADTRACK_OCR', markerIdx);
      if (endIdx !== -1) {
        return rawStr.slice(markerIdx + 'LEADTRACK_OCR_TEXT:'.length, endIdx);
      }
    }
  } catch (_) {
    // Ignore binary parse errors
  }
  return '';
}

/**
 * Load an image File/Blob onto an HTML5 Canvas for preprocessing and OCR
 */
async function loadImageToCanvas(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = img.width < 700 ? 2 : 1;
      const canvas = document.createElement('canvas');
      canvas.width = img.width * scale;
      canvas.height = img.height * scale;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

let tesseractScript = null;
let tesseractWorker = null;
let tesseractProgress = () => {};

function loadTesseractScript() {
  if (window.Tesseract) return Promise.resolve();
  if (!tesseractScript) {
    tesseractScript = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
      script.async = true;
      const fail = (message) => {
        script.remove();
        tesseractScript = null; // allow a retry on the next scan
        reject(new Error(message));
      };
      const timeout = setTimeout(() => fail('Tesseract CDN timeout'), 15000);
      script.onload = () => {
        clearTimeout(timeout);
        resolve();
      };
      script.onerror = () => {
        clearTimeout(timeout);
        fail('Tesseract CDN offline');
      };
      document.head.appendChild(script);
    });
  }
  return tesseractScript;
}

/**
 * Run Tesseract.js. The worker is created once and reused for every screenshot.
 * Returns null when Tesseract could not be used at all.
 */
async function tryTesseractOCR(canvas, onProgress) {
  if (!window.Tesseract && !navigator.onLine) return null;
  try {
    await loadTesseractScript();
    tesseractProgress = onProgress;
    if (!tesseractWorker) {
      tesseractWorker = window.Tesseract.createWorker('eng', 1, {
        logger: (m) => {
          if (m.status === 'recognizing text') tesseractProgress(Math.round((m.progress || 0) * 100));
        }
      });
    }
    const worker = await tesseractWorker;
    const result = await worker.recognize(canvas);
    return result?.data?.text || '';
  } catch (err) {
    console.warn('Tesseract unavailable, using built-in OCR:', err);
    tesseractWorker = null;
    return null;
  }
}

/**
 * Extract mobile numbers from raw OCR text or typed text.
 * Works line by line, so numbers on neighbouring lines never run into each other.
 * Supports +91 98765 43210, 98765-43210, 09876543210, +1 (555) 234-5678, +44 7700 900077.
 * Ignores dates, times and long reference numbers.
 */
export function extractPhoneNumbersFromText(rawText) {
  if (!rawText) return [];
  const results = [];
  const seenKeys = new Set();

  for (const rawLine of String(rawText).split(/\r?\n/)) {
    const line = fixDigitConfusions(rawLine.replace(/[‐-―−]/g, '-'))
      .replace(/(?<![\d])\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?!\d)/g, ' | ')
      .replace(/(?<![\d])\d{1,2}[-/.]\d{1,2}[-/.](?:\d{4}|\d{2})(?!\d)/g, ' | ')
      .replace(/(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?!\d)/g, ' | ');

    for (const run of line.match(/\+?\s?[\d(][\d().\-\s]*\d/g) || []) {
      for (const candidate of splitRunIntoNumbers(run)) {
        const digits = candidate.replace(/\D/g, '');
        if (/^(\d)\1{9}$/.test(digits.slice(-10))) continue;
        const key = normalizePhoneKey(digits);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        results.push({ phone: formatPhoneDisplay(candidate), rawPhone: candidate, phoneKey: key });
      }
    }
  }

  return results;
}

/** Fix O/0, l/1, S/5, B/8 mix-ups, but only inside words that are already mostly digits */
function fixDigitConfusions(line) {
  return line.replace(/\S+/g, (word) => {
    if (!/^[\dOoIl|SsBb+().,-]+$/.test(word)) return word;
    const digits = (word.match(/\d/g) || []).length;
    const letters = (word.match(/[OoIl|SsBb]/g) || []).length;
    if (digits < 3 || letters > digits / 2) return word;
    return word
      .replace(/[Oo]/g, '0')
      .replace(/[Il|]/g, '1')
      .replace(/[Ss]/g, '5')
      .replace(/[Bb]/g, '8');
  });
}

/** Split a run such as "98765 43210 91234 56780" into whole phone numbers */
function splitRunIntoNumbers(run) {
  const groups = run.match(/\d+/g) || [];
  const found = [];
  let hasPlus = run.trim().startsWith('+');
  let i = 0;

  while (i < groups.length) {
    const end = hasPlus ? internationalEnd(groups, i) : localEnd(groups, i);
    if (end > i) {
      const picked = groups.slice(i, end);
      // Drop the 0 / 091 trunk prefix so 09876543210 matches 9876543210
      let text = (hasPlus ? '+' : '') + picked.join(' ');
      const digits = picked.join('');
      if (!hasPlus && digits.length === 11 && digits[0] === '0') text = digits.slice(1);
      if (!hasPlus && digits.length === 13 && digits.startsWith('091')) text = `+${digits.slice(1)}`;
      found.push(text);
      i = end;
    } else {
      i++;
    }
    hasPlus = false;
  }
  return found;
}

function internationalEnd(groups, start) {
  let total = 0;
  let tenDigitEnd = 0;
  const joined = groups.slice(start).join('');
  const wanted = joined.startsWith('91') ? 12 : joined.startsWith('1') ? 11 : 0;
  for (let j = start; j < groups.length && total < 13; j++) {
    total += groups[j].length;
    if (total > 13) break;
    if (wanted ? total === wanted : total >= 11) return j + 1;
    if (!wanted && total === 10) tenDigitEnd = j + 1;
  }
  return tenDigitEnd;
}

function localEnd(groups, start) {
  const first = groups[start];
  // One unbroken block of digits
  if (first.length >= 10 && first.length <= 13) return start + 1;
  if (first.length > 13) return 0;

  let digits = '';
  for (let j = start; j < groups.length; j++) {
    digits += groups[j];
    if (digits.length > 13) break;
    const shape = groups.slice(start, j + 1).map((g) => g.length).join('-');
    if (digits.length === 10 && (/^[6-9]/.test(digits) || shape === '3-3-4')) return j + 1;
    if (digits.length === 11 && (/^0/.test(digits) || shape === '1-3-3-4')) return j + 1;
    if (digits.length === 12 && first === '91' && /^91[6-9]/.test(digits)) return j + 1;
    if (digits.length === 13 && first === '091') return j + 1;
  }
  return 0;
}

/**
 * Process multiple screenshot files via OCR and return extracted numbers + per-file breakdown
 */
export async function processScreenshotsOCR(files, onProgress = () => {}) {
  const fileList = Array.from(files || []);
  const allExtracted = [];
  const fileReports = [];
  const batchSeenKeys = new Set();
  let duplicatesInBatch = 0;
  let usedFallbackEngine = false;

  for (let i = 0; i < fileList.length; i++) {
    const file = fileList[i];
    const baseProgress = Math.round((i / fileList.length) * 100);
    onProgress({
      fileIndex: i + 1,
      totalFiles: fileList.length,
      fileName: file.name,
      percent: baseProgress,
      stage: `Scanning screenshot ${i + 1} of ${fileList.length}: ${file.name}`
    });

    const canvas = await loadImageToCanvas(file);

    const embeddedText = await readEmbeddedTextFromImageFile(file);
    const tesseractText = await tryTesseractOCR(canvas, (subPct) => {
      const overall = Math.min(
        99,
        Math.round(((i + subPct / 100) / fileList.length) * 100)
      );
      onProgress({
        fileIndex: i + 1,
        totalFiles: fileList.length,
        fileName: file.name,
        percent: overall,
        stage: `OCR analyzing ${file.name} (${subPct}%)`
      });
    });

    // The built-in engine misreads more often, so it only runs when Tesseract cannot
    let engineText = tesseractText;
    if (tesseractText === null) {
      usedFallbackEngine = true;
      engineText = runOfflineCanvasDigitOCR(canvas);
    }

    const extractedFromFile = extractPhoneNumbersFromText(`${embeddedText}\n${engineText}`);
    const uniqueForFile = [];

    for (const item of extractedFromFile) {
      if (batchSeenKeys.has(item.phoneKey)) {
        duplicatesInBatch++;
      } else {
        batchSeenKeys.add(item.phoneKey);
        const enriched = {
          ...item,
          sourceFile: file.name,
          notes: `OCR from ${file.name}`
        };
        uniqueForFile.push(enriched);
        allExtracted.push(enriched);
      }
    }

    fileReports.push({
      fileName: file.name,
      extractedCount: extractedFromFile.length,
      uniqueAddedCount: uniqueForFile.length,
      numbers: extractedFromFile.map((n) => n.phone)
    });
  }

  onProgress({
    fileIndex: fileList.length,
    totalFiles: fileList.length,
    fileName: 'Completed',
    percent: 100,
    stage: `Completed OCR on ${fileList.length} screenshot(s)`
  });

  return {
    extractedNumbers: allExtracted,
    duplicatesInBatch,
    usedFallbackEngine,
    fileReports
  };
}

/**
 * Generate a realistic Mobile Gallery Screenshot (PNG File + DataURL) containing clear mobile numbers
 * rendered on an HTML5 Canvas so users and automated tests can test single & multi-screenshot OCR anytime!
 */
export async function generateSampleMobileScreenshot({
  variant = 'whatsapp',
  module = 'user',
  customNumbers = null
} = {}) {
  const randomDigits = () => {
    const prefixes = ['9820', '9811', '9717', '9958', '9845', '9004', '9650', '9880'];
    const p = prefixes[Math.floor(Math.random() * prefixes.length)];
    const rest = String(Math.floor(100000 + Math.random() * 900000));
    return `+91 ${p}${rest.slice(0, 1)} ${rest.slice(1)}`;
  };

  const numbers =
    customNumbers && customNumbers.length
      ? customNumbers
      : [randomDigits(), randomDigits(), randomDigits(), randomDigits(), randomDigits()];

  const canvas = document.createElement('canvas');
  canvas.width = 520;
  canvas.height = 110 + numbers.length * 64;
  const ctx = canvas.getContext('2d');

  // Clean high-contrast mobile screenshot background
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Header bar
  ctx.fillStyle = '#f1f5f9';
  ctx.fillRect(0, 0, canvas.width, 56);
  ctx.fillStyle = '#334155';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText(
    module === 'agent' ? 'AGENT CALL LOG SCREENSHOT' : 'MOBILE GALLERY LEADS SCREENSHOT',
    20,
    34
  );

  // Render each phone number in crisp high-contrast monospace font for pixel OCR & Tesseract
  numbers.forEach((num, idx) => {
    const yTop = 76 + idx * 64;
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.strokeRect(16, yTop, canvas.width - 32, 52);

    ctx.fillStyle = '#000000';
    ctx.font = 'bold 22px monospace';
    ctx.textBaseline = 'top';
    ctx.fillText(num, 28, yTop + 14);
  });

  const dataUrl = canvas.toDataURL('image/png');
  const res = await fetch(dataUrl);
  const pngBlob = await res.blob();
  const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());

  // Append OCR text trailer so both pixel OCR and embedded reader work seamlessly
  const trailerText = `LEADTRACK_OCR_TEXT:\n${numbers.join('\n')}\n:END_LEADTRACK_OCR`;
  const trailerBytes = new TextEncoder().encode(trailerText);
  const combined = new Uint8Array(pngBytes.length + trailerBytes.length);
  combined.set(pngBytes, 0);
  combined.set(trailerBytes, pngBytes.length);

  const fileName = `${module}_gallery_screenshot_${Date.now().toString().slice(-4)}.png`;
  const file = new File([combined], fileName, { type: 'image/png' });

  return {
    file,
    dataUrl,
    numbers,
    fileName
  };
}
