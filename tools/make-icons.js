#!/usr/bin/env node
'use strict';
// Generates the extension's PNG icons: a rounded orange tile with a white "C".
// Hand-rolled PNG encoder so the build needs no image library.
//   node tools/make-icons.js

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT_DIR = path.join(__dirname, '..', 'extension', 'icons');
const SIZES = [16, 32, 48, 128];
const BG = [0xd9, 0x77, 0x57]; // Claude clay
const FG = [0xff, 0xff, 0xff];
const SS = 3; // supersampling factor per axis

// 7x7 bitmap for the letter C.
const GLYPH = [
  '.#####.',
  '##...##',
  '##.....',
  '##.....',
  '##.....',
  '##...##',
  '.#####.',
].map((row) => row.split('').map((c) => c === '#'));

const GLYPH_W = GLYPH[0].length;
const GLYPH_H = GLYPH.length;

// ------------------------------------------------------------ png encoding --

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace

  // One filter byte (0 = None) per scanline.
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------- drawing ---

function insideRoundedRect(x, y, size, radius) {
  const max = size - 1;
  if (x >= radius && x <= max - radius) return y >= 0 && y <= max;
  if (y >= radius && y <= max - radius) return x >= 0 && x <= max;
  const cx = x < radius ? radius : max - radius;
  const cy = y < radius ? radius : max - radius;
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

function insideGlyph(x, y, size) {
  // The glyph occupies a centred box of ~58% of the tile.
  const box = size * 0.58;
  const originX = (size - box) / 2;
  const originY = (size - box) / 2;
  const cellW = box / GLYPH_W;
  const cellH = box / GLYPH_H;
  const col = Math.floor((x - originX) / cellW);
  const row = Math.floor((y - originY) / cellH);
  if (row < 0 || row >= GLYPH_H || col < 0 || col >= GLYPH_W) return false;
  return GLYPH[row][col];
}

function renderIcon(size) {
  const radius = Math.max(2, size * 0.22);
  const rgba = Buffer.alloc(size * size * 4);
  const samples = SS * SS;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let tile = 0;
      let glyph = 0;

      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          if (!insideRoundedRect(px, py, size, radius)) continue;
          tile++;
          if (insideGlyph(px, py, size)) glyph++;
        }
      }

      const alpha = tile / samples;
      const glyphMix = tile ? glyph / tile : 0;
      const offset = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) {
        rgba[offset + c] = Math.round(BG[c] * (1 - glyphMix) + FG[c] * glyphMix);
      }
      rgba[offset + 3] = Math.round(alpha * 255);
    }
  }

  return encodePng(size, size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const file = path.join(OUT_DIR, 'icon' + size + '.png');
  fs.writeFileSync(file, renderIcon(size));
  process.stdout.write('wrote ' + path.relative(process.cwd(), file) + '\n');
}
