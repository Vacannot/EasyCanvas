// Draws the extension's icons (extension/icons/*.png): the app's panes on its button colour. Run: node tools/icons.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";

const out = new URL("../extension/icons/", import.meta.url);
const S = 4; // samples per pixel, each way, for smooth edges
// shapes on a 32 x 32 board: [x, y, width, height, corner radius, colour], later ones on top
const SHAPES = [
  [1, 1, 30, 30, 7, [0xf0, 0xb9, 0x5a]],
  [6, 7, 5, 18, 1.5, [0x1a, 0x14, 0x06]],
  [13, 7, 13, 8, 1.5, [0x1a, 0x14, 0x06]],
  [13, 17, 13, 8, 1.5, [0xff, 0xff, 0xff]],
];

function inside(x, y, [sx, sy, w, h, r]) {
  const dx = Math.max(sx + r - x, x - (sx + w - r), 0), dy = Math.max(sy + r - y, y - (sy + h - r), 0);
  return x >= sx && x <= sx + w && y >= sy && y <= sy + h && dx * dx + dy * dy <= r * r;
}

function draw(size) {
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0, 0];
      for (let i = 0; i < S * S; i++) {
        const px = ((x + ((i % S) + 0.5) / S) * 32) / size, py = ((y + (Math.floor(i / S) + 0.5) / S) * 32) / size;
        const hit = SHAPES.findLast((s) => inside(px, py, s));
        if (hit) { hit[5].forEach((c, k) => { sum[k] += c; }); sum[3]++; }
      }
      const at = y * (size * 4 + 1) + 1 + x * 4;
      for (let k = 0; k < 3; k++) rows[at + k] = sum[3] ? Math.round(sum[k] / sum[3]) : 0;
      rows[at + 3] = Math.round((sum[3] / (S * S)) * 255);
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6, 0, 0, 0], 8); // 8 bits, RGBA
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

mkdirSync(out, { recursive: true });
for (const size of [16, 32, 48, 128]) writeFileSync(new URL(`${size}.png`, out), draw(size));
