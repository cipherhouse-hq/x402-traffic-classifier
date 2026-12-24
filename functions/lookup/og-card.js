/**
 * Pure-JS 1200x630 PNG share card renderer for /lookup/<payTo>/og.png
 * when a static /seller/<payTo>/og.png does not exist.
 *
 * Uses the exact same CipherHouse palette, safe area (x 120..1080, y 63..567),
 * and layout structure as src/seller_pages.py.
 */

const OG_WIDTH = 1200;
const OG_HEIGHT = 630;
const OG_SAFE_LEFT = 120;
const OG_SAFE_RIGHT = 1080;

const PALETTE = {
  bg: [0x0f, 0x11, 0x15],
  surface: [0x16, 0x1a, 0x20],
  hairline: [0x26, 0x2c, 0x36],
  hairlineStrong: [0x2e, 0x35, 0x42],
  ink: [0xf4, 0xf6, 0xf8],
  inkMuted: [0x9a, 0xa3, 0xb2],
  accent: [0xf4, 0x95, 0x1f],
  script: [0xe0, 0x96, 0x3e],
  agent: [0x6a, 0x82, 0x42],
  insuff: [0xb2, 0xc0, 0xcc],
  optest: [0x6e, 0x6a, 0x61],
};

// Minimal 5x7 bitmap font (columns or rows: each string is 7 rows of 5 bits)
const FONT_5X7 = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  ",": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  ":": ["00000", "01100", "01100", "00000", "01100", "01100", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "%": ["11001", "11010", "00010", "00100", "01000", "01011", "10011"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "·": ["00000", "00000", "00000", "00100", "00000", "00000", "00000"],
  "…": ["00000", "00000", "00000", "00000", "00000", "10101", "00000"],
  "–": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  a: ["00000", "00000", "01110", "00001", "01111", "10001", "01111"],
  b: ["10000", "10000", "11110", "10001", "10001", "10001", "11110"],
  c: ["00000", "00000", "01110", "10000", "10000", "10001", "01110"],
  d: ["00001", "00001", "01111", "10001", "10001", "10001", "01111"],
  e: ["00000", "00000", "01110", "10001", "11111", "10000", "01110"],
  f: ["00110", "01001", "01000", "11100", "01000", "01000", "01000"],
  g: ["00000", "00000", "01111", "10001", "01111", "00001", "01110"],
  h: ["10000", "10000", "11110", "10001", "10001", "10001", "10001"],
  i: ["00100", "00000", "01100", "00100", "00100", "00100", "01110"],
  j: ["00010", "00000", "00110", "00010", "00010", "10010", "01100"],
  k: ["10000", "10000", "10010", "10100", "11000", "10100", "10010"],
  l: ["01100", "00100", "00100", "00100", "00100", "00100", "01110"],
  m: ["00000", "00000", "11010", "10101", "10101", "10001", "10001"],
  n: ["00000", "00000", "11110", "10001", "10001", "10001", "10001"],
  o: ["00000", "00000", "01110", "10001", "10001", "10001", "01110"],
  p: ["00000", "00000", "11110", "10001", "11110", "10000", "10000"],
  q: ["00000", "00000", "01111", "10001", "01111", "00001", "00001"],
  r: ["00000", "00000", "10110", "11001", "10000", "10000", "10000"],
  s: ["00000", "00000", "01111", "10000", "01110", "00001", "11110"],
  t: ["01000", "01000", "11100", "01000", "01000", "01001", "00110"],
  u: ["00000", "00000", "10001", "10001", "10001", "10011", "01101"],
  v: ["00000", "00000", "10001", "10001", "10001", "01010", "00100"],
  w: ["00000", "00000", "10001", "10001", "10101", "10101", "01010"],
  x: ["00000", "00000", "10001", "01010", "00100", "01010", "10001"],
  y: ["00000", "00000", "10001", "10001", "01111", "00001", "01110"],
  z: ["00000", "00000", "11111", "00010", "00100", "01000", "11111"],
};

function createCanvas(width, height, bg) {
  const buf = new Uint8Array(width * height * 3);
  for (let i = 0; i < buf.length; i += 3) {
    buf[i] = bg[0];
    buf[i + 1] = bg[1];
    buf[i + 2] = bg[2];
  }
  return { width, height, buf };
}

function fillRect(canvas, x, y, w, h, color) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(canvas.width, Math.floor(x + w));
  const y1 = Math.min(canvas.height, Math.floor(y + h));
  for (let py = y0; py < y1; py++) {
    let idx = (py * canvas.width + x0) * 3;
    for (let px = x0; px < x1; px++) {
      canvas.buf[idx] = color[0];
      canvas.buf[idx + 1] = color[1];
      canvas.buf[idx + 2] = color[2];
      idx += 3;
    }
  }
}

function strokeRect(canvas, x, y, w, h, color, thickness = 1) {
  fillRect(canvas, x, y, w, thickness, color);
  fillRect(canvas, x, y + h - thickness, w, thickness, color);
  fillRect(canvas, x, y, thickness, h, color);
  fillRect(canvas, x + w - thickness, y, thickness, h, color);
}

