/**
 * Backup file formats: CSV (opens in Excel/Sheets, can be restored) and
 * PDF (for reading, printing and sharing).
 */
import { normalizePhoneKey, toDateKey, isFollowUpDone } from './db.js?v=103';

/* ---------- CSV ---------- */
export const CSV_HEADERS = [
  { key: 'list', label: 'List' },
  { key: 'phone', label: 'Mobile Number' },
  { key: 'status', label: 'Status' },
  { key: 'importDateKey', label: 'Date' },
  { key: 'notes', label: 'Notes' },
  { key: 'followUp', label: 'Follow-up' }
];

export function csvRows(stores) {
  const rows = (list, records) =>
    records.map((r) => ({ list, phone: r.phone, status: r.status, importDateKey: r.importDateKey, notes: r.notes || '', followUp: isFollowUpDone(r) ? '' : r.followUp }));
  return [...rows('User', stores.user_numbers), ...rows('Agent', stores.agent_numbers)];
}

function parseCsv(text) {
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.split(/\r?\n/, 1)[0];
  const sep = [',', ';', '\t'].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0];
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim()));
}

/** Excel often rewrites 2026-11-30 as 30-11-2026 or 11/30/2026 */
function parseDateKey(value) {
  const v = value.trim();
  let y, m, d;
  let match = v.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (match) [, y, m, d] = match.map(Number);
  else {
    match = v.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/);
    if (!match) return null;
    [, d, m, y] = match.map(Number);
    if (m > 12) [d, m] = [m, d];
    if (y < 100) y += 2000;
  }
  const date = new Date(y, m - 1, d, 12);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? toDateKey(date) : null;
}

/**
 * Turn a CSV into the same structure as a full backup so both use one restore path.
 * `existingImports` stops numbers that already have an import record being counted twice.
 */
