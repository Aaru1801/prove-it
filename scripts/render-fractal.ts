// Renders the landing page's Mandelbrot art to a PNG: seahorse valley, in cream, amber, cobalt and black.
//   bun scripts/render-fractal.ts <out.png> [width] [height] [centerX] [centerY] [span] [maxIter]
import { deflateSync } from "node:zlib";

const [out = "fractal.png", w = "2880", h = "1620", cxs = "-0.7421", cys = "0.1309", spans = "0.0142", its = "1000"] = process.argv.slice(2);
const W = Number(w);
const H = Number(h);
const CX = Number(cxs);
const CY = Number(cys);
const SPAN = Number(spans); // width of the view in the complex plane
const MAX = Number(its);
const GAMMA = Number(process.env.GAMMA ?? 0.85);

// Colour stops along the smoothed, log-scaled escape time: far outside is pale cream, the
// filaments near the set run through amber, brown and cobalt to white; the set itself is black.
const STOPS: [number, [number, number, number]][] = [
  [0.0, [255, 248, 220]],
  [0.18, [251, 231, 168]],
  [0.35, [245, 187, 69]],
  [0.48, [238, 155, 18]],
  [0.6, [184, 84, 10]],
  [0.7, [92, 30, 6]],
  [0.78, [30, 60, 140]],
  [0.86, [74, 139, 230]],
  [0.93, [207, 230, 255]],
  [0.97, [255, 255, 255]],
  [1.0, [11, 18, 48]],
];

function color(t: number): [number, number, number] {
  if (t <= 0) return STOPS[0][1];
  for (let i = 1; i < STOPS.length; i++) {
    const [t1, c1] = STOPS[i];
    if (t <= t1) {
      const [t0, c0] = STOPS[i - 1];
      const k = (t - t0) / (t1 - t0);
      return [c0[0] + (c1[0] - c0[0]) * k, c0[1] + (c1[1] - c0[1]) * k, c0[2] + (c1[2] - c0[2]) * k];
    }
  }
  return STOPS[STOPS.length - 1][1];
}

const rowBytes = W * 3 + 1;
const raw = new Uint8Array(rowBytes * H);
const scale = SPAN / W;
const esc = new Float32Array(W * H); // log of the smoothed escape time, or -1 inside the set

for (let py = 0; py < H; py++) {
  const y0 = CY + (H / 2 - py) * scale;
  for (let px = 0; px < W; px++) {
    const x0 = CX + (px - W / 2) * scale;
    let v = -1;
    // Skip the main cardioid and the period-2 bulb: they are inside the set.
    const q = (x0 - 0.25) ** 2 + y0 * y0;
    const inside = q * (q + (x0 - 0.25)) < 0.25 * y0 * y0 || (x0 + 1) ** 2 + y0 * y0 < 0.0625;
    if (!inside) {
      let x = 0;
      let y = 0;
      let i = 0;
      while (x * x + y * y <= 256 && i < MAX) {
        const xt = x * x - y * y + x0;
        y = 2 * x * y + y0;
        x = xt;
        i++;
      }
      if (i < MAX) v = Math.log(Math.max(1, i + 1 - Math.log(Math.log(Math.sqrt(x * x + y * y))) / Math.LN2));
    }
    esc[py * W + px] = v;
  }
}

// Spread the palette over this view's own range, so the far outside reads as pale cream.
const escaped = Array.from(esc.filter((v) => v >= 0)).sort((a, b) => a - b);
const lo = escaped[Math.floor(escaped.length * 0.01)] ?? 0;
const hi = escaped[Math.floor(escaped.length * 0.995)] ?? 1;

for (let py = 0; py < H; py++) {
  raw[py * rowBytes] = 0; // PNG filter: none
  for (let px = 0; px < W; px++) {
    const v = esc[py * W + px];
    // The curve pushes the middle of the range into amber and the filaments into cobalt.
    const rgb = v < 0 ? [0, 0, 0] : color(Math.min(1, Math.max(0, (v - lo) / (hi - lo))) ** GAMMA);
    const o = py * rowBytes + 1 + px * 3;
    raw[o] = rgb[0];
    raw[o + 1] = rgb[1];
    raw[o + 2] = rgb[2];
  }
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
const ihdr = new Uint8Array(13);
const dv = new DataView(ihdr.buffer);
dv.setUint32(0, W);
dv.setUint32(4, H);
ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 6 })),
  chunk("IEND", new Uint8Array(0)),
]);
await Bun.write(out, png);
console.log(`${out}: ${W}x${H}, center ${CX}+${CY}i, span ${SPAN}, ${MAX} iterations`);
