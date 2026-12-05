import { spawn } from 'node:child_process';
import { createCanvas, ImageData, loadImage } from '@napi-rs/canvas';
import { encodeRasterPage } from './renderer.mjs';

export const MAX_SERIALIZED_REQUEST_BYTES = 30_000_000;
export const CODEC_REGISTRY = Object.freeze({
  png: Object.freeze({ id: 'png', mime: 'image/png', quality: null, extension: 'png', arm: 'Image', lossy: false, lossless_claim: true }),
  webp90: Object.freeze({ id: 'webp90', mime: 'image/webp', quality: 90, extension: 'webp', arm: 'Image WebP q90', lossy: true, lossless_claim: false }),
  // Quality 100 is not a lossless-mode assertion. Pixel equality must be measured separately.
  webp100: Object.freeze({ id: 'webp100', mime: 'image/webp', quality: 100, extension: 'webp', arm: 'Image WebP q100', lossy: true, lossless_claim: false }),
  webplossless: Object.freeze({ id: 'webplossless', mime: 'image/webp', quality: null, extension: 'webp', arm: 'Image WebP lossless', lossy: false, lossless_claim: true }),
});
export const CODECS = Object.freeze(Object.keys(CODEC_REGISTRY));

export function codecInfo(codec) {
  const info = CODEC_REGISTRY[codec];
  if (!info) throw new Error(`[webp] unknown codec ${JSON.stringify(codec)}; expected ${CODECS.join(', ')}`);
  return info;
}

export function codecMime(codec) {
  return codecInfo(codec).mime;
}

export function codecQuality(codec) {
  return codecInfo(codec).quality;
}

export function imageArm(codec, factsheet = false) {
  return `${codecInfo(codec).arm}${factsheet ? '+RuFactsheet' : ''}`;
}

function assertRasterPage(page) {
  if (!page || !(page.pixels instanceof Uint8Array) || !Number.isInteger(page.width) || !Number.isInteger(page.height) || page.pixels.length !== page.width * page.height) {
    throw new Error('[webp] encodePage expects a fixed grayscale raster page');
  }
}

function assertEncoded(codec, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error(`[webp] ${codec} encoder returned no bytes`);
  if (codec === 'png') {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (!signature.every((value, index) => bytes[index] === value)) throw new Error('[webp] PNG codec signature mismatch');
  } else if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error(`[webp] ${codec} did not return a RIFF/WEBP payload`);
  }
}

function encodeLosslessWithFfmpeg(pngBytes) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe', '-vcodec', 'png', '-i', 'pipe:0',
      '-c:v', 'libwebp', '-lossless', '1', '-compression_level', '6',
      '-f', 'webp', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    const output = [];
    let outputBytes = 0;
    let stderr = '';
    let failure = null;
    const timer = setTimeout(() => {
      failure = new Error('[webp] ffmpeg lossless encoding timed out after 60s');
      child.kill();
    }, 60000);
    const fail = (error) => {
      if (!failure) failure = error;
      child.kill();
    };
    child.on('error', (error) => {
      failure = new Error(`[webp] ffmpeg unavailable or failed to start: ${error.message}; webplossless is fail-closed`, { cause: error });
    });
    child.stdout.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_SERIALIZED_REQUEST_BYTES) {
        fail(new Error(`[webp] ffmpeg output exceeded ${MAX_SERIALIZED_REQUEST_BYTES} byte bound`));
        return;
      }
      output.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 65536) stderr = (stderr + chunk.toString('utf8')).slice(0, 65536);
    });
    child.stdin.on('error', (error) => fail(new Error(`[webp] ffmpeg stdin failed: ${error.message}`, { cause: error })));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failure) {
        reject(failure);
      } else if (code !== 0) {
        reject(new Error(`[webp] ffmpeg libwebp exited ${code}: ${stderr.trim() || 'no stderr'}`));
      } else {
        resolve(Buffer.concat(output));
      }
    });
    child.stdin.end(pngBytes);
  });
}

/** q90/q100 encode directly from raster. VP8L uses only an in-memory PNG on ffmpeg stdin. */
export async function encodePage(codec, page) {
  const info = codecInfo(codec);
  assertRasterPage(page);
  let bytes;
  if (codec === 'png') {
    bytes = Buffer.from((await encodeRasterPage(page)).png);
  } else if (codec === 'webplossless') {
    const productionPng = (await encodeRasterPage(page)).png;
    bytes = await encodeLosslessWithFfmpeg(productionPng);
  } else {
    const rgba = new Uint8ClampedArray(page.width * page.height * 4);
    for (let index = 0; index < page.pixels.length; index++) {
      const gray = page.pixels[index];
      rgba[index * 4] = gray;
      rgba[index * 4 + 1] = gray;
      rgba[index * 4 + 2] = gray;
      rgba[index * 4 + 3] = 255;
    }
    const canvas = createCanvas(page.width, page.height);
    const context = canvas.getContext('2d');
    context.putImageData(new ImageData(rgba, page.width, page.height), 0, 0);
    bytes = await canvas.encode('webp', info.quality);
  }
  assertEncoded(codec, bytes);
  return {
    codec,
    bytes,
    mime: info.mime,
    quality: info.quality,
    width: page.width,
    height: page.height,
    lossy: info.lossy,
    lossless_claim: info.lossless_claim,
  };
}

export async function decodeImagePixels(bytes) {
  const image = await loadImage(bytes);
  const width = image.width;
  const height = image.height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error('[webp] decoded image has invalid dimensions');
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  const data = context.getImageData(0, 0, width, height).data;
  return { width, height, rgba: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength) };
}