export function csvToBackup(text, fileName, existingImports) {
  const [header, ...body] = parseCsv(text);
  const col = (pattern) => (header || []).findIndex((h) => pattern.test(h.trim()));
  const cols = {
    list: col(/^list$/i),
    phone: col(/^(mobile( number)?|phone( number)?|number)$/i),
    status: col(/^status$/i),
    date: col(/^date$/i),
    notes: col(/^notes?$/i),
    follow: col(/^follow[- ]?up$/i)
  };
  if (cols.phone === -1) throw new Error('This CSV has no "Mobile Number" column.');
  const fromName = /^user_numbers/i.test(fileName) ? 'user' : /^agent_numbers/i.test(fileName) ? 'agent' : null;
  if (cols.list === -1 && !fromName) throw new Error('This CSV needs a "List" column with User or Agent.');

  const stores = { user_numbers: [], agent_numbers: [], agents: [], import_history: [], status_history: [], activity_log: [] };
  const counted = { user: new Set(), agent: new Set() };
  existingImports.forEach((imp) => (imp.numbers || []).forEach((n) => counted[imp.module]?.add(normalizePhoneKey(n))));

  const batches = new Map();
  const todayKey = toDateKey(new Date());
  const stamp = Date.now();
  let invalid = 0;

  body.forEach((cells, i) => {
    const get = (c) => (c === -1 ? '' : (cells[c] || '').trim().replace(/^'(?=[=+\-@])/, ''));
    const phone = get(cols.phone);
    const listText = cols.list === -1 ? fromName : get(cols.list).toLowerCase();
    const module = /^users?$/.test(listText) ? 'user' : /^agents?$/.test(listText) ? 'agent' : null;
    // 9.19877E+11 means a spreadsheet already destroyed the digits
    if (!module || /\d[eE]\+?\d/.test(phone) || normalizePhoneKey(phone).length < 7) {
      invalid++;
      return;
    }
    const statusText = get(cols.status).toLowerCase();
    const status = ['positive', 'negative', 'pending'].includes(statusText) ? statusText : 'pending';
    const parsed = parseDateKey(get(cols.date));
    const dateKey = parsed && parsed <= todayKey ? parsed : todayKey;
    const time = new Date(`${dateKey}T12:00:00`).toISOString();
    const id = `${module}-num-${stamp}-csv${i}`;

    stores[`${module}_numbers`].push({
      id, phone, rawPhone: phone, status, sourceType: 'manual', sourceFile: fileName, notes: get(cols.notes), followUp: parseDateKey(get(cols.follow)),
      importedAt: time, importDateKey: dateKey, updatedAt: time, statusUpdatedAt: time
    });
    stores.status_history.push({
      id: `st-${stamp}-csv${i}`, numberId: id, phone, module, previousStatus: null, newStatus: status,
      reason: 'Restored from CSV', timestamp: time, dateKey
    });

    const key = normalizePhoneKey(phone);
    if (counted[module].has(key)) return;
    counted[module].add(key);
    const batchKey = `${module}-${dateKey}`;
    if (!batches.has(batchKey)) {
      batches.set(batchKey, {
        id: `imp-${stamp}-csv-${batchKey}`, module, sourceType: 'manual', sourceFiles: [fileName],
        importedCount: 0, duplicateCount: 0, numbers: [], timestamp: time, dateKey
      });
    }
    const batch = batches.get(batchKey);
    batch.numbers.push(phone);
    batch.importedCount++;
  });

  stores.import_history = [...batches.values()];
  return { backup: { app: 'leadtrack-backup', version: 1, stores }, invalid };
}

/* ---------- PDF ---------- */
const PAGE = { w: 595, h: 842, margin: 40, scale: 2 };
const COLS = { num: 40, phone: 74, status: 208, date: 290, notes: 372, right: 555 };
const FONT = '"Hanken Grotesk", system-ui, -apple-system, "Noto Sans Devanagari", sans-serif';
const TEAM_SITE = 'teamblackpanther.vercel.app';
const STATUS_COLOR = { positive: '#0b6e4a', pending: '#1b5ea8', negative: '#b02536' };

function wrapText(ctx, text, width) {
  const lines = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width <= width) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = word;
    while (ctx.measureText(line).width > width) {
      let n = line.length - 1;
      while (n > 1 && ctx.measureText(line.slice(0, n)).width > width) n--;
      lines.push(line.slice(0, n));
      line = line.slice(n);
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * Pages are drawn on a canvas so notes in any script (Hindi included) come out right,
 * with an invisible text layer so the phone numbers stay searchable and copyable.
 */
export async function buildPdf(stores) {
  await document.fonts?.ready;
  const pages = [];
  let canvas, ctx, y, texts;

  const startPage = () => {
    canvas = document.createElement('canvas');
    canvas.width = PAGE.w * PAGE.scale;
    canvas.height = PAGE.h * PAGE.scale;
    ctx = canvas.getContext('2d');
    ctx.scale(PAGE.scale, PAGE.scale);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, PAGE.w, PAGE.h);
    ctx.textBaseline = 'alphabetic';
    y = PAGE.margin + 14;
    texts = [];
  };
  const write = (text, x, size = 10, weight = 400, color = '#17130a') => {
    ctx.font = `${weight} ${size}px ${FONT}`;
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  };
  const endPage = async () => {
    y = PAGE.h - 24;
    write(`Page ${pages.length + 1}`, PAGE.margin, 9, 400, '#5f5745');
    write(TEAM_SITE, PAGE.w - PAGE.margin - ctx.measureText(TEAM_SITE).width, 9, 400, '#5f5745');
    const blob = await new Promise((res, rej) =>
      canvas.toBlob((b) => (b ? res(b) : rej(new Error('Could not draw the PDF.'))), 'image/jpeg', 0.85)
    );
    pages.push({ jpeg: new Uint8Array(await blob.arrayBuffer()), texts });
    canvas.width = canvas.height = 0; // free memory before the next page
  };
  const rule = (color) => {
    ctx.fillStyle = color;
    ctx.fillRect(PAGE.margin, y, PAGE.w - PAGE.margin * 2, 0.7);
  };
  const tableHead = () => {
    write('#', COLS.num, 9, 700, '#5f5745');
    write('Mobile number', COLS.phone, 9, 700, '#5f5745');
    write('Status', COLS.status, 9, 700, '#5f5745');
    write('Date', COLS.date, 9, 700, '#5f5745');
    write('Note', COLS.notes, 9, 700, '#5f5745');
    y += 6;
    rule('#5f5745');
    y += 15;
  };

  startPage();
  write('BLACK PANTHER LEAD TRACKER', PAGE.margin, 20, 800);
  y += 18;
  write(`Backup of ${new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}`, PAGE.margin, 10, 400, '#5f5745');
  y += 32;

  for (const [title, records] of [['User list', stores.user_numbers], ['Agent list', stores.agent_numbers]]) {
    if (y > PAGE.h - 130) {
      await endPage();
      startPage();
    }
    const n = (s) => records.filter((r) => r.status === s).length;
    write(`${title}: ${records.length}`, PAGE.margin, 14, 700);
    y += 15;
    write(`${n('positive')} positive, ${n('pending')} pending, ${n('negative')} negative`, PAGE.margin, 10, 400, '#5f5745');
    y += 22;
    if (records.length === 0) {
      y += 10;
      continue;
    }
    tableHead();

    const sorted = [...records].sort((a, b) => b.importDateKey.localeCompare(a.importDateKey));
    for (let i = 0; i < sorted.length; i++) {
      const r = sorted[i];
      ctx.font = `400 10px ${FONT}`;
      const noteLines = wrapText(ctx, r.notes || '', COLS.right - COLS.notes);
      const height = Math.max(1, noteLines.length) * 13 + 6;
      if (y + height > PAGE.h - 46) {
        await endPage();
        startPage();
        tableHead();
      }
      write(String(i + 1), COLS.num, 9, 400, '#5f5745');
      write(r.phone, COLS.phone, 10.5, 600);
      texts.push({ text: r.phone, x: COLS.phone, y });
      write(r.status[0].toUpperCase() + r.status.slice(1), COLS.status, 10, 600, STATUS_COLOR[r.status]);
      write(r.importDateKey, COLS.date);
      const top = y;
      noteLines.forEach((line, k) => {
        y = top + k * 13;
        write(line, COLS.notes);
      });
      y = top + height - 12;
      rule('#ddd5c2');
      y += 12;
    }
    y += 22;
  }
  await endPage();
  return assemblePdf(pages);
}

function assemblePdf(pages) {
  const enc = new TextEncoder();
  const parts = [];
  const offsets = [];
  let length = 0;
  const add = (data) => {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    parts.push(bytes);
    length += bytes.length;
  };
  const object = (id, ...chunks) => {
    offsets[id] = length;
    add(`${id} 0 obj\n`);
    chunks.forEach(add);
    add('\nendobj\n');
  };
  const pdfText = (t) => t.replace(/[^\x20-\x7e]/g, '').replace(/[\\()]/g, '\\$&');

  add('%PDF-1.4\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 3} 0 R`).join(' ')}] >>`);
  object(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  pages.forEach((p, i) => {
    const id = 4 + i * 3;
    const text = p.texts.map((t) => `1 0 0 1 ${t.x} ${(PAGE.h - t.y).toFixed(1)} Tm (${pdfText(t.text)}) Tj`).join('\n');
    const content = `q ${PAGE.w} 0 0 ${PAGE.h} 0 0 cm /Im0 Do Q\nBT 3 Tr /F1 10.5 Tf\n${text}\nET`;
    object(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.w} ${PAGE.h}] /Contents ${id + 1} 0 R /Resources << /Font << /F1 3 0 R >> /XObject << /Im0 ${id + 2} 0 R >> >> >>`);
    object(id + 1, `<< /Length ${enc.encode(content).length} >>\nstream\n${content}\nendstream`);
    object(
      id + 2,
      `<< /Type /XObject /Subtype /Image /Width ${PAGE.w * PAGE.scale} /Height ${PAGE.h * PAGE.scale} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`,
      p.jpeg,
      '\nendstream'
    );
  });

  const xref = length;
  add(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let id = 1; id < offsets.length; id++) add(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  add(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
  return new Blob(parts, { type: 'application/pdf' });
}