function drawText(canvas, text, x, y, scale, color) {
  let cursor = Math.floor(x);
  const advance = 6 * scale;
  for (const ch of String(text || "")) {
    const glyph = FONT_5X7[ch] || FONT_5X7[" "];
    for (let row = 0; row < 7; row++) {
      const bits = glyph[row];
      for (let col = 0; col < 5; col++) {
        if (bits[col] === "1") {
          fillRect(canvas, cursor + col * scale, y + row * scale, scale, scale, color);
        }
      }
    }
    cursor += advance;
  }
}

function textWidth(text, scale) {
  const len = String(text || "").length;
  return len === 0 ? 0 : (len * 6 - 1) * scale;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(8 + data.length + 4);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return out;
}

async function encodePng(canvas) {
  const rowStride = 1 + canvas.width * 3;
  const raw = new Uint8Array(rowStride * canvas.height);
  for (let y = 0; y < canvas.height; y++) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0; // filter type None
    raw.set(canvas.buf.subarray(y * canvas.width * 3, (y + 1) * canvas.width * 3), rowStart + 1);
  }

  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  writer.write(raw);
  writer.close();
  const compressed = new Uint8Array(await new Response(cs.readable).arrayBuffer());

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, canvas.width, false);
  ihdrView.setUint32(4, canvas.height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", compressed);
  const c3 = pngChunk("IEND", new Uint8Array(0));

  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let off = 0;
  for (const part of [sig, c1, c2, c3]) {
    png.set(part, off);
    off += part.length;
  }
  return png;
}

function shortAddr(addr) {
  if (!addr || addr.length < 12) return addr || "";
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

/**
 * Render a 1200x630 PNG card for a lookup address with no sampled settlements
 * in the 30-day ranking sample (or unknown address).
 */
export async function renderNoDataLookupOgPng({ payTo, windowLabel, coverageStr }) {
  const canvas = createCanvas(OG_WIDTH, OG_HEIGHT, PALETTE.bg);
  const left = OG_SAFE_LEFT;
  const right = OG_SAFE_RIGHT;
  const safeW = right - left;

  strokeRect(canvas, 1, 1, OG_WIDTH - 2, OG_HEIGHT - 2, PALETTE.hairline, 1);

  // Wordmark (2x2 squares + CipherHouse)
  fillRect(canvas, left, 70, 8, 8, PALETTE.script);
  fillRect(canvas, left + 10, 70, 8, 8, PALETTE.agent);
  fillRect(canvas, left, 80, 8, 8, PALETTE.insuff);
  fillRect(canvas, left + 10, 80, 8, 8, PALETTE.optest);
  drawText(canvas, "CipherHouse", left + 28, 72, 2, PALETTE.ink);
  drawText(canvas, "x402.ratingplay.cc", left + 28 + textWidth("CipherHouse", 2) + 20, 72, 2, PALETTE.inkMuted);

  const topRight = "Base mainnet · x402 payer classifier";
  drawText(canvas, topRight, right - textWidth(topRight, 2), 72, 2, PALETTE.inkMuted);
  fillRect(canvas, left, 104, safeW, 1, PALETTE.hairline);

  // Title: short address + badge label
  const short = shortAddr(payTo);
  drawText(canvas, short, left, 130, 6, PALETTE.ink);
  const statusTag = "Lookup";
  drawText(canvas, statusTag, right - textWidth(statusTag, 3), 146, 3, PALETTE.accent);

  drawText(canvas, "Not in our 30-day seller list", left, 198, 3, PALETTE.inkMuted);

  // Surface panel (same geometry as seller_pages.py: y 240..508)
  const panelTop = 240;
  const panelBottom = 508;
  fillRect(canvas, left, panelTop, safeW, panelBottom - panelTop, PALETTE.surface);
  strokeRect(canvas, left, panelTop, safeW, panelBottom - panelTop, PALETTE.hairlineStrong, 1);

  const innerX = left + 28;
  drawText(canvas, "This payTo is not in our 30-day seller list.", innerX, panelTop + 54, 2, PALETTE.ink);
  drawText(canvas, "It may still have traffic. Open the lookup page to", innerX, panelTop + 88, 2, PALETTE.inkMuted);
  drawText(canvas, "run a live Base mainnet scan for recent settlements.", innerX, panelTop + 122, 2, PALETTE.inkMuted);

  drawText(canvas, `payTo: ${payTo}`, innerX, panelTop + 190, 2, PALETTE.accent);

  // Footer
  fillRect(canvas, left, 526, safeW, 1, PALETTE.hairline);
  const footerLeft = `${short} · 30-day sample, ${windowLabel} UTC · ${coverageStr}`;
  drawText(canvas, footerLeft, left, 544, 2, PALETTE.inkMuted);

  return encodePng(canvas);
}
